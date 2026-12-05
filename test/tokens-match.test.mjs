import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_TOKENS, loadConfig } from "../skills/pixel-perfect/cli/src/config.mjs";
import { buildClassIndex } from "../skills/pixel-perfect/cli/src/figma/class-index.mjs";
import { renderSpecMarkdown } from "../skills/pixel-perfect/cli/src/figma/spec-md.mjs";
import { classifyNode, loadTokenMatcher } from "../skills/pixel-perfect/cli/src/figma/token-match.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, "fixtures", "tw3");
const SANDBOX = path.resolve(HERE, "..", "sandbox");
const fixtureReady = fs.existsSync(path.join(FIXTURE, "node_modules", "tailwindcss", "package.json"));
const sandboxReady = fs.existsSync(path.join(SANDBOX, "node_modules", "tailwindcss", "theme.css"));
const NO_FIXTURE = "run npm ci in test/fixtures/tw3 first";

/** A spec node with the fields cssHints reads. */
const specNode = (overrides) => ({
	id: "1:2",
	name: "Node",
	type: "FRAME",
	kind: "box",
	required: true,
	parentId: "1:1",
	path: "Root/Node",
	depth: 1,
	index: 0,
	box: { x: 0, y: 0, width: 100, height: 40 },
	opacity: 1,
	layout: null,
	sizing: { horizontal: "FIXED", vertical: "FIXED", absolute: false, grow: 0, minWidth: null, maxWidth: null, minHeight: null, maxHeight: null, grid: null },
	fills: [],
	strokes: null,
	radius: [0, 0, 0, 0],
	effects: [],
	text: null,
	clips: false,
	styleNames: [],
	variables: false,
	...overrides,
});

const ROOT = specNode({ id: "1:1", name: "Root", kind: "root", parentId: null, depth: 0, box: { x: 0, y: 0, width: 1280, height: 800 }, layout: { mode: "VERTICAL", wrap: false, gap: 0, counterGap: 0, padding: { top: 0, right: 0, bottom: 0, left: 0 }, main: "MIN", cross: "MIN", grid: null } });

const TEXT = {
	characters: "Hello",
	family: "Inter",
	weight: 400,
	style: "Regular",
	italic: false,
	size: 14,
	lineHeight: 22,
	lineHeightAuto: false,
	letterSpacing: 0,
	align: "LEFT",
	verticalAlign: "TOP",
	autoResize: "HEIGHT",
	textCase: "ORIGINAL",
	decoration: "NONE",
	color: { r: 0x29, g: 0x2f, b: 0x35, a: 1 },
	mixed: false,
	lines: 1,
};

describe("Tailwind 3 class index (fixture with a UI kit preset)", { skip: fixtureReady ? false : NO_FIXTURE }, () => {
	/** @type {Awaited<ReturnType<typeof buildClassIndex>>} */
	let index;
	let ms = 0;
	before(async () => {
		const started = Date.now();
		index = await buildClassIndex({ configFile: path.join(FIXTURE, "tailwind.config.ts"), projectDir: FIXTURE });
		ms = Date.now() - started;
	});

	test("compiles the class list without the fallback, in reasonable time", () => {
		assert.equal(index.fallback, false, index.fallbackReason ?? "");
		assert.ok(index.entries.size > 1000);
		assert.ok(ms < 5000, `class index took ${ms} ms`);
	});

	test("plugin, preset and config classes with their sources", () => {
		assert.deepEqual(index.entries.get("max-w-content"), { decls: { "max-width": "47.25rem" }, source: "plugin" });
		assert.deepEqual(index.entries.get("max-w-modal-sm"), { decls: { "max-width": "606px" }, source: "preset" });
		assert.deepEqual(index.entries.get("w-container-m"), { decls: { width: "37.875rem" }, source: "config" });
		assert.equal(index.entries.get("card-shell")?.source, "plugin", "addComponents");
		assert.equal(index.entries.get("bg-gray-500")?.source, "preset", "a default class name with a preset value");
		assert.equal(index.entries.get("p-6")?.source, "tailwind");
		assert.equal(index.baseVars["--header-h-auth"], "72px", "addBase :root variables");
	});
});

describe("token matcher, Tailwind 3", { skip: fixtureReady ? false : NO_FIXTURE }, () => {
	/** @type {import("../skills/pixel-perfect/cli/src/figma/token-match.mjs").TokenMatcher} */
	let matcher;
	/** @type {import("../skills/pixel-perfect/cli/src/figma/token-match.mjs").TokenMatcher} */
	let dark;
	before(async () => {
		const { config, file, dir } = loadConfig(FIXTURE);
		matcher = /** @type {any} */ (await loadTokenMatcher({ config, configFile: file, dir }));
		dark = /** @type {any} */ (await loadTokenMatcher({ config, configFile: file, dir, colorScheme: "dark" }));
	});

	test("summary and policy", () => {
		assert.equal(matcher.kind, "tailwind3");
		assert.equal(matcher.summary.fallback, false);
		assert.deepEqual(matcher.summary.skippedColors, []);
		assert.deepEqual([...matcher.summary.sources].sort(), ["config", "plugin", "preset", "tailwind"]);
		assert.deepEqual(matcher.policy, { arbitrary: "allow", nearPx: 2, nearDeltaE: 3, driftAsWarn: true });
	});

	test("604px max-width is near 606px tokens from config and preset", () => {
		const match = matcher.matchLength("max-width", 604);
		assert.equal(match.kind, "near");
		const names = match.classes.map((c) => c.class);
		assert.ok(names.includes("max-w-modal-sm"));
		assert.ok(names.includes("max-w-container-m"));
		for (const c of match.classes) assert.deepEqual([c.px, c.delta], [606, 2]);
		assert.equal(match.classes.find((c) => c.class === "max-w-modal-sm")?.source, "preset");
	});

	test("exact lengths", () => {
		const width = matcher.matchLength("width", 606);
		assert.equal(width.kind, "exact");
		assert.equal(width.classes[0].class, "w-container-m");
		assert.equal(width.classes[0].source, "config");
		assert.equal(matcher.matchLength("max-width", 756).classes[0].class, "max-w-content");
		assert.equal(matcher.matchLength("height", 72).classes[0].class, "h-header-auth", "var(--header-h-auth) from addBase");
		assert.equal(matcher.matchLength("padding", 24).classes[0].class, "p-m", "preset name before Tailwind's p-6");
		assert.equal(matcher.matchLength("border-width", 1.5).classes[0].class, "border-m");
	});

	test("none still names the nearest tokens", () => {
		const match = matcher.matchLength("max-width", 437);
		assert.equal(match.kind, "none");
		assert.ok(match.classes.length > 0);
		assert.ok(match.classes.every((c) => typeof c.px === "number" && typeof c.delta === "number"));
	});

	test("font-size: the line-height a class also sets must match, or the leading class next to it overrides it", () => {
		const twoXs = matcher.matchLength("font-size", 10, { lineHeight: 14, letterSpacing: 0.1 });
		assert.equal(twoXs.classes[0].class, "text-2xs");
		assert.deepEqual(twoXs.classes[0].also, { "line-height": 14, "letter-spacing": 0.1 });
		assert.equal("overrides" in twoXs.classes[0], false);
		assert.equal(matcher.matchLength("font-size", 14, { lineHeight: 20 }).classes[0].class, "text-sm");
		// 14px/22px: text-sm brings 20px, and leading-[22px] after it wins. The size still has a token.
		const other = matcher.matchLength("font-size", 14, { lineHeight: 22 });
		assert.equal(other.kind, "exact");
		assert.equal(other.classes[0].class, "text-sm");
		assert.deepEqual(other.classes[0].overrides, ["line-height"]);
		assert.deepEqual(matcher.tokenize(["text-[14px]", "leading-[22px]"], { fontSize: 14, lineHeight: 22 }), ["text-sm", "text-spacing"], "the line-height keeps its own class");
		// A letter-spacing the class sets cannot be overridden that safely: text-2xs with another tracking is not offered.
		assert.notEqual(matcher.matchLength("font-size", 10, { lineHeight: 14, letterSpacing: 0.5 }).classes[0]?.class, "text-2xs");
		assert.equal(matcher.matchLength("line-height", 22).classes[0].class, "text-spacing", "plugin utility");
	});

	test("font-size is exact only when it is the same size: the check compares it exactly", () => {
		// 13.5px used to be "exactly" text-sm (14px), and the check then failed on the class the hint named.
		const half = matcher.matchLength("font-size", 13.5, { lineHeight: 20 });
		assert.equal(half.kind, "near");
		assert.equal(half.classes[0].class, "text-sm");
		assert.deepEqual(matcher.tokenize(["text-[13.5px]"], { fontSize: 13.5, lineHeight: 20 }), ["text-[13.5px]"]);
		assert.equal(matcher.matchLength("padding", 15.6).kind, "exact", "spacing keeps the 0.5px of its check tolerance");
	});

	test("colors resolve var() through tokens.css, per color scheme", () => {
		const text = matcher.matchColor("text", { r: 0x29, g: 0x2f, b: 0x35, a: 1 });
		assert.equal(text.kind, "exact");
		assert.deepEqual([text.classes[0].class, text.classes[0].hex, text.classes[0].source], ["text-text-primary", "#292F35", "preset"]);
		assert.equal(matcher.matchColor("bg", { r: 255, g: 255, b: 255, a: 1 }).classes[0].class, "bg-surface-primary", "project color before bg-white");
		const near = matcher.matchColor("text", { r: 0x2a, g: 0x2f, b: 0x37, a: 1 });
		assert.equal(near.kind, "near");
		assert.equal(near.classes[0].class, "text-text-primary");
		assert.equal(matcher.matchColor("bg", { r: 0, g: 0, b: 0, a: 0.5 }).classes[0].class, "bg-black/50");
		assert.equal(dark.matchColor("text", { r: 0xf5, g: 0xf6, b: 0xf8, a: 1 }).classes[0].class, "text-text-primary");
		assert.equal(dark.matchColor("text", { r: 0x29, g: 0x2f, b: 0x35, a: 1 }).classes[0]?.class === "text-text-primary", false);
	});

	test("commented --text: #000 in globals.scss is not a token", () => {
		const black = matcher.matchColor("text", { r: 0, g: 0, b: 0, a: 1 });
		assert.ok(black.classes.every((c) => c.class !== "text-text"));
	});

	test("without tokens.css the var() colors are reported as skipped", async () => {
		const { config, file, dir } = loadConfig(FIXTURE);
		const bare = await loadTokenMatcher({ config: { ...config, tokens: { ...config.tokens, css: [] } }, configFile: file, dir });
		assert.ok(bare?.summary.skippedColors.includes("text-primary"));
		assert.equal(bare?.matchColor("text", { r: 0x29, g: 0x2f, b: 0x35, a: 1 }).classes[0]?.class === "text-text-primary", false);
	});

	test("tokenize swaps exact arbitrary classes and drops what text-2xs already sets", () => {
		const out = matcher.tokenize(["w-[606px]", "max-w-[604px]", "p-[24px]", "text-[10px]", "leading-[14px]", "tracking-[0.1px]", "text-[#292F35]", "opacity-[0.5]"], {
			fontSize: 10,
			lineHeight: 14,
			letterSpacing: 0.1,
		});
		assert.deepEqual(out, ["w-container-m", "max-w-[604px]", "p-m", "text-2xs", "text-text-primary", "opacity-50"]);
	});

	test("typography variants from the package .d.ts", () => {
		assert.equal(matcher.typography?.component, "AcmeTypography");
		assert.ok(matcher.typography?.variants.includes("body-screen"));
		assert.equal(matcher.typography?.variantForStyle("Body text/Screen"), "body-screen");
	});

	test("spec.md: exact tokens in tw:, near: and component: lines", () => {
		const box = specNode({ id: "1:2", sizing: { ...specNode({}).sizing, maxWidth: 604 }, box: { x: 0, y: 0, width: 604, height: 72 }, fills: [{ type: "solid", color: { r: 255, g: 255, b: 255, a: 1 } }] });
		const text = specNode({ id: "1:3", name: "Title", type: "TEXT", kind: "text", box: { x: 0, y: 0, width: 300, height: 22 }, text: TEXT, styleNames: ["Body text/Screen"] });
		const spec = { frame: { name: "F", id: "1:1", url: "https://figma.test/f", width: 1280, height: 800, fileVersion: "1" }, nodes: [ROOT, box, text] };
		const md = renderSpecMarkdown(spec, { components: new Map(), tokens: matcher });
		assert.match(md, /tw: `[^`]*bg-surface-primary/);
		assert.ok(!/\btokens: /.test(md), "exact tokens are folded into the tw: line");
		assert.match(md, /near: [^\n]*max-width 604px → max-w-container-m \/ max-w-modal-sm = 606px \(\+2px\)/);
		assert.match(md, /near: [^\n]*width 604px → w-container-m = 606px \(\+2px\)/);
		assert.match(md, /component: `<AcmeTypography variant="body-screen">`/);
		assert.match(md, /tw: `[^`]*text-text-primary/, "the text color stays next to the component");
		assert.ok(!/font-size 14px/.test(md.split("1:3")[1] ?? ""), "the variant replaces the font-size suggestion");
		assert.match(md, /`near:` value → nearest token \(within 2px \/ ΔE 3\)/);
		assert.equal(classifyNode(box, ROOT, matcher).find((v) => v.property === "height")?.classes[0].class, "h-header-auth");
	});
});

describe("spec.md: roles, styles and repeats", { skip: fixtureReady ? false : NO_FIXTURE }, () => {
	/** @type {import("../skills/pixel-perfect/cli/src/figma/token-match.mjs").TokenMatcher} */
	let matcher;
	before(async () => {
		const { config } = loadConfig(FIXTURE);
		matcher = /** @type {any} */ (await loadTokenMatcher({ config, dir: FIXTURE }));
	});
	const render = (nodes) => renderSpecMarkdown({ frame: { name: "Frame", id: "1:1", url: "https://figma.com/x", width: 1280, height: 800, fileVersion: "1" }, nodes: [ROOT, ...nodes] }, { components: new Map(), tokens: matcher });

	test("a background in a text token's color is named as another role", () => {
		const box = specNode({ fills: [{ type: "solid", color: { r: 0x29, g: 0x2f, b: 0x35, a: 1 } }] });
		assert.equal(matcher.matchColor("bg", { r: 0x29, g: 0x2f, b: 0x35, a: 1 }).classes[0].misuse, "text");
		assert.match(render([box]), /other role: background-color #292F35 → bg-text-primary is a text token by its name/);
		const text = specNode({ id: "1:3", kind: "text", type: "TEXT", text: TEXT });
		assert.doesNotMatch(render([text]), /\n\s+other role:/, "text-text-primary on text is its own role");
	});

	test("the typography variant comes from the text style, never from the color style", () => {
		const title = { ...TEXT, size: 20, lineHeight: 28, weight: 600 };
		const node = specNode({ id: "1:3", kind: "text", type: "TEXT", text: title, styleNames: ["Text/Caption", "Titles/Title Section"], styleKinds: ["FILL", "TEXT"] });
		assert.match(render([node]), /component: `<AcmeTypography variant="title-section">`/);
		const onlyColor = specNode({ id: "1:3", kind: "text", type: "TEXT", text: title, styleNames: ["Text/Caption"], styleKinds: ["FILL"] });
		assert.doesNotMatch(render([onlyColor]), /\n\s+component:/);
		// A spec from an older kit has no kinds: every name is tried, as before.
		const old = specNode({ id: "1:3", kind: "text", type: "TEXT", text: title, styleNames: ["Titles/Title Section"] });
		assert.match(render([old]), /variant="title-section"/);
	});

	test("14px/22px: text-sm stays next to its own line-height class", () => {
		const node = specNode({ id: "1:3", kind: "text", type: "TEXT", text: TEXT });
		const md = render([node]);
		assert.match(md, /tw: `[^`]*\btext-sm\b/);
		assert.doesNotMatch(md, /text-\[14px\]/);
	});

	test("a copy of the first instance is one line; an instance with other content is written out", () => {
		const row = (id, y, label, repeatOf) => [
			specNode({ id, name: "Row", type: "INSTANCE", box: { x: 0, y, width: 100, height: 40 }, ...(repeatOf ? { repeatOf, required: false } : {}) }),
			specNode({ id: `I${id};9:9`, name: "Label", kind: "text", type: "TEXT", parentId: id, depth: 2, box: { x: 0, y, width: 100, height: 22 }, text: { ...TEXT, characters: label }, ...(repeatOf ? { repeatOf, required: false } : {}) }),
		];
		const md = render([...row("2:1", 0, "Item"), ...row("2:2", 50, "Item", "2:1"), ...row("2:3", 100, "Other", "2:1")]);
		assert.match(md, /- `2:2` \*\*Row\*\* · 100×40 @ 0,50 · repeat of `2:1` \(same component, same content, 2 layers\)/);
		assert.doesNotMatch(md, /`I2:2;9:9`/);
		assert.match(md, /`I2:3;9:9` \*\*Label\*\*.*"Other"/);
	});

	test("a very large spec says so and lists its sections", () => {
		const section = (n) => specNode({ id: `3:${n}`, name: `Section ${n}`, kind: "layout", required: false, box: { x: 0, y: n * 100, width: 1280, height: 100 } });
		const many = (n) => Array.from({ length: 200 }, (_, i) => specNode({ id: `4:${n}${i}`, name: `Card ${i}`, parentId: `3:${n}`, depth: 2, box: { x: i, y: n * 100, width: 10, height: 10 }, fills: [{ type: "solid", color: { r: 1, g: 2, b: 3, a: 1 } }] }));
		const md = render([section(1), ...many(1), section(2), ...many(2), section(3), ...many(3)]);
		assert.match(md, /This spec is large \(604 layers, about \d+ KB\)\. Read and build it one `## Section` at a time/);
		assert.match(md, /  - `3:1` Section 1: 201 layers\n  - `3:2` Section 2: 201 layers\n  - `3:3` Section 3: 201 layers\n\n## Root/);
		assert.doesNotMatch(render([section(1)]), /This spec is large/);
	});
});

describe("token matcher, Tailwind 4 (sandbox)", { skip: sandboxReady ? false : "sandbox/node_modules is not installed" }, () => {
	/** @type {import("../skills/pixel-perfect/cli/src/figma/token-match.mjs").TokenMatcher} */
	let matcher;
	before(async () => {
		const config = /** @type {any} */ ({ outDir: ".pixel-perfect", tokens: { ...DEFAULT_TOKENS, css: ["app/globals.css"] }, typography: null });
		matcher = /** @type {any} */ (await loadTokenMatcher({ config, dir: SANDBOX }));
	});

	test("@theme tokens, the spacing scale and Tailwind's default theme", () => {
		assert.equal(matcher.kind, "tailwind4");
		assert.equal(matcher.matchColor("bg", { r: 0x4f, g: 0x46, b: 0xe5, a: 1 }).classes[0].class, "bg-primary");
		assert.equal(matcher.matchColor("bg", { r: 0x4f, g: 0x46, b: 0xe5, a: 1 }).classes[0].source, "config");
		assert.equal(matcher.matchLength("padding", 24).classes[0].class, "p-6");
		assert.equal(matcher.matchLength("gap", 10).classes[0].class, "gap-2.5");
		assert.equal(matcher.matchLength("radius", 12).classes[0].class, "rounded-lg", "project --radius-lg overrides the default 8px");
		const radius = matcher.matchLength("radius", 8);
		assert.equal(radius.kind, "near");
		assert.equal(radius.classes[0].class, "rounded-md");
		assert.equal(matcher.matchLength("font-size", 20, { lineHeight: 28 }).classes[0].class, "text-xl", "default theme, source tailwind");
	});

	test("tokenize is not used for Tailwind 4 scaffold, but classify works on arbitrary classes", () => {
		assert.equal(matcher.classify("bg-[#0F1222]")?.classes[0].class, "bg-ink");
		assert.equal(matcher.classify("border-b-[1px]")?.classes[0].class, "border-b");
	});
});
