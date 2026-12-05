import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { createI18nIndex, describeContent, expandGlobs, flattenMessages, globToRegExp, loadI18n } from "../skills/pixel-perfect/cli/src/diff/i18n.mjs";

const tmpRoots = [];
const tempProject = (files) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-i18n-"));
	tmpRoots.push(dir);
	for (const [file, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		fs.writeFileSync(path.join(dir, file), typeof content === "string" ? content : JSON.stringify(content));
	}
	return dir;
};
after(() => {
	for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true });
});

describe("globs", () => {
	test("* stays inside a folder, ** spans folders", () => {
		assert.ok(globToRegExp("messages/*.json").test("messages/en.json"));
		assert.ok(!globToRegExp("messages/*.json").test("messages/en/common.json"));
		assert.ok(globToRegExp("locales/**/*.json").test("locales/en.json"));
		assert.ok(globToRegExp("locales/**/*.json").test("locales/en/auth/common.json"));
		assert.ok(globToRegExp("./src/**").test("src/a/b.json"));
		assert.ok(!globToRegExp("messages/*.json").test("messages/en.jsonx"));
	});

	test("files are found relative to the config folder; node_modules is skipped", () => {
		const dir = tempProject({
			"messages/en.json": {},
			"messages/de.json": {},
			"messages/readme.md": "x",
			"src/locales/en/auth.json": {},
			"node_modules/pkg/messages/en.json": {},
		});
		assert.deepEqual(expandGlobs(dir, ["messages/*.json"]), ["messages/de.json", "messages/en.json"]);
		assert.deepEqual(expandGlobs(dir, ["**/en.json"]), ["messages/en.json"]);
		assert.deepEqual(expandGlobs(dir, ["src/locales/**/*.json", "messages/en.json"]), ["messages/en.json", "src/locales/en/auth.json"]);
	});
});

describe("messages", () => {
	test("nested objects become dotted keys; non-strings are ignored", () => {
		assert.deepEqual(flattenMessages({ Page: { title: "Hi", nested: { deep: "Deep" }, count: 3 }, top: "Top" }), [
			{ key: "Page.title", value: "Hi" },
			{ key: "Page.nested.deep", value: "Deep" },
			{ key: "top", value: "Top" },
		]);
	});

	test("lookup: exact first, then ignoring case and whitespace, then simple placeholders", () => {
		const index = createI18nIndex([
			{ key: "a.upper", value: "OLD PASSWORD", file: "en.json" },
			{ key: "a.exact", value: "Old password", file: "en.json" },
			{ key: "a.hello", value: "Hello, {name}!", file: "en.json" },
			{ key: "a.plural", value: "{count, plural, one {# item} other {# items}}", file: "en.json" },
		]);
		assert.deepEqual(index.lookup("Old password").map((r) => r.key), ["a.exact"]);
		assert.deepEqual(index.lookup("  old   PASSWORD ").map((r) => r.key), ["a.upper", "a.exact"]);
		assert.deepEqual(index.lookup("Hello, Alex!").map((r) => r.key), ["a.hello"]);
		assert.deepEqual(index.lookup("3 items"), []);
	});

	test("messages with RegExp characters around a placeholder are indexed and matched", () => {
		// "Delete {name}?" used to become /^Delete .+??$/ and stop the whole check with a SyntaxError.
		const index = createI18nIndex([
			{ key: "a.delete", value: "Delete {name}?", file: "en.json" },
			{ key: "a.required", value: "* {field} is required", file: "en.json" },
			{ key: "a.ok", value: "Is this ok? {name}", file: "en.json" },
			{ key: "a.sum", value: "{a} + {b} (*)", file: "en.json" },
		]);
		assert.deepEqual(index.lookup("Delete Report.pdf?").map((r) => r.key), ["a.delete"]);
		assert.deepEqual(index.lookup("* Email is required").map((r) => r.key), ["a.required"]);
		assert.deepEqual(index.lookup("Is this ok? Bob").map((r) => r.key), ["a.ok"]);
		assert.deepEqual(index.lookup("1 + 2 (*)").map((r) => r.key), ["a.sum"]);
		assert.deepEqual(index.lookup("Delete"), []);
	});

	test("rich-text tags are markup; the page may change the case", () => {
		const index = createI18nIndex([
			{ key: "a.results", value: "<b>{count}</b> results", file: "en.json" },
			{ key: "a.terms", value: "I accept the <link>terms</link>", file: "en.json" },
			{ key: "a.hello", value: "Hello {name}", file: "en.json" },
		]);
		assert.deepEqual(index.lookup("12 results").map((r) => r.key), ["a.results"]);
		assert.deepEqual(index.lookup("I accept the terms").map((r) => r.key), ["a.terms"]);
		assert.deepEqual(index.lookup("HELLO BOB").map((r) => r.key), ["a.hello"]);
	});

	test("unreadable files are skipped with a note; the rest is indexed", () => {
		const dir = tempProject({
			"messages/en.json": { ChangePasswordPage: { old_password_label: "Old password" } },
			"messages/broken.json": "{ not json",
		});
		const index = loadI18n({ dir, globs: ["messages/*.json"] });
		assert.equal(index.entries, 1);
		assert.equal(index.notes.length, 1);
		assert.match(index.notes[0], /^messages\/broken\.json: skipped/);
		assert.deepEqual(index.lookup("Old password"), [{ key: "ChangePasswordPage.old_password_label", file: "messages/en.json" }]);
	});

	test("no globs: no index; globs without files: a note", () => {
		assert.equal(loadI18n({ dir: tempProject({}), globs: [] }), null);
		assert.match(loadI18n({ dir: tempProject({}), globs: ["messages/*.json"] }).notes[0], /matched no files/);
	});

	test("content hint: page text key, Figma text in no file", () => {
		const index = createI18nIndex([{ key: "Page.old", value: "Old password", file: "messages/en.json" }]);
		assert.equal(
			describeContent(index, { figmaText: "Current password", pageText: "Old password" }),
			'Translation to update: Page.old (messages/en.json) has "Old password", Figma has "Current password". Do not edit the text, the key or the message files: list it for the user under "Content and translations".',
		);
	});

	test("content hint: page text hardcoded", () => {
		const index = createI18nIndex([]);
		assert.match(describeContent(index, { figmaText: "A", pageText: "B" }), /^Page text "B" is in no message file \(hardcoded, or real data\)\. Do not edit/);
	});
});
