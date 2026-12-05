// Run: node sandbox/fixtures/tw3/check-mapping.mjs
// Part A needs no install: it feeds a hand-written resolved theme to the matcher.
// Part B loads tailwind.config.js through the project's own tailwindcss/resolveConfig and runs only when
// tailwindcss 3 is resolvable from this folder (symlink or copy a project's node_modules next to it).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadTailwindTheme, parseChannelColor, readCssTokens } from "../../../cli/src/commands/tokens.mjs";
import { findComponentHint, parseComponentMap, renderSpecMarkdown } from "../../../cli/src/figma/spec-md.mjs";
import { buildTailwind3Index, tokenizeClasses } from "../../../cli/src/figma/tokenize.mjs";
import { readJson } from "../../../cli/src/util.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const cssTokens = readCssTokens([path.join(here, "tokens.css")]);
const cssVars = Object.fromEntries(cssTokens.map((t) => [t.name, t.value]));

// 1. shadcn / Tailwind 3 channel variables.
const token = (name) => cssTokens.find((t) => t.name === name);
assert.deepEqual(token("--primary").color, { r: 15, g: 23, b: 41, a: 1 });
assert.equal(token("--primary").channels, "hsl");
assert.deepEqual(token("--brand").color, { r: 59, g: 130, b: 246, a: 1 });
assert.equal(token("--brand").channels, "rgb");
assert.deepEqual(token("--accent-hue").color, { r: 15, g: 23, b: 41, a: 1 });
assert.deepEqual(token("--primary").value, "222 47% 11%", "first declaration wins over .dark");
assert.equal(token("--radius").px, 8);
assert.equal(parseChannelColor("300 1 1"), null);
assert.equal(parseChannelColor("12 34 5%"), null);
console.log("ok  channel variables");

// 2. Matching rules, shared by the hand-written theme and the real resolved one.
const assertMapping = (index, label) => {
	const t = (...classes) => tokenizeClasses(classes, index);
	assert.deepEqual(t("bg-[#0F1729]"), ["bg-primary"]);
	assert.deepEqual(t("bg-[#FFFFFF]"), ["bg-background"], "project color beats Tailwind white");
	assert.deepEqual(t("bg-[#3B82F6]"), ["bg-brand"], "project color beats blue-500");
	assert.deepEqual(t("text-[#020817]"), ["text-foreground"]);
	assert.deepEqual(t("border-[#E2E8F0]"), ["border-border"]);
	assert.deepEqual(t("text-[#F59E0B]"), ["text-accent"]);
	assert.deepEqual(t("bg-[#123456]"), ["bg-[#123456]"], "no exact color, keep raw");
	assert.deepEqual(t("bg-[rgba(59,130,246,0.5)]"), ["bg-brand/50"]);
	assert.deepEqual(t("bg-[rgba(59,130,246,0.37)]"), ["bg-[rgba(59,130,246,0.37)]"], "no opacity step 37 in the theme");
	assert.deepEqual(t("p-[24px]", "px-[20px]", "py-[10px]", "gap-[12px]", "pt-[72px]"), ["p-6", "px-5", "py-2.5", "gap-3", "pt-18"]);
	assert.deepEqual(t("p-[13px]", "mt-[-4px]"), ["p-[13px]", "mt-[-4px]"]);
	assert.deepEqual(t("rounded-[12px]", "rounded-[4px]", "rounded-[9999px]", "rounded-tl-[12px]"), ["rounded-xl", "rounded", "rounded-full", "rounded-tl-xl"]);
	assert.deepEqual(t("rounded-[8px]"), ["rounded-lg"], "var(--radius) resolves from tokens.css");
	assert.deepEqual(t("rounded-[6px]"), ["rounded-[6px]"], "md is calc(), never emit a class that does not match");
	assert.deepEqual(t("border-[1px]", "border-t-[2px]"), ["border", "border-t-2"]);
	assert.deepEqual(t("text-[14px]", "leading-[20px]"), ["text-sm"], "size and line height both match");
	assert.deepEqual(t("text-[16px]", "leading-[24px]"), ["text-base"]);
	assert.deepEqual(t("text-[15px]", "leading-[22px]"), ["text-body"]);
	assert.deepEqual(t("text-[14px]", "leading-[22px]"), ["text-[14px]", "leading-[22px]"], "line height differs: keep both");
	assert.deepEqual(t("text-[40px]", "leading-[48px]"), ["text-[40px]", "leading-[48px]"], "display tuple has letterSpacing");
	assert.deepEqual(t("leading-[20px]"), ["leading-5"]);
	assert.deepEqual(t("font-['Inter']", "font-['JetBrains_Mono']", "font-['Poppins']"), ["font-sans", "font-mono", "font-['Poppins']"]);
	assert.deepEqual(t("opacity-[0.5]", "opacity-[0.37]"), ["opacity-50", "opacity-[0.37]"]);
	assert.deepEqual(t("flex", "font-medium", "w-[328px]"), ["flex", "font-medium", "w-[328px]"]);
	assert.ok(index.skippedColors.includes("ghost"), "color with an undeclared variable is skipped");
	assert.ok(!index.colors.bg.some((c) => c.utility === "ghost"));
	console.log(`ok  mapping (${label})`);
};

/** Shape of tailwindcss/resolveConfig output for tailwind.config.js, reduced to what the matcher reads. */
const spacing = { 0: "0px", px: "1px", 0.5: "0.125rem", 1: "0.25rem", 2: "0.5rem", 2.5: "0.625rem", 3: "0.75rem", 4: "1rem", 5: "1.25rem", 6: "1.5rem", 18: "4.5rem", gutter: "20px" };
const colors = {
	white: "#fff",
	"blue-500": "#3b82f6",
	"slate-200": "#e2e8f0",
	"amber-500": "#f59e0b",
	transparent: "transparent",
	border: "hsl(var(--border))",
	background: "hsl(var(--background))",
	foreground: "hsl(var(--foreground))",
	primary: { DEFAULT: "hsl(var(--primary))", foreground: "hsl(var(--primary-foreground))" },
	brand: "rgb(var(--brand) / <alpha-value>)",
	accent: { DEFAULT: "#F59E0B", 600: "#D97706" },
	ghost: "hsl(var(--ghost))",
};
const handTheme = {
	colors,
	spacing,
	borderRadius: { none: "0px", sm: "0.125rem", DEFAULT: "0.25rem", md: "calc(var(--radius) - 2px)", lg: "var(--radius)", xl: "0.75rem", full: "9999px" },
	borderWidth: { DEFAULT: "1px", 0: "0px", 2: "2px", 4: "4px" },
	opacity: { 0: "0", 50: "0.5", 100: "1" },
	lineHeight: { none: "1", 5: "1.25rem", 6: "1.5rem" },
	fontSize: {
		sm: ["0.875rem", { lineHeight: "1.25rem" }],
		base: ["1rem", { lineHeight: "1.5rem" }],
		body: ["15px", { lineHeight: "22px" }],
		display: ["40px", { lineHeight: "48px", letterSpacing: "-0.02em" }],
	},
	fontFamily: { sans: ["Inter", "ui-sans-serif", "system-ui"], mono: ["JetBrains Mono", "ui-monospace"] },
};
const defaultColorKeys = new Set(["white", "blue-500", "slate-200", "amber-500"]);
assertMapping(buildTailwind3Index(handTheme, cssVars, defaultColorKeys), "hand-written resolved theme");

// 3. Flattening names: primary.DEFAULT → primary, gray.500 → gray-500, nested deeper joins with "-".
const flat = buildTailwind3Index({ colors: { primary: { DEFAULT: "#111111", dark: { 500: "#222222" } }, gray: { 500: "#333333" } } });
assert.deepEqual(flat.colors.bg.map((c) => c.utility), ["primary", "primary-dark-500", "gray-500"]);
console.log("ok  palette flattening");

// 4. Component hints.
const spec = readJson(path.join(here, ".pixel-perfect", "card", "spec.json"));
const components = parseComponentMap(readJson(path.join(here, "pp.config.json")).components);
const md = renderSpecMarkdown(spec, { components });
assert.equal(md.split("\n").filter((l) => l.includes("use <Button>")).length, 1);
assert.ok(md.includes('use <Button> from "@/components/ui/button"'));
assert.equal(findComponentHint({ type: "INSTANCE", name: "Primary CTA", componentSetName: "button" }, components)?.name, "Button", "set name wins over a renamed layer, case-insensitive");
assert.equal(findComponentHint({ type: "FRAME", name: "Button" }, components), null, "a plain frame is not an instance");
assert.equal(renderSpecMarkdown(spec, { components: new Map() }).includes("use <"), false);
assert.throws(() => parseComponentMap({ Button: { name: "Button" } }), /needs string "import" and "name"/);
console.log("ok  component hints");

// 5. Real resolveConfig, only when Tailwind 3 is installed next to the fixture.
const req = createRequire(path.join(here, "x.cjs"));
let installed = null;
try {
	installed = req.resolve("tailwindcss/resolveConfig");
} catch {
	console.log("skip real resolveConfig: tailwindcss is not resolvable from sandbox/fixtures/tw3 (install or symlink node_modules)");
}
if (installed) {
	const { theme, defaultColorKeys: defaults, version } = await loadTailwindTheme(path.join(here, "tailwind.config.js"), here);
	assertMapping(buildTailwind3Index(theme, cssVars, defaults), `tailwindcss ${version}`);
}
