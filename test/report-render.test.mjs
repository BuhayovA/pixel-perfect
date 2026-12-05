import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { computeFingerprint, nextRound } from "../skills/pixel-perfect/cli/src/commands/check.mjs";
import { countNonDefects, formatStatusLine, renderReportMarkdown, renderStdout, scrollbarOverrideLine } from "../skills/pixel-perfect/cli/src/report/render.mjs";

const finding = (over) => ({
	nodeId: "1:2",
	name: "Node",
	path: "Root / Node",
	kind: "box",
	check: "geometry",
	property: "size",
	expected: "400px",
	actual: "398px",
	delta: 2,
	severity: "fail",
	hint: "hint",
	consequenceOf: null,
	...over,
});

const violations = [
	finding({ nodeId: "1:2", name: "Buttons", check: "drift", severity: "warn", token: { kind: "near", property: "width", figma: "400px", classes: ["w-container-s"], drift: true }, hint: "Figma 400px has no token; the page uses 398px = w-container-s (preset). Design drift." }),
	finding({ nodeId: "1:3", name: "Title", check: "typography", property: "color", expected: "#000000", actual: "#111111", token: { kind: "none", property: "color", figma: "#000000", classes: ["text-text-primary"] } }),
	finding({ nodeId: "1:4", name: "Label", check: "design", property: "color", severity: "warn", hint: "Figma uses #000000 here but #292F35 for the same style." }),
	finding({ nodeId: "1:5", name: "Card", check: "geometry", severity: "info", accepted: true, hint: "Accepted: approved." }),
	finding({ nodeId: "1:6", name: "Label", check: "content", property: "text", expected: '"Current password"', actual: '"Old password"', severity: "warn", hint: 'Page text "Old password" comes from Page.old (messages/en.json).' }),
];

const report = (over = {}) => ({
	frame: "login",
	mode: "fix",
	status: "FAIL",
	statusLine: "FAIL · round 2/8 · 1 root causes (was 3) · 1 drift, 1 design · 5 s",
	url: "http://localhost:3000/login",
	figma: "https://figma.com/x",
	conditions: {},
	masks: [],
	loosened: [],
	summary: { coverage: { required: 5, covered: 5, percent: 100 }, fail: 1, warn: 3, info: 1, rootCauses: 1, consequences: 0 },
	violations,
	pixel: { mismatchPercent: 1.2, ssim: 0.97, maskedPercent: 0, sizeMismatch: true, actualSize: { width: 1270, height: 800 }, width: 1280, height: 800, regions: [], diffFile: "/p/.pixel-perfect/login/diff.png" },
	thresholds: { maxMismatchPercent: 0.5, minSsim: 0.98 },
	rootLayout: {
		viewport: { width: 1280, height: 800, window: 1280, scrollbar: 0, gutter: "stable", scrollbarWidth: "thin", unstabilizedWidth: 1269 },
		chain: [{ element: "main", x: 0, width: 1270, height: 800, padding: "0px 0px", margin: "0px 0px", border: "0px 0px", maxWidth: "none" }],
	},
	i18n: { files: 2, entries: 120, notes: [] },
	files: { json: "/p/.pixel-perfect/login/report.json", md: "/p/.pixel-perfect/login/report.md", overlay: "/p/.pixel-perfect/login/overlay.html", screenshot: "/p/.pixel-perfect/login/actual.png" },
	...over,
});

describe("C5: report sections for findings that are not code defects", () => {
	const md = renderReportMarkdown(report(), "/p", 25);

	test("each non-empty section is present, in order, after the root causes", () => {
		const titles = ["## Root causes", "## Design drift (token used, Figma value differs)", "## Missing tokens", "## Design inconsistencies", "## Accepted deviations", "## Content and translations"];
		const positions = titles.map((t) => md.indexOf(t));
		assert.ok(positions.every((p) => p >= 0), `missing section in:\n${md}`);
		assert.deepEqual([...positions].sort((a, b) => a - b), positions);
	});

	test("missing tokens are grouped by property and value with the nearest token", () => {
		assert.match(md, /- color #000000: no exact token, nearest text-text-primary \(Title `1:3`\)/);
	});

	test("drift, design and content are not repeated under Warnings", () => {
		assert.doesNotMatch(md, /## Warnings/);
	});

	test("empty sections are left out", () => {
		const plain = renderReportMarkdown(report({ violations: [finding({})] }), "/p", 25);
		assert.doesNotMatch(plain, /## Design drift|## Missing tokens|## Design inconsistencies|## Accepted deviations|## Content and translations/);
	});

	test("counts for the status line exclude nothing else", () => {
		assert.deepEqual(countNonDefects(violations), { drift: 1, design: 1, accepted: 1, missingTokens: 1, content: 1 });
	});

	test("stdout names them as not code defects", () => {
		assert.match(renderStdout(report(), "/p"), /Not code defects \(sections in \.pixel-perfect\/login\/report\.md\): 1 drift, 1 design, 1 accepted, 1 missing tokens/);
	});
});

describe("D1: scrollbar-gutter in the Size lines", () => {
	test("printed with the width the page has without the override", () => {
		assert.match(
			renderReportMarkdown(report(), "/p", 25),
			/ {2}html: scrollbar-gutter stable, scrollbar-width thin; without the override the page is 1269px wide \(space reserved for a classic scrollbar; hidden while measuring\)/,
		);
	});

	test("a narrower page alone is reported too", () => {
		assert.equal(
			scrollbarOverrideLine({ width: 1280, gutter: "auto", scrollbarWidth: "auto", unstabilizedWidth: 1270 }),
			"  html: without the override the page is 1270px wide (space reserved for a classic scrollbar; hidden while measuring)",
		);
	});

	test("left out for auto at full width or an older measurement", () => {
		assert.equal(scrollbarOverrideLine({ width: 1280, gutter: "auto", scrollbarWidth: "thin", unstabilizedWidth: 1280 }), null);
		assert.equal(scrollbarOverrideLine({ width: 1280 }), null);
	});
});

describe("status line", () => {
	test("counts drift and design apart from the root causes", () => {
		const line = formatStatusLine({ status: "FAIL", round: 2, rootCauses: 1, previousRootCauses: 3, seconds: 5, extras: { drift: 3, design: 1, accepted: 0, missingTokens: 0 } });
		assert.equal(line, "FAIL · round 2/8 · 1 root causes (was 3) · 3 drift, 1 design · 5 s");
	});

	test("says when the round was not counted", () => {
		const line = formatStatusLine({ status: "FAIL", round: 3, rootCauses: 2, previousRootCauses: 2, seconds: 4, sameCode: true });
		assert.equal(line, "FAIL · round 3/8 (same code as round 3: not counted) · 2 root causes (was 2) · 4 s");
	});
});

describe("C3: rounds and the source fingerprint", () => {
	const startedAt = "2026-11-05T10:00:00.000Z";
	const previous = (fingerprint) => ({ at: "2026-11-05T10:30:00.000Z", round: 3, fingerprint });
	const now = Date.parse("2026-11-05T10:40:00.000Z");

	test("the fingerprint depends on the diff and the untracked files, not on their order", () => {
		const a = computeFingerprint({ diff: "diff", untracked: [{ path: "a.tsx", size: 1, mtimeMs: 1 }, { path: "b.tsx", size: 2, mtimeMs: 2 }] });
		const b = computeFingerprint({ diff: "diff", untracked: [{ path: "b.tsx", size: 2, mtimeMs: 2 }, { path: "a.tsx", size: 1, mtimeMs: 1 }] });
		assert.equal(a, b);
		assert.notEqual(a, computeFingerprint({ diff: "diff2", untracked: [] }));
		assert.notEqual(a, computeFingerprint({ diff: "diff", untracked: [{ path: "a.tsx", size: 5, mtimeMs: 1 }, { path: "b.tsx", size: 2, mtimeMs: 2 }] }));
	});

	test("same code keeps the previous round", () => {
		assert.deepEqual(nextRound(previous("abc"), startedAt, "abc", now), { round: 3, sameCode: true });
	});

	test("changed code, or no git, counts a new round", () => {
		assert.deepEqual(nextRound(previous("abc"), startedAt, "def", now), { round: 4, sameCode: false });
		assert.deepEqual(nextRound(previous(null), startedAt, null, now), { round: 4, sameCode: false });
	});

	test("a new session starts at round 1 even with the same code", () => {
		assert.deepEqual(nextRound(previous("abc"), "2026-11-05T10:35:00.000Z", "abc", now), { round: 1, sameCode: false });
	});
});
