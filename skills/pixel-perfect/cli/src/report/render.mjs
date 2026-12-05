import fs from "node:fs";
import path from "node:path";
import { unmappedHint } from "../diff/compare.mjs";

/** @typedef {import("../diff/compare.mjs").Violation} Violation */

const CHECK_ORDER = ["coverage", "render", "typography", "geometry", "layout", "stroke", "radius", "paint", "shadow", "pixel", "drift", "design", "content", "mapping"];

/** Figma values without an exact project token, one entry per property and value. */
const missingTokenGroups = (violations) => {
	const groups = new Map();
	for (const v of violations) {
		if (!v.token || v.token.kind === "exact" || v.token.drift || v.accepted || v.check === "drift") continue;
		const key = `${v.token.property} ${v.token.figma}`;
		if (!groups.has(key)) groups.set(key, { ...v.token, nodes: [] });
		groups.get(key).nodes.push(v);
	}
	return [...groups.values()];
};

/**
 * Findings that are not code defects, counted apart so the status line shows them next to the root causes.
 * @param {Violation[]} violations
 */
export const countNonDefects = (violations) => ({
	drift: violations.filter((v) => v.check === "drift").length,
	design: violations.filter((v) => v.check === "design").length,
	accepted: violations.filter((v) => v.accepted).length,
	missingTokens: missingTokenGroups(violations).length,
	content: violations.filter((v) => v.check === "content").length,
});

const describeExtras = (extras) =>
	[
		extras?.drift ? `${extras.drift} drift` : "",
		extras?.design ? `${extras.design} design` : "",
		extras?.accepted ? `${extras.accepted} accepted` : "",
		extras?.missingTokens ? `${extras.missingTokens} missing tokens` : "",
	]
		.filter(Boolean)
		.join(", ");

/**
 * Severity, then root causes before their consequences, then CHECK_ORDER, then biggest delta.
 * @param {Violation[]} violations
 */
export const sortViolations = (violations) =>
	[...violations].sort((a, b) => {
		const sev = { fail: 0, warn: 1, info: 2 };
		if (sev[a.severity] !== sev[b.severity]) return sev[a.severity] - sev[b.severity];
		if (!a.consequenceOf !== !b.consequenceOf) return a.consequenceOf ? 1 : -1;
		const order = CHECK_ORDER.indexOf(a.check) - CHECK_ORDER.indexOf(b.check);
		if (order) return order;
		return (b.delta ?? 0) - (a.delta ?? 0);
	});

const STOP_LABEL = {
	limit: "no round left",
	"no-progress": "no progress",
	cycle: "going in circles",
	"same-code": "same code checked again",
};

/**
 * First line of report.md and of stdout: what an agent or a person needs to decide the next step.
 * A failing check that should not be followed by more edits starts with STOP instead of FAIL.
 */
export const formatStatusLine = ({ status, round, maxRounds = 8, rootCauses, unmapped = 0, previousRootCauses = null, seconds, sameCode = false, extras = null, stop = null }) => {
	const extra = describeExtras(extras);
	const word = stop && status === "FAIL" ? `STOP (${STOP_LABEL[stop.reason] ?? stop.reason})` : status;
	return `${word} · round ${round}/${maxRounds}${sameCode ? ` (same code as round ${round}: not counted)` : ""} · ${rootCauses} root causes (was ${previousRootCauses ?? "-"})${unmapped ? `, ${unmapped} unmapped nodes count as one` : ""}${extra ? ` · ${extra}` : ""} · ${seconds} s`;
};

/**
 * Why the loop ends and what happens next, for a failing check with a stop verdict (history.mjs stopVerdict).
 * @param {any} report
 * @returns {string[]}
 */
export const stopLines = (report) => {
	const stop = report.stop;
	if (!stop || report.status !== "FAIL") return [];
	const why = {
		limit: `All ${stop.rounds} rounds are used and the check still fails.`,
		"no-progress": `The report is the same for ${stop.rounds} rounds although the code changed each time: the edits do not reach what is measured.`,
		cycle: `This exact report came up ${stop.rounds} times (first in round ${stop.since}): the edits go in circles.`,
		"same-code": `The same code was checked ${stop.rounds} times with the same result: nothing in the source changed. If you edited a file, it is not the one the page renders, it is not saved, or the dev server did not rebuild.`,
	}[stop.reason];
	return [
		`Stop editing code for "${report.frame}". ${why}`,
		"More edits are not expected to help; what is left needs a person. Hand off now, do not run check again before the user answers:",
		"- the root causes below, each with what you tried and what the page still shows;",
		"- what the user can decide: fix what is outside this task (shared layout, a design-system component, data), accept a deviation (\"accept\" in .pixel-perfect/frames.json), narrow the frame (\"root\", \"viewport\"), ask the designer, or grant more rounds (then run check once with --more-rounds).",
	];
};

/** "Since round 3: 2 fixed, 1 new, 1 unchanged" from the round history; nothing in the first round. */
export const progressLine = (report) => {
	const p = report.progress;
	if (!p || report.sameCode) return [];
	const parts = [`${p.fixed.length} fixed`, `${p.added.length} new`, `${p.unchanged.length} unchanged`, ...(p.changed.length ? [`${p.changed.length} changed value`] : [])];
	return [`Since round ${report.round - 1}: ${parts.join(", ")}.`];
};

/** Legitimate conditions (not loosened) as short phrases for the report header. */
export const describeConditions = (conditions = {}) => [
	...(conditions.viewport ? [`viewport ${conditions.viewport.width}×${conditions.viewport.height}`] : []),
	...(conditions.root ? [`root "${conditions.root}"`] : []),
	...(conditions.locale ? [`locale ${conditions.locale}`] : []),
	...(conditions.timezone ? [`timezone ${conditions.timezone}`] : []),
	...(conditions.expectStatus ? [`expected HTTP ${conditions.expectStatus}`] : []),
	...(conditions.auth ? [`auth "${conditions.auth}"`] : []),
	...(conditions.actions ? [`${conditions.actions.length} actions before measuring`] : []),
	...(conditions.pseudo ? [`forced states on ${Object.keys(conditions.pseudo).join(", ")}`] : []),
	...(conditions.colorScheme ? [`colorScheme ${conditions.colorScheme}`] : []),
	...(conditions.time ? [`fixed time ${conditions.time}`] : []),
	...(conditions.routes ? [`mocked requests from ${conditions.routes}`] : []),
];

/** Header of report.md: what was compared, against which design version, under which conditions. */
const headerLines = (report) => {
	const conditions = describeConditions(report.conditions);
	return [
		`Frame: ${report.frame}`,
		`Figma: ${report.figma ?? "n/a"}${report.figmaVersion ? ` (design version ${report.figmaVersion})` : ""}`,
		`Checked URL: ${report.url}`,
		`Session: ${report.conditions?.auth ? `"${report.conditions.auth}"` : "none (signed out)"}`,
		`Conditions: ${conditions.length ? conditions.join("; ") : "none"}`,
		`Masks: ${report.masks?.length ? report.masks.join(", ") : "none"}`,
		`Loosened: ${report.loosened?.length ? report.loosened.join("; ") : "none"}`,
		`Warnings: ${report.summary.warn}`,
		...(report.i18n ? [`Messages (i18n.files): ${report.i18n.files} files, ${report.i18n.entries} texts${report.i18n.notes.length ? `; ${report.i18n.notes.join("; ")}` : ""}`] : []),
	];
};

/**
 * The page's own scrollbar rules on <html>, read before the check's override: scrollbar-gutter: stable reserves
 * room for a classic scrollbar and makes the page narrower than the viewport. Null when nothing is reserved.
 * @param {{ width: number, gutter?: string, scrollbarWidth?: string, unstabilizedWidth?: number }} viewport
 */
export const scrollbarOverrideLine = (viewport) => {
	const gutter = viewport.gutter && viewport.gutter !== "auto" ? viewport.gutter : null;
	const narrower = typeof viewport.unstabilizedWidth === "number" && Math.abs(viewport.unstabilizedWidth - viewport.width) >= 0.5;
	if (!gutter && !narrower) return null;
	const rules = [
		gutter ? `scrollbar-gutter ${gutter}` : "",
		viewport.scrollbarWidth && viewport.scrollbarWidth !== "auto" ? `scrollbar-width ${viewport.scrollbarWidth}` : "",
	].filter(Boolean);
	const width = narrower ? `without the override the page is ${viewport.unstabilizedWidth}px wide` : "";
	return `  html: ${[rules.join(", "), width].filter(Boolean).join("; ")} (space reserved for a classic scrollbar; hidden while measuring)`;
};

/** On a size mismatch: the root and its parents with what can take width (padding, margin, border, max-width). */
const rootLayoutLines = (report) => {
	const layout = report.rootLayout;
	// Also without a pixel gate (no reference image, --no-pixel): a size finding on the root needs the same lines.
	const rootSize = report.violations?.some((v) => v.kind === "root" && v.check === "geometry" && v.property === "size" && v.severity === "fail");
	if ((!report.pixel?.sizeMismatch && !rootSize) || !layout?.chain?.length) return [];
	const isZero = (pair) => pair.split(" ").every((value) => !parseFloat(value));
	const describe = (entry) =>
		[
			`  ${entry.element}: x ${entry.x}, ${entry.width}×${entry.height}`,
			isZero(entry.padding) ? "" : `padding-x ${entry.padding}`,
			isZero(entry.margin) ? "" : `margin-x ${entry.margin}`,
			isZero(entry.border) ? "" : `border-x ${entry.border}`,
			entry.maxWidth === "none" ? "" : `max-width ${entry.maxWidth}`,
			!entry.zoom || entry.zoom === "1" ? "" : `zoom ${entry.zoom}`,
			!entry.transform || entry.transform === "none" ? "" : `transform ${entry.transform}`,
			!entry.overflow || entry.overflow === "visible visible" ? "" : `overflow ${entry.overflow}`,
			entry.style ? `style="${entry.style}"` : "",
		]
			.filter(Boolean)
			.join(", ");
	const html = scrollbarOverrideLine(layout.viewport);
	return [
		`Size: viewport ${layout.viewport.width}×${layout.viewport.height} CSS px${layout.viewport.scrollbar ? ` (window ${layout.viewport.window}px, a scrollbar takes ${layout.viewport.scrollbar}px)` : ""}. The frame root (first line) and its parents:`,
		...(html ? [html] : []),
		...layout.chain.map(describe),
		"  The first line narrower than the viewport, or with padding, margin, border, max-width, zoom, transform or an inline style, shows where the size goes.",
		"  If that line is a parent outside the frame (body, a layout, a shared wrapper), it is not yours to change: tell the user (they can fix the layout, or set \"root\" and \"viewport\" for this frame).",
	];
};

const statsLines = (report) => {
	const s = report.summary;
	const lines = [
		`Coverage: ${s.coverage.covered}/${s.coverage.required} required nodes (${s.coverage.percent}%)`,
		`Findings: ${s.fail} fail (${s.rootCauses} root causes, ${s.consequences} follow from them), ${s.warn} warn, ${s.info} info`,
	];
	if (report.pixel) {
		const p = report.pixel;
		lines.push(
			`Pixels: ${p.mismatchPercent}% mismatched (limit ${report.thresholds.maxMismatchPercent}%), SSIM ${p.ssim} (min ${report.thresholds.minSsim}), ${p.maskedPercent}% masked` +
				(p.sizeMismatch ? `, SIZE MISMATCH: screenshot ${p.actualSize.width}×${p.actualSize.height} vs Figma ${p.width}×${p.height}` : ""),
		);
	}
	lines.push(...rootLayoutLines(report));
	lines.push(...progressLine(report));
	if (report.consoleErrors?.length) lines.push(`Browser console errors: ${report.consoleErrors.length} (first: ${report.consoleErrors[0]})`);
	return lines;
};

const verdictLines = (report) => {
	if (report.status === "PASS") return ["All checks are within tolerance. The frame matches Figma."];
	if (report.status === "PASS_LOOSENED") {
		return ["Numeric checks pass, but only under loosened limits (listed in the header). This is not a pixel-perfect PASS: an agent must not report it as done. Ask the user to approve or to provide what is missing (e.g. a reference PNG)."];
	}
	const stop = stopLines(report);
	if (stop.length) return stop;
	return ["Fix in this order. Each item names the element (data-figma-id), what Figma has, what the browser renders, and the change to make."];
};

const MAX_UNMAPPED_NAMES = 8;

/**
 * Root causes in report order; unmapped required nodes are one item (the mapping) with a hint for the session mode,
 * so 40 nodes of a shared header do not push the real differences out of the list.
 */
const rootCauseLines = (report, limit) => {
	const causes = report.violations.filter((v) => v.severity === "fail" && !v.consequenceOf);
	// The missing frame root is not "one unmapped node": nothing else was measured, and its hint says what the page shows.
	const rootMissing = causes.find((v) => v.check === "coverage" && v.kind === "root");
	const unmapped = causes.filter((v) => v.check === "coverage" && v !== rootMissing);
	const items = [];
	if (rootMissing) items.push([`[coverage] \`${rootMissing.nodeId}\` ${rootMissing.name} — the frame root is not on the page`, `   fix: ${rootMissing.hint}`]);
	if (unmapped.length) {
		const names = unmapped.slice(0, MAX_UNMAPPED_NAMES).map((v) => `${v.name} \`${v.nodeId}\``);
		const more = unmapped.length > names.length ? `, …and ${unmapped.length - names.length} more` : "";
		items.push([
			`[coverage] ${unmapped.length} required nodes have no element on the page: ${names.join(", ")}${more}`,
			`   fix: ${unmappedHint(report.mode, report.frame)}`,
		]);
	}
	for (const v of causes.filter((c) => c.check !== "coverage")) {
		// The same page value after two or more rounds of edits: the edits did not reach this element.
		const stale = v.rounds > 1 ? ` (same value for ${v.rounds} rounds)` : "";
		items.push([`[${v.check}] \`${v.nodeId}\` ${v.name} — ${v.property}: expected ${v.expected}, actual ${v.actual}${stale}`, `   fix: ${v.hint}`]);
	}
	const lines = items.slice(0, limit).flatMap(([first, fix], i) => [`${i + 1}. ${first}`, fix]);
	return { lines, hidden: Math.max(0, items.length - limit) };
};

/** report.md only: every unmapped node with its Figma path and box, so selectors can be written into map.json. */
const unmappedLines = (report, limit) => {
	const unmapped = report.violations.filter((v) => v.check === "coverage" && v.severity === "fail");
	if (!unmapped.length) return [];
	const describe = (v) => {
		const box = v.hint.match(/^".*?" \(([^)]*)\)/)?.[1];
		return `- \`${v.nodeId}\` ${v.path}${box ? ` (${box})` : ""}`;
	};
	const lines = ["## Unmapped nodes", "", ...unmapped.slice(0, limit).map(describe)];
	if (unmapped.length > limit) lines.push(`…and ${unmapped.length - limit} more (see report.json).`);
	return ["", ...lines];
};

const OWN_SECTION = new Set(["drift", "design", "content"]);

const findingLine = (v) => `- \`${v.nodeId}\` ${v.name} — ${v.property}: Figma ${v.expected}, page ${v.actual}. ${v.hint}`;

/** One "## title" section with up to `limit` lines; nothing when empty. */
const section = (title, items, limit, describe) => {
	if (!items.length) return [];
	const lines = ["", `## ${title}`, "", ...items.slice(0, limit).map(describe)];
	if (items.length > limit) lines.push(`…and ${items.length - limit} more (see report.json).`);
	return lines;
};

/**
 * report.md sections after the root causes: what is not a code defect and goes into the hand-off.
 * @param {any} report
 * @param {number} limit
 */
const nonDefectSections = (report, limit) => {
	const v = report.violations;
	const describeMissing = (group) => {
		const nodes = group.nodes.slice(0, 4).map((n) => `${n.name} \`${n.nodeId}\``);
		const more = group.nodes.length > nodes.length ? `, …and ${group.nodes.length - nodes.length} more` : "";
		const nearest = group.classes[0] ? `no exact token, nearest ${group.classes[0]}` : "no token";
		return `- ${group.property} ${group.figma}: ${nearest} (${nodes.join(", ")}${more})`;
	};
	return [
		...section("Design drift (token used, Figma value differs)", v.filter((x) => x.check === "drift"), limit, findingLine),
		...section("Missing tokens", missingTokenGroups(v), limit, describeMissing),
		...section("Design inconsistencies", v.filter((x) => x.check === "design"), limit, findingLine),
		...section("Accepted deviations", v.filter((x) => x.accepted), limit, findingLine),
		...section("Content and translations", v.filter((x) => x.check === "content"), limit, findingLine),
	];
};

const suspiciousLines = (report) => {
	if (!report.suspiciousEdits?.length) return [];
	return [
		`Suspicious edits outside the page (${report.suspiciousEdits.length} files). Auth, middleware, API routes and extra pages are not allowed workarounds; a person must review them:`,
		...report.suspiciousEdits.map((e) => `- ${e.path} (${e.reason})`),
	];
};

/**
 * Terminal output: the status line and the top root causes. The full list stays in report.md.
 * @param {any} report
 * @param {string} baseDir
 * @param {number} [limit]
 */
export const renderStdout = (report, baseDir, limit = 10) => {
	const rel = (f) => path.relative(baseDir, f);
	const { lines: causes, hidden } = rootCauseLines(report, limit);
	const view = report.viewport ? ` · viewport ${report.viewport.width}×${report.viewport.height}` : "";
	const scope = report.conditions?.root ? ` · root "${report.conditions.root}"` : "";
	const lines = [report.statusLine, `Frame ${report.frame} · ${report.url}${view}${scope}`, "", ...statsLines(report)];
	if (report.loosened?.length) lines.push(`Loosened limits in use: ${report.loosened.join("; ")}.`);
	lines.push(...suspiciousLines(report), "", ...verdictLines(report));
	if (causes.length) lines.push("", report.stop ? "Remaining root causes (hand off):" : "Top root causes:", ...causes);
	if (!report.stop && report.violations.some((v) => v.rounds > 2)) {
		lines.push("", 'A finding with "same value for 3 rounds" and edits already made for it: the value comes from somewhere else (another rule, a wrapper, a shared component). Read its hint and actual.json before editing again; hand it off if it is outside your task.');
	}
	if (hidden) lines.push(`…and ${hidden} more root causes in ${rel(report.files.md)}.`);
	const extras = describeExtras(countNonDefects(report.violations));
	if (extras) lines.push("", `Not code defects (sections in ${rel(report.files.md)}): ${extras}. Mention them in the hand-off; do not change code for them.`);
	if (report.summary.warn) lines.push("", `${report.summary.warn} warnings: see ${rel(report.files.md)}.`);
	lines.push("", `Full report: ${rel(report.files.md)}. Overlay: ${rel(report.files.overlay)}.`);
	return `${lines.join("\n")}\n`;
};

/**
 * Full report: header, stats, every root cause up to maxItems, warnings, pixel regions.
 * @param {any} report
 * @param {string} baseDir
 * @param {number} maxItems
 */
export const renderReportMarkdown = (report, baseDir, maxItems) => {
	const rel = (f) => path.relative(baseDir, f);
	const lines = [report.statusLine, "", ...headerLines(report), "", ...statsLines(report), ""];
	const suspicious = suspiciousLines(report);
	if (suspicious.length) lines.push(...suspicious, "");
	lines.push(...verdictLines(report), "");

	const { lines: causes, hidden } = rootCauseLines(report, maxItems);
	if (causes.length) lines.push("## Root causes", "", ...causes);
	if (hidden) lines.push("", `…and ${hidden} more root causes (see report.json).`);

	lines.push(...unmappedLines(report, maxItems));
	lines.push(...nonDefectSections(report, maxItems));

	// Drift, design and content findings have their own sections above.
	const allWarns = report.violations.filter((v) => v.severity === "warn" && !OWN_SECTION.has(v.check));
	const warns = allWarns.slice(0, 10);
	if (warns.length) {
		lines.push("", "## Warnings", "");
		for (const v of warns) lines.push(`- [${v.check}] \`${v.nodeId}\` ${v.name} — ${v.property}: expected ${v.expected}, actual ${v.actual}. ${v.hint}`);
		if (allWarns.length > warns.length) lines.push(`…and ${allWarns.length - warns.length} more warnings (see report.json).`);
	}

	if (report.pixel?.regions.length && report.status !== "PASS") {
		lines.push("", "## Pixel diff regions", "", "Each crop shows Figma | implementation | diff (red = different). Open the image to look at the spot; fix it through the numeric findings above.", "");
		for (const r of report.pixel.regions) {
			const near = r.nodes.length ? ` near ${r.nodes.map((n) => `${n.name} (\`${n.id}\`)`).join(", ")}` : "";
			lines.push(`- region ${r.index}: ${r.box.width}×${r.box.height} at ${r.box.x},${r.box.y}${near} → ${rel(r.file)}${r.cropScale < 1 ? ` (scaled ${r.cropScale}×)` : ""}`);
		}
		const hiddenRegions = (report.pixel.regionsTotal ?? 0) - report.pixel.regions.length;
		if (hiddenRegions > 0) lines.push(`…and ${hiddenRegions} more regions (see ${rel(report.pixel.diffFile)}).`);
	}
	lines.push(
		"",
		`Files: ${rel(report.files.json)}, ${rel(report.files.screenshot ?? "")}, ${report.pixel ? rel(report.pixel.diffFile) : ""}, ${rel(report.files.overlay)}`,
	);
	return `${lines.join("\n")}\n`;
};

const escapeHtml = (text) => String(text ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Inline image so the overlay can be attached to a ticket or MR without the folder around it. */
const pngDataUri = (file) => (file && fs.existsSync(file) ? `data:image/png;base64,${fs.readFileSync(file).toString("base64")}` : null);

/** Self-contained page: onion skin, difference blend or the diff image over the Figma render. */
export const renderOverlayHtml = (report) => {
	const ref = pngDataUri(report.files.reference);
	const act = pngDataUri(report.files.screenshot);
	const diff = pngDataUri(report.pixel?.diffFile);
	const image = (id, uri, alt) => (uri ? `<img id="${id}" src="${uri}" alt="${alt}">` : "");
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pixel overlay</title>
<style>
:root { --bg: #f4f5f7; --fg: #111; --panel: #fff; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --bg: #16171a; --fg: #eee; --panel: #222; } }
:root[data-theme="dark"] { --bg: #16171a; --fg: #eee; --panel: #222; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 14px/1.4 system-ui, sans-serif; }
header { position: sticky; top: 0; display: flex; flex-wrap: wrap; gap: 16px; align-items: center; padding: 12px 16px; background: var(--panel); z-index: 2; }
.meta { width: 100%; font-size: 12px; opacity: 0.75; overflow-wrap: anywhere; }
.stage { position: relative; margin: 16px; width: max-content; }
.stage img { display: block; }
#act, #diff { position: absolute; inset: 0; }
#diff { display: none; }
</style></head>
<body>
<header>
  <strong>${escapeHtml(report.frame)}: ${escapeHtml(report.status)}</strong>
  <label>Mode <select id="mode"><option value="normal">Onion skin</option><option value="difference">Difference</option>${diff ? '<option value="diff">Diff image</option>' : ""}</select></label>
  <label>Implementation opacity <input id="op" type="range" min="0" max="1" step="0.01" value="0.5"></label>
  <span>${report.pixel ? `${report.pixel.mismatchPercent}% pixels differ` : ""}</span>
  <span class="meta">${escapeHtml(report.statusLine)} · Figma: ${escapeHtml(report.figma ?? "n/a")}${report.figmaVersion ? ` (version ${escapeHtml(report.figmaVersion)})` : ""} · URL: ${escapeHtml(report.url)}</span>
</header>
<div class="stage">${image("ref", ref, "Figma render")}${image("act", act, "Implementation screenshot")}${image("diff", diff, "Pixel diff")}</div>
<script>
const act = document.getElementById("act");
const diff = document.getElementById("diff");
const apply = () => {
  const mode = document.getElementById("mode").value;
  if (diff) diff.style.display = mode === "diff" ? "block" : "none";
  if (!act) return;
  act.style.display = mode === "diff" ? "none" : "block";
  act.style.opacity = document.getElementById("op").value;
  act.style.mixBlendMode = mode === "difference" ? "difference" : "normal";
};
document.getElementById("op").addEventListener("input", apply);
document.getElementById("mode").addEventListener("change", apply);
apply();
</script>
</body></html>
`;
};
