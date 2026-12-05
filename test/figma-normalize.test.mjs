import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { cssHints, cssPadding, gradientCss } from "../skills/pixel-perfect/cli/src/figma/css-hints.mjs";
import { normalizeTree } from "../skills/pixel-perfect/cli/src/figma/normalize.mjs";

// Small Figma REST fragments in, spec nodes and css:/tw: hints out. Only the fields the normalizer reads.

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const bb = (x, y, width, height) => ({ absoluteBoundingBox: { x, y, width, height } });
const solid = (r, g, b, a = 1, opacity) => ({ type: "SOLID", color: { r, g, b, a }, ...(opacity !== undefined ? { opacity } : {}) });
const BLACK = solid(0, 0, 0);
const WHITE = solid(1, 1, 1);
const frame = (id, box, extra = {}) => ({ id, name: extra.name ?? id, type: "FRAME", ...bb(...box), ...extra });
const text = (id, characters, box, style = {}, extra = {}) => ({
	id,
	name: characters.slice(0, 12),
	type: "TEXT",
	...bb(...box),
	characters,
	style: { fontFamily: "Inter", fontWeight: 400, fontSize: 16, lineHeightPx: 24, ...style },
	fills: [BLACK],
	...extra,
});
const root = (children, extra = {}) => frame("0:1", [0, 0, 400, 400], { name: "Root", children, ...extra });

/** Normalizes a tree and returns lookups plus the hints of one node. */
const build = (doc, styles = {}) => {
	const nodes = normalizeTree(doc, styles);
	const byId = new Map(nodes.map((n) => [n.id, n]));
	const hints = (id) => {
		const node = byId.get(id);
		const h = cssHints(node, node.parentId ? byId.get(node.parentId) : undefined);
		return { css: h.css.join("; "), tw: h.tailwind.join(" "), classes: h.tailwind };
	};
	return { nodes, byId, hints };
};

describe("reference fixtures stay as they were", () => {
	// The stored sandbox specs were made by an earlier normalizer from these files. Every field they have must come out
	// the same; only the fields added later may differ.
	// Every raw Figma file that has a stored spec next to it: the public one in evals/figma, and frames of designs
	// that are not public in private/evals/figma when that folder exists.
	const STORED = ["evals/figma", "private/evals/figma"].flatMap((folder) => {
		const dir = path.join(REPO, folder);
		if (!fs.existsSync(dir)) return [];
		return fs
			.readdirSync(dir)
			.filter((file) => file.endsWith(".json") && fs.existsSync(path.join(REPO, "sandbox/.pixel-perfect", file.replace(/\.json$/, ""), "spec.json")))
			.map((file) => ({ name: file.replace(/\.json$/, ""), source: path.join(dir, file) }));
	});
	const withoutNewFields = (n) => {
		const { styleKinds, hasAbsoluteChildren, renderBox, ...rest } = n;
		const { strokesIncluded, ...layout } = rest.layout ?? {};
		const { constraints, ...sizing } = rest.sizing;
		const runs = rest.text?.runs?.map(({ letterSpacing, lineHeight, textCase, ...run }) => run);
		return { ...rest, layout: rest.layout ? layout : null, sizing, text: rest.text ? { ...rest.text, ...(runs ? { runs } : {}) } : null };
	};
	for (const { name, source } of STORED) {
		const stored = path.join(REPO, "sandbox/.pixel-perfect", name, "spec.json");
		test(name, () => {
			const old = JSON.parse(fs.readFileSync(stored, "utf8")).nodes;
			const entry = JSON.parse(fs.readFileSync(source, "utf8")).nodes[old[0].id];
			const fresh = normalizeTree(entry.document, entry.styles, entry.components, entry.componentSets);
			assert.equal(fresh.length, old.length);
			for (let i = 0; i < old.length; i++) assert.deepEqual(withoutNewFields(fresh[i]), withoutNewFields(old[i]), `${name} ${old[i].id}`);
			// "Strokes: Included" in these files: the padding hint keeps the full Figma padding next to the border.
			const byId = new Map(fresh.map((n) => [n.id, n]));
			for (const n of fresh) {
				if (!n.layout) continue;
				assert.equal(n.layout.strokesIncluded, true, `${n.id} strokesIncluded`);
				assert.deepEqual(cssPadding(n), n.layout.padding);
				const { strokesIncluded, ...legacyLayout } = n.layout;
				assert.deepEqual(cssHints(n, byId.get(n.parentId)), cssHints({ ...n, layout: legacyLayout }, byId.get(n.parentId)), `${n.id} hints with and without the field`);
			}
		});
	}
});

describe("C3: strokes excluded from layout (Figma default)", () => {
	const button = (extra) =>
		frame("1:1", [10, 10, 100, 40], {
			layoutMode: "HORIZONTAL",
			paddingLeft: 16,
			paddingRight: 16,
			paddingTop: 8,
			paddingBottom: 8,
			layoutSizingHorizontal: "HUG",
			layoutSizingVertical: "HUG",
			strokes: [BLACK],
			strokeWeight: 2,
			strokeAlign: "INSIDE",
			fills: [WHITE],
			children: [text("1:2", "Submit", [26, 18, 68, 24], { textAutoResize: "WIDTH_AND_HEIGHT" })],
			...extra,
		});

	test("field absent: the border is taken out of the padding", () => {
		const { byId, hints } = build(root([button({})]));
		assert.equal(byId.get("1:1").layout.strokesIncluded, false);
		assert.deepEqual(cssPadding(byId.get("1:1")), { top: 6, right: 14, bottom: 6, left: 14 });
		assert.match(hints("1:1").css, /padding: 6px 14px 6px 14px/);
		assert.match(hints("1:1").tw, /py-\[6px\] px-\[14px\] .*border-\[2px\]/);
	});

	test("field true: Figma already counts the stroke, the padding stays", () => {
		const { byId, hints } = build(root([button({ strokesIncludedInLayout: true })]));
		assert.equal(byId.get("1:1").layout.strokesIncluded, true);
		assert.match(hints("1:1").tw, /py-\[8px\] px-\[16px\]/);
	});

	test("outside stroke takes no space in CSS either: full padding", () => {
		const { hints } = build(root([button({ strokeAlign: "OUTSIDE" })]));
		assert.match(hints("1:1").tw, /py-\[8px\] px-\[16px\] .*outline-\[2px\]/);
	});

	test("a spec without the field (older kit) keeps the full padding", () => {
		const { byId } = build(root([button({})]));
		const { strokesIncluded, ...layout } = byId.get("1:1").layout;
		assert.deepEqual(cssPadding({ ...byId.get("1:1"), layout }), { top: 8, right: 16, bottom: 8, left: 16 });
	});
});

describe("C4: negative item spacing", () => {
	const stack = frame("2:1", [0, 0, 56, 32], {
		layoutMode: "HORIZONTAL",
		itemSpacing: -8,
		itemReverseZIndex: true,
		children: [
			{ id: "2:2", name: "a", type: "ELLIPSE", ...bb(0, 0, 32, 32), fills: [solid(1, 0, 0)] },
			{ id: "2:3", name: "b", type: "ELLIPSE", ...bb(24, 0, 32, 32), fills: [solid(0, 1, 0)] },
		],
	});

	test("no CSS gap: a negative margin after the first child", () => {
		const { hints } = build(root([stack]));
		assert.doesNotMatch(hints("2:1").css, /(^|; )gap:/);
		assert.doesNotMatch(hints("2:1").tw, /gap-\[/);
		assert.match(hints("2:1").css, /> \* \+ \* \{ margin-left: -8px \}/);
		assert.ok(hints("2:1").classes.includes("[&>*+*]:ml-[-8px]"));
	});

	test('"First on top": later children go below', () => {
		const { byId, hints } = build(root([stack]));
		assert.equal(byId.get("2:1").layout.reverseZ, true);
		assert.ok(hints("2:1").classes.includes("isolate"));
		assert.match(hints("2:3").css, /position: relative; z-index: -1/);
		assert.doesNotMatch(hints("2:2").css, /z-index/);
	});

	test("vertical stack uses margin-top", () => {
		const { hints } = build(root([{ ...stack, layoutMode: "VERTICAL", itemReverseZIndex: false }]));
		assert.ok(hints("2:1").classes.includes("[&>*+*]:mt-[-8px]"));
	});
});

describe("C5: masks", () => {
	const group = {
		id: "3:1",
		name: "Mask group",
		type: "GROUP",
		...bb(0, 100, 100, 100),
		children: [
			{ id: "3:2", name: "Mask", type: "RECTANGLE", isMask: true, ...bb(0, 100, 100, 100), fills: [solid(0.85, 0.85, 0.85)], cornerRadius: 16 },
			{ id: "3:3", name: "photo", type: "RECTANGLE", ...bb(-50, 60, 300, 200), fills: [{ type: "IMAGE", scaleMode: "FILL", imageRef: "abc" }] },
		],
	};

	test("the mask is a clipping wrapper without paint; masked layers move under it", () => {
		const { byId, hints } = build(root([group]));
		const mask = byId.get("3:2");
		assert.equal(mask.kind, "layout");
		assert.equal(mask.required, false);
		assert.equal(mask.mask, "box");
		assert.deepEqual(mask.fills, []);
		assert.equal(mask.clips, true);
		assert.deepEqual(mask.radius, [16, 16, 16, 16]);
		assert.doesNotMatch(hints("3:2").css, /background-color/);
		assert.match(hints("3:2").css, /border-radius: 16px; overflow: hidden/);
		const photo = byId.get("3:3");
		assert.equal(photo.parentId, "3:2");
		assert.equal(photo.depth, mask.depth + 1);
		assert.match(photo.path, /Mask group \/ Mask \/ photo$/);
		assert.match(hints("3:3").css, /position: absolute; left: -50px; top: -40px/);
		assert.match(hints("3:2").css, /position: absolute; left: 0px; top: 0px/);
	});

	test("layers below the mask are not clipped; a hidden mask masks nothing", () => {
		const below = { id: "3:0", name: "bg", type: "RECTANGLE", ...bb(0, 100, 100, 100), fills: [WHITE] };
		const { byId } = build(root([{ ...group, children: [below, ...group.children] }]));
		assert.equal(byId.get("3:0").parentId, "3:1");
		const hidden = build(root([{ ...group, children: [{ ...group.children[0], visible: false }, group.children[1]] }]));
		assert.equal(hidden.byId.has("3:2"), false);
		assert.equal(hidden.byId.get("3:3").parentId, "3:1");
	});

	test("a vector mask says that overflow only clips to the box", () => {
		const vectorMask = { ...group, children: [{ ...group.children[0], type: "VECTOR" }, group.children[1]] };
		const { byId, hints } = build(root([vectorMask]));
		assert.equal(byId.get("3:2").mask, "vector");
		assert.match(hints("3:2").css, /vector mask/);
	});
});

describe("C6: truncated text", () => {
	const long = "A very long text that Figma cuts after two lines with an ellipsis at the end of the second line";

	test("maxLines becomes line-clamp and caps the line count", () => {
		const { byId, hints } = build(root([text("4:1", long, [0, 0, 200, 48], { textTruncation: "ENDING", maxLines: 2, textAutoResize: "HEIGHT" })]));
		assert.equal(byId.get("4:1").text.truncate, true);
		assert.equal(byId.get("4:1").text.maxLines, 2);
		assert.equal(byId.get("4:1").text.lines, 2);
		assert.match(hints("4:1").css, /display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden/);
		assert.ok(hints("4:1").classes.includes("line-clamp-2"));
	});

	test("one line: truncate", () => {
		const { hints } = build(root([text("4:2", long, [0, 0, 200, 24], { textTruncation: "ENDING", maxLines: 1, textAutoResize: "HEIGHT" })]));
		assert.ok(hints("4:2").classes.includes("truncate"));
		assert.match(hints("4:2").css, /text-overflow: ellipsis; white-space: nowrap/);
	});

	test("fixed box without maxLines: the lines that fit", () => {
		const { hints } = build(root([text("4:3", long, [0, 0, 200, 72], { textTruncation: "ENDING" })]));
		assert.ok(hints("4:3").classes.includes("line-clamp-3"));
	});

	test("no truncation: no clamp, no new fields", () => {
		const { byId, hints } = build(root([text("4:4", long, [0, 0, 200, 96], { textAutoResize: "HEIGHT" })]));
		assert.equal("truncate" in byId.get("4:4").text, false);
		assert.equal("maxLines" in byId.get("4:4").text, false);
		assert.doesNotMatch(hints("4:4").tw, /line-clamp|truncate/);
	});
});

describe("C7: vertical alignment, paragraphs and lists", () => {
	test("a centered label in a fixed-height text box gets the top padding that centers it", () => {
		const label = text("5:1", "Continue", [0, 0, 120, 40], { textAlignHorizontal: "CENTER", textAlignVertical: "CENTER" }, { absoluteRenderBounds: { x: 20, y: 14, width: 80, height: 12 } });
		const { byId, hints } = build(root([label]));
		assert.equal(byId.get("5:1").text.lines, 1, "one line of ink, not round(40 / 24)");
		assert.match(hints("5:1").css, /padding-top: 8px .*; box-sizing: border-box/);
		assert.ok(hints("5:1").classes.includes("pt-[8px]"));
	});

	test("bottom alignment; top alignment needs nothing", () => {
		const ink = { absoluteRenderBounds: { x: 0, y: 20, width: 80, height: 12 } };
		assert.ok(build(root([text("5:2", "Total", [0, 0, 120, 40], { textAlignVertical: "BOTTOM" }, ink)])).hints("5:2").classes.includes("pt-[16px]"));
		assert.doesNotMatch(build(root([text("5:3", "Total", [0, 0, 120, 40], {}, ink)])).hints("5:3").tw, /pt-\[/);
	});

	test("auto-height text is as tall as its lines: no padding", () => {
		const { hints } = build(root([text("5:4", "Total", [0, 0, 120, 24], { textAutoResize: "HEIGHT", textAlignVertical: "CENTER" })]));
		assert.doesNotMatch(hints("5:4").tw, /pt-\[/);
	});

	test("paragraph spacing is not a line", () => {
		const { byId, hints } = build(root([text("5:5", "Para one\nPara two", [0, 0, 200, 64], { paragraphSpacing: 16, textAutoResize: "HEIGHT" })]));
		assert.equal(byId.get("5:5").text.lines, 2);
		assert.equal(byId.get("5:5").text.paragraphSpacing, 16);
		assert.ok(hints("5:5").classes.includes("[&>*+*]:mt-[16px]"));
	});

	test("list markers are named, they are not in the characters", () => {
		const list = text("5:6", "One\nTwo", [0, 0, 200, 48], { textAutoResize: "HEIGHT" }, { lineTypes: ["UNORDERED", "UNORDERED"] });
		const { byId, hints } = build(root([list]));
		assert.equal(byId.get("5:6").text.list, "UNORDERED");
		assert.match(hints("5:6").css, /list-style-type: disc .*<ul>/);
		assert.equal(build(root([{ ...list, lineTypes: ["ORDERED", "NONE"] }])).byId.get("5:6").text.list, "ORDERED");
		assert.equal("list" in build(root([{ ...list, lineTypes: ["NONE", "NONE"] }])).byId.get("5:6").text, false);
	});

	test("a line break inside a paragraph (U+2028) is a line break", () => {
		const { byId } = build(root([text("5:7", `One${String.fromCharCode(0x2028)}Two`, [0, 0, 200, 48], { textAutoResize: "WIDTH_AND_HEIGHT" })]));
		assert.equal(byId.get("5:7").text.characters, "One\nTwo");
	});

	test("a zero line height does not give infinite lines", () => {
		const { byId } = build(root([text("5:8", "x", [0, 0, 200, 24], { lineHeightPx: 0 })]));
		assert.equal(byId.get("5:8").text.lines, 1);
		assert.equal(byId.get("5:8").text.lineHeight, 19.2);
	});
});

describe("C8: shadows on layers without a fill, and assets", () => {
	const shadow = { type: "DROP_SHADOW", offset: { x: 0, y: 4 }, radius: 8, color: { r: 0, g: 0, b: 0, a: 0.25 } };

	test("a group casts the shadow of its content: filter, not box-shadow", () => {
		const group = { id: "6:1", name: "Group", type: "GROUP", ...bb(0, 0, 100, 40), effects: [shadow], children: [{ id: "6:2", name: "pill", type: "RECTANGLE", ...bb(0, 0, 100, 40), fills: [solid(1, 0, 0)], cornerRadius: 20 }] };
		const { hints } = build(root([group]));
		assert.doesNotMatch(hints("6:1").css, /box-shadow/);
		assert.match(hints("6:1").css, /filter: drop-shadow\(0px 4px 8px rgba\(0, 0, 0, 0\.25\)\)/);
		assert.ok(hints("6:1").classes.includes("[filter:drop-shadow(0px_4px_8px_rgba(0,_0,_0,_0.25))]"));
	});

	test("a filled box keeps box-shadow", () => {
		const card = frame("6:3", [0, 0, 100, 40], { fills: [WHITE], effects: [shadow] });
		assert.match(build(root([card])).hints("6:3").css, /box-shadow: 0px 4px 8px 0px rgba\(0, 0, 0, 0\.25\)/);
	});

	test("an asset gets no background, shadow or radius hint", () => {
		const logo = { id: "6:4", name: "Logo", type: "VECTOR", ...bb(0, 0, 80, 24), fills: [BLACK], effects: [shadow] };
		const { byId, hints } = build(root([logo]));
		assert.equal(byId.get("6:4").kind, "asset");
		assert.doesNotMatch(hints("6:4").tw, /bg-\[|shadow-\[/);
		assert.match(hints("6:4").css, /part of the exported asset/);
	});

	test("layer blur and a content shadow share one filter declaration", () => {
		const group = { id: "6:5", name: "Group", type: "GROUP", ...bb(0, 0, 100, 40), effects: [shadow, { type: "LAYER_BLUR", radius: 4 }], children: [{ id: "6:6", name: "r", type: "RECTANGLE", ...bb(0, 0, 100, 40), fills: [WHITE] }] };
		const css = build(root([group])).hints("6:5").css;
		assert.equal(css.match(/filter:/g).length, 1);
		assert.match(css, /filter: drop-shadow\([^)]*\)\) blur\(2px\)/);
	});
});

describe("M1: several fills are one color", () => {
	test("box: the composite of the solid fills", () => {
		const card = { id: "7:1", name: "card", type: "RECTANGLE", ...bb(0, 0, 100, 100), fills: [WHITE, solid(0, 0, 0, 1, 0.05)] };
		assert.match(build(root([card])).hints("7:1").css, /background-color: #F2F2F2/);
	});

	test("text: the top fill wins, not the bottom one", () => {
		const { byId } = build(root([text("7:2", "Hi", [0, 0, 100, 24], {}, { fills: [solid(1, 0, 0), solid(0, 0, 1)] })]));
		assert.deepEqual(byId.get("7:2").text.color, { r: 0, g: 0, b: 255, a: 1 });
	});
});

describe("M2: gradients", () => {
	const stops = [
		{ position: 0, color: { r: 1, g: 0, b: 0, a: 1 } },
		{ position: 1, color: { r: 0, g: 0, b: 1, a: 1 } },
	];
	const rect = (type, handles) => ({ id: "8:1", name: "g", type: "RECTANGLE", ...bb(0, 0, 200, 100), fills: [{ type, gradientHandlePositions: handles, gradientStops: stops }] });

	test("linear: angle from the handles, left to right is 90deg", () => {
		const { byId, hints } = build(root([rect("GRADIENT_LINEAR", [{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }, { x: 0, y: 1 }])]));
		assert.equal(byId.get("8:1").fills[0].angle, 90);
		assert.deepEqual(byId.get("8:1").fills[0].cssStops, [0, 100]);
		assert.match(hints("8:1").css, /background-image: linear-gradient\(90deg, #FF0000 0%, #0000FF 100%\)/);
		assert.ok(hints("8:1").classes.includes("bg-[linear-gradient(90deg,_#FF0000_0%,_#0000FF_100%)]"));
	});

	test("linear: top to bottom is 180deg; handles inside the box move the stops", () => {
		assert.equal(build(root([rect("GRADIENT_LINEAR", [{ x: 0.5, y: 0 }, { x: 0.5, y: 1 }, { x: 0, y: 0 }])])).byId.get("8:1").fills[0].angle, 180);
		const inner = build(root([rect("GRADIENT_LINEAR", [{ x: 0.25, y: 0.5 }, { x: 0.75, y: 0.5 }, { x: 0.25, y: 1 }])])).byId.get("8:1").fills[0];
		assert.deepEqual(inner.cssStops, [25, 75]);
	});

	test("angular is conic-gradient, diamond is an approximation with a note", () => {
		const angular = build(root([rect("GRADIENT_ANGULAR", [{ x: 0.5, y: 0.5 }, { x: 1, y: 0.5 }, { x: 0.5, y: 1 }])])).hints("8:1").css;
		assert.match(angular, /conic-gradient\(from 90deg at 100px 50px, /);
		assert.doesNotMatch(angular, /angular-gradient/);
		const diamond = build(root([rect("GRADIENT_DIAMOND", [{ x: 0.5, y: 0.5 }, { x: 1, y: 0.5 }, { x: 0.5, y: 1 }])])).hints("8:1").css;
		assert.match(diamond, /radial-gradient\(.*no CSS equivalent/);
	});

	test("radial: ellipse radii and center in px", () => {
		const css = build(root([rect("GRADIENT_RADIAL", [{ x: 0.5, y: 0.5 }, { x: 1, y: 0.5 }, { x: 0.5, y: 1 }])])).hints("8:1").css;
		assert.match(css, /radial-gradient\(ellipse 100px 50px at 100px 50px, #FF0000 0%, #0000FF 100%\)/);
	});

	test("a spec without handles (older kit) keeps the note and gets no class", () => {
		const g = { type: "gradient", kind: "linear", stops: [{ position: 0, color: { r: 255, g: 0, b: 0, a: 1 } }, { position: 1, color: { r: 0, g: 0, b: 255, a: 1 } }] };
		assert.deepEqual(gradientCss(g), { value: "linear-gradient(#FF0000 0%, #0000FF 100%)", note: "check angle in Figma" });
	});

	test("gradient text", () => {
		const t = text("8:2", "Hi", [0, 0, 100, 24], {}, { fills: [{ type: "GRADIENT_LINEAR", gradientHandlePositions: [{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }, { x: 0, y: 1 }], gradientStops: stops }] });
		const { byId, hints } = build(root([t]));
		assert.equal(byId.get("8:2").text.color, null);
		assert.ok(hints("8:2").classes.includes("bg-clip-text"));
		assert.ok(hints("8:2").classes.includes("text-transparent"));
	});
});

describe("M3: wrap", () => {
	const tags = (extra = {}) =>
		frame("9:1", [0, 0, 200, 80], {
			layoutMode: "HORIZONTAL",
			layoutWrap: "WRAP",
			itemSpacing: 8,
			counterAxisSpacing: 24,
			children: [{ id: "9:2", name: "t", type: "RECTANGLE", ...bb(0, 0, 90, 20), fills: [BLACK] }],
			...extra,
		});

	test("the spacing between wrapped lines is its own gap", () => {
		const { hints } = build(root([tags()]));
		assert.match(hints("9:1").css, /column-gap: 8px; row-gap: 24px/);
		assert.match(hints("9:1").tw, /gap-x-\[8px\] gap-y-\[24px\]/);
	});

	test("equal spacing stays one gap; auto counter spacing is align-content", () => {
		assert.match(build(root([tags({ counterAxisSpacing: 8 })])).hints("9:1").tw, / gap-\[8px\]/);
		const auto = build(root([tags({ counterAxisAlignContent: "SPACE_BETWEEN" })])).hints("9:1");
		assert.ok(auto.classes.includes("content-between"));
		assert.doesNotMatch(auto.tw, /gap-y/);
	});
});

describe("M5: repeated instances", () => {
	const instance = (id, x, label, fill = solid(0, 0, 1)) => ({ id, name: label, type: "INSTANCE", componentId: "C1", ...bb(x, 0, 100, 40), fills: [fill], children: [text(`I${id};9:9`, label, [x, 8, 100, 24])] });

	test("copies of the first instance are optional list items", () => {
		const { byId } = build(root([instance("10:1", 0, "Row"), instance("10:2", 110, "Row"), instance("10:3", 220, "Row")]));
		assert.equal(byId.get("10:1").required, true);
		assert.equal(byId.get("10:2").repeatOf, "10:1");
		assert.equal(byId.get("10:2").required, false);
		assert.equal(byId.get("I10:3;9:9").required, false);
	});

	test("two instances with another text or fill are two controls: both stay required", () => {
		for (const second of [instance("10:2", 110, "Cancel"), instance("10:2", 110, "Save", solid(1, 1, 1))]) {
			const { byId } = build(root([instance("10:1", 0, "Save"), second]));
			for (const id of ["10:2", "I10:2;9:9"]) {
				assert.equal(byId.get(id).required, true, id);
				assert.equal("repeatOf" in byId.get(id), false, id);
			}
		}
	});

	test("three or more instances are a list even with different sample data: only the first row is required", () => {
		const { byId } = build(root([instance("10:1", 0, "Anna"), instance("10:2", 110, "Boris"), instance("10:3", 220, "Clara")]));
		assert.equal(byId.get("10:1").required, true);
		for (const id of ["10:2", "I10:2;9:9", "10:3", "I10:3;9:9"]) {
			assert.equal(byId.get(id).required, false, id);
			assert.equal(byId.get(id).repeatOf === "10:1" || byId.get(byId.get(id).parentId)?.repeatOf === "10:1", true, id);
		}
	});
});

describe("M9: text style and color style are told apart", () => {
	test("styleKinds runs parallel to styleNames", () => {
		const styles = { "1:1": { name: "Text/Caption", styleType: "FILL" }, "1:2": { name: "Titles/Title Section", styleType: "TEXT" } };
		const { byId } = build(root([text("11:1", "Hello", [0, 0, 100, 24], {}, { styles: { fill: "1:1", text: "1:2" } })]), styles);
		assert.deepEqual(byId.get("11:1").styleNames, ["Text/Caption", "Titles/Title Section"]);
		assert.deepEqual(byId.get("11:1").styleKinds, ["FILL", "TEXT"]);
	});
});

describe("M14: placement by coordinates", () => {
	const plain = frame("12:1", [0, 200, 200, 100], { fills: [WHITE], children: [{ id: "12:2", name: "child", type: "RECTANGLE", ...bb(20, 230, 50, 50), fills: [BLACK] }] });

	test("children of a frame without auto-layout get left/top, the frame is their containing block", () => {
		const { byId, hints } = build(root([plain]));
		assert.match(hints("12:2").css, /position: absolute; left: 20px; top: 30px/);
		assert.equal(byId.get("12:1").hasAbsoluteChildren, true);
		assert.match(hints("12:1").css, /position: absolute; left: 0px; top: 200px/, "the frame is placed in the root the same way");
		assert.match(hints("0:1").css, /position: relative/);
	});

	test("an absolute child of a bordered auto-layout frame is measured from inside the border; right pin stays right", () => {
		const card = frame("12:3", [0, 0, 200, 100], {
			layoutMode: "VERTICAL",
			strokes: [BLACK],
			strokeWeight: 2,
			strokeAlign: "INSIDE",
			fills: [WHITE],
			children: [
				{ id: "12:4", name: "dot", type: "RECTANGLE", ...bb(10, 10, 20, 20), layoutPositioning: "ABSOLUTE", fills: [BLACK] },
				{ id: "12:5", name: "badge", type: "RECTANGLE", ...bb(176, -8, 28, 16), layoutPositioning: "ABSOLUTE", constraints: { horizontal: "RIGHT", vertical: "TOP" }, fills: [BLACK] },
			],
		});
		const { hints } = build(root([card], { layoutMode: "VERTICAL" }));
		assert.match(hints("12:4").css, /position: absolute; left: 8px; top: 8px/);
		assert.match(hints("12:5").css, /position: absolute; right: -6px; top: -10px/);
		assert.ok(hints("12:3").classes.includes("relative"));
	});
});

describe("M15: strokes", () => {
	const box = (extra) => ({ id: "13:1", name: "box", type: "RECTANGLE", ...bb(0, 0, 100, 40), fills: [WHITE], strokes: [BLACK], strokeWeight: 2, ...extra });
	const shadow = { type: "DROP_SHADOW", offset: { x: 0, y: 4 }, radius: 8, color: { r: 0, g: 0, b: 0, a: 0.25 } };

	test("dashed border carries its style in the classes too", () => {
		const { hints } = build(root([box({ strokeAlign: "INSIDE", strokeDashes: [4, 4] })]));
		assert.match(hints("13:1").css, /border: 2px dashed #000000/);
		assert.ok(hints("13:1").classes.includes("border-dashed"));
	});

	test("outside stroke on one side only is an edge shadow, not a 0px outline", () => {
		const { hints } = build(root([box({ strokeAlign: "OUTSIDE", strokeWeight: 1, individualStrokeWeights: { top: 0, right: 0, bottom: 1, left: 0 } })]));
		assert.doesNotMatch(hints("13:1").css, /outline/);
		assert.match(hints("13:1").css, /box-shadow: 0 1px 0 0 #000000/);
		assert.ok(hints("13:1").classes.includes("shadow-[0_1px_0_0_#000000]"));
	});

	test("center stroke and a drop shadow share one box-shadow and one class", () => {
		const { hints } = build(root([box({ strokeAlign: "CENTER", effects: [shadow] })]));
		assert.equal(hints("13:1").css.match(/box-shadow:/g).length, 1);
		assert.match(hints("13:1").css, /box-shadow: inset 0 0 0 1px #000000, 0 0 0 1px #000000, 0px 4px 8px 0px rgba\(0, 0, 0, 0\.25\)/);
		assert.equal(hints("13:1").classes.filter((c) => c.startsWith("shadow-[")).length, 1);
	});

	test("center stroke alone keeps the old declaration and now has a class", () => {
		const { hints } = build(root([box({ strokeAlign: "CENTER" })]));
		assert.match(hints("13:1").css, /box-shadow: inset 0 0 0 1px #000000, 0 0 0 1px #000000 \/\* CENTER stroke \*\//);
		assert.ok(hints("13:1").classes.includes("shadow-[inset_0_0_0_1px_#000000,_0_0_0_1px_#000000]"));
	});

	test("a stroke on text outlines the glyphs", () => {
		const t = text("13:2", "Hi", [0, 0, 100, 24], {}, { fills: [WHITE], strokes: [BLACK], strokeWeight: 2, strokeAlign: "OUTSIDE" });
		const { hints } = build(root([t]));
		assert.doesNotMatch(hints("13:2").css, /outline|border/);
		assert.match(hints("13:2").css, /-webkit-text-stroke: 4px #000000; paint-order: stroke fill/);
	});
});

describe("M16: lines and icons", () => {
	test("a horizontal LINE is a 1px box CSS can draw, not an image 0px high", () => {
		const divider = { id: "14:1", name: "Divider", type: "LINE", ...bb(0, 50, 400, 0), strokes: [solid(0.9, 0.9, 0.9)], strokeWeight: 1, strokeAlign: "CENTER" };
		const { byId, hints } = build(root([divider]));
		const node = byId.get("14:1");
		assert.equal(node.kind, "box");
		assert.deepEqual(node.box, { x: 0, y: 49.5, width: 400, height: 1 });
		assert.equal(node.strokes, null);
		assert.match(hints("14:1").css, /width: 400px; height: 1px; .*background-color: #E6E6E6/);
	});

	test("a vertical dashed LINE is a dashed border", () => {
		const rule = { id: "14:2", name: "Rule", type: "LINE", ...bb(100, 0, 0, 80), rotation: -1.5707963, strokes: [BLACK], strokeWeight: 2, strokeDashes: [2, 2] };
		const node = build(root([rule])).byId.get("14:2");
		assert.deepEqual(node.box, { x: 99, y: 0, width: 2, height: 80 });
		assert.deepEqual(node.strokes.weights, { top: 0, right: 0, bottom: 0, left: 2 });
		assert.equal(node.strokes.dashed, true);
	});

	test("an arrow or a diagonal line stays an asset", () => {
		const arrow = { id: "14:3", name: "Arrow", type: "LINE", ...bb(0, 50, 100, 0), strokes: [BLACK], strokeWeight: 1, strokeCap: "ARROW_LINES" };
		const diagonal = { id: "14:4", name: "Diagonal", type: "LINE", ...bb(0, 0, 100, 100), strokes: [BLACK], strokeWeight: 1 };
		const { byId } = build(root([arrow, diagonal]));
		assert.equal(byId.get("14:3").kind, "asset");
		assert.equal(byId.get("14:4").kind, "asset");
	});

	test("a small icon made of a circle and a path is one asset; shapes alone stay CSS boxes", () => {
		const info = frame("14:5", [0, 0, 24, 24], {
			name: "icon/info",
			children: [
				{ id: "14:6", name: "circle", type: "ELLIPSE", ...bb(2, 2, 20, 20), strokes: [BLACK], strokeWeight: 2, fills: [] },
				{ id: "14:7", name: "i", type: "VECTOR", ...bb(11, 7, 2, 10), fills: [BLACK] },
			],
		});
		const stop = frame("14:8", [30, 0, 24, 24], { name: "icon/stop", children: [{ id: "14:9", name: "sq", type: "RECTANGLE", ...bb(36, 6, 12, 12), fills: [BLACK] }] });
		const { byId } = build(root([info, stop]));
		assert.equal(byId.get("14:5").kind, "asset");
		assert.equal(byId.has("14:6"), false);
		assert.equal(byId.get("14:8").kind, "layout");
		assert.equal(byId.get("14:9").kind, "box");
	});

	test("a large frame with shapes and paths is not collapsed", () => {
		const hero = frame("14:10", [0, 0, 300, 200], {
			children: [
				{ id: "14:11", name: "bg", type: "RECTANGLE", ...bb(0, 0, 300, 200), fills: [WHITE] },
				{ id: "14:12", name: "v", type: "VECTOR", ...bb(10, 10, 20, 20), fills: [BLACK] },
			],
		});
		const { byId } = build(root([hero]));
		assert.equal(byId.get("14:10").kind, "layout");
		assert.equal(byId.get("14:11").kind, "box");
		assert.equal(byId.get("14:12").kind, "asset");
	});

	test("an asset whose pixels reach outside its box records where they are", () => {
		const icon = { id: "14:13", name: "v", type: "VECTOR", ...bb(10, 10, 24, 24), absoluteRenderBounds: { x: 9, y: 9, width: 26, height: 26 }, strokes: [BLACK], strokeWeight: 2, strokeAlign: "CENTER" };
		assert.deepEqual(build(root([icon])).byId.get("14:13").renderBox, { x: 9, y: 9, width: 26, height: 26 });
	});
});

describe("M4: rotation", () => {
	test("a text rotated by 90° keeps its own size; the box stays the rotated bounding box", () => {
		const label = text("15:1", "Vertical label", [0, 0, 24, 200], {}, { rotation: -1.5707963267948966 });
		const { byId, hints } = build(root([label]));
		const node = byId.get("15:1");
		assert.deepEqual(node.box, { x: 0, y: 0, width: 24, height: 200 });
		assert.equal(node.rotation, -90);
		assert.deepEqual(node.unrotated, { width: 200, height: 24 });
		assert.equal(node.text.lines, 1);
		assert.match(hints("15:1").css, /width: 200px; height: 24px; position: absolute; left: -88px; top: 88px; transform: rotate\(90deg\)/);
	});

	test("near 45° the size cannot be solved: the hint says so", () => {
		const diamond = { id: "15:2", name: "d", type: "RECTANGLE", ...bb(100, 100, 141.42, 141.42), rotation: 0.785398, fills: [BLACK] };
		const { byId, hints } = build(root([diamond]));
		assert.equal(byId.get("15:2").rotation, 45);
		assert.equal("unrotated" in byId.get("15:2"), false);
		assert.match(hints("15:2").css, /could not be derived/);
	});

	test("REST geometry gives the exact size", () => {
		const diamond = { id: "15:3", name: "d", type: "RECTANGLE", ...bb(100, 100, 141.42, 141.42), rotation: 0.785398, size: { x: 100, y: 100 }, fills: [BLACK] };
		assert.deepEqual(build(root([diamond])).byId.get("15:3").unrotated, { width: 100, height: 100 });
	});

	test("an unrotated node has no rotation fields", () => {
		const node = build(root([frame("15:4", [0, 0, 10, 10], { fills: [BLACK], rotation: 0 })])).byId.get("15:4");
		assert.equal("rotation" in node, false);
	});
});

describe("text details", () => {
	test("underline is in the css line too; small caps map to font-variant-caps", () => {
		const { hints } = build(root([text("16:1", "link", [0, 0, 100, 24], { textDecoration: "UNDERLINE", textCase: "SMALL_CAPS" })]));
		assert.match(hints("16:1").css, /text-decoration-line: underline/);
		assert.match(hints("16:1").css, /font-variant-caps: small-caps/);
	});

	test("a part with its own letter spacing is a run", () => {
		const t = text("16:2", "Price 100", [0, 0, 100, 24], {}, { characterStyleOverrides: [0, 0, 0, 0, 0, 0, 1, 1, 1], styleOverrideTable: { 1: { letterSpacing: 2, textCase: "UPPER" } } });
		assert.deepEqual(build(root([t])).byId.get("16:2").text.runs, [{ start: 6, end: 9, letterSpacing: 2, textCase: "UPPER" }]);
	});

	test("image fill hints follow the scale mode", () => {
		const img = (scaleMode) => ({ id: "16:3", name: "img", type: "RECTANGLE", ...bb(0, 0, 100, 100), fills: [{ type: "IMAGE", scaleMode, imageRef: "x" }] });
		assert.match(build(root([img("FIT")])).hints("16:3").css, /object-fit: contain/);
		assert.match(build(root([img("FILL")])).hints("16:3").css, /object-fit: cover/);
		assert.match(build(root([img("TILE")])).hints("16:3").css, /repeating background-image/);
	});
});
