import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEFAULT_TOLERANCES } from "../skills/pixel-perfect/cli/src/config.mjs";
import { compareSpec } from "../skills/pixel-perfect/cli/src/diff/compare.mjs";
import { parseCssColor, parseDropShadows, parseLinearGradient } from "../skills/pixel-perfect/cli/src/diff/color.mjs";

// Style checks for values the normalizer started to read: strokes outside the layout, negative and wrapped gaps,
// truncated and vertically aligned text, gradients, dashed and per-side strokes, shadows of groups and assets.
// Hand-made spec nodes and measurements with only the fields compare.mjs reads.

const rgb = (hex, a = 1) => {
	const n = parseInt(hex.slice(1), 16);
	return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a };
};
const BLACK = rgb("#000000");
const WHITE = rgb("#FFFFFF");

const sizing = (extra = {}) => ({ horizontal: "FIXED", vertical: "FIXED", absolute: false, grow: 0, minWidth: null, maxWidth: null, minHeight: null, maxHeight: null, grid: null, ...extra });
const layout = (extra = {}) => ({ mode: "HORIZONTAL", wrap: false, gap: 0, counterGap: 0, padding: { top: 0, right: 0, bottom: 0, left: 0 }, main: "MIN", cross: "MIN", grid: null, ...extra });
const node = ({ id, kind = "box", parentId = "1:1", box, ...rest }) => ({
	id,
	name: id,
	type: kind === "text" ? "TEXT" : "FRAME",
	kind,
	required: true,
	parentId,
	path: id,
	depth: parentId ? 1 : 0,
	index: 0,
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
const textSpec = (characters, extra = {}) => ({
	characters,
	family: "Inter",
	weight: 400,
	style: "Regular",
	italic: false,
	size: 16,
	lineHeight: 24,
	lineHeightAuto: false,
	letterSpacing: 0,
	align: "LEFT",
	verticalAlign: "TOP",
	autoResize: "HEIGHT",
	textCase: "ORIGINAL",
	decoration: "NONE",
	color: BLACK,
	mixed: false,
	lines: 1,
	...extra,
});
const side = (width = 0, color = BLACK, style = "solid") => ({ width, color, style });
const element = ({ box, text = null, padding = 0, border = 0, borderStyle = "solid", gap = 0, rowGap = gap, ...rest }) => ({
	tag: text === null ? "div" : "p",
	rendered: true,
	box,
	textBox: text === null ? null : box,
	lineCount: 1,
	runs: [],
	text: text ?? "",
	font: { families: ["Inter"], loaded: true, weight: 400, style: "normal", size: 16, lineHeight: 24, letterSpacing: 0, transform: "none", decoration: "none", align: "start", whiteSpace: "normal", color: BLACK, textShadow: [], lineClamp: "none", textOverflow: "clip" },
	list: text === null ? null : { items: 0, marker: "disc" },
	background: { color: { r: 0, g: 0, b: 0, a: 0 }, image: "none" },
	border: { top: side(border, BLACK, borderStyle), right: side(border, BLACK, borderStyle), bottom: side(border, BLACK, borderStyle), left: side(border, BLACK, borderStyle), sizing: "border-box" },
	outline: { width: 0, color: BLACK, offset: 0 },
	radius: [0, 0, 0, 0],
	padding: { top: padding, right: padding, bottom: padding, left: padding },
	gap: { row: rowGap, column: gap },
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
	...rest,
});

const ROOT_BOX = { x: 0, y: 0, width: 400, height: 300 };
const rootNode = (extra = {}) => node({ id: "1:1", kind: "root", parentId: null, box: ROOT_BOX, ...extra });
const run = (nodes, elements) => compareSpec({ nodes }, { elements, duplicates: [] }, DEFAULT_TOLERANCES, {});
const find = (result, nodeId, property) => result.violations.find((v) => v.nodeId === nodeId && v.property === property);
const failsOf = (result, nodeId) => result.violations.filter((v) => v.nodeId === nodeId && v.severity === "fail").map((v) => v.property);

describe("C3: padding when Figma keeps the stroke out of the layout", () => {
	const stroke = { color: BLACK, paint: "solid", align: "INSIDE", weights: { top: 2, right: 2, bottom: 2, left: 2 }, dashed: false };
	const BOX = { x: 10, y: 10, width: 100, height: 40 };
	const padding = { top: 8, right: 16, bottom: 8, left: 16 };
	const nodes = (strokesIncluded, childX = 26) => [
		rootNode(),
		node({ id: "1:2", box: BOX, fills: [{ type: "solid", color: WHITE }], strokes: stroke, layout: layout({ padding, ...(strokesIncluded === undefined ? {} : { strokesIncluded }) }) }),
		node({ id: "1:3", kind: "text", parentId: "1:2", box: { x: childX, y: 18, width: 68, height: 24 }, text: textSpec("Submit", { autoResize: "WIDTH_AND_HEIGHT" }) }),
	];
	const elements = (pad, childX, border = 2) => ({
		"1:1": element({ box: ROOT_BOX }),
		"1:2": { ...element({ box: BOX, border }), padding: pad, background: { color: WHITE, image: "none" }, boxShadow: border ? [] : [{ inset: true, x: 0, y: 0, blur: 0, spread: 2, color: BLACK }] },
		"1:3": element({ box: { x: childX, y: 18, width: 68, height: 24 }, text: "Submit" }),
	});

	test("excluded: border + (padding − border) puts the content where Figma has it", () => {
		const result = run(nodes(false), elements({ top: 6, right: 14, bottom: 6, left: 14 }, 26));
		assert.deepEqual(result.violations.filter((v) => v.nodeId === "1:2"), []);
	});

	test("excluded: the full Figma padding next to a border is reported with the value to use", () => {
		const result = run(nodes(false), elements(padding, 28));
		const v = find(result, "1:2", "padding-left");
		assert.equal(v.expected, "14px");
		assert.equal(v.actual, "16px");
		assert.match(v.hint, /Set padding-left: 14px \(Figma padding 16px is measured from the outer edge and the 2px border takes part of it\)/);
		assert.equal(v.severity, "fail", "the label is 2px off, so the padding is the cause");
	});

	test("excluded: a ring that takes no space keeps the full padding", () => {
		const result = run(nodes(false), elements(padding, 26, 0));
		assert.deepEqual(result.violations.filter((v) => v.nodeId === "1:2"), []);
	});

	test("included, or a spec without the field: both readings pass as before", () => {
		for (const included of [true, undefined]) {
			assert.equal(find(run(nodes(included, 28), elements(padding, 28)), "1:2", "padding-left"), undefined);
			assert.equal(find(run(nodes(included, 26), elements({ top: 6, right: 14, bottom: 6, left: 14 }, 26)), "1:2", "padding-left"), undefined);
		}
	});
});

describe("C4 / M3: gaps", () => {
	const kids = (boxes) => boxes.map((box, i) => node({ id: `2:${i + 2}`, parentId: "2:1", index: i, box, fills: [{ type: "solid", color: BLACK }] }));
	const kidElements = (boxes) => Object.fromEntries(boxes.map((box, i) => [`2:${i + 2}`, { ...element({ box }), background: { color: BLACK, image: "none" } }]));

	test("negative spacing is not compared with the CSS gap", () => {
		const boxes = [{ x: 0, y: 0, width: 32, height: 32 }, { x: 24, y: 0, width: 32, height: 32 }];
		const stack = node({ id: "2:1", kind: "layout", box: { x: 0, y: 0, width: 56, height: 32 }, layout: layout({ gap: -8 }) });
		const result = run([rootNode(), stack, ...kids(boxes)], { "1:1": element({ box: ROOT_BOX }), "2:1": element({ box: stack.box }), ...kidElements(boxes) });
		assert.equal(find(result, "2:1", "gap"), undefined);
	});

	test("the gap between wrapped lines is checked on its own", () => {
		const boxes = [{ x: 0, y: 0, width: 90, height: 20 }, { x: 98, y: 0, width: 90, height: 20 }, { x: 0, y: 44, width: 90, height: 20 }];
		const tags = node({ id: "2:1", kind: "layout", box: { x: 0, y: 0, width: 200, height: 64 }, layout: layout({ wrap: true, gap: 8, counterGap: 24 }) });
		const elements = (rowGap) => ({ "1:1": element({ box: ROOT_BOX }), "2:1": element({ box: tags.box, gap: 8, rowGap }), ...kidElements(boxes) });
		const wrong = find(run([rootNode(), tags, ...kids(boxes)], elements(8)), "2:1", "row-gap");
		assert.equal(wrong.expected, "24px");
		assert.equal(wrong.actual, "8px");
		assert.equal(find(run([rootNode(), tags, ...kids(boxes)], elements(24)), "2:1", "row-gap"), undefined);
	});
});

describe("C6 / C7: text that the pixel gate masks", () => {
	const BOX = { x: 0, y: 0, width: 200, height: 48 };

	test("truncated text that runs on is a wrapping failure with the clamp to add", () => {
		const nodes = [rootNode(), node({ id: "3:1", kind: "text", box: BOX, text: textSpec("long text", { lines: 2, truncate: true, maxLines: 2 }) })];
		const el = { ...element({ box: { ...BOX, height: 120 }, text: "long text" }), lineCount: 5 };
		const v = find(run(nodes, { "1:1": element({ box: ROOT_BOX }), "3:1": el }), "3:1", "wrapping");
		assert.equal(v.severity, "fail");
		assert.match(v.hint, /-webkit-line-clamp: 2/);
	});

	test("clamped text passes although its hidden lines are still laid out", () => {
		const nodes = [rootNode(), node({ id: "3:1", kind: "text", box: BOX, text: textSpec("long text", { lines: 2, truncate: true, maxLines: 2 }) })];
		const base = element({ box: BOX, text: "long text" });
		const el = { ...base, lineCount: 5, font: { ...base.font, lineClamp: "2" } };
		assert.equal(find(run(nodes, { "1:1": element({ box: ROOT_BOX }), "3:1": el }), "3:1", "wrapping"), undefined);
	});

	const LABEL = { x: 0, y: 0, width: 120, height: 40 };
	const label = (verticalAlign) => [rootNode(), node({ id: "3:2", kind: "text", box: LABEL, text: textSpec("Continue", { autoResize: "NONE", verticalAlign }) })];
	// 19px of glyphs inside a 24px line: 2.5px of leading above them.
	const labelElement = (firstLineTop) => ({ ...element({ box: LABEL, text: "Continue" }), textBox: { x: 0, y: firstLineTop + 2.5, width: 80, height: 19 } });

	test("centered in Figma, at the top on the page", () => {
		const v = find(run(label("CENTER"), { "1:1": element({ box: ROOT_BOX }), "3:2": labelElement(0) }), "3:2", "vertical-align");
		assert.equal(v.severity, "fail");
		assert.equal(v.delta, 8);
		assert.match(v.hint, /padding-top: 8px/);
	});

	test("centered on the page too; top stays top", () => {
		assert.equal(find(run(label("CENTER"), { "1:1": element({ box: ROOT_BOX }), "3:2": labelElement(8) }), "3:2", "vertical-align"), undefined);
		assert.equal(find(run(label("TOP"), { "1:1": element({ box: ROOT_BOX }), "3:2": labelElement(0) }), "3:2", "vertical-align"), undefined);
		assert.equal(find(run(label("TOP"), { "1:1": element({ box: ROOT_BOX }), "3:2": labelElement(8) }), "3:2", "vertical-align").severity, "fail");
	});

	test("auto-height text is not judged: its box is its lines", () => {
		const nodes = [rootNode(), node({ id: "3:2", kind: "text", box: LABEL, text: textSpec("Continue", { autoResize: "HEIGHT", verticalAlign: "CENTER" }) })];
		assert.equal(find(run(nodes, { "1:1": element({ box: ROOT_BOX }), "3:2": labelElement(0) }), "3:2", "vertical-align"), undefined);
	});

	test("a Figma list without <li> is a warning", () => {
		const nodes = [rootNode(), node({ id: "3:3", kind: "text", box: BOX, text: textSpec("One Two", { lines: 2, list: "UNORDERED" }) })];
		const plain = element({ box: BOX, text: "One Two" });
		assert.equal(find(run(nodes, { "1:1": element({ box: ROOT_BOX }), "3:3": plain }), "3:3", "list").severity, "warn");
		assert.equal(find(run(nodes, { "1:1": element({ box: ROOT_BOX }), "3:3": { ...plain, list: { items: 2, marker: "disc" } } }), "3:3", "list"), undefined);
	});
});

describe("M2: gradient direction", () => {
	const BOX = { x: 0, y: 0, width: 200, height: 100 };
	const stops = [{ position: 0, color: rgb("#FF0000") }, { position: 1, color: rgb("#0000FF") }];
	const nodes = (fill) => [rootNode(), node({ id: "4:1", box: BOX, fills: [{ type: "gradient", kind: "linear", stops, ...fill }] })];
	const withImage = (image) => ({ "1:1": element({ box: ROOT_BOX }), "4:1": { ...element({ box: BOX }), background: { color: { r: 0, g: 0, b: 0, a: 0 }, image } } });
	const RED_BLUE = "rgb(255, 0, 0) 0%, rgb(0, 0, 255) 100%";

	test("another direction fails with the rule to use", () => {
		const v = find(run(nodes({ angle: 90, cssStops: [0, 100] }), withImage(`linear-gradient(${RED_BLUE})`)), "4:1", "gradient-angle");
		assert.equal(v.severity, "fail");
		assert.equal(v.expected, "90deg");
		assert.equal(v.actual, "180deg");
		assert.match(v.hint, /linear-gradient\(90deg, #FF0000 0%, #0000FF 100%\)/);
	});

	test("the same direction passes: as an angle, as a keyword, or reversed with reversed stops", () => {
		for (const image of [`linear-gradient(90deg, ${RED_BLUE})`, `linear-gradient(to right, ${RED_BLUE})`, "linear-gradient(270deg, rgb(0, 0, 255) 0%, rgb(255, 0, 0) 100%)"]) {
			assert.deepEqual(failsOf(run(nodes({ angle: 90, cssStops: [0, 100] }), withImage(image)), "4:1"), [], image);
		}
	});

	test("a spec without an angle (older kit) only needs a gradient", () => {
		assert.deepEqual(failsOf(run(nodes({}), withImage(`linear-gradient(${RED_BLUE})`)), "4:1"), []);
	});

	test("a radial gradient where Figma has a linear one", () => {
		const v = find(run(nodes({ angle: 90, cssStops: [0, 100] }), withImage(`radial-gradient(${RED_BLUE})`)), "4:1", "background-image");
		assert.equal(v.severity, "fail");
	});
});

describe("M15: strokes", () => {
	const BOX = { x: 0, y: 0, width: 100, height: 40 };
	const stroke = (extra) => ({ color: BLACK, paint: "solid", align: "INSIDE", weights: { top: 1, right: 1, bottom: 1, left: 1 }, dashed: false, ...extra });
	const filled = (el) => ({ ...el, background: { color: WHITE, image: "none" } });
	const nodes = (strokes) => [rootNode(), node({ id: "5:1", box: BOX, fills: [{ type: "solid", color: WHITE }], strokes })];

	test("a solid border where Figma has dashes", () => {
		const result = run(nodes(stroke({ dashed: true })), { "1:1": element({ box: ROOT_BOX }), "5:1": filled(element({ box: BOX, border: 1 })) });
		assert.equal(find(result, "5:1", "border-style").severity, "fail");
		const dashed = run(nodes(stroke({ dashed: true })), { "1:1": element({ box: ROOT_BOX }), "5:1": filled(element({ box: BOX, border: 1, borderStyle: "dashed" })) });
		assert.deepEqual(failsOf(dashed, "5:1"), []);
	});

	test("an outside stroke on the bottom only, drawn as an edge shadow, is the stroke and not an extra shadow", () => {
		const bottom = stroke({ align: "OUTSIDE", weights: { top: 0, right: 0, bottom: 1, left: 0 } });
		const el = { ...filled(element({ box: BOX })), boxShadow: [{ inset: false, x: 0, y: 1, blur: 0, spread: 0, color: BLACK }] };
		assert.deepEqual(failsOf(run(nodes(bottom), { "1:1": element({ box: ROOT_BOX }), "5:1": el }), "5:1"), []);
		const missing = run(nodes(bottom), { "1:1": element({ box: ROOT_BOX }), "5:1": filled(element({ box: BOX })) });
		assert.match(find(missing, "5:1", "stroke-bottom").hint, /box-shadow: 0 1px 0 0 #000000/);
	});
});

describe("C8: shadows", () => {
	const BOX = { x: 0, y: 0, width: 100, height: 40 };
	const shadow = { type: "drop-shadow", x: 0, y: 4, blur: 8, spread: 0, color: rgb("#000000", 0.25) };
	const FILTER = "drop-shadow(rgba(0, 0, 0, 0.25) 0px 4px 8px)";

	test("a group's shadow is accepted as filter: drop-shadow, and that is what the hint asks for", () => {
		const nodes = [rootNode(), node({ id: "6:1", box: BOX, effects: [shadow] })];
		assert.deepEqual(failsOf(run(nodes, { "1:1": element({ box: ROOT_BOX }), "6:1": element({ box: BOX, filter: FILTER }) }), "6:1"), []);
		const v = find(run(nodes, { "1:1": element({ box: ROOT_BOX }), "6:1": element({ box: BOX }) }), "6:1", "box-shadow");
		assert.match(v.hint, /^filter: drop-shadow\(0px 4px 8px rgba\(0, 0, 0, 0\.25\)\)/);
	});

	test("box-shadow still passes, and a filter shadow Figma does not have is not reported", () => {
		const nodes = [rootNode(), node({ id: "6:1", box: BOX, effects: [shadow] })];
		const boxShadow = [{ inset: false, x: 0, y: 4, blur: 8, spread: 0, color: rgb("#000000", 0.25) }];
		assert.deepEqual(failsOf(run(nodes, { "1:1": element({ box: ROOT_BOX }), "6:1": element({ box: BOX, boxShadow }) }), "6:1"), []);
		const plain = [rootNode(), node({ id: "6:2", box: BOX, fills: [{ type: "solid", color: WHITE }] })];
		const el = { ...element({ box: BOX, filter: FILTER }), background: { color: WHITE, image: "none" } };
		assert.deepEqual(failsOf(run(plain, { "1:1": element({ box: ROOT_BOX }), "6:2": el }), "6:2"), []);
	});

	test("the shadow of an asset is inside its file", () => {
		const nodes = [rootNode(), node({ id: "6:3", kind: "asset", box: BOX, effects: [shadow] })];
		const result = run(nodes, { "1:1": element({ box: ROOT_BOX }), "6:3": element({ box: BOX, isSvg: true }) });
		assert.deepEqual(failsOf(result, "6:3"), []);
	});
});

describe("CSS value parsers", () => {
	test("colors: names, hue units, garbage", () => {
		assert.deepEqual(parseCssColor("white"), { r: 255, g: 255, b: 255, a: 1 });
		assert.deepEqual(parseCssColor("transparent"), { r: 0, g: 0, b: 0, a: 0 });
		assert.deepEqual(parseCssColor("hsl(0.5turn 100% 50%)"), { r: 0, g: 255, b: 255, a: 1 });
		assert.deepEqual(parseCssColor("hsl(-120 100% 50%)"), { r: 0, g: 0, b: 255, a: 1 });
		assert.equal(parseCssColor("rgb(none none none)"), null);
		assert.equal(parseCssColor("color-mix(in srgb, red 50%, blue)"), null);
	});

	test("drop shadows of a computed filter", () => {
		assert.deepEqual(parseDropShadows("drop-shadow(rgba(0, 0, 0, 0.25) 0px 4px 8px) blur(2px)"), [{ inset: false, x: 0, y: 4, blur: 8, spread: 0, color: { r: 0, g: 0, b: 0, a: 0.25 }, fromFilter: true }]);
		assert.deepEqual(parseDropShadows("blur(2px)"), []);
		assert.deepEqual(parseDropShadows("none"), []);
	});

	test("linear gradient direction", () => {
		const box = { width: 200, height: 100 };
		assert.equal(parseLinearGradient("linear-gradient(rgb(1, 2, 3), rgb(4, 5, 6))", box).angle, 180);
		assert.equal(parseLinearGradient("linear-gradient(0.25turn, red, blue)", box).angle, 90);
		assert.equal(parseLinearGradient("linear-gradient(to top, red, blue)", box).angle, 0);
		assert.equal(Math.round(parseLinearGradient("linear-gradient(to bottom right, red, blue)", box).angle), 153);
		assert.equal(parseLinearGradient("url(a.png)", box), null);
	});
});
