import fs from "node:fs";
import path from "node:path";
import { frameDir, loadConfig, saveFrame } from "../config.mjs";
import { normalizeTree } from "../figma/normalize.mjs";
import { downloadImageFills, exportAssetsFromGeometry, indexRawNodes } from "../figma/assets.mjs";
import { exportImages, getFileMeta, getNode, nodeFromResponse, parseFigmaRef, RateLimitError } from "../figma/rest.mjs";
import { renderSpecMarkdown } from "../figma/spec-md.mjs";
import { loadTokenMatcher } from "../figma/token-match.mjs";
import { ConfigError, hashFile, hashNodes, log, readJson, round, slugify, writeJson } from "../util.mjs";

const SESSION_MODES = ["implement", "fix", "audit"];

/** A frame nobody checked for this long starts a new session (round 1) when "spec" runs again. */
const SESSION_IDLE_MS = 4 * 60 * 60 * 1000;

/**
 * audit is read-only (--audit), fix is for existing pages (--mode fix). Null without a flag: a running session keeps
 * its mode, a new one is "implement".
 * @returns {"implement" | "fix" | "audit" | null}
 */
const sessionMode = (flags) => {
	if (flags.audit) return "audit";
	if (flags.mode === undefined) return null;
	if (!SESSION_MODES.includes(flags.mode)) throw new ConfigError(`--mode must be one of: ${SESSION_MODES.join(", ")} (got "${flags.mode}"). Use --audit for a read-only audit.`);
	return flags.mode;
};

/**
 * Whether a "spec" run continues the frame's session: the same design, the same mode, not finished, and checked or
 * started within SESSION_IDLE_MS. A continued session keeps its start time, so the round counter and the round
 * history go on; running "spec" again must not hand out eight new rounds.
 * @param {{ startedAt?: string, mode?: string, nodesHash?: string | null, finishedAt?: string } | undefined} previous
 * @param {{ nodesHash?: string | null, mode: string | null, lastCheckAt?: string, now?: number }} next
 */
export const continuesSession = (previous, { nodesHash, mode, lastCheckAt, now = Date.now() }) => {
	if (!previous?.startedAt || previous.finishedAt) return false;
	if (!previous.nodesHash || previous.nodesHash !== nodesHash) return false;
	if (mode !== null && mode !== (previous.mode ?? "implement")) return false;
	const lastActivity = Math.max(Date.parse(previous.startedAt) || 0, Date.parse(lastCheckAt ?? "") || 0);
	return now - lastActivity < SESSION_IDLE_MS;
};

/**
 * Records this frame in <outDir>/session.json: { frames: { "<name>": { startedAt, mode, fileVersion, nodesHash } }, updatedAt }.
 * Other frames stay; the old shape { frame, startedAt } is migrated. The Stop hook reads this file.
 * @param {"implement" | "fix" | "audit" | null} mode null = no --mode/--audit flag
 * @returns {string} the session's mode
 */
const recordSession = (dir, config, name, spec, mode) => {
	const file = path.join(dir, config.outDir, "session.json");
	let frames = {};
	try {
		const old = fs.existsSync(file) ? readJson(file) : null;
		if (old?.frames && typeof old.frames === "object") frames = old.frames;
		else if (old?.frame) frames = { [old.frame]: { startedAt: old.startedAt, mode: "implement", fileVersion: null, nodesHash: null } };
	} catch {
		// An unreadable session file is replaced: it only drives the hook.
	}
	const now = new Date().toISOString();
	const previous = frames[name];
	let lastCheckAt;
	try {
		lastCheckAt = readJson(path.join(frameDir(dir, config, name), "last-check.json")).at;
	} catch {
		lastCheckAt = undefined;
	}
	const design = { fileVersion: spec.frame.fileVersion ?? null, nodesHash: spec.frame.nodesHash ?? null };
	frames[name] = continuesSession(previous, { nodesHash: design.nodesHash, mode, lastCheckAt })
		? { ...previous, ...design, mode: previous.mode ?? "implement" }
		: { startedAt: now, mode: mode ?? "implement", ...design };
	writeJson(file, { frames, updatedAt: now });
	return frames[name].mode;
};

/**
 * A frame of 481-1023px is most likely a modal, a section or a component. check renders the page at the
 * frame size, so the page would switch to its mobile layout and h-screen would equal the frame height.
 * @returns {string | null}
 */
const viewportNote = (spec, frameEntry) => {
	const { width, height } = spec.frame;
	if (frameEntry?.viewport || !(width > 480 && width < 1024)) return null;
	return (
		`This frame is ${round(width, 0)}px wide, so it looks like a modal, section or component, not a phone screen or a page. ` +
		`check renders the page at the frame size (${round(width, 0)}×${round(height, 0)}), so breakpoints and h-screen/vh differ from the real page. ` +
		`If it lives inside a bigger page, add to this frame in .pixel-perfect/frames.json: "viewport": {"width": <page width>, "height": 900} and "root": "<selector>".`
	);
};

/**
 * Name of the frame in frames.json that already points to this Figma node, or undefined. `spec <url>` without --name
 * then works on that frame: its cached spec is found (no second download) and nothing is created under another name.
 */
export const frameNameForNode = (frames, fileKey, nodeId) =>
	Object.entries(frames).find(([, frame]) => {
		try {
			const ref = parseFigmaRef(String(frame.figma ?? ""));
			return ref.fileKey === fileKey && ref.nodeId === nodeId;
		} catch {
			// image-only frames and broken entries point to no node
			return false;
		}
	})?.[0];

/**
 * Name for a frame that has none yet, from its layer name. Two frames of one file are often both called "Desktop":
 * the second one must not take over the first one's spec, route and accepted deviations, so it gets the node id added.
 * @returns {{ name: string, taken: string | null }} taken: the existing frame name that was avoided
 */
export const frameNameFromLayer = (frames, layerName, fileKey, nodeId) => {
	const base = slugify(layerName);
	const existing = frames[base];
	if (!existing) return { name: base, taken: null };
	try {
		const ref = parseFigmaRef(String(existing.figma ?? ""));
		if (ref.fileKey === fileKey && ref.nodeId === nodeId) return { name: base, taken: null };
	} catch {
		// an entry that points to no node (an image-only frame) is another frame too
	}
	return { name: `${base}-${slugify(nodeId)}`, taken: base };
};

/** Width and height of a PNG file from its IHDR chunk (big-endian uint32 at bytes 16 and 20). */
const pngSize = (file) => {
	const header = Buffer.alloc(24);
	const fd = fs.openSync(file, "r");
	try {
		fs.readSync(fd, header, 0, 24, 0);
	} finally {
		fs.closeSync(fd);
	}
	return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
};

/** width/height attributes of an exported SVG, or null. */
const svgSize = (file) => {
	const head = fs.readFileSync(file, "utf8").slice(0, 600);
	const width = /<svg[^>]*\swidth="([\d.]+)"/.exec(head);
	const height = /<svg[^>]*\sheight="([\d.]+)"/.exec(head);
	return width && height ? { width: Number(width[1]), height: Number(height[1]) } : null;
};

/** New frame, --route, or a changed Figma URL under an existing name: write it to <outDir>/frames.json (git-ignored). */
const syncFrameEntry = (dir, config, name, figmaUrl, routeFlag) => {
	const current = config.frames[name];
	if (current && !routeFlag && current.figma === figmaUrl) return;
	saveFrame(dir, config, name, { figma: figmaUrl, route: typeof routeFlag === "string" ? routeFlag : (current?.route ?? "/") });
};

/** An old reference must not survive a failed download: the pixel gate would compare against an old design. */
const moveReferenceAside = (referenceFile) => {
	if (!fs.existsSync(referenceFile)) return false;
	const stale = path.join(path.dirname(referenceFile), "reference.stale.png");
	fs.rmSync(stale, { force: true });
	fs.renameSync(referenceFile, stale);
	return true;
};

/**
 * Puts reference.png next to the spec and returns what "check" needs to verify it later.
 * @returns {Promise<{ referenceHash: string | null, referenceScale: number | null, referenceSource: "figma" | "supplied" | null }>}
 */
const produceReference = async ({ flags, fromJson, fileKey, nodeId, scale, referenceFile, previous, notes, size }) => {
	if (typeof flags.reference === "string") {
		fs.copyFileSync(path.resolve(flags.reference), referenceFile);
		return { referenceHash: hashFile(referenceFile), referenceScale: scale, referenceSource: "supplied" };
	}
	if (fromJson && fs.existsSync(referenceFile)) {
		notes.push("Kept the existing reference.png (offline build from --from-json).");
		return { referenceHash: hashFile(referenceFile), referenceScale: previous?.referenceScale ?? scale, referenceSource: previous?.referenceSource ?? "figma" };
	}
	const failed = (why) => {
		const moved = moveReferenceAside(referenceFile);
		notes.push(
			`reference.png not downloaded: ${why} ` +
				(moved ? "The old reference.png was moved to reference.stale.png. " : "") +
				"The pixel gate will not run (PASS_LOOSENED at best) until a reference exists.",
		);
		return { referenceHash: null, referenceScale: null, referenceSource: null };
	};
	try {
		const written = await exportImages(fileKey, [nodeId], { format: "png", scale, absoluteBounds: true }, () => referenceFile);
		if (!written[nodeId]) return failed("Figma returned no render URL for this frame (is it empty or hidden?).");
		// Figma scales a render down when it would be too large (its limit is 32 megapixels). The file then is not at
		// `scale` any more and the pixel gate would compare a shrunken design with the page.
		const png = pngSize(referenceFile);
		const wanted = size ? Math.round(size.width * scale) : png.width;
		if (size && png.width < wanted - Math.max(2, scale)) {
			return failed(
				`Figma returned ${png.width}×${png.height}px instead of ${wanted}×${Math.round(size.height * scale)}px: the frame is too large to render at scale ${scale}` +
					`${scale > 1 ? ' (set "pixel": { "deviceScaleFactor": 1 } in pp.config.json, or' : " ("} spec the page section by section, or pass an export of your own with --reference).`,
			);
		}
	} catch (error) {
		if (!(error instanceof RateLimitError)) throw error;
		return failed(error.message);
	}
	return { referenceHash: hashFile(referenceFile), referenceScale: scale, referenceSource: "figma" };
};

/**
 * Whether reference.png can be kept on a cache hit. A Figma export is re-done when it is missing, was changed
 * after download, has no recorded hash (older spec) or was exported at another deviceScaleFactor.
 * @returns {"ok" | "missing" | "changed" | "unverified" | "scale changed"}
 */
const referenceState = (referenceFile, frame, scale) => {
	if (!fs.existsSync(referenceFile)) return "missing";
	if (frame.referenceSource === "supplied" || frame.referenceSource === "image") return "ok";
	if (!frame.referenceHash) return "unverified";
	if (hashFile(referenceFile) !== frame.referenceHash) return "changed";
	if (frame.referenceScale !== scale) return "scale changed";
	return "ok";
};

/**
 * SVGs and renders of nodes; images with children are exported as the original fill so the children are not drawn twice.
 * @param {{ getDocument: () => Promise<any> }} input getDocument returns the REST document (fills are needed for original images)
 */
const exportAssets = async ({ fileKey, nodes, name, config, dir, outDir, fromJson, getDocument, notes }) => {
	const assetsDir = path.join(dir, config.assetsDir, slugify(name));
	const parents = new Set(nodes.map((n) => n.parentId));
	const vectors = nodes.filter((n) => n.kind === "asset").map((n) => n.id);
	const imageNodes = nodes.filter((n) => n.kind === "image");
	const fillNodes = imageNodes.filter((n) => parents.has(n.id));
	const renderImages = imageNodes.filter((n) => !parents.has(n.id)).map((n) => n.id);
	/** @type {Record<string, string>} */
	let svgs = {};
	/** @type {Record<string, string>} */
	let pngs = {};
	/** Image nodes whose file is the original fill, not a render. */
	let fillIds = new Set();
	const fromGeometry = async (reason) => {
		const fallback = await exportAssetsFromGeometry(fileKey, await getDocument(), nodes, assetsDir);
		svgs = fallback.svgs;
		pngs = fallback.images;
		fillIds = new Set(Object.keys(fallback.images));
		notes.push(`${reason}: SVGs were built from vector geometry and images downloaded as original fills. Check them visually once.`);
		if (fallback.warnings.length) notes.push(`${fallback.warnings.length} part(s) of the rebuilt SVGs are missing or approximate: ${fallback.warnings.slice(0, 8).join("; ")}${fallback.warnings.length > 8 ? "; …" : ""}.`);
	};
	if (fromJson) {
		await fromGeometry("Built from --from-json");
	} else {
		try {
			svgs = await exportImages(fileKey, vectors, { format: "svg" }, (id) => path.join(assetsDir, `${slugify(id)}.svg`));
			pngs = await exportImages(fileKey, renderImages, { format: "png", scale: 2 }, (id) => path.join(assetsDir, `${slugify(id)}@2x.png`));
			const fills = fillNodes.length ? await downloadImageFills(fileKey, indexRawNodes(await getDocument()), fillNodes, assetsDir) : {};
			pngs = { ...pngs, ...fills };
			fillIds = new Set(Object.keys(fills));
		} catch (error) {
			if (!(error instanceof RateLimitError)) throw error;
			await fromGeometry("Render quota used up");
		}
	}
	const exported = nodes.filter((n) => n.kind === "asset" || n.kind === "image");
	const noFile = exported.filter((n) => !svgs[n.id] && !pngs[n.id]).map((n) => n.id);
	if (noFile.length) notes.push(`${noFile.length} asset/image nodes got no file (Figma returned no render URL or no image fill): ${noFile.slice(0, 10).join(", ")}${noFile.length > 10 ? ", …" : ""}.`);
	/** Assets whose file is larger than the node box: a stroke or an effect reaches outside it. */
	const oversized = [];
	const manifest = exported.map((n) => {
		const file = svgs[n.id] ?? pngs[n.id] ?? null;
		const real = svgs[n.id] ? svgSize(svgs[n.id]) : null;
		const larger = real && (real.width - n.box.width > 0.5 || real.height - n.box.height > 0.5) ? real : null;
		if (larger) oversized.push(n.id);
		return {
			id: n.id,
			name: n.name,
			kind: n.kind,
			width: n.box.width,
			height: n.box.height,
			...(n.kind === "image" ? { source: fillIds.has(n.id) ? "fill" : "render" } : {}),
			// The SVG's own size: an <img> forced into width × height would shrink the drawing.
			...(larger ? { fileWidth: larger.width, fileHeight: larger.height } : {}),
			...(n.renderBox ? { renderBox: n.renderBox } : {}),
			// null, not "": a path made from nothing would point at the project folder.
			file: file ? path.relative(dir, file) : null,
		};
	});
	if (oversized.length) {
		notes.push(
			`${oversized.length} SVG(s) are larger than their node box (a stroke or effect reaches outside it): ${oversized.slice(0, 10).join(", ")}${oversized.length > 10 ? ", …" : ""}. ` +
				"Give the <img> the fileWidth × fileHeight from assets.json and center it on the node box; forced into the box it would shrink.",
		);
	}
	writeJson(path.join(outDir, "assets.json"), manifest);
	log.out(`Exported ${Object.keys(svgs).length} SVG and ${Object.keys(pngs).length} PNG assets to ${path.relative(dir, assetsDir)}`);
};

/**
 * @param {string[]} positionals
 * @param {Record<string, string | boolean>} flags
 */
export const runSpec = async (positionals, flags) => {
	const { config, dir } = loadConfig();
	// parseArgs gives `--audit <url>` the url as the flag's value; the url is the positional.
	if (typeof flags.audit === "string") {
		positionals.unshift(flags.audit);
		flags.audit = true;
	}
	const mode = sessionMode(flags);
	if (mode === "audit" && flags.assets) {
		delete flags.assets;
		log.out("NOTE: --assets is ignored in audit mode: an audit does not write into the project.");
	}
	if (typeof flags.image === "string") return runImageSpec(flags, config, dir, mode);
	const arg = positionals[0];
	if (!arg) throw new ConfigError("Usage: pixel-perfect spec <figma-url | frame-name> [--name <name>] [--route </path>] [--assets] [--audit | --mode implement|fix]");

	let name = typeof flags.name === "string" ? flags.name : undefined;
	let figmaUrl = arg;
	if (config.frames[arg]) {
		name = arg;
		figmaUrl = config.frames[arg].figma;
	}
	const { fileKey, nodeId } = parseFigmaRef(figmaUrl);
	// A URL of a frame that is already known: keep working on that frame.
	name ??= frameNameForNode(config.frames, fileKey, nodeId);
	const scale = config.pixel.deviceScaleFactor;

	// --from-json takes a saved /v1/files/:key/nodes response, for offline use or when the API quota is used up.
	const fromJson = typeof flags["from-json"] === "string" ? readJson(path.resolve(flags["from-json"])) : null;
	let meta;
	try {
		meta = fromJson ? { name: fromJson.name, version: fromJson.version ?? "local", lastModified: fromJson.lastModified } : await getFileMeta(fileKey);
	} catch (error) {
		// API quota used up: a spec fetched earlier is still the best truth available.
		if (!(error instanceof RateLimitError)) throw error;
		const outRoot = path.join(dir, config.outDir);
		const candidates = name ? [path.join(frameDir(dir, config, name), "spec.json")] : [];
		if (fs.existsSync(outRoot)) {
			for (const entry of fs.readdirSync(outRoot)) candidates.push(path.join(outRoot, entry, "spec.json"));
		}
		const cachedFile = candidates.find((f) => {
			if (!fs.existsSync(f)) return false;
			const frame = readJson(f).frame;
			return frame.fileKey === fileKey && frame.id === nodeId;
		});
		if (!cachedFile) throw error;
		const prev = readJson(cachedFile);
		const cachedName = path.basename(path.dirname(cachedFile));
		name ??= cachedName;
		// The cache may sit under another frame name; copy it so later commands find it under this one.
		const target = frameDir(dir, config, name);
		if (path.dirname(cachedFile) !== target) fs.cpSync(path.dirname(cachedFile), target, { recursive: true });
		const cachedNotes = [];
		fs.writeFileSync(path.join(target, "spec.md"), await specMarkdown(prev, config.frames[name], { config, dir, notes: cachedNotes }));
		syncFrameEntry(dir, config, name, figmaUrl, flags.route);
		recordSession(dir, config, name, prev, mode);
		printNext(name, prev, frameDir(dir, config, name), dir, config.frames[name]);
		log.out(`WARNING: Figma API quota is used up; using the cached spec (file version ${prev.frame.fileVersion}). ${error.message}`);
		for (const note of cachedNotes) log.out(`WARNING: ${note}`);
		return 0;
	}

	if (name && !flags.force && !fromJson) {
		const cachedFile = path.join(frameDir(dir, config, name), "spec.json");
		if (fs.existsSync(cachedFile)) {
			const prev = readJson(cachedFile);
			if (prev.frame.fileVersion === meta.version && prev.frame.id === nodeId) {
				const outDir = frameDir(dir, config, name);
				const notes = [];
				// The spec is current, but the reference and assets may still be missing, stale or at another scale.
				const referenceFile = path.join(outDir, "reference.png");
				const state = referenceState(referenceFile, prev.frame, scale);
				if (typeof flags.reference === "string" || state !== "ok") {
					Object.assign(prev.frame, await produceReference({ flags, fromJson: null, fileKey, nodeId, scale, referenceFile, previous: prev.frame, notes, size: prev.frame }));
					writeJson(cachedFile, prev);
					if (state !== "ok") notes.unshift(`reference.png re-exported (${state}).`);
				}
				if (flags.assets) {
					await exportAssets({
						fileKey, nodes: prev.nodes, name, config, dir, outDir, fromJson: null, notes,
						getDocument: async () => (await getNode(fileKey, nodeId, { geometry: true })).document,
					});
				}
				// spec.md is rebuilt from spec.json, so token lines follow pp.config.json changes without a download.
				fs.writeFileSync(path.join(outDir, "spec.md"), await specMarkdown(prev, config.frames[name], { config, dir, notes }));
				syncFrameEntry(dir, config, name, figmaUrl, flags.route);
				recordSession(dir, config, name, prev, mode);
				log.out(`Spec for "${name}" is current (file version ${meta.version}). Use --force to re-download.`);
				printNext(name, prev, outDir, dir, config.frames[name]);
				for (const note of notes) log.out(`WARNING: ${note}`);
				return 0;
			}
		}
	}
	const { document, styles, components, componentSets } = fromJson ? nodeFromResponse(fromJson, nodeId) : await getNode(fileKey, nodeId, { geometry: Boolean(flags.assets) });
	/** @type {string | null} */
	let nameTaken = null;
	if (!name) ({ name, taken: nameTaken } = frameNameFromLayer(config.frames, document.name, fileKey, nodeId));
	const outDir = frameDir(dir, config, name);
	const specFile = path.join(outDir, "spec.json");
	const previousSpec = fs.existsSync(specFile) ? readJson(specFile) : null;

	const nodes = normalizeTree(document, styles, components, componentSets);
	const root = nodes[0];
	// A page (CANVAS) has no box, and a hidden layer is dropped: there is no frame to build then.
	if (!root) {
		throw new ConfigError(
			`Figma node ${nodeId} ("${document.name}", ${document.type}) is not a visible frame${document.type === "CANVAS" ? ": it is a whole page" : ""}. ` +
				"Select one frame in Figma, right-click → Copy link to selection, and pass that link.",
		);
	}
	const spec = {
		schema: 1,
		frame: {
			name: document.name,
			id: nodeId,
			fileKey,
			url: figmaUrl,
			fileName: meta.name,
			fileVersion: meta.version,
			width: root.box.width,
			height: root.box.height,
			fetchedAt: new Date().toISOString(),
		},
		nodes,
	};
	spec.frame.nodesHash = hashNodes(nodes);
	/** @type {string[]} */
	const notes = [];
	// reference.png comes first because its hash and scale are recorded in spec.json.
	fs.mkdirSync(outDir, { recursive: true });
	if (nameTaken) notes.push(`A frame named "${nameTaken}" already exists for another Figma node, so this one is saved as "${name}". Pass --name <name> to choose the name.`);
	Object.assign(spec.frame, await produceReference({ flags, fromJson, fileKey, nodeId, scale, referenceFile: path.join(outDir, "reference.png"), previous: previousSpec?.frame, notes, size: spec.frame }));
	writeJson(specFile, spec);
	fs.writeFileSync(path.join(outDir, "spec.md"), await specMarkdown(spec, config.frames[name], { config, dir, notes }));

	if (flags.assets) {
		await exportAssets({ fileKey, nodes, name, config, dir, outDir, fromJson, notes, getDocument: async () => document });
	}

	syncFrameEntry(dir, config, name, figmaUrl, flags.route);
	recordSession(dir, config, name, spec, mode);
	printNext(name, spec, outDir, dir, config.frames[name]);
	for (const note of notes) log.out(`WARNING: ${note}`);
	return 0;
};

/**
 * Token matcher for the frame's color scheme, or null without a token source. A broken token setup must not stop
 * spec: the error becomes a note and spec.md is written without token lines.
 */
const specTokenMatcher = async ({ config, dir, notes }, frameEntry) => {
	try {
		return await loadTokenMatcher({ config, dir, colorScheme: frameEntry?.colorScheme });
	} catch (error) {
		notes.push(`spec.md has no token lines: ${error instanceof Error ? error.message : String(error)}`);
		return null;
	}
};

/**
 * @param {any} spec
 * @param {import("../config.mjs").FrameConfig | undefined} frameEntry
 * @param {{ config: import("../config.mjs").Config, dir: string, notes: string[] }} input
 */
const specMarkdown = async (spec, frameEntry, input) => {
	const tokens = await specTokenMatcher(input, frameEntry);
	const markdown = renderSpecMarkdown(spec, { tokens });
	const note = viewportNote(spec, frameEntry);
	return note ? `${markdown}\n## Viewport\n\n${note}\n` : markdown;
};

/** No Figma file, so only the pixel gate runs and the report has no numeric findings. */
const runImageSpec = (flags, config, dir, mode) => {
	const name = typeof flags.name === "string" ? flags.name : null;
	if (!name) throw new ConfigError("Usage: pixel-perfect spec --image <file.png> --name <name> --route </path> [--root-id <id>]");
	const image = path.resolve(String(flags.image));
	const png = fs.readFileSync(image);
	// PNG IHDR stores width and height as big-endian uint32 at bytes 16 and 20.
	const width = png.readUInt32BE(16) / config.pixel.deviceScaleFactor;
	const height = png.readUInt32BE(20) / config.pixel.deviceScaleFactor;
	const rootId = typeof flags["root-id"] === "string" ? flags["root-id"] : "root";
	const outDir = frameDir(dir, config, name);
	const spec = {
		schema: 1,
		frame: { name, id: rootId, fileKey: null, url: `image:${path.basename(image)}`, fileName: null, fileVersion: "image", width, height, fetchedAt: new Date().toISOString() },
		nodes: [
			{
				id: rootId, name, type: "IMAGE_REFERENCE", kind: "root", required: true, parentId: null, path: name, depth: 0, index: 0,
				box: { x: 0, y: 0, width, height }, opacity: 1, layout: null,
				sizing: { horizontal: "FIXED", vertical: "FIXED", absolute: false, grow: 0, minWidth: null, maxWidth: null, minHeight: null, maxHeight: null, grid: null },
				fills: [], strokes: null, radius: [0, 0, 0, 0], effects: [], text: null, clips: false, styleNames: [], variables: false,
			},
		],
	};
	spec.frame.nodesHash = hashNodes(spec.nodes);
	fs.mkdirSync(outDir, { recursive: true });
	const referenceFile = path.join(outDir, "reference.png");
	fs.copyFileSync(image, referenceFile);
	// check treats an image-only frame as loosened (exit 4): no numbers were compared with a design.
	Object.assign(spec.frame, { referenceHash: hashFile(referenceFile), referenceScale: config.pixel.deviceScaleFactor, referenceSource: "image" });
	writeJson(path.join(outDir, "spec.json"), spec);
	const note = viewportNote(spec, config.frames[name]);
	fs.writeFileSync(path.join(outDir, "spec.md"), `# Spec: ${name} (image only)\n\nNo Figma data: only the pixel gate runs. Put data-figma-id="${rootId}" on the outermost element. Measure spacing from the image crops in the report.\n${note ? `\n## Viewport\n\n${note}\n` : ""}`);
	saveFrame(dir, config, name, { figma: spec.frame.url, route: typeof flags.route === "string" ? flags.route : "/" });
	recordSession(dir, config, name, spec, mode);
	log.out(`Image-only frame "${name}": ${width}×${height}px. Root element needs data-figma-id="${rootId}". Next: pixel-perfect check ${name}`);
	if (note) log.out(`NOTE: ${note}`);
	return 0;
};

const printNext = (name, spec, outDir, dir, frameEntry) => {
	const required = spec.nodes.filter((n) => n.required).length;
	const rel = (f) => path.relative(dir, path.join(outDir, f));
	log.out(
		[
			`Frame "${name}": ${spec.frame.width}×${spec.frame.height}px, ${spec.nodes.length} nodes, ${required} required.`,
			`  spec:      ${rel("spec.md")}  (read this; css/tw lines are exact Figma values)`,
			`  data:      ${rel("spec.json")}`,
			`  reference: ${rel("reference.png")}`,
			`Next: implement (data-figma-id on every required node while you build), run pixel-perfect check ${name} until it exits 0, then pixel-perfect finish ${name}.`,
		].join("\n"),
	);
	const note = viewportNote(spec, frameEntry);
	if (note) log.out(`NOTE: ${note}`);
};
