import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEFAULT_TOLERANCES } from "../skills/pixel-perfect/cli/src/config.mjs";
import { compareSpec } from "../skills/pixel-perfect/cli/src/diff/compare.mjs";
import { createI18nIndex } from "../skills/pixel-perfect/cli/src/diff/i18n.mjs";

// Small hand-made spec + measurement fixtures: only the fields compare.mjs reads.

const rgb = (hex) => {
	const n = parseInt(hex.slice(1), 16);
	return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
};

const sizing = (horizontal = "FIXED", vertical = "FIXED") => ({
	horizontal,
	vertical,
	absolute: false,
	grow: 0,
	minWidth: null,
	maxWidth: null,
	minHeight: null,
	maxHeight: null,
	grid: null,
});

const layout = (mode = "VERTICAL", padding = 0, gap = 0) => ({
	mode,
	wrap: false,
	gap,
	counterGap: 0,
	padding: { top: padding, right: padding, bottom: padding, left: padding },
	main: "MIN",
	cross: "MIN",
	grid: null,
});

const specNode = ({ id, name = id, kind = "box", parentId = null, depth = 1, index = 0, box, ...rest }) => ({
	id,
	name,
	type: kind === "text" ? "TEXT" : "FRAME",
	kind,
	required: true,
	parentId,
	path: name,
	depth,
	index,
	box,
	opacity: 1,
	layout: null,
	sizing: sizing(),
	fills: [],
	strokes: null,
	radius: [0, 0, 0, 0],
	effects: [],
	text: null,
	clips: false,
	styleNames: [],
	variables: false,
	...rest,
});

const textSpec = (characters, color = "#000000", extra = {}) => ({
	characters,
	family: "Inter",
	weight: 600,
	style: "Semi Bold",
	italic: false,
	size: 16,
	lineHeight: 22,
	lineHeightAuto: false,
	letterSpacing: 0,
	align: "LEFT",
	verticalAlign: "TOP",
	autoResize: "WIDTH_AND_HEIGHT",
	textCase: "ORIGINAL",
	decoration: "NONE",
	color: rgb(color),
	mixed: false,
	lines: 1,
	...extra,
});

const side = { width: 0, color: rgb("#000000"), style: "solid" };
const element = ({ box, text = null, color = "#000000", padding = 0, gap = 0, weight = 600, size = 16, lineHeight = 22 }) => ({
	tag: text === null ? "div" : "p",
	rendered: true,
	box,
	textBox: text === null ? null : box,
	lineCount: 1,
	runs: [],
	text: text ?? "",
	font: {
		families: ["Inter"],
		loaded: true,
		weight,
		style: "normal",
		size,
		lineHeight,
		letterSpacing: 0,
		transform: "none",
		decoration: "none",
		align: "start",
		whiteSpace: "normal",
		color: rgb(color),
		textShadow: [],
	},
	background: { color: { r: 0, g: 0, b: 0, a: 0 }, image: "none" },
	border: { top: side, right: side, bottom: side, left: side, sizing: "border-box" },
	outline: { width: 0, color: rgb("#000000"), offset: 0 },
	radius: [0, 0, 0, 0],
	padding: { top: padding, right: padding, bottom: padding, left: padding },
	gap: { row: gap, column: gap },
	display: "block",
	opacity: 1,
	boxShadow: [],
	filter: "none",
	backdropFilter: "none",
	objectFit: "fill",
	innerImage: false,
	isImage: false,
	isSvg: false,
	imageComplete: true,
});

const ROOT_BOX = { x: 0, y: 0, width: 400, height: 300 };
const rootNode = (extra = {}) => specNode({ id: "1:1", name: "Root", kind: "root", depth: 0, box: ROOT_BOX, sizing: sizing("FIXED", "FIXED"), ...extra });
const rootElement = (extra = {}) => element({ box: ROOT_BOX, ...extra });

const run = (nodes, elements, options = {}) => compareSpec({ nodes }, { elements, duplicates: [] }, DEFAULT_TOLERANCES, options);
const fails = (result) => result.violations.filter((v) => v.severity === "fail");
const find = (result, nodeId, property) => result.violations.find((v) => v.nodeId === nodeId && v.property === property);

/** Fake token matcher with fixed answers, as figma/token-match.mjs would return them. */
const fakeTokens = ({ lengths = {}, colors = {}, arbitrary = "allow", driftAsWarn = true } = {}) => ({
	matchLength: (property, px) => lengths[`${property} ${px}`] ?? { kind: "none", classes: [] },
	matchColor: (use, color) => colors[`${use} ${color.r},${color.g},${color.b}`] ?? { kind: "none", classes: [] },
	typography: null,
	policy: { arbitrary, nearPx: 2, nearDeltaE: 3, driftAsWarn },
});

describe("A1: hints for containers inferred from children", () => {
	// Root (padding 20) → unmapped column "Inputs" → text shifted 10px to the right: the column's own box moves with it.
	const nodes = [
		rootNode({ layout: layout("VERTICAL", 20) }),
		specNode({ id: "1:2", name: "Inputs", parentId: "1:1", box: { x: 20, y: 20, width: 100, height: 22 }, layout: layout("VERTICAL"), sizing: sizing("HUG", "HUG") }),
		specNode({ id: "1:3", name: "Label", kind: "text", parentId: "1:2", depth: 2, box: { x: 20, y: 20, width: 100, height: 22 }, sizing: sizing("HUG", "HUG"), text: textSpec("Label") }),
	];
	const elements = {
		"1:1": rootElement({ padding: 20 }),
		"1:3": element({ box: { x: 30, y: 20, width: 100, height: 22 }, text: "Label" }),
	};

	test("implement mode asks for data-figma-id", () => {
		const v = find(run(nodes, elements, { mode: "implement", frame: "login" }), "1:2", "position");
		assert.ok(v, "position finding on the inferred container");
		assert.match(v.hint, /Add data-figma-id to it/);
	});

	test("fix and audit modes link the container through map --set, never data-figma-id", () => {
		for (const mode of ["fix", "audit"]) {
			const v = find(run(nodes, elements, { mode, frame: "login" }), "1:2", "position");
			assert.match(v.hint, /map login --set 1:2=<css selector>/);
			assert.doesNotMatch(v.hint, /Add data-figma-id/);
		}
	});

	test("coverage hints in fix mode name map --set with the frame", () => {
		const result = run(nodes, { "1:1": rootElement({ padding: 20 }) }, { mode: "fix", frame: "login" });
		const v = find(result, "1:3", "data-figma-id");
		assert.match(v.hint, /map login --set 1:3=<css selector>/);
	});
});

describe("A2: size follows from a content finding", () => {
	// "Current password" in Figma, "Old password" on the page: the label and the box around it are narrower.
	const nodes = [
		rootNode(),
		specNode({ id: "2:1", name: "Field", parentId: "1:1", box: { x: 0, y: 0, width: 125, height: 22 }, sizing: sizing("HUG", "HUG") }),
		specNode({ id: "2:2", name: "Label", kind: "text", parentId: "2:1", depth: 2, box: { x: 0, y: 0, width: 125, height: 22 }, sizing: sizing("HUG", "HUG"), text: textSpec("Current password") }),
	];
	const elements = {
		"1:1": rootElement(),
		"2:1": element({ box: { x: 0, y: 0, width: 94.5, height: 22 } }),
		"2:2": element({ box: { x: 0, y: 0, width: 94.5, height: 22 }, text: "Old password" }),
	};
	const result = run(nodes, elements);

	test("the text's size follows from its content finding and is not a failure", () => {
		const content = find(result, "2:2", "text");
		assert.equal(content.check, "content");
		const size = find(result, "2:2", "size");
		assert.equal(size.consequenceOf, "2:2");
		assert.equal(size.severity, "warn");
		assert.match(size.hint, /content finding/);
	});

	test("a parent with the same size error follows the text", () => {
		const parent = find(result, "2:1", "size");
		assert.equal(parent.consequenceOf, "2:2");
		assert.equal(parent.severity, "warn");
		assert.deepEqual(fails(result), []);
	});
});

describe("A3: one text style with two colors in the frame", () => {
	const style = ["Body text/Body Default Semi-Bold"];
	const label = (id, y, color) =>
		specNode({ id, name: "Label", kind: "text", parentId: "1:1", box: { x: 0, y, width: 100, height: 22 }, sizing: sizing("HUG", "HUG"), text: textSpec("Label", color), styleNames: style });

	test("the outlier whose page color is the style's other color becomes a design warning", () => {
		const nodes = [rootNode(), label("3:1", 0, "#292F35"), label("3:2", 40, "#000000")];
		const elements = {
			"1:1": rootElement(),
			"3:1": element({ box: { x: 0, y: 0, width: 100, height: 22 }, text: "Label", color: "#292F35" }),
			"3:2": element({ box: { x: 0, y: 40, width: 100, height: 22 }, text: "Label", color: "#292F35" }),
		};
		const result = run(nodes, elements);
		const v = find(result, "3:2", "color");
		assert.equal(v.check, "design");
		assert.equal(v.severity, "warn");
		assert.match(v.hint, /Figma uses #000000 here but #292F35 for the same style "Body text\/Body Default Semi-Bold"/);
		assert.match(v.hint, /3:1/);
		assert.deepEqual(fails(result), []);
	});

	test("a color that the majority of the style does not use stays a failure", () => {
		const nodes = [rootNode(), label("3:1", 0, "#292F35"), label("3:2", 40, "#000000"), label("3:3", 80, "#000000")];
		const elements = {
			"1:1": rootElement(),
			"3:1": element({ box: { x: 0, y: 0, width: 100, height: 22 }, text: "Label", color: "#292F35" }),
			"3:2": element({ box: { x: 0, y: 40, width: 100, height: 22 }, text: "Label", color: "#292F35" }),
			"3:3": element({ box: { x: 0, y: 80, width: 100, height: 22 }, text: "Label", color: "#000000" }),
		};
		const v = find(run(nodes, elements), "3:2", "color");
		assert.equal(v.check, "typography");
		assert.equal(v.severity, "fail");
	});
});

describe("A4: color hints with tokens", () => {
	const nodes = [rootNode(), specNode({ id: "4:1", name: "Label", kind: "text", parentId: "1:1", box: { x: 0, y: 0, width: 100, height: 22 }, sizing: sizing("HUG", "HUG"), text: textSpec("Label", "#000000") })];
	const elements = { "1:1": rootElement(), "4:1": element({ box: { x: 0, y: 0, width: 100, height: 22 }, text: "Label", color: "#292F35" }) };
	const primary = { class: "text-text-primary", hex: "#292F35", deltaE: 12.7, source: "preset" };

	test("without a matcher the raw value stays", () => {
		assert.match(find(run(nodes, elements), "4:1", "color").hint, /^Set color: #000000 \(ΔE/);
	});

	test("an exact token is named next to the value", () => {
		const tokens = fakeTokens({ colors: { "text 0,0,0": { kind: "exact", classes: [{ class: "text-black", hex: "#000000", deltaE: 0, source: "config" }] } } });
		assert.match(find(run(nodes, elements, { tokens }), "4:1", "color").hint, /Set color: #000000 \(text-black, config\)/);
	});

	test("no exact token: nearest token with ΔE and the arbitrary value", () => {
		const tokens = fakeTokens({ colors: { "text 0,0,0": { kind: "none", classes: [primary] } } });
		const v = find(run(nodes, elements, { tokens }), "4:1", "color");
		assert.match(v.hint, /No exact token for #000000; nearest text-text-primary #292F35 \(ΔE 12.7\)/);
		assert.match(v.hint, /arbitrary value text-\[#000000\]/);
		assert.equal(v.token.kind, "none");
	});

	test("forbid: no arbitrary value, listed under Missing tokens", () => {
		const tokens = fakeTokens({ arbitrary: "forbid", colors: { "text 0,0,0": { kind: "none", classes: [primary] } } });
		const v = find(run(nodes, elements, { tokens }), "4:1", "color");
		assert.match(v.hint, /Missing tokens/);
		assert.doesNotMatch(v.hint, /text-\[#000000\]/);
	});
});

describe("A5: content findings name the message key", () => {
	const nodes = [rootNode(), specNode({ id: "5:1", name: "Label", kind: "text", parentId: "1:1", box: { x: 0, y: 0, width: 94.5, height: 22 }, sizing: sizing("HUG", "HUG"), text: textSpec("Current password") })];
	const elements = { "1:1": rootElement(), "5:1": element({ box: { x: 0, y: 0, width: 94.5, height: 22 }, text: "Old password" }) };

	test("page text key and the missing Figma text", () => {
		const i18n = createI18nIndex([{ key: "ChangePasswordPage.old_password_label", value: "Old password", file: "messages/en.json" }]);
		const v = find(run(nodes, elements, { i18n }), "5:1", "text");
		assert.match(v.hint, /Translation to update: ChangePasswordPage\.old_password_label \(messages\/en\.json\) has "Old password", Figma has "Current password"/);
		assert.doesNotMatch(v.hint, /copy the Figma text/);
	});

	test("Figma text under another key", () => {
		const i18n = createI18nIndex([
			{ key: "Page.old", value: "Old password", file: "messages/en.json" },
			{ key: "Page.current", value: "Current password", file: "messages/en.json" },
		]);
		assert.match(find(run(nodes, elements, { i18n }), "5:1", "text").hint, /already the value of Page\.current \(messages\/en\.json\)/);
	});
});

describe("B6: design drift and length tokens", () => {
	const buttons = (width = 400) => [rootNode(), specNode({ id: "6:1", name: "Buttons", parentId: "1:1", box: { x: 0, y: 0, width, height: 40 } })];
	const measuredButtons = { "1:1": rootElement(), "6:1": element({ box: { x: 0, y: 0, width: 398, height: 40 } }) };
	const near = { "width 400": { kind: "near", classes: [{ class: "w-container-s", px: 398, delta: -2, source: "preset" }] } };

	test("the page uses the near token: warn, check drift, no failure", () => {
		const result = run(buttons(), measuredButtons, { tokens: fakeTokens({ lengths: near }) });
		const v = find(result, "6:1", "size");
		assert.equal(v.check, "drift");
		assert.equal(v.severity, "warn");
		assert.match(v.hint, /Figma 400px has no token; the page uses 398px = w-container-s \(preset\)\. Design drift/);
		assert.deepEqual(fails(result), []);
	});

	test("driftAsWarn false keeps the failure with the drift note", () => {
		const v = find(run(buttons(), measuredButtons, { tokens: fakeTokens({ lengths: near, driftAsWarn: false }) }), "6:1", "size");
		assert.equal(v.severity, "fail");
		assert.match(v.hint, /Design drift/);
	});

	test("exact token: the failure names the class", () => {
		const tokens = fakeTokens({ lengths: { "width 400": { kind: "exact", classes: [{ class: "w-100", px: 400, delta: 0, source: "config" }] } } });
		const v = find(run(buttons(), measuredButtons, { tokens }), "6:1", "size");
		assert.equal(v.severity, "fail");
		assert.match(v.hint, /width: 400px \(w-100\)/);
	});

	test("no token: arbitrary value, or Missing tokens under forbid", () => {
		assert.match(find(run(buttons(), measuredButtons, { tokens: fakeTokens() }), "6:1", "size").hint, /No token for 400px: arbitrary value w-\[400px\]/);
		const forbid = find(run(buttons(), measuredButtons, { tokens: fakeTokens({ arbitrary: "forbid" }) }), "6:1", "size");
		assert.match(forbid.hint, /list it under Missing tokens \(team rule forbids arbitrary values\)/);
	});

	test("padding drift also softens the child offsets it causes", () => {
		const nodes = [
			rootNode(),
			specNode({ id: "6:2", name: "Card", parentId: "1:1", box: { x: 0, y: 0, width: 200, height: 100 }, layout: layout("VERTICAL", 24) }),
			specNode({ id: "6:3", name: "Box", parentId: "6:2", depth: 2, box: { x: 24, y: 24, width: 50, height: 20 } }),
		];
		const elements = {
			"1:1": rootElement(),
			"6:2": element({ box: { x: 0, y: 0, width: 200, height: 100 }, padding: 22 }),
			"6:3": element({ box: { x: 22, y: 22, width: 50, height: 20 } }),
		};
		const nearSide = (side) => [`padding-${side} 24`, { kind: "near", classes: [{ class: `p${side[0]}-5.5`, px: 22, delta: -2, source: "preset" }] }];
		const tokens = fakeTokens({ lengths: Object.fromEntries(["top", "right", "bottom", "left"].map(nearSide)) });
		const result = run(nodes, elements, { tokens });
		assert.equal(find(result, "6:2", "padding-top").check, "drift");
		const position = find(result, "6:3", "position");
		assert.equal(position.consequenceOf, "6:2");
		assert.equal(position.severity, "warn");
		assert.deepEqual(fails(result), []);
	});
});

describe("B7: accepted deviations", () => {
	test("a matching finding becomes info with the reason and fails nothing", () => {
		const nodes = [rootNode(), specNode({ id: "7:1", name: "Buttons", parentId: "1:1", box: { x: 0, y: 0, width: 400, height: 40 } })];
		const elements = { "1:1": rootElement(), "7:1": element({ box: { x: 0, y: 0, width: 398, height: 40 } }) };
		const result = run(nodes, elements, { accepted: [{ node: "7:1", property: "width", reason: "Approved by the designer on 2026-11-05" }] });
		const v = find(result, "7:1", "size");
		assert.equal(v.severity, "info");
		assert.equal(v.accepted, true);
		assert.equal(v.hint, "Accepted: Approved by the designer on 2026-11-05.");
		assert.deepEqual(fails(result), []);
	});

	test("another node or property is not accepted", () => {
		const nodes = [rootNode(), specNode({ id: "7:1", name: "Buttons", parentId: "1:1", box: { x: 0, y: 0, width: 400, height: 40 } })];
		const elements = { "1:1": rootElement(), "7:1": element({ box: { x: 0, y: 0, width: 398, height: 40 } }) };
		const result = run(nodes, elements, { accepted: [{ node: "7:1", property: "color", reason: "x" }] });
		assert.equal(find(result, "7:1", "size").severity, "fail");
	});
});
