import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createStyleMatcher, extractVariants, loadTypographyMap, styleNameCandidates } from "../skills/pixel-perfect/cli/src/figma/typography-map.mjs";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tw3");
const TYPOGRAPHY = { component: "AcmeTypography", prop: "variant", from: "@acme/uikit", overrides: null };

/** The five Figma text style names of the real fix run. */
const STYLES = {
	"Body text/Screen": "body-screen",
	"Titles/Title Section": "title-section",
	"Body text/Body Large": "body-large",
	"Body text/Body Default": "body-default",
	"Body text/Body Default Semi-Bold": "body-default-semi-bold",
};

describe("typography variants from .d.ts", () => {
	test("the fixture package: (typeof CONST)[number] through a type alias", () => {
		const map = loadTypographyMap({ typography: TYPOGRAPHY, dir: FIXTURE });
		assert.deepEqual(map.problems, []);
		assert.deepEqual(map.variants, ["title-page", "title-section", "body-screen", "body-large", "body-default", "body-default-semi-bold", "caption"]);
		for (const [style, variant] of Object.entries(STYLES)) assert.equal(map.variantForStyle(style), variant, style);
		assert.equal(map.variantForStyle("Nope/Thing"), null);
	});

	test("string union, enum, keyof typeof and value-of objects", () => {
		const text = [
			'export type Size = "s" | "m";',
			"export interface XProps { size?: Size; variant?: (typeof OBJ)[keyof typeof OBJ]; tone?: keyof typeof OBJ; kind: Kind }",
			'export declare const OBJ: { readonly bodyScreen: "body-screen"; readonly titlePage: "title-page" };',
			'export declare enum Kind { A = "kind-a", B = "kind-b" }',
		].join("\n");
		const sources = [{ file: "X.types.d.ts", text }];
		assert.deepEqual(extractVariants(sources, "X", "size"), ["s", "m"]);
		assert.deepEqual(extractVariants(sources, "X", "variant"), ["body-screen", "title-page"]);
		assert.deepEqual(extractVariants(sources, "X", "tone"), ["bodyScreen", "titlePage"]);
		assert.deepEqual(extractVariants(sources, "X", "kind"), ["kind-a", "kind-b"]);
	});

	test("falls back to a type alias named after the prop", () => {
		const sources = [{ file: "Y.d.ts", text: 'export type TypographyVariant = "h1" | "body";\nexport declare const Y: (props: any) => unknown;' }];
		assert.deepEqual(extractVariants(sources, "Y", "variant"), ["h1", "body"]);
	});
});

describe("Figma style name → variant", () => {
	test("candidates follow the naming rules", () => {
		assert.deepEqual(styleNameCandidates("Body text/Screen"), ["body-screen", "screen", "body-text-screen"]);
		assert.equal(styleNameCandidates("Body text/Body Large")[0], "body-large");
		assert.equal(styleNameCandidates("Titles/Title Section")[0], "title-section");
	});

	test("a weight suffix without its own variant maps to the base variant", () => {
		const match = createStyleMatcher(["body-default", "bodyLarge"]);
		assert.deepEqual(match("Body text/Body Default Semi-Bold"), { variant: "body-default", via: "rule", weightSuffix: "semi-bold" });
		assert.deepEqual(match("Body text/Body Large"), { variant: "bodyLarge", via: "rule" }, "camelCase variant names match too");
	});

	test("the overrides file wins over the rules", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-typography-"));
		const overrides = path.join(dir, "typography.json");
		fs.writeFileSync(overrides, JSON.stringify({ "Body text/Screen": "caption" }));
		const map = loadTypographyMap({ typography: { ...TYPOGRAPHY, overrides }, dir: FIXTURE });
		assert.deepEqual(map.matchStyle("Body text/Screen"), { variant: "caption", via: "override" });
		assert.equal(map.variantForStyle("Body text/Body Large"), "body-large");
	});

	test("missing package or from is a problem, not a crash", () => {
		assert.ok(loadTypographyMap({ typography: { ...TYPOGRAPHY, from: "@nope/kit" }, dir: FIXTURE }).problems[0].includes("not installed"));
		assert.ok(loadTypographyMap({ typography: { ...TYPOGRAPHY, from: null }, dir: FIXTURE }).problems[0].includes("typography.from"));
	});
});
