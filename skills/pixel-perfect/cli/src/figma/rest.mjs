import fs from "node:fs";
import { ConfigError, ensureDir, log } from "../util.mjs";
import path from "node:path";

const API = "https://api.figma.com/v1";

/** Plan quota is used up for hours, so retrying inside one command is pointless. */
export class RateLimitError extends ConfigError {}

/**
 * Accepts /design/, /file/ and branch URLs. node-id "1-2" becomes "1:2".
 * @param {string} ref
 */
export const parseFigmaRef = (ref) => {
	const short = ref.match(/^([0-9a-zA-Z]{22,128}):(\S+)$/);
	if (short) return { fileKey: short[1], nodeId: short[2].replaceAll("-", ":") };
	let url;
	try {
		url = new URL(ref);
	} catch {
		throw new ConfigError(`Not a Figma URL or "fileKey:nodeId": ${ref}`);
	}
	const parts = url.pathname.split("/").filter(Boolean);
	const branchIndex = parts.indexOf("branch");
	const fileKey = branchIndex >= 0 ? parts[branchIndex + 1] : parts[1];
	const nodeParam = url.searchParams.get("node-id");
	if (!fileKey || !nodeParam) {
		throw new ConfigError(
			`Figma URL must point to a frame (it needs ?node-id=...). Right-click the frame in Figma → Copy link to selection. Got: ${ref}`,
		);
	}
	return { fileKey, nodeId: nodeParam.replaceAll("-", ":") };
};

const token = () => {
	const value = process.env.FIGMA_TOKEN;
	if (!value) {
		throw new ConfigError(
			"FIGMA_TOKEN is not set. Create a personal access token at figma.com/settings → Security → Personal access tokens " +
				"(scopes: File content Read-only, File metadata Read-only) and put FIGMA_TOKEN=... into .env.local in the project root.",
		);
	}
	return value;
};

const sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

/** Seconds before a request that got no answer is sent again (times the try number). Tests set it to 0. */
export const timing = { networkRetrySeconds: 2 };

/** A request that did not get an answer (timeout, dropped connection) is worth another try; a refused one is not. */
const isNetworkFailure = (error) => error?.name === "TimeoutError" || error?.name === "AbortError" || error instanceof TypeError;

/**
 * fetch with a time limit that is tried again when the network fails. The limit covers the body too, so a large
 * download gets a larger one.
 * @param {string} url @param {RequestInit} init @param {{ timeoutMs?: number, tries?: number, what: string }} options
 */
export const fetchWithRetry = async (url, init, { timeoutMs = 60_000, tries = 3, what }) => {
	for (let attempt = 1; ; attempt++) {
		try {
			const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
			// Read the body inside the time limit: a stalled download fails here and is retried, not later in json().
			const body = Buffer.from(await res.arrayBuffer());
			return { res, body };
		} catch (error) {
			if (!isNetworkFailure(error) || attempt >= tries) {
				const reason = error?.name === "TimeoutError" ? `no complete answer within ${Math.round(timeoutMs / 1000)} s` : (error?.cause?.message ?? error?.message ?? String(error));
				throw new Error(`${what} failed after ${attempt} ${attempt === 1 ? "try" : "tries"}: ${reason}.`);
			}
			log.info(`${what}: ${error?.name === "TimeoutError" ? "timed out" : "network error"}, trying again (${attempt + 1}/${tries})…`);
			await sleep(attempt * timing.networkRetrySeconds);
		}
	}
};

/**
 * @param {string} pathAndQuery
 * @param {{ timeoutMs?: number }} [options] node trees of large frames are tens of megabytes and need more than a minute
 */
const get = async (pathAndQuery, options = {}) => {
	const endpoint = pathAndQuery.split("?")[0];
	let lastStatus = 0;
	for (let attempt = 0; attempt < 5; attempt++) {
		const { res, body } = await fetchWithRetry(`${API}${pathAndQuery}`, { headers: { "X-Figma-Token": token() } }, { timeoutMs: options.timeoutMs, what: `Figma REST ${endpoint}` });
		const text = body.toString("utf8");
		if (res.ok) return JSON.parse(text);
		lastStatus = res.status;
		if (res.status === 429 || res.status >= 500) {
			const retryAfter = Number(res.headers.get("retry-after")) || 2 ** attempt * 2;
			// Retry-After over two minutes means the plan quota is used up, not a burst limit.
			if (res.status === 429 && retryAfter > 120) {
				const hours = Math.round(retryAfter / 360) / 10;
				const tier = res.headers.get("x-figma-plan-tier") ?? "unknown";
				throw new RateLimitError(
					`Figma REST quota for ${endpoint} is used up on the "${tier}" plan (retry in ~${hours} h). ` +
						"Node data still works. For images: the user can export the frame as PNG 1x in Figma (Export panel) and pass it with " +
						"--reference <file.png>. Paid plans with a Dev/Full seat have much higher limits.",
				);
			}
			const wait = Math.min(retryAfter, 60);
			// Up to a minute of silence looks like a hang to whoever runs the command.
			log.info(`Figma REST ${endpoint}: ${res.status === 429 ? "rate limited" : `server error ${res.status}`}, waiting ${wait} s (try ${attempt + 1}/5)…`);
			await sleep(wait);
			continue;
		}
		if (res.status === 403) {
			throw new ConfigError(`Figma REST 403: the token has no access to this file or lacks a scope. ${text}`);
		}
		if (res.status === 404) throw new ConfigError(`Figma REST 404: file or node not found (${pathAndQuery}).`);
		throw new Error(`Figma REST ${res.status} for ${pathAndQuery}: ${text}`);
	}
	throw new Error(
		lastStatus === 429
			? `Figma REST kept rate-limiting ${pathAndQuery}; wait a minute and retry.`
			: `Figma REST kept answering ${lastStatus} for ${pathAndQuery}; the frame may be too large to serve or render at once (try a smaller frame, or --from-json with a saved response).`,
	);
};

/**
 * /meta is much cheaper than /files/:key and does not grow with the file. Its body is { file: {...} } in the
 * docs but some responses are flat, so both shapes are read. Without a version the cache check would
 * compare undefined with undefined, so that case falls back to the old depth=1 request.
 */
export const getFileMeta = async (fileKey) => {
	const data = await get(`/files/${fileKey}/meta`);
	const file = data.file ?? data;
	if (file.version) return { name: file.name, version: file.version, lastModified: file.lastModified ?? file.last_touched_at };
	const full = await get(`/files/${fileKey}?depth=1`);
	return { name: full.name ?? file.name, version: full.version, lastModified: full.lastModified ?? file.last_touched_at };
};

/** The whole node tree of a frame comes in one response; three minutes cover a page with thousands of layers. */
const NODES_TIMEOUT_MS = 180_000;

/** imageRef → original image URL. This endpoint has its own quota, separate from image renders. */
export const getImageFills = async (fileKey) => {
	const data = await get(`/files/${fileKey}/images`);
	return data.meta?.images ?? {};
};

export const nodeFromResponse = (data, nodeId) => {
	const entry = data.nodes?.[nodeId];
	if (!entry?.document) throw new ConfigError(`Node ${nodeId} not found in the Figma response.`);
	return { document: entry.document, styles: entry.styles ?? {}, components: entry.components ?? {}, componentSets: entry.componentSets ?? {} };
};

/**
 * `geometry` adds vector paths, which the SVG fallback in assets.mjs needs.
 * @param {string} fileKey @param {string} nodeId @param {{ geometry?: boolean }} [options]
 */
export const getNode = async (fileKey, nodeId, options = {}) => {
	const data = await get(`/files/${fileKey}/nodes?ids=${encodeURIComponent(nodeId)}${options.geometry ? "&geometry=paths" : ""}`, { timeoutMs: NODES_TIMEOUT_MS });
	const entry = data.nodes?.[nodeId];
	if (!entry?.document) throw new ConfigError(`Node ${nodeId} not found in file ${fileKey}.`);
	return { document: entry.document, styles: entry.styles ?? {}, components: entry.components ?? {}, componentSets: entry.componentSets ?? {} };
};

/**
 * @param {string} fileKey
 * @param {string[]} nodeIds
 * @param {{ format: "png" | "svg", scale?: number, absoluteBounds?: boolean }} options absoluteBounds sizes the PNG to the node box, so shadows do not enlarge it
 * @param {(nodeId: string) => string} targetPath
 * @returns {Promise<Record<string, string>>} only nodes that were written; Figma returns a null URL for nodes it cannot render
 */
export const exportImages = async (fileKey, nodeIds, options, targetPath) => {
	/** @type {Record<string, string>} */
	const written = {};
	for (let i = 0; i < nodeIds.length; i += 50) {
		const batch = nodeIds.slice(i, i + 50);
		const query = new URLSearchParams({
			ids: batch.join(","),
			format: options.format,
			...(options.format === "png" ? { scale: String(options.scale ?? 1) } : {}),
			...(options.format === "png" && options.absoluteBounds ? { use_absolute_bounds: "true" } : {}),
			...(options.format === "svg" ? { svg_outline_text: "false", svg_include_id: "false" } : {}),
		});
		const data = await get(`/images/${fileKey}?${query}`);
		if (data.err) throw new Error(`Figma image export failed: ${data.err}`);
		for (const nodeId of batch) {
			const url = data.images?.[nodeId];
			if (!url) continue;
			const { res, body } = await fetchWithRetry(url, {}, { timeoutMs: 120_000, what: `Download of the exported image for ${nodeId}` });
			if (!res.ok) throw new Error(`Download of exported image for ${nodeId} failed: ${res.status}`);
			const file = targetPath(nodeId);
			ensureDir(path.dirname(file));
			fs.writeFileSync(file, body);
			written[nodeId] = file;
		}
	}
	return written;
};
