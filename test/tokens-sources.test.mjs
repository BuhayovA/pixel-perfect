import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { cssLengthPx, readCssTokens, readStylesheetFacts, readThemeVariableNames, resolveRemPx } from "../skills/pixel-perfect/cli/src/commands/tokens.mjs";
import { DEFAULT_TOKENS } from "../skills/pixel-perfect/cli/src/config.mjs";
import { equalColorTokens } from "../skills/pixel-perfect/cli/src/figma/spec-md.mjs";
import { loadTokenMatcher } from "../skills/pixel-perfect/cli/src/figma/token-match.mjs";
import { buildTailwind3Index } from "../skills/pixel-perfect/cli/src/figma/tokenize.mjs";

// Token sources of real projects that the reference fixtures do not have: shadcn's calc() radius scale, tokens that
// share one value, next/font variables, another rem base, variables outside @theme, Tailwind 3 without its config.

/** @param {Record<string, string>} files */
const tempProject = (files) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-token-sources-"));
	for (const [rel, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), content);
	}
	return dir;
};
const matcherFor = (dir, tokens = {}, extra = {}) => loadTokenMatcher({ config: /** @type {any} */ ({ outDir: ".pixel-perfect", tokens: { ...DEFAULT_TOKENS, css: ["app/globals.css"], ...tokens }, typography: null, ...extra }), dir });
const rgb = (hex) => {
	const n = parseInt(hex.slice(1), 16);
	return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
};

const SHADCN = `
@import "tailwindcss";
:root {
	--radius: 0.5rem;
	--background: #ffffff;
	--card: #ffffff;
	--popover: #ffffff;
	--foreground: #0a0a0a;
	--primary-foreground: #ffffff;
	--border: #e5e5e5;
	--input: #e5e5e5;
	--color-plain: #00ff00;
}
@theme inline {
	--radius-sm: calc(var(--radius) - 4px);
	--radius-md: calc(var(--radius) - 2px);
	--radius-lg: var(--radius);
	--radius-xl: calc(var(--radius) + 4px);
	--color-background: var(--background);
	--color-card: var(--card);
	--color-popover: var(--popover);
	--color-foreground: var(--foreground);
	--color-primary-foreground: var(--primary-foreground);
	--color-border: var(--border);
	--color-input: var(--input);
	--font-sans: var(--font-geist-sans);
	--font-mono: "IBM Plex Mono", monospace;
}
`;

describe("cssLengthPx", () => {
	test("plain lengths and calc() over px and rem", () => {
		assert.equal(cssLengthPx("12px"), 12);
		assert.equal(cssLengthPx("0.75rem"), 12);
		assert.equal(cssLengthPx("calc(0.5rem - 2px)"), 6);
		assert.equal(cssLengthPx("calc(0.625rem + 4px)"), 14);
		assert.equal(cssLengthPx("calc((1rem + 2px) / 2)"), 9);
		assert.equal(cssLengthPx("calc(0.25rem * 4)"), 16);
		assert.equal(cssLengthPx("0.75rem", 10), 7.5);
	});

	test("what is not a length stays null", () => {
		for (const value of ["1.5", "auto", "calc(100% - 2px)", "calc(1.5 / 1.125)", "calc(infinity * 1px)", "calc(var(--x) - 2px)", "calc(2px * 2px)", "1em"]) assert.equal(cssLengthPx(value), null, value);
	});
});

describe("M6: calc() tokens (shadcn radius scale)", () => {
	const dir = tempProject({ "app/globals.css": SHADCN });

	test("Tailwind 4 @theme", async () => {
		const m = await matcherFor(dir);
		assert.equal(m.matchLength("radius", 6).kind, "exact");
		assert.equal(m.matchLength("radius", 6).classes[0].class, "rounded-md");
		assert.equal(m.matchLength("radius", 4).classes[0].class, "rounded-sm");
		assert.equal(m.matchLength("radius", 12).classes[0].class, "rounded-xl");
		assert.deepEqual(m.tokenize(["rounded-[6px]"]), ["rounded-md"]);
	});

	test("token list and the Tailwind 3 theme index", () => {
		const tokens = readCssTokens([path.join(dir, "app/globals.css")]);
		assert.equal(tokens.find((t) => t.name === "--radius-md").px, 6);
		const index = buildTailwind3Index({ borderRadius: { lg: "var(--radius)", md: "calc(var(--radius) - 2px)", sm: "calc(var(--radius) - 4px)" } }, { "--radius": "0.5rem" });
		assert.equal(index.lengths.borderRadius.get(6), "md");
		assert.equal(index.lengths.borderRadius.get(4), "sm");
	});
});

describe("M7: tokens with one value", () => {
	const dir = tempProject({ "app/globals.css": SHADCN });

	test("a token named for another use comes last and is marked", async () => {
		const m = await matcherFor(dir);
		const text = m.matchColor("text", rgb("#ffffff"));
		assert.equal(text.classes[0].class, "text-primary-foreground", "the text token, not text-card");
		assert.equal(text.classes.find((c) => c.class === "text-card").misuse, "bg");
		const bg = m.matchColor("bg", rgb("#ffffff"));
		assert.equal(bg.classes.at(-1).class, "bg-primary-foreground");
		assert.equal(bg.classes.at(-1).misuse, "text");
		assert.equal(m.matchColor("bg", rgb("#0a0a0a")).classes[0].misuse, "text", "the only token with this color is a text token");
	});

	test("equal tokens of the right use are all named; the Figma color style picks one", async () => {
		const m = await matcherFor(dir);
		const value = m.classify("bg-[#FFFFFF]");
		assert.deepEqual(equalColorTokens(value).map((c) => c.class), ["bg-card", "bg-popover", "bg-background"]);
		const styled = m.classify("bg-[#FFFFFF]", { styleNames: ["Surface/Popover"] });
		assert.equal(styled.classes[0].class, "bg-popover");
		assert.equal(styled.classes[0].byStyle, true);
		assert.deepEqual(equalColorTokens(styled), []);
		assert.deepEqual(equalColorTokens(m.classify("border-[#E5E5E5]")).map((c) => c.class), ["border-input", "border-border"]);
	});
});

describe("M11: where utilities come from", () => {
	test("a variable outside @theme is not a utility", async () => {
		const dir = tempProject({ "app/globals.css": SHADCN });
		assert.deepEqual([...readThemeVariableNames([path.join(dir, "app/globals.css")])].filter((n) => n.startsWith("--color-")).length, 7);
		const m = await matcherFor(dir);
		assert.equal(m.matchColor("bg", rgb("#00ff00")).kind, "none");
	});

	test("without any @theme every --color-* still counts (plain CSS variables project)", async () => {
		const dir = tempProject({ "app/globals.css": ":root { --color-brand: #00ff00; }" });
		assert.equal((await matcherFor(dir)).matchColor("bg", rgb("#00ff00")).classes[0].class, "bg-brand");
	});

	test("next/font: the family behind --font-sans is read from the variable's name", async () => {
		const m = await matcherFor(tempProject({ "app/globals.css": SHADCN }));
		assert.deepEqual(m.tokenize(["font-['Geist']", "font-['IBM_Plex_Mono']", "font-['Inter']"]), ["font-sans", "font-mono", "font-['Inter']"]);
	});

	test("Tailwind 4 step utilities: leading-5, opacity-50", async () => {
		const m = await matcherFor(tempProject({ "app/globals.css": SHADCN }));
		assert.equal(m.matchLength("line-height", 20, { fontSize: 15 }).classes[0].class, "leading-5");
		assert.deepEqual(m.tokenize(["opacity-[0.5]", "opacity-[0.125]"]), ["opacity-50", "opacity-[0.125]"]);
	});

	test("Tailwind 3 without tokens.tailwindConfig: no made-up step classes, and a note", async () => {
		const dir = tempProject({ "app/globals.css": ":root { --color-brand: #00ff00; }", "node_modules/tailwindcss/package.json": JSON.stringify({ name: "tailwindcss", version: "3.4.17" }) });
		const m = await matcherFor(dir);
		assert.equal(m.matchLength("width", 1440).kind, "none", "w-360 does not exist in Tailwind 3");
		assert.equal(m.matchLength("padding", 17).kind, "none");
		assert.match(m.summary.notes.join("\n"), /tailwindcss 3 is installed but "tokens\.tailwindConfig" is not set/);
	});

	test("@config in the stylesheet is named: its JavaScript theme is not read", async () => {
		const dir = tempProject({ "app/globals.css": '@import "tailwindcss";\n@config "../tailwind.config.js";\n@theme { --color-brand: #00ff00; }' });
		assert.equal(readStylesheetFacts([path.join(dir, "app/globals.css")]).jsConfig, "../tailwind.config.js");
		assert.match((await matcherFor(dir)).summary.notes.join("\n"), /@config "\.\.\/tailwind\.config\.js"/);
	});
});

describe("M10: rem base", () => {
	const css = (root) => `${root}\n@theme { --radius-lg: 0.8rem; --text-body: 1.6rem; --text-body--line-height: 2.4rem; }`;

	test("html { font-size: 62.5% } makes 1rem 10px", async () => {
		const dir = tempProject({ "app/globals.css": css("html { font-size: 62.5%; }") });
		assert.deepEqual(resolveRemPx({}, [path.join(dir, "app/globals.css")]), { remPx: 10, source: "css" });
		const m = await matcherFor(dir);
		assert.equal(m.summary.remPx, 10);
		assert.match(m.summary.notes.join("\n"), /1rem is 10px/);
		assert.equal(m.matchLength("radius", 8).classes[0].class, "rounded-lg");
		assert.equal(m.matchLength("font-size", 16, { lineHeight: 24 }).classes[0].class, "text-body");
		assert.equal(m.matchLength("padding", 10).classes[0].class, "p-4", "the spacing step is 0.25rem = 2.5px");
	});

	test('"tokens.remPx" wins; the default stays 16', async () => {
		const dir = tempProject({ "app/globals.css": css("html { font-size: 62.5%; }") });
		assert.equal((await matcherFor(dir, { remPx: 20 })).matchLength("radius", 16).classes[0].class, "rounded-lg");
		const plain = tempProject({ "app/globals.css": css(":root { --x: 1px; }") });
		assert.deepEqual(resolveRemPx({}, [path.join(plain, "app/globals.css")]), { remPx: 16, source: "default" });
		assert.equal((await matcherFor(plain)).matchLength("radius", 12.8).classes[0].class, "rounded-lg");
	});

	test("a font-size on another selector is not the root font size", () => {
		const dir = tempProject({ "app/globals.css": "body { font-size: 14px; }\n.card { font-size: 62.5%; }" });
		assert.equal(readStylesheetFacts([path.join(dir, "app/globals.css")]).rootFontSize, null);
	});
});

describe("C2: exact means the check passes with the token", () => {
	test("the limit follows the tolerances of pp.config.json", async () => {
		const dir = tempProject({ "app/globals.css": "@theme { --text-sm: 0.875rem; --radius-lg: 0.5rem; }" });
		const strict = await matcherFor(dir);
		assert.equal(strict.matchLength("font-size", 13.5).kind, "near");
		assert.equal(strict.matchLength("font-size", 14).kind, "exact");
		assert.equal(strict.matchLength("radius", 7.6).kind, "exact", "radius tolerance is 0.5px");
		const loose = await matcherFor(dir, {}, { tolerances: { fontSize: 0.5, radius: 0.1 } });
		assert.equal(loose.matchLength("font-size", 13.5).kind, "exact", "a project that accepts 0.5px gets the token");
		assert.equal(loose.matchLength("radius", 7.6).kind, "near", "a stricter project does not");
	});
});
