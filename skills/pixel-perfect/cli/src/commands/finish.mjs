import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { frameArgument, frameDir, loadConfig, resolveFrame } from "../config.mjs";
import { framePageOptions, loadNodeMap, openFramePage } from "../measure/capture.mjs";
import { collectCandidatesInPage } from "../measure/collect.mjs";
import { sessionFile, updateSessionFrame } from "../session.mjs";
import { ConfigError, cliCommand, log, readJson, writeJson } from "../util.mjs";

const REMOVAL_WAIT_MS = 20_000;
const POLL_MS = 1_000;
// Without a known session start, a check this recent still counts as the final check of the session.
const SAME_SESSION_MS = 4 * 60 * 60 * 1000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LISTED = 15;

const SOURCE_FILE = /\.(tsx|jsx|ts|js|mjs|cjs|vue|svelte|html)$/;
const SKIPPED_PATH = /(?:^|[\\/])(?:node_modules|\.next|dist|build|\.pixel-perfect|\.git|\.turbo|\.cache|\.vercel|coverage)(?:[\\/]|$)/;

/**
 * One literal attribute: data-figma-id="<id>", '<id>', {"<id>"}, {'<id>'} (or a template literal without ${}).
 * Dynamic values such as data-figma-id={id} do not match: they are reported, not edited.
 */
const ATTRIBUTE_BODY = "data-figma-id\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|\\{\\s*(?:\"([^\"]*)\"|'([^']*)'|`([^`$]*)`)\\s*\\})";
// The whitespace in front goes with the attribute, so multiline JSX keeps one attribute per line.
const ATTRIBUTE_WITH_SPACE = new RegExp(`\\s+${ATTRIBUTE_BODY}`, "g");
const ATTRIBUTE_ANYWHERE = new RegExp(ATTRIBUTE_BODY, "g");
const FIGMA_ID_WORD = /figma-?id/i;

const readJsonIfValid = (file) => {
	try {
		return fs.existsSync(file) ? readJson(file) : null;
	} catch {
		return null;
	}
};

/**
 * Removes the literal data-figma-id attributes whose id is in `ids`; other attributes stay untouched.
 * @param {string} text file content
 * @param {Set<string>} ids node ids of the finished frame (instance ids like "I123:45;67:89" included)
 * @returns {{ text: string, removed: string[] }} removed lists one id per removed attribute
 */
export const stripFrameIds = (text, ids) => {
	const removed = [];
	const stripped = text.replace(ATTRIBUTE_WITH_SPACE, (match, ...groups) => {
		const id = groups.slice(0, 5).find((value) => value !== undefined);
		if (!ids.has(id)) return match;
		removed.push(id);
		return "";
	});
	return { text: stripped, removed };
};

/**
 * Lines that still mention a figma id in a way stripFrameIds does not remove (dynamic values, props like figmaId,
 * dataFigmaId); literal attributes are only counted: they belong to other frames or to nodes that were not on the page.
 * @param {string} text
 * @returns {{ lines: { line: number, text: string }[], literal: number }}
 */
export const findLeftovers = (text) => {
	const lines = [];
	let literal = 0;
	text.split(/\r?\n/).forEach((content, index) => {
		const rest = content.replace(ATTRIBUTE_ANYWHERE, () => {
			literal++;
			return "";
		});
		if (FIGMA_ID_WORD.test(rest)) lines.push({ line: index + 1, text: content.trim().slice(0, 120) });
	});
	return { lines, literal };
};

/** Same loosened limits before and after: finishing must not change what weakens the check. */
export const sameLoosened = (before = [], after = []) => before.length === after.length && [...before].sort().every((entry, i) => entry === [...after].sort()[i]);

const git = (args, cwd) => spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 15_000 });
const splitZ = (output) => output.split("\0").filter(Boolean);

/** Files below `dir` that git lists as changed or untracked, or null outside a git repository. */
const gitChangedFiles = (dir) => {
	const inside = git(["rev-parse", "--is-inside-work-tree"], dir);
	if (inside.error || inside.status !== 0) return null;
	const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"], dir);
	if (untracked.error || untracked.status !== 0) return null;
	const changed = git(["diff", "--name-only", "--relative", "-z", "HEAD", "--", "."], dir);
	// A repository without commits has no HEAD: everything it knows counts as changed.
	const tracked = changed.status === 0 ? changed : git(["ls-files", "--cached", "-z"], dir);
	if (tracked.error || tracked.status !== 0) return null;
	return [...new Set([...splitZ(tracked.stdout), ...splitZ(untracked.stdout)])];
};

/** Every source file below `dir`, relative to it. */
const allSourceFiles = (dir, base = dir) => {
	const files = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		const rel = path.relative(base, full);
		if (SKIPPED_PATH.test(rel)) continue;
		if (entry.isDirectory()) files.push(...allSourceFiles(full, base));
		else if (SOURCE_FILE.test(entry.name)) files.push(rel);
	}
	return files;
};

const isCandidate = (dir, rel) => {
	if (!SOURCE_FILE.test(rel) || SKIPPED_PATH.test(rel)) return false;
	try {
		const stat = fs.statSync(path.join(dir, rel));
		return stat.isFile() && stat.size <= MAX_FILE_BYTES;
	} catch {
		return false;
	}
};

/**
 * Strips the ids from the files and returns what happened. The files are not touched when nothing matches.
 * @param {string} dir config folder
 * @param {string[]} files paths relative to dir
 * @param {Set<string>} ids
 */
const stripFiles = (dir, files, ids) => {
	const edited = [];
	const removedIds = new Set();
	for (const rel of files.filter((file) => isCandidate(dir, file))) {
		const full = path.join(dir, rel);
		const result = stripFrameIds(fs.readFileSync(full, "utf8"), ids);
		if (!result.removed.length) continue;
		fs.writeFileSync(full, result.text);
		edited.push({ file: rel, count: result.removed.length });
		for (const id of result.removed) removedIds.add(id);
	}
	return { edited, removedIds };
};

/**
 * Candidate files: git changed + untracked files in a repository, else all source files. When some ids are not found
 * there (an earlier commit already holds them), the rest of the project is searched for those ids only.
 */
export const stripSource = (dir, ids) => {
	const changed = gitChangedFiles(dir);
	const first = stripFiles(dir, changed ?? allSourceFiles(dir), ids);
	const unfound = new Set([...ids].filter((id) => !first.removedIds.has(id)));
	if (changed === null || !unfound.size) return { ...first, scanned: changed ?? allSourceFiles(dir) };
	const everything = allSourceFiles(dir);
	const second = stripFiles(dir, everything, unfound);
	return {
		edited: [...first.edited, ...second.edited],
		removedIds: new Set([...first.removedIds, ...second.removedIds]),
		scanned: everything,
	};
};

const reportLeftovers = (dir, files) => {
	const shown = [];
	let literal = 0;
	let total = 0;
	for (const rel of files.filter((file) => isCandidate(dir, file))) {
		const found = findLeftovers(fs.readFileSync(path.join(dir, rel), "utf8"));
		literal += found.literal;
		total += found.lines.length;
		for (const entry of found.lines) if (shown.length < MAX_LISTED) shown.push(`  ${rel}:${entry.line}: ${entry.text}`);
	}
	if (total) {
		log.out(`Still in the code (not edited; remove prop plumbing such as figmaId / data-figma-id={…} by hand, then run check):`);
		for (const line of shown) log.out(line);
		if (total > shown.length) log.out(`  …and ${total - shown.length} more lines`);
	}
	if (literal) log.out(`${literal} literal data-figma-id attributes of other frames (or nodes not on the page) stay in the code.`);
};

const idsStillOnPage = (page, ids) =>
	page.evaluate((list) => list.filter((id) => document.querySelector(`[data-figma-id="${id.replace(/["\\]/g, "\\$&")}"]`)), ids);

/**
 * Waits until the page no longer has the attributes. The dev server may patch the live page (hot reload); when it
 * does not, a reload picks up the new code. A frame with actions is not reloaded: the opened state would be lost
 * and the missing elements would look like removed attributes.
 * @returns {Promise<string[]>} ids that are still on the page after the wait
 */
const waitForRemoval = async (page, ids, reloadable) => {
	const deadline = Date.now() + REMOVAL_WAIT_MS;
	let left = ids;
	let round = 0;
	while (true) {
		try {
			left = await idsStillOnPage(page, ids);
			if (left.length && reloadable && round > 0) {
				await page.reload({ waitUntil: "load", timeout: Math.max(1_000, Math.min(10_000, deadline - Date.now())) });
				await page.waitForLoadState("networkidle", { timeout: 2_000 }).catch(() => {});
				left = await idsStillOnPage(page, ids);
			}
		} catch {
			// The page is reloading or compiling: ask again.
		}
		if (!left.length || Date.now() >= deadline) return left;
		round++;
		await page.waitForTimeout(POLL_MS);
	}
};

/** Marks the frame finished; a normal finish also clears an earlier unverified one. */
const markFinished = (dir, config, name, unverified = false) => updateSessionFrame(dir, config, name, { finishedAt: new Date().toISOString(), unverified });

/** Why finish may not start, or null when the last check allows it. */
export const gateProblem = ({ last, spec, startedAt }) => {
	if (!last) return "this frame has not been checked yet";
	if (last.status !== "PASS" && last.status !== "PASS_LOOSENED") return `the last check was ${last.status}`;
	const checkedMs = Date.parse(last.at ?? "");
	if (Number.isNaN(checkedMs)) return "the last check has no timestamp";
	const startedMs = Date.parse(startedAt ?? "");
	if (Number.isNaN(startedMs) ? Date.now() - checkedMs > SAME_SESSION_MS : checkedMs <= startedMs) return "the last check is older than the spec of this session";
	if (last.nodesHash && spec.frame?.nodesHash && last.nodesHash !== spec.frame.nodesHash) return "the last check was made against another version of the design";
	return null;
};

/**
 * Why "finish --unverified" may not run, or null. It is only for a frame whose page could not be opened without a
 * session: once a check opens the page, the normal finish applies, so a failing check cannot be skipped this way.
 */
export const unverifiedProblem = ({ entry, last }) => {
	const blockedMs = Date.parse(entry?.blocked?.at ?? "");
	if (entry?.blocked?.reason !== "auth" || Number.isNaN(blockedMs)) return "no check of this frame stopped at a missing or expired sign-in in this session";
	const checkedMs = Date.parse(last?.at ?? "");
	if (!Number.isNaN(checkedMs) && checkedMs > blockedMs) return `a later check opened the page (${last.status}): fix the report and use the normal finish`;
	return null;
};

/**
 * The user chose to go on without a session: no page to measure, so no map.json selectors and no re-check.
 * All data-figma-id attributes of the frame's nodes are removed and the frame is marked finished and unverified.
 */
const finishUnverified = ({ dir, config, name, spec, entry, last, keepIds }) => {
	const problem = unverifiedProblem({ entry, last });
	if (problem) {
		log.out(`finish ${name} --unverified: not started, ${problem}.`);
		return 1;
	}
	if (keepIds) {
		log.out("--keep-ids: attributes stay in the code.");
	} else {
		const stripped = stripSource(dir, new Set(spec.nodes.map((n) => n.id)));
		for (const { file, count } of stripped.edited) log.out(`  removed ${count} from ${file}`);
		const total = stripped.edited.reduce((sum, { count }) => sum + count, 0);
		log.out(`Removed ${total} data-figma-id attributes of "${name}" (${stripped.removedIds.size} ids) from ${stripped.edited.length} files.`);
		reportLeftovers(dir, stripped.scanned);
	}
	markFinished(dir, config, name, true);
	log.out(
		`finish ${name}: UNVERIFIED. Built from the Figma spec only and never compared with the page (no signed-in session, the user's choice). ` +
			`Tell the user it is not checked; do not call it pixel-perfect. To verify later, once a session exists: "${cliCommand()} map ${name} --write", then "${cliCommand()} check ${name}".`,
	);
	return 0;
};

const brokenNodes = (reportFile) => {
	const report = readJsonIfValid(reportFile);
	const violations = (report?.violations ?? []).filter((v) => v.severity === "fail" || v.check === "mapping");
	// Failures first, then the map entries that did not resolve.
	return violations
		.sort((a, b) => Number(b.severity === "fail") - Number(a.severity === "fail"))
		.slice(0, MAX_LISTED)
		.map((v) => `  ${v.nodeId} ${v.name}: ${v.check} ${v.property} (${v.severity === "fail" ? "FAIL" : "warning"}) ${String(v.actual ?? "").slice(0, 100)}`);
};

/**
 * `pixel-perfect finish <frame> [--keep-ids] [--unverified]`: the last step after the final check. Saves a selector per node in map.json,
 * removes this frame's data-figma-id attributes from the code, re-checks and marks the frame finished.
 * With --unverified (only after a check stopped at a missing sign-in and the user chose no check): removes the ids, marks the frame unverified.
 * Exit 0 when the check still passes without the attributes, 1 otherwise, 2 for configuration problems.
 */
export const runFinish = async (positionals, flags) => {
	const { config, dir } = loadConfig();
	const arg = frameArgument(config, positionals[0], "finish <frame> [--keep-ids] [--unverified]");
	const { name, frame } = resolveFrame(config, arg);
	const outDir = frameDir(dir, config, name);
	const specFile = path.join(outDir, "spec.json");
	if (!fs.existsSync(specFile)) throw new ConfigError(`No spec for "${name}". Run: pixel-perfect spec ${name}`);
	const spec = readJson(specFile);
	const session = readJsonIfValid(sessionFile(dir, config));
	const entry = session?.frames?.[name];
	if (entry?.mode === "audit") throw new ConfigError(`"${name}" is an audit session: it never edits code, so there is nothing to finish.`);
	const lastFile = path.join(outDir, "last-check.json");
	const last = readJsonIfValid(lastFile);
	const keepIds = Boolean(flags["keep-ids"]);
	if (flags.unverified) return finishUnverified({ dir, config, name, spec, entry, last, keepIds });

	// check.mjs pulls in the image diff libraries; they are loaded only once a finish really runs.
	const { RECHECK, runCheck, sessionStartedAt } = await import("./check.mjs");
	const problem = gateProblem({ last, spec, startedAt: sessionStartedAt(session, name) });
	if (problem) {
		log.out(`finish ${name}: not started, ${problem}: run check first; finish only after the final check.`);
		return 1;
	}

	const url = typeof flags.url === "string" ? flags.url : new URL(frame.route ?? "/", config.baseUrl).toString();
	const mapFile = path.join(outDir, "map.json");
	const existingMap = loadNodeMap(mapFile);
	const knownIds = new Set(spec.nodes.map((n) => n.id));
	const relMap = path.relative(dir, mapFile);

	// Opened without map.json: only the ids that the source itself carries are on the page, and those get a selector.
	const opened = await openFramePage(framePageOptions({ config, dir, frame, spec, flags, url, nodeMap: {} }));
	let removedIds = new Set();
	let keptIds = [];
	try {
		opened.assertSamePage();
		const found = await opened.page.evaluate(collectCandidatesInPage, { rootId: spec.nodes[0].id, selectorIds: [...knownIds] });
		if (!found.rootFound) throw new ConfigError(`Could not find the frame root on ${url}. Run check first and fix what it reports; finish needs the same page state.`);
		const selectorIds = Object.keys(found.selectors);
		// Source attributes win over the map at check time, so a fresh selector replaces an older entry of the same id.
		writeJson(mapFile, { version: 1, nodes: { ...existingMap, ...found.selectors } });
		log.out(`finish ${name}: saved ${selectorIds.length} selectors from data-figma-id attributes to ${relMap} (${Object.keys(existingMap).length} entries were already there).`);
		keptIds = found.unresolved;
		if (keptIds.length) log.out(`${keptIds.length} ids have no unique selector and stay in the code: ${keptIds.slice(0, MAX_LISTED).join(", ")}${keptIds.length > MAX_LISTED ? ", …" : ""}`);

		if (keepIds) {
			log.out("--keep-ids: attributes stay in the code.");
		} else if (selectorIds.length) {
			const stripped = stripSource(dir, new Set(selectorIds));
			removedIds = stripped.removedIds;
			for (const { file, count } of stripped.edited) log.out(`  removed ${count} from ${file}`);
			const total = stripped.edited.reduce((sum, { count }) => sum + count, 0);
			log.out(`Removed ${total} data-figma-id attributes of "${name}" (${removedIds.size} ids) from ${stripped.edited.length} files.`);
			reportLeftovers(dir, stripped.scanned);
			if (removedIds.size) {
				const left = await waitForRemoval(opened.page, [...removedIds], !frame.actions?.length);
				if (left.length) {
					log.out(
						`finish ${name}: ${left.length} attributes are still on the page ${REMOVAL_WAIT_MS / 1000} s after the edit (${left.slice(0, 5).join(", ")}${left.length > 5 ? ", …" : ""}). ` +
							"The dev server did not apply the edit (hot reload off, production build?) or a component adds data-figma-id itself (see the lines above). " +
							`The mapping is saved in ${relMap}. Restart or rebuild the dev server, fix the component, then run finish again.`,
					);
					return 1;
				}
			}
		}
	} finally {
		await opened.browser.close();
	}

	// The same code path as "check", on the page without the attributes.
	const checkFlags = { ...flags, [RECHECK]: true };
	delete checkFlags["keep-ids"];
	const code = await runCheck([name], checkFlags);
	const after = readJsonIfValid(lastFile);
	const holds = code === 0 || (code === 4 && sameLoosened(last.loosened, after?.loosened));
	if (!holds) {
		log.out(`finish ${name}: the check does not hold without the attributes (${after?.status ?? "no result"}${code === 4 ? ", the loosened limits changed" : ""}).`);
		const broken = brokenNodes(path.join(outDir, "report.json"));
		if (broken.length) log.out(["Broken nodes:", ...broken].join("\n"));
		log.out(
			`Fix the selectors in ${relMap} (one CSS selector per node id), or re-run "${cliCommand()} map ${name} --write". ` +
				`Run check until it exits 0, then run finish again. Do not put the attributes back.`,
		);
		return 1;
	}
	markFinished(dir, config, name);
	log.out(keepIds ? `finish ${name}: mapping saved in ${relMap}, attributes kept (--keep-ids).` : `finish ${name}: attributes removed; future checks use map.json (${relMap}).`);
	return 0;
};
