import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { findPackageCssImports, readCssTokens, readCssVariables, resolveTokenFiles, stripCssComments } from "../skills/pixel-perfect/cli/src/commands/tokens.mjs";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tw3");
const GLOBALS = path.join(FIXTURE, "app", "globals.scss");

/** Writes `files` ({ "rel/path": "content" }) into a fresh temp folder and returns its path. */
const tempProject = (files) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-tokens-css-"));
	for (const [rel, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), content);
	}
	return dir;
};

describe("stripCssComments", () => {
	test("drops SCSS line comments and block comments", () => {
		const out = stripCssComments("a { //    --text: #000;\n --b: 1px; /* --c: 2px; */ }");
		assert.ok(!out.includes("--text"));
		assert.ok(!out.includes("--c"));
		assert.ok(out.includes("--b: 1px;"));
	});

	test("keeps // inside strings and url()", () => {
		const css = 'a { b: url("https://x.test/a.png"); c: url(//cdn.test/n.png); d: "a//b"; e: url(\'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg"/>\'); }';
		assert.equal(stripCssComments(css), css);
	});
});

describe("readCssVariables", () => {
	test("follows @import of a package stylesheet and ignores commented variables", () => {
		const vars = readCssVariables([GLOBALS]);
		assert.equal(vars["--text-primary"], "#292f35", "from @acme/uikit/index.css through the package exports map");
		assert.equal(vars["--text"], undefined, "a // comment must not be read");
		assert.equal(vars["--legacy-accent"], undefined);
		assert.equal(vars["--block-comment"], undefined);
		assert.equal(vars["--brand-accent"], "#4f46e5");
		assert.equal(vars["--page-bg"], "#ffffff", ".light scope, not the commented #ff0000");
		assert.equal(vars["--hero-image"], 'url("https://example.com/hero.png")');
		assert.match(vars["--icon-mask"], /^url\("data:image\/svg\+xml;utf8,<svg xmlns='http:\/\/www\.w3\.org\/2000\/svg'\/>"\)$/);
	});

	test("dark scheme picks .dark values and falls back to light", () => {
		const vars = readCssVariables([GLOBALS], { colorScheme: "dark" });
		assert.equal(vars["--text-primary"], "#f5f6f8");
		assert.equal(vars["--page-bg"], "#0b0d10");
		assert.equal(vars["--color-gray-500"], "#6b7280", "no dark value: the light one");
	});

	test("[data-theme] and prefers-color-scheme scopes", () => {
		const dir = tempProject({
			"t.css": ":root { --a: #111111; --b: #222222; }\n[data-theme=dark] { --a: #999999; }\n@media (prefers-color-scheme: dark) { :root { --b: #888888; } }\n.card { --c: #333333; }",
		});
		const file = path.join(dir, "t.css");
		assert.deepEqual(readCssVariables([file]), { "--a": "#111111", "--b": "#222222", "--c": "#333333" });
		assert.deepEqual(readCssVariables([file], { colorScheme: "dark" }), { "--a": "#999999", "--b": "#888888", "--c": "#333333" });
	});

	test("relative Sass partials, ~package imports and skipped tailwindcss", () => {
		const dir = tempProject({
			"styles/main.scss": '@import "tailwindcss";\n@import "vars";\n@import "~kit/tokens.css";\n',
			"styles/_vars.scss": ":root { --x: 4px; }",
			"node_modules/kit/package.json": '{ "name": "kit" }',
			"node_modules/kit/tokens.css": ":root { --y: 8px; }",
		});
		const vars = readCssVariables([path.join(dir, "styles/main.scss")]);
		assert.equal(vars["--x"], "4px");
		assert.equal(vars["--y"], "8px");
	});

	test("readCssTokens resolves var() chains for the chosen scheme", () => {
		const dir = tempProject({ "t.css": ":root { --base: #ffffff; --surface: var(--base); }\n.dark { --base: #000000; }" });
		const dark = readCssTokens([path.join(dir, "t.css")], { colorScheme: "dark" });
		assert.deepEqual(dark.find((t) => t.name === "--surface")?.color, { r: 0, g: 0, b: 0, a: 1 });
	});
});

describe("token file entries", () => {
	test("package specifiers and paths resolve, missing ones are reported", () => {
		const { files, missing } = resolveTokenFiles(["@acme/uikit/index.css", "app/globals.scss", "app/missing.css"], FIXTURE);
		assert.equal(files.length, 2);
		assert.ok(files[0].endsWith(path.join("acme-uikit", "dist", "index.css")));
		assert.deepEqual(missing, ["app/missing.css"]);
	});

	test("package @import of the global stylesheet is found for init and doctor", () => {
		assert.deepEqual(findPackageCssImports(FIXTURE), [{ stylesheet: path.join("app", "globals.scss"), specifiers: ["@acme/uikit/index.css"] }]);
	});
});
