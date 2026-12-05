import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { collectLoosened, frameAccepted, frameArgument, frameConditions, frameDir, loadConfig, loadRoutes, requireAuthStateFile, resolveFrame } from "../config.mjs";
import { compareSpec } from "../diff/compare.mjs";
import { loadI18n } from "../diff/i18n.mjs";
import { findMappingMismatches } from "../diff/match.mjs";
import { pixelDiff } from "../diff/pixel.mjs";
import { capture, loadNodeMap } from "../measure/capture.mjs";
import { provenanceNote, provenanceTargets } from "../measure/provenance.mjs";
import { countNonDefects, formatStatusLine, renderOverlayHtml, renderReportMarkdown, renderStdout, sortViolations, stopLines } from "../report/render.mjs";
import { computeFingerprint, fsSourceFingerprint, parsePorcelainZ, sourceFingerprint } from "../fingerprint.mjs";
import { DEFAULT_ROUND_BUDGET, extendBudget, findingAges, loadHistory, progressOf, recordRound, saveHistory, signatureOf, stopVerdict } from "../history.mjs";
import { recordAuthStops, sessionFile } from "../session.mjs";
import { ConfigError, ensureDir, hashFile, hashNodes, log, readJson, writeJson } from "../util.mjs";

const intersects = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

// Without a known session start, a previous check this recent still counts as the same working session.
const SAME_SESSION_MS = 4 * 60 * 60 * 1000;

const readJsonIfValid = (file) => {
	try {
		return fs.existsSync(file) ? readJson(file) : null;
	} catch {
		return null;
	}
};

/**
 * session.json is { frames: { <name>: { startedAt } } }; the older shape is { frame, startedAt }.
 * @param {any} session
 * @param {string} name
 */
export const sessionStartedAt = (session, name) => session?.frames?.[name]?.startedAt ?? (session?.frame === name ? session.startedAt : undefined);

/**
 * Round counter: continues while the previous check of this frame is newer than the session start
 * (the last "spec" run); a new spec starts again at 1.
 * @param {{ at?: string, round?: number } | null} previous last-check.json of this frame
 * @param {string | undefined} startedAt when the session of this frame started
 * @param {number} [now]
 */
export const computeRound = (previous, startedAt, now = Date.now()) => {
	const previousAt = Date.parse(previous?.at ?? "");
	if (Number.isNaN(previousAt)) return 1;
	const started = Date.parse(startedAt ?? "");
	const continues = Number.isNaN(started) ? now - previousAt < SAME_SESSION_MS : previousAt > started;
	return continues ? (Number.isInteger(previous.round) ? previous.round : 0) + 1 : 1;
};

/**
 * Round of this check. A check of the same code as the previous one (only map.json or frames.json changed)
 * keeps the previous round number, so linking nodes does not use up rounds.
 * @param {{ at?: string, round?: number, fingerprint?: string | null } | null} previous
 * @param {string | undefined} startedAt
 * @param {string | null} fingerprint null when git is not available
 * @param {number} [now]
 * @returns {{ round: number, sameCode: boolean }}
 */
export const nextRound = (previous, startedAt, fingerprint, now = Date.now()) => {
	const round = computeRound(previous, startedAt, now);
	const sameCode = Boolean(fingerprint) && round > 1 && previous?.fingerprint === fingerprint && Number.isInteger(previous?.round);
	return sameCode ? { round: previous.round, sameCode } : { round, sameCode: false };
};

const SOURCE_EXT = "[cm]?[jt]sx?";
const MIDDLEWARE_FILE = new RegExp(`(?:^|/)(?:middleware|proxy)\\.${SOURCE_EXT}$`);
const API_ROUTE_FILE = /(?:^|\/)(?:app|pages)\/api\//;
const ENTRY_FILE = /(?:^|\/)(?:page\.[jt]sx?|route\.[jt]s)$/;
const APP_ENTRY_DIR = /(?:^|\/)app\/(?:(.*)\/)?(?:page|route)\.[a-z]+$/;

const isDynamicSegment = (segment) => /^\[.+\]$/.test(segment);
const startsWithRoute = (fileSegments, routeSegments) =>
	routeSegments.every((segment, i) => fileSegments[i] !== undefined && (fileSegments[i] === segment || isDynamicSegment(fileSegments[i])));

/** True when an app-router file serves the frame's route or a page below it (a leading [locale] is allowed). */
const isUnderRoute = (file, routePath) => {
	const dir = file.match(APP_ENTRY_DIR);
	if (!dir) return false;
	// Route groups "(x)" and parallel slots "@x" are not part of the URL.
	const fileSegments = (dir[1] ?? "").split("/").filter((s) => s && !/^\(.*\)$/.test(s) && !s.startsWith("@"));
	const routeSegments = routePath.split(/[?#]/)[0].split("/").filter(Boolean);
	if (!routeSegments.length) return fileSegments.length === 0 || (fileSegments.length === 1 && isDynamicSegment(fileSegments[0]));
	return startsWithRoute(fileSegments, routeSegments) || (isDynamicSegment(fileSegments[0] ?? "") && startsWithRoute(fileSegments.slice(1), routeSegments));
};

/**
 * Edits that look like a way around the check instead of building the page.
 * @param {{ status: string, path: string }[]} entries
 * @param {string} routePath route of the checked frame, e.g. "/pricing"
 * @returns {{ path: string, status: string, reason: string }[]}
 */
export const findSuspiciousEdits = (entries, routePath) =>
	entries.flatMap(({ status, path: file }) => {
		if (/(?:^|\/)(?:node_modules|\.next)\//.test(file)) return [];
		const found = (reason) => [{ path: file, status: status.trim(), reason }];
		if (MIDDLEWARE_FILE.test(file)) return found("middleware or proxy file");
		if (API_ROUTE_FILE.test(file)) return found("API route");
		const isNew = /[?AR]/.test(status);
		if (isNew && ENTRY_FILE.test(file) && !isUnderRoute(file, routePath)) return found(`new page or route handler outside "${routePath}"`);
		return [];
	});

/** Silent outside a git repository or without git: the check must not depend on it. */
const gitSuspiciousEdits = (dir, routePath) => {
	const git = (args) => spawnSync("git", args, { cwd: dir, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 15_000 });
	const prefix = git(["rev-parse", "--show-prefix"]);
	if (prefix.error || prefix.status !== 0) return [];
	const status = git(["status", "--porcelain", "-z", "-uall", "--", "."]);
	if (status.error || status.status !== 0) return [];
	return findSuspiciousEdits(parsePorcelainZ(status.stdout, prefix.stdout.trim()), routePath);
};

/**
 * The project's token matcher (figma/token-match.mjs). Loaded lazily: without that module the check runs
 * with raw values in the hints.
 */
const loadTokens = async ({ config, configFile, dir, colorScheme }) => {
	let loadTokenMatcher;
	try {
		({ loadTokenMatcher } = await import("../figma/token-match.mjs"));
	} catch (error) {
		if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
		return null;
	}
	return loadTokenMatcher({ config, configFile, dir, colorScheme });
};

/**
 * What the map.json entries did at capture time, as counts plus the entries that did not resolve.
 * Source attributes win over the map, so "byAttribute" counts spec nodes found without a map entry.
 * @param {any} spec
 * @param {any} measured result of capture()
 * @param {string[]} staleIds map entries whose node id is not in spec.json
 * @param {string} frameName
 */
export const buildMappingReport = (spec, measured, staleIds, frameName) => {
	const byId = new Map(spec.nodes.map((n) => [n.id, n]));
	const applied = Object.keys(measured.mapping?.applied ?? {});
	const unresolved = [
		...(measured.mapping?.unresolved ?? []),
		...staleIds.map((id) => ({ id, selector: "", reason: "is not a node of spec.json (stale map: re-run the map command)" })),
	];
	const found = Object.keys(measured.elements ?? {}).filter((id) => byId.has(id));
	const byMap = applied.filter((id) => byId.has(id)).length;
	const mapFile = `.pixel-perfect/${frameName}/map.json`;
	/** @type {import("../diff/compare.mjs").Violation[]} */
	const warnings = unresolved.map((entry) => {
		const node = byId.get(entry.id);
		return {
			nodeId: entry.id,
			name: node?.name ?? "(unknown)",
			path: node?.path ?? "",
			kind: node?.kind ?? "unknown",
			check: "mapping",
			property: "map entry",
			expected: entry.selector ? `selector "${entry.selector}" matches an element` : "an id from spec.json",
			actual: entry.reason,
			delta: null,
			severity: "warn",
			consequenceOf: null,
			hint: `map entry ${entry.id} → ${entry.selector || "(none)"} ${entry.reason}. Fix the selector in ${mapFile} or re-run "pixel-perfect map ${frameName} --write". Never edit the app just to satisfy it.`,
		};
	});
	return {
		summary: { byAttribute: Math.max(0, found.length - byMap), byMap, unresolved: unresolved.length },
		warnings,
	};
};

/** Text nodes whose element says something else than the design while another element carries the design text. */
const mappingMismatchWarnings = (spec, measured, frameName) => {
	const byId = new Map(spec.nodes.map((n) => [n.id, n]));
	return findMappingMismatches(spec.nodes, measured.elements ?? {}, measured.texts ?? []).map((m) => {
		const node = byId.get(m.nodeId);
		const quote = (text) => `'${text.length > 60 ? `${text.slice(0, 57)}...` : text}'`;
		return {
			nodeId: m.nodeId,
			name: node.name,
			path: node.path,
			kind: node.kind,
			check: "mapping",
			property: "mapped element",
			expected: `text ${quote(node.text?.characters ?? "")}`,
			actual: `text ${quote(m.elementText)}`,
			delta: null,
			severity: "warn",
			consequenceOf: null,
			hint: `mapping looks wrong: ${m.nodeId} is on ${quote(m.elementText)}, ${quote(m.betterText)} matches the design text. Check the data-figma-id in the source or the entry in .pixel-perfect/${frameName}/map.json, or re-run "pixel-perfect map ${frameName} --write".`,
		};
	});
};

/** One "Mapping:" line under "Coverage:" in the markdown report and stdout, only when a map is in use. */
const withMappingLine = (text, mapping) => {
	if (!mapping || (!mapping.byMap && !mapping.unresolved) || text.includes("\nMapping: ")) return text;
	const line = `Mapping: ${mapping.byAttribute} by data-figma-id attribute, ${mapping.byMap} by map.json, ${mapping.unresolved} unresolved map entries`;
	return text.replace(/^(Coverage: .*)$/m, `$1\n${line}`);
};

/**
 * The frame root is not on the page: say what the page shows, because an error page, a sign-in form or a wrong route
 * needs another fix than a missing attribute.
 */
const rootMissingHint = ({ root, name, url, mode, measured }) => {
	const shown = measured.shown ?? { title: "", text: "" };
	const page = [
		measured.landedUrl && measured.landedUrl !== url ? `landed on ${measured.landedUrl}` : "",
		shown.title ? `title "${shown.title}"` : "",
		shown.text ? `visible text starts with "${shown.text}"` : "the page shows no text",
		measured.consoleErrors?.[0] ? `first console error: ${measured.consoleErrors[0].slice(0, 160)}` : "",
	].filter(Boolean);
	const link =
		mode === "fix" || mode === "audit"
			? `link the root without editing the code: "pixel-perfect map ${name} --write", or set "root": "<css selector>" for "${name}" in .pixel-perfect/frames.json`
			: `put data-figma-id="${root.id}" on the outermost element that renders this frame (for an existing page: "pixel-perfect map ${name} --write")`;
	return `Nothing can be measured without the frame root. The page at ${url}: ${page.join("; ")}. If that is an error page, a sign-in form or another page, fix that first (route in .pixel-perfect/frames.json, the error itself, the session). If it is the right page, ${link}.`;
};

/** One region of the pixel diff with what is known about it. */
const describeRegion = (region) => {
	const where = `region ${region.index} ${region.box.width}×${region.box.height} at ${region.box.x},${region.box.y}`;
	if (region.overlay) return `${where}: page element ${region.overlay} floats over the frame and is not in the design`;
	if (region.unmapped?.length) return `${where}: design node ${region.unmapped.map((n) => `${n.name} (${n.id})`).join(", ")} is not linked to an element`;
	if (region.image) return `${where}: image or icon ${region.image}`;
	if (region.nodes?.length) return `${where}: near ${region.nodes.map((n) => `${n.name} (${n.id})`).join(", ")}`;
	return `${where}: no design node here, the page draws something the design does not have`;
};

/**
 * The pixel gate as a finding, so a failing check never shows "0 root causes" with nothing to act on.
 * With numeric findings it comes last (they usually explain the pixels); without them it says what to look at.
 * @param {{ root: any, pixel: any, limits: any, numericCauses: number, dir: string }} input
 * @returns {import("../diff/compare.mjs").Violation}
 */
export const pixelViolation = ({ root, pixel, limits, numericCauses, dir }) => {
	const size = pixel.sizeMismatch;
	const crops = pixel.regions[0] ? path.relative(dir, path.dirname(pixel.regions[0].file)) : "";
	const regions = pixel.regions.slice(0, 4).map(describeRegion).join("; ");
	const sizeHint = size
		? `The frame root renders ${pixel.actualSize.width}×${pixel.actualSize.height}, the design is ${pixel.width}×${pixel.height}. The "Size:" lines name the root and its parents: the first one that is narrower or has padding, margin or max-width takes the difference; a size finding on the root or on the section that grows names it too. `
		: "";
	const cause = numericCauses
		? "The findings above usually explain these pixels: fix them first and check again."
		: `No measured property explains the difference. Open the crops (Figma | page | diff) in ${crops}/: ${regions}. Usual causes: an element on the page that the design does not have (banner, toast, badge: close it with "actions" in frames.json), a design element that is missing or not linked, an image or icon that is not the exported asset, a gradient. If the crops show only anti-aliasing on edges, do not edit code for it: hand it off, the user decides about the pixel limit.`;
	return {
		nodeId: root.id,
		name: "Pixel gate",
		path: root.path ?? "",
		kind: "root",
		check: "pixel",
		property: size ? "screenshot size" : "pixels",
		expected: size ? `${pixel.width}×${pixel.height}` : `at most ${limits.maxMismatchPercent}% different, SSIM at least ${limits.minSsim}`,
		actual: size ? `${pixel.actualSize.width}×${pixel.actualSize.height}` : `${pixel.mismatchPercent}% different, SSIM ${pixel.ssim}`,
		delta: null,
		severity: "fail",
		consequenceOf: null,
		hint: `${sizeHint}${cause}`,
	};
};

/** Floating page elements over the frame that the design does not have: warnings, they explain pixel regions. */
const overlayWarnings = (root, overlays, frameName) =>
	overlays.map((o) => ({
		nodeId: root.id,
		name: "Page overlay",
		path: "",
		kind: "root",
		check: "render",
		property: `overlay ${o.element}`,
		expected: "not in the design",
		actual: `${o.position} element ${o.box.width}×${o.box.height} at ${o.box.x},${o.box.y}`,
		delta: null,
		severity: /** @type {const} */ ("warn"),
		consequenceOf: null,
		hint: `${o.element} floats over the frame and is in the screenshot. If it does not belong to this frame, close it before measuring ("actions" of "${frameName}" in .pixel-perfect/frames.json, e.g. a click on its close button); never hide it in the app code. A mask is the user's decision.`,
	}));

/**
 * A frame whose last check ended with a stop verdict is not measured again: the agent was told to hand off, and a
 * new measurement would only restart the loop. The user grants more rounds with --more-rounds.
 * A "same code" stop ends by itself once the source really changed.
 * @returns {string | null} the message to print, null when the check may run
 */
const stoppedBefore = ({ outDir, dir, config, name, flags }) => {
	if (flags["more-rounds"] || flags[RECHECK]) return null;
	const last = readJsonIfValid(path.join(outDir, "last-check.json"));
	if (!last?.stop || last.status !== "FAIL") return null;
	const startedAt = Date.parse(sessionStartedAt(readJsonIfValid(sessionFile(dir, config)), name) ?? "");
	// A stop from before the current "spec" session belongs to older work.
	if (!Number.isNaN(startedAt) && Date.parse(last.at ?? "") < startedAt) return null;
	if (last.stop.reason === "same-code" && sourceFingerprint(dir, config.outDir) !== last.fingerprint) return null;
	const report = path.relative(dir, path.join(outDir, "report.md"));
	return [
		`STOP · "${name}" was stopped in round ${last.round} and is not measured again.`,
		...stopLines({ stop: last.stop, status: "FAIL", frame: name }),
		`The report of that round: ${report}. More rounds are the user's decision: when they ask for it, run check once with --more-rounds.`,
	].join("\n");
};

const checkFrame = async (positionals, flags) => {
	const startedMs = Date.now();
	const { config, file: configFile, dir } = loadConfig();
	const arg = frameArgument(config, positionals[0], "check <frame>");
	const { name, frame } = resolveFrame(config, arg);
	const outDir = frameDir(dir, config, name);
	const specFile = path.join(outDir, "spec.json");
	if (!fs.existsSync(specFile)) throw new ConfigError(`No spec for "${name}". Run: pixel-perfect spec ${name}`);
	const spec = readJson(specFile);
	// A missing hash counts as tampered: deleting it must not switch the check off.
	if (!spec.frame?.nodesHash || spec.frame.nodesHash !== hashNodes(spec.nodes)) {
		throw new ConfigError(
			`.pixel-perfect/${name}/spec.json was edited after it was downloaded (or has no nodesHash), so it no longer describes the Figma design. ` +
				`Do not edit files in .pixel-perfect/ by hand. Re-run "pixel-perfect spec ${name} --force", or ask the user if Figma is unreachable.`,
		);
	}
	const referenceFile = path.join(outDir, "reference.png");
	if (fs.existsSync(referenceFile)) {
		if (spec.frame.referenceHash !== hashFile(referenceFile)) {
			throw new ConfigError(
				`.pixel-perfect/${name}/reference.png is not the file that "pixel-perfect spec" saved (its hash differs or was never recorded), so it may not be the Figma design. ` +
					`Do not edit or replace files in .pixel-perfect/ by hand. Re-run "pixel-perfect spec ${name} --force", or ask the user for an exported PNG and pass it with --reference <file.png>.`,
			);
		}
		if (spec.frame.referenceSource === "figma" && spec.frame.referenceScale && spec.frame.referenceScale !== config.pixel.deviceScaleFactor) {
			throw new ConfigError(
				`reference.png was exported at ${spec.frame.referenceScale}x but pixel.deviceScaleFactor is ${config.pixel.deviceScaleFactor}. Re-run: pixel-perfect spec ${name} --force`,
			);
		}
	}
	const root = spec.nodes[0];
	const url = typeof flags.url === "string" ? flags.url : new URL(frame.route ?? "/", config.baseUrl).toString();
	const stopped = stoppedBefore({ outDir, dir, config, name, flags });
	if (stopped) {
		log.out(stopped);
		return 3;
	}
	const screenshotFile = path.join(ensureDir(outDir), "actual.png");
	// Frame conditions are validated before the browser starts so a typo costs seconds, not a run.
	const conditions = frameConditions(frame);
	const storageState = frame.auth ? requireAuthStateFile(dir, config, frame.auth) : undefined;
	const routes = frame.routes ? loadRoutes(dir, frame.routes) : [];
	// map.json lives next to spec.json: selectors for nodes that have no data-figma-id in the source.
	const fullMap = loadNodeMap(path.join(outDir, "map.json"));
	const knownIds = new Set(spec.nodes.map((n) => n.id));
	const staleIds = Object.keys(fullMap).filter((id) => !knownIds.has(id));
	const nodeMap = Object.fromEntries(Object.entries(fullMap).filter(([id]) => knownIds.has(id)));
	const suspiciousEdits = gitSuspiciousEdits(dir, frame.route ?? "/");
	const ctx = { outDir, dir, config, flags, spec, startedMs };
	const viewport = frame.viewport ?? { width: Math.round(spec.frame.width), height: Math.round(spec.frame.height) };
	const mode = readJsonIfValid(sessionFile(dir, config))?.frames?.[name]?.mode ?? "implement";
	const tokens = await loadTokens({ config, configFile, dir, colorScheme: frame.colorScheme ?? "light" });
	const i18n = loadI18n({ dir, globs: config.i18n?.files ?? [] });
	const compareOptions = { mode, frame: name, tokens, accepted: frameAccepted(frame), i18n };
	const nodesById = new Map(spec.nodes.map((n) => [n.id, n]));

	const measured = await capture({
		url,
		rootId: root.id,
		textIds: spec.nodes.filter((n) => n.kind === "text").map((n) => n.id),
		viewport,
		deviceScaleFactor: config.pixel.deviceScaleFactor,
		masks: frame.masks ?? [],
		waitFor: frame.waitFor,
		rootSelector: typeof flags["root-selector"] === "string" ? flags["root-selector"] : frame.root,
		screenshotFile,
		ignoreHTTPSErrors: config.ignoreHTTPSErrors,
		storageState,
		authState: frame.auth,
		actions: frame.actions,
		pseudo: frame.pseudo,
		colorScheme: frame.colorScheme,
		time: frame.time,
		locale: frame.locale,
		timezone: frame.timezone,
		expectStatus: frame.expectStatus,
		routes,
		nodeMap,
		// Compared once while the page is open, to ask the browser which CSS rules set the failing properties.
		inspect: (m) => (m.rootFound ? provenanceTargets(compareSpec(spec, m, config.tolerances, compareOptions).violations, nodesById) : []),
	});
	writeJson(path.join(outDir, "actual.json"), measured);
	const { summary: mapping, warnings: mappingWarnings } = buildMappingReport(spec, measured, staleIds, name);

	if (!measured.rootFound) {
		const report = {
			status: "FAIL",
			frame: name,
			mode,
			url,
			viewport,
			checkedAt: new Date().toISOString(),
			figma: spec.frame.url,
			figmaVersion: spec.frame.fileVersion,
			masks: frame.masks ?? [],
			conditions,
			suspiciousEdits,
			mapping,
			loosened: collectLoosened({ config, frame, spec, flags, url, maskedShare: 0, pixelRan: false, suspiciousCount: suspiciousEdits.length }),
			summary: { coverage: { required: spec.nodes.filter((n) => n.required).length, covered: 0, percent: 0 }, fail: 1, warn: mappingWarnings.length, info: 0, rootCauses: 1, consequences: 0 },
			violations: [
				{
					nodeId: root.id,
					name: root.name,
					path: root.path,
					kind: "root",
					check: "coverage",
					property: "data-figma-id",
					expected: `root element with data-figma-id="${root.id}"`,
					actual: "not found on the page",
					delta: null,
					severity: "fail",
					consequenceOf: null,
					hint: rootMissingHint({ root, name, url, mode, measured }),
				},
				...mappingWarnings,
			],
			pixel: null,
			consoleErrors: measured.consoleErrors,
			thresholds: config.pixel,
			files: { json: path.join(outDir, "report.json"), md: path.join(outDir, "report.md"), reference: path.join(outDir, "reference.png"), screenshot: null, overlay: path.join(outDir, "overlay.html") },
		};
		return finish(report, ctx);
	}

	const { violations, coverage } = compareSpec(spec, measured, config.tolerances, compareOptions);
	for (const v of violations) {
		if (v.severity !== "fail" || v.consequenceOf) continue;
		const note = provenanceNote(v, nodesById.get(v.nodeId), measured.provenance?.[v.nodeId]);
		if (note) v.hint = `${v.hint.trimEnd().replace(/([^.!?])$/, "$1.")}${note}`;
	}
	violations.push(...mappingWarnings, ...mappingMismatchWarnings(spec, measured, name));

	let pixel = null;
	if (config.pixel.enabled && !flags["no-pixel"] && fs.existsSync(referenceFile)) {
		const ignoreRects = [...(measured.maskBoxes ?? [])];
		const textNodes = spec.nodes.filter((n) => n.kind === "text");
		if (config.pixel.maskText) {
			for (const n of textNodes) {
				ignoreRects.push(n.box);
				// The rendered text too: a text a pixel wider than in Figma, or real data, is judged by the numeric checks.
				const el = measured.elements[n.id];
				if (el?.rendered) ignoreRects.push(el.textBox ?? el.box);
			}
		}
		if (config.pixel.maskImages) for (const n of spec.nodes.filter((x) => x.kind === "image")) ignoreRects.push(n.box);
		pixel = pixelDiff({
			referenceFile,
			actualFile: screenshotFile,
			outDir,
			scale: config.pixel.deviceScaleFactor,
			ignoreRects,
			threshold: config.pixel.threshold,
			background: measured.pageBackground,
		});
		// Name the smallest spec nodes under each diff region so the agent knows where to look.
		for (const region of pixel.regions) {
			const under = spec.nodes.filter((n) => n.kind !== "root" && n.kind !== "layout" && intersects(n.box, region.box)).sort((a, b) => a.box.width * a.box.height - b.box.width * b.box.height);
			region.nodes = under.slice(0, 3).map((n) => ({ id: n.id, name: n.name }));
			// What can explain a region that no numeric finding covers.
			region.overlay = (measured.overlays ?? []).find((o) => intersects(o.box, region.box))?.element ?? null;
			region.unmapped = under.filter((n) => !measured.elements[n.id]).slice(0, 2).map((n) => ({ id: n.id, name: n.name }));
			region.image = under.find((n) => n.kind === "image" || n.kind === "asset")?.id ?? null;
		}
	}
	const pixelFail =
		pixel !== null &&
		(pixel.sizeMismatch || pixel.mismatchPercent > config.pixel.maxMismatchPercent || pixel.ssim < config.pixel.minSsim);
	if (pixelFail) violations.push(pixelViolation({ root, pixel, limits: config.pixel, numericCauses: violations.filter((v) => v.severity === "fail" && !v.consequenceOf).length, dir }));
	violations.push(...overlayWarnings(root, measured.overlays ?? [], name));

	const sorted = sortViolations(violations);
	const fail = sorted.filter((v) => v.severity === "fail");
	const unmapped = fail.filter((v) => v.check === "coverage").length;
	const passed = fail.length === 0 && !pixelFail && coverage.covered === coverage.required;
	// Masks from the frame entry (.pixel-perfect/frames.json) hide parts of the page from the pixel gate; beyond a sliver they hide real defects.
	const frameArea = spec.frame.width * spec.frame.height;
	const maskedByConfig = (measured.maskBoxes ?? []).reduce((sum, b) => sum + Math.max(0, b.width) * Math.max(0, b.height), 0);
	const maskedShare = frameArea ? (maskedByConfig / frameArea) * 100 : 0;
	const loosened = collectLoosened({ config, frame, spec, flags, url, maskedShare, pixelRan: pixel !== null, suspiciousCount: suspiciousEdits.length });
	// A pass under loosened limits is not done for an agent: exit 4 hands the decision to a person.
	const status = !passed ? "FAIL" : loosened.length ? "PASS_LOOSENED" : "PASS";
	const report = {
		status,
		frame: name,
		mode,
		url,
		viewport,
		checkedAt: new Date().toISOString(),
		figma: spec.frame.url,
		figmaVersion: spec.frame.fileVersion,
		masks: frame.masks ?? [],
		// auth, actions, pseudo, colorScheme and time are legitimate conditions: shown, never loosened.
		conditions,
		suspiciousEdits,
		mapping,
		summary: {
			coverage,
			fail: fail.length,
			// Unmapped required nodes are one cause (the mapping), not one per node: they must not bury real differences.
			rootCauses: fail.filter((v) => !v.consequenceOf && v.check !== "coverage").length + (unmapped ? 1 : 0),
			unmapped,
			consequences: fail.filter((v) => v.consequenceOf).length,
			warn: sorted.filter((v) => v.severity === "warn").length,
			info: sorted.filter((v) => v.severity === "info").length,
			pixelFail,
			// Not code defects: drift, design inconsistencies, accepted deviations, Figma values without a token.
			...countNonDefects(sorted),
		},
		i18n: i18n ? { files: i18n.files.length, entries: i18n.entries, notes: i18n.notes } : null,
		thresholds: { ...config.pixel, tolerances: config.tolerances },
		// Makes a PASS bought by editing the config or frames.json visible to reviewers.
		loosened,
		violations: sorted,
		pixel,
		// Printed on a size mismatch: the frame root and its parents, so the cause is read, not guessed.
		rootLayout: measured.rootLayout,
		consoleErrors: measured.consoleErrors,
		files: {
			json: path.join(outDir, "report.json"),
			md: path.join(outDir, "report.md"),
			reference: referenceFile,
			screenshot: screenshotFile,
			overlay: path.join(outDir, "overlay.html"),
		},
	};
	return finish(report, ctx);
};

// Kept as exports of this module for callers and tests that import them from here.
export { computeFingerprint, fsSourceFingerprint, parsePorcelainZ, sourceFingerprint };

/** Set by "finish" on the flags of its own re-check; a command-line flag cannot carry it. */
export const RECHECK = Symbol("finish re-check");

/** Key of a finding in the round history (same shape as history.mjs signatureOf). */
const findingKey = (v) => (v.check === "coverage" ? "coverage|unmapped" : `${v.nodeId}|${v.check}|${v.property}`);

const finish = (report, { outDir, dir, config, flags, spec, startedMs }) => {
	const frameLastFile = path.join(outDir, "last-check.json");
	const previous = readJsonIfValid(frameLastFile);
	const session = readJsonIfValid(sessionFile(dir, config));
	const startedAt = sessionStartedAt(session, report.frame);
	const fingerprint = sourceFingerprint(dir, config.outDir);
	// "finish" re-checks the page after it removed the ids: that is the same work, not another round of fixes.
	const recheck = Boolean(flags[RECHECK]);
	const { round, sameCode } = recheck
		? { round: Number.isInteger(previous?.round) ? previous.round : 1, sameCode: true }
		: nextRound(previous, startedAt, fingerprint);
	let history = loadHistory(outDir, startedAt);
	// More rounds are the user's decision. One grant extends one stop: without a stop verdict on the last round the
	// flag does nothing, so passing it on every call does not make the budget endless.
	if (flags["more-rounds"] && !recheck && stopVerdict(history)) history = extendBudget(history);
	if (!recheck) {
		history = recordRound(history, { round, sameCode, fingerprint, status: report.status, rootCauses: report.summary.rootCauses, findings: signatureOf(report) });
		saveHistory(outDir, history);
	}
	const stop = recheck ? null : stopVerdict(history);
	const ages = recheck ? {} : findingAges(history);
	for (const v of report.violations) {
		if (v.severity !== "fail" || v.consequenceOf) continue;
		const age = ages[findingKey(v)];
		if (age > 1) v.rounds = age;
	}
	report.round = round;
	report.sameCode = sameCode;
	report.budget = history.budget;
	report.budgetExtended = history.budget > DEFAULT_ROUND_BUDGET;
	report.stop = stop;
	report.progress = recheck ? null : progressOf(history);
	report.statusLine = formatStatusLine({
		status: report.status,
		round,
		maxRounds: history.budget,
		rootCauses: report.summary.rootCauses,
		unmapped: report.summary.unmapped,
		previousRootCauses: round > 1 || sameCode ? previous?.rootCauses : null,
		seconds: Math.round((Date.now() - startedMs) / 1000),
		sameCode,
		extras: report.summary,
		stop,
	});
	writeJson(report.files.json, report);
	fs.writeFileSync(report.files.md, withMappingLine(renderReportMarkdown(report, dir, config.maxReportItems), report.mapping));
	fs.writeFileSync(report.files.overlay, renderOverlayHtml(report));
	const last = {
		frame: report.frame,
		status: report.status,
		at: new Date().toISOString(),
		rootCauses: report.summary.rootCauses,
		fail: report.summary.fail,
		round,
		budget: history.budget,
		stop,
		fingerprint,
		fileVersion: spec.frame.fileVersion ?? null,
		nodesHash: spec.frame.nodesHash ?? null,
		url: report.url,
		loosened: report.loosened ?? [],
		conditions: report.conditions ?? {},
	};
	writeJson(frameLastFile, last);
	// The hook reads the old global file; the same object keeps it working.
	writeJson(path.join(dir, config.outDir, "last-check.json"), last);
	if (flags.json) log.out(JSON.stringify({ status: report.status, statusLine: report.statusLine, round, budget: history.budget, stop, progress: report.progress, summary: report.summary }, null, 2));
	else log.out(withMappingLine(renderStdout(report, dir, 10), report.mapping).trimEnd());
	if (report.status === "PASS") return 0;
	if (report.status === "PASS_LOOSENED") return 4;
	return stop ? 3 : 1;
};

/** Exit code: 0 PASS, 1 FAIL (fix and re-run), 2 configuration error, 3 FAIL and stop (hand off), 4 PASS_LOOSENED. */
export const runCheck = recordAuthStops(checkFrame);
