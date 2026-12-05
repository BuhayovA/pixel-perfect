import fs from "node:fs";
import path from "node:path";

/**
 * Message files (next-intl, i18next, vue-i18n JSON): which key a text on the page comes from, and whether the
 * Figma text exists as a value anywhere. Read once per check; no dependencies.
 * @typedef {{ key: string, value: string, file: string }} MessageEntry
 * @typedef {{ key: string, file: string }} MessageRef
 * @typedef {{ lookup: (text: string) => MessageRef[], files: string[], entries: number, notes: string[] }} I18nIndex
 */

const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", ".turbo"]);
const MAX_FILES = 500;

const toPosix = (p) => p.split(path.sep).join("/");
/** Every RegExp metacharacter; the glob code handles "*" and "?" before it calls this. */
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Glob → RegExp for a path relative to the config folder: "**" spans folders, "*" and "?" stay inside one.
 * @param {string} glob
 */
export const globToRegExp = (glob) => {
	let out = "";
	const g = toPosix(glob).replace(/^\.\//, "");
	for (let i = 0; i < g.length; i++) {
		const ch = g[i];
		if (ch === "*" && g[i + 1] === "*") {
			const slash = g[i + 2] === "/";
			out += slash ? "(?:.*/)?" : ".*";
			i += slash ? 2 : 1;
		} else if (ch === "*") out += "[^/]*";
		else if (ch === "?") out += "[^/]";
		else out += escapeRegExp(ch);
	}
	return new RegExp(`^${out}$`);
};

/** Leading folders without wildcards: the walk starts there instead of at the project root. */
const staticPrefix = (glob) => {
	const parts = toPosix(glob).replace(/^\.\//, "").split("/");
	const fixed = [];
	for (const part of parts.slice(0, -1)) {
		if (/[*?]/.test(part)) break;
		fixed.push(part);
	}
	return fixed.join("/");
};

const walk = (root, base, found) => {
	let entries;
	try {
		entries = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (found.length >= MAX_FILES) return;
		const full = path.join(root, entry.name);
		if (entry.isDirectory()) {
			if (!SKIP_DIRS.has(entry.name)) walk(full, base, found);
		} else if (entry.isFile()) found.push(toPosix(path.relative(base, full)));
	}
};

/**
 * Files matching the globs, relative to `dir`, sorted and without duplicates.
 * @param {string} dir folder of pp.config.json
 * @param {string[]} globs
 */
export const expandGlobs = (dir, globs) => {
	const files = new Set();
	for (const glob of globs) {
		if (!/[*?]/.test(glob)) {
			const rel = toPosix(glob).replace(/^\.\//, "");
			if (fs.existsSync(path.join(dir, rel))) files.add(rel);
			continue;
		}
		const pattern = globToRegExp(glob);
		const prefix = staticPrefix(glob);
		const found = [];
		walk(path.join(dir, prefix), dir, found);
		for (const file of found) if (pattern.test(file)) files.add(file);
	}
	return [...files].sort();
};

/**
 * Nested message objects become dotted keys: { Page: { title: "Hi" } } → "Page.title". Only strings are messages.
 * @param {unknown} value
 * @param {string} [prefix]
 * @returns {{ key: string, value: string }[]}
 */
export const flattenMessages = (value, prefix = "") => {
	if (typeof value === "string") return prefix ? [{ key: prefix, value }] : [];
	if (!value || typeof value !== "object") return [];
	return Object.entries(value).flatMap(([k, v]) => flattenMessages(v, prefix ? `${prefix}.${k}` : k));
};

const normalize = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

/** Rich-text tags of next-intl and i18next ("<b>{count}</b> results", "<0>Terms</0>") are markup, not page text. */
const stripTags = (text) => text.replace(/<\/?[A-Za-z0-9][\w-]*\s*\/?>/g, "");

/** "Hello, {name}" or "{{count}} items" matches real data in the placeholders; nested ICU (plural, select) does not. */
const placeholderPattern = (value) => {
	const single = value.replace(/\{\{([^{}]+)\}\}/g, "{$1}");
	if (!single.includes("{")) return null;
	// Nested braces are ICU plural/select: their wording depends on the data, so they are not matched.
	if (/\{[^{}]*\{/.test(single)) return null;
	const parts = single.split(/\{[^{}]+\}/);
	if (parts.length < 2 || !parts.join("").trim()) return null;
	// The page may change the case (text-transform), as the exact lookup already allows.
	try {
		return new RegExp(`^${parts.map((p) => escapeRegExp(p)).join(".+?")}$`, "si");
	} catch {
		// One odd message must not stop the check: it is just not matched by pattern.
		return null;
	}
};

/**
 * @param {MessageEntry[]} entries
 * @param {string[]} [notes]
 * @returns {I18nIndex}
 */
export const createI18nIndex = (entries, notes = []) => {
	/** @type {Map<string, MessageRef[]>} */
	const exact = new Map();
	/** @type {Map<string, MessageRef[]>} */
	const folded = new Map();
	/** @type {{ pattern: RegExp, ref: MessageRef }[]} */
	const patterns = [];
	const push = (map, key, ref) => {
		if (!map.has(key)) map.set(key, []);
		map.get(key).push(ref);
	};
	for (const entry of entries) {
		const value = normalize(entry.value);
		if (!value) continue;
		const ref = { key: entry.key, file: entry.file };
		push(exact, value, ref);
		push(folded, value.toLowerCase(), ref);
		// The same message as the page shows it, without rich-text tags.
		const plain = normalize(stripTags(value));
		if (plain && plain !== value) push(folded, plain.toLowerCase(), ref);
		const pattern = placeholderPattern(plain || value);
		if (pattern) patterns.push({ pattern, ref });
	}
	const lookup = (text) => {
		const value = normalize(text);
		if (!value) return [];
		const hit = exact.get(value) ?? folded.get(value.toLowerCase());
		if (hit) return hit;
		return patterns.filter((p) => p.pattern.test(value)).map((p) => p.ref);
	};
	return { lookup, files: [...new Set(entries.map((e) => e.file))], entries: entries.length, notes };
};

/**
 * Reads every JSON file the globs match. Unreadable or invalid files are skipped with a note.
 * @param {{ dir: string, globs: string[] }} options
 * @returns {I18nIndex | null} null when no globs are configured
 */
export const loadI18n = ({ dir, globs }) => {
	if (!globs?.length) return null;
	const notes = [];
	/** @type {MessageEntry[]} */
	const entries = [];
	const files = expandGlobs(dir, globs);
	if (!files.length) notes.push(`i18n.files (${globs.join(", ")}) matched no files`);
	for (const file of files) {
		if (!file.endsWith(".json")) {
			notes.push(`${file}: skipped (only JSON message files are read)`);
			continue;
		}
		try {
			const data = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
			entries.push(...flattenMessages(data).map((e) => ({ ...e, file })));
		} catch (error) {
			notes.push(`${file}: skipped (${String(error.message).split("\n")[0]})`);
		}
	}
	return createI18nIndex(entries, notes);
};

const MAX_REFS = 3;
const quote = (text) => `"${text.length > 60 ? `${text.slice(0, 57)}...` : text}"`;
const describeRefs = (refs) =>
	refs
		.slice(0, MAX_REFS)
		.map((r) => `${r.key} (${r.file})`)
		.join(", ") + (refs.length > MAX_REFS ? `, …and ${refs.length - MAX_REFS} more` : "");

/**
 * The i18n part of a content finding's hint.
 * @param {I18nIndex} index
 * @param {{ figmaText: string, pageText: string }} texts
 */
export const describeContent = (index, { figmaText, pageText }) => {
	const pageRefs = index.lookup(pageText);
	const figmaRefs = index.lookup(figmaText);
	// Translations are edited in the team's translation tool, never in code: the agent only names the keys.
	const noEdit = "Do not edit the text, the key or the message files: list it for the user under \"Content and translations\".";
	if (!pageRefs.length) {
		const figmaPart = figmaRefs.length ? ` Figma text ${quote(figmaText)} is the value of ${describeRefs(figmaRefs)}.` : "";
		return `Page text ${quote(pageText)} is in no message file (hardcoded, or real data).${figmaPart} ${noEdit}`;
	}
	const pageKeys = new Set(pageRefs.map((r) => r.key));
	const otherKeys = figmaRefs.filter((r) => !pageKeys.has(r.key));
	const update = `Translation to update: ${describeRefs(pageRefs)} has ${quote(pageText)}, Figma has ${quote(figmaText)}.`;
	const other = otherKeys.length ? ` Figma text is already the value of ${describeRefs(otherKeys)}: the page may need that key instead (ask the user).` : "";
	return `${update}${other} ${noEdit}`;
};
