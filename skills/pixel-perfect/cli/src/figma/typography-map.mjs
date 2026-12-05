import fs from "node:fs";
import path from "node:path";
import { findPackageDir } from "../commands/tokens.mjs";
import { ConfigError, readJson } from "../util.mjs";

/**
 * Figma text style → variant of the project's typography component (pp.config.json "typography").
 * Variants come from the component's .d.ts (string literal union, const array, const object keys or enum);
 * a Figma style name maps by name rules, and an overrides file { "<Figma style name>": "<variant>" } wins over them.
 *
 * @typedef {{ variant: string, via: "override" | "rule", weightSuffix?: string }} StyleMatch
 * @typedef {{
 *   component: string, prop: string, variants: string[], files: string[], overridesFile: string | null,
 *   problems: string[], variantForStyle: (styleName: string) => string | null, matchStyle: (styleName: string) => StyleMatch | null,
 * }} TypographyMap
 */

const MAX_FILES = 4000;
const SKIPPED_DIRS = new Set(["node_modules", ".git"]);
const TYPE_ROOTS = ["dist/types", "types", "dist", "lib", "build", "."];

/** All .d.ts files below `dir` (breadth-first, capped), without nested node_modules. */
const listDts = (dir) => {
	/** @type {string[]} */
	const out = [];
	const queue = [dir];
	while (queue.length && out.length < MAX_FILES) {
		const current = queue.shift();
		if (!current) break;
		let entries = [];
		try {
			entries = fs.readdirSync(current, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory() && !SKIPPED_DIRS.has(entry.name)) queue.push(full);
			else if (entry.isFile() && /\.d\.[mc]?ts$/.test(entry.name)) out.push(full);
		}
	}
	return out;
};

/**
 * .d.ts files that describe the component: <Component>.types.d.ts, <Component>.constants.d.ts, <Component>.d.ts and
 * files in a folder named after it; otherwise every .d.ts that mentions the component name.
 * @param {{ component: string, from: string | null }} typography
 * @param {string} dir folder of pp.config.json
 * @returns {{ files: string[], problem: string | null }}
 */
export const findTypographySources = (typography, dir) => {
	const { component, from } = typography;
	if (!from) return { files: [], problem: `"typography.from" is not set: name the package ("@acme/uikit") or the .d.ts file that declares the ${component} props.` };
	const local = path.resolve(dir, from);
	if (/\.(d\.)?[mc]?tsx?$/.test(from) || (fs.existsSync(local) && fs.statSync(local).isFile())) {
		if (!fs.existsSync(local)) return { files: [], problem: `typography.from points to a missing file: ${from}` };
		// Constants often sit next to the types file (AcmeTypography.constants.d.ts).
		const siblings = fs
			.readdirSync(path.dirname(local))
			.filter((f) => /\.d\.[mc]?ts$|\.tsx?$/.test(f))
			.map((f) => path.join(path.dirname(local), f));
		return { files: [...new Set([local, ...siblings])], problem: null };
	}
	const pkgDir = findPackageDir(from, dir);
	if (!pkgDir) return { files: [], problem: `typography.from: package "${from}" is not installed (no node_modules/${from}/package.json).` };
	const root = TYPE_ROOTS.map((r) => path.join(pkgDir, r)).find((r) => fs.existsSync(r)) ?? pkgDir;
	const all = listDts(root);
	const own = all.filter((f) => {
		const base = path.basename(f);
		return base.startsWith(`${component}.`) || path.basename(path.dirname(f)) === component;
	});
	if (own.length) return { files: own, problem: null };
	const mentioning = all.filter((f) => fs.readFileSync(f, "utf8").includes(component));
	if (mentioning.length) return { files: mentioning, problem: null };
	return { files: [], problem: `no .d.ts in ${path.relative(dir, root) || root} mentions ${component}.` };
};

const STRING_LITERAL = /^(["'])((?:\\.|(?!\1).)*)\1$/;

/** Text from `start` up to the first `;` (or `,` when `stopAtComma`) outside brackets; returns the text and the end index. */
const readTypeExpression = (text, start, stopAtComma = false) => {
	let depth = 0;
	let quote = null;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (quote) {
			if (ch === "\\") i++;
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") quote = ch;
		else if ("{[(<".includes(ch)) depth++;
		else if ("}])>".includes(ch) && !(ch === ">" && text[i - 1] === "=")) {
			if (depth === 0) return { expr: text.slice(start, i), end: i };
			depth--;
		} else if (depth === 0 && (ch === ";" || (stopAtComma && ch === ",") || (ch === "\n" && /^\s*(export|declare|type|interface|import)\b/.test(text.slice(i + 1))))) {
			return { expr: text.slice(start, i), end: i };
		}
	}
	return { expr: text.slice(start), end: text.length };
};

/** Splits at a separator character that is not inside brackets or strings. */
const splitTopLevel = (expr, separator) => {
	const parts = [];
	let depth = 0;
	let quote = null;
	let last = 0;
	for (let i = 0; i < expr.length; i++) {
		const ch = expr[i];
		if (quote) {
			if (ch === "\\") i++;
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") quote = ch;
		else if ("{[(<".includes(ch)) depth++;
		else if ("}])>".includes(ch) && !(ch === ">" && expr[i - 1] === "=")) depth--;
		else if (depth === 0 && ch === separator) {
			parts.push(expr.slice(last, i));
			last = i + 1;
		}
	}
	parts.push(expr.slice(last));
	return parts.map((p) => p.trim()).filter(Boolean);
};

/** { readonly "body-screen": "p"; bodyLarge: "body-large" } → keys and string-literal values. */
const objectMembers = (expr) => {
	const body = expr.trim().replace(/^\{|\}$/g, "");
	return splitTopLevel(body.replace(/,(?=\s*(?:readonly\s+)?["'\w$]+\??\s*:)/g, ";"), ";").flatMap((member) => {
		const m = /^(?:readonly\s+)?(["']?)([^"':?]+)\1\??\s*:\s*([\s\S]+)$/.exec(member);
		if (!m) return [];
		const value = STRING_LITERAL.exec(m[3].trim());
		return [{ key: m[2].trim(), value: value ? value[2] : null }];
	});
};

/**
 * Declarations of a set of .d.ts sources: type aliases, consts (with their type), enums and interfaces.
 * @param {{ file: string, text: string }[]} sources
 */
const collectDeclarations = (sources) => {
	/** @type {Map<string, string>} */
	const types = new Map();
	/** @type {Map<string, string>} */
	const consts = new Map();
	/** @type {Map<string, string[]>} */
	const enums = new Map();
	for (const { text } of sources) {
		for (const m of text.matchAll(/\btype\s+([A-Za-z_$][\w$]*)(?:<[^=]*>)?\s*=\s*/g)) {
			types.set(m[1], readTypeExpression(text, (m.index ?? 0) + m[0].length).expr);
		}
		for (const m of text.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*:\s*/g)) {
			consts.set(m[1], readTypeExpression(text, (m.index ?? 0) + m[0].length).expr);
		}
		for (const m of text.matchAll(/\benum\s+([A-Za-z_$][\w$]*)\s*\{([^}]*)\}/g)) {
			const values = splitTopLevel(m[2], ",").map((member) => {
				const [name, value] = member.split("=").map((s) => s.trim());
				return STRING_LITERAL.exec(value ?? "")?.[2] ?? name.replace(/^["']|["']$/g, "");
			});
			enums.set(m[1], values);
		}
	}
	return { types, consts, enums };
};

/** String literals a type expression stands for, following aliases, typeof consts and enums (depth-limited). */
const resolveLiterals = (expr, decls, depth = 0) => {
	if (depth > 6) return [];
	const clean = expr.trim().replace(/^readonly\s+/, "").replace(/^\(([\s\S]*)\)$/, "$1").trim();
	const parts = splitTopLevel(clean, "|");
	if (parts.length > 1) return parts.flatMap((p) => resolveLiterals(p, decls, depth + 1));
	const literal = STRING_LITERAL.exec(clean);
	if (literal) return [literal[2]];
	// (typeof X)[number] → elements of a readonly tuple or array
	const element = /^\(?typeof\s+([\w$.]+)\)?\s*\[\s*number\s*\]$/.exec(clean);
	if (element) {
		const tuple = decls.consts.get(element[1].split(".").pop() ?? "") ?? "";
		const inner = /\[([\s\S]*)\]/.exec(tuple.replace(/^readonly\s+/, ""));
		return inner ? splitTopLevel(inner[1], ",").flatMap((p) => resolveLiterals(p, decls, depth + 1)) : [];
	}
	// keyof typeof X → keys of a const object
	const keys = /^keyof\s+typeof\s+([\w$.]+)$/.exec(clean);
	if (keys) return objectMembers(decls.consts.get(keys[1].split(".").pop() ?? "") ?? "").map((m) => m.key);
	// (typeof X)[keyof typeof X] or ValueOf<typeof X> → string values of a const object
	const values = /^\(?typeof\s+([\w$.]+)\)?\s*\[\s*keyof\s+typeof\s+\1\s*\]$/.exec(clean) ?? /^\w*Value\w*<\s*typeof\s+([\w$.]+)\s*>$/.exec(clean);
	if (values) return objectMembers(decls.consts.get(values[1].split(".").pop() ?? "") ?? "").flatMap((m) => (m.value === null ? [] : [m.value]));
	const name = /^([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*))?$/.exec(clean);
	if (name) {
		const key = name[2] ?? name[1];
		if (decls.enums.has(key)) return decls.enums.get(key) ?? [];
		if (decls.types.has(key)) return resolveLiterals(decls.types.get(key) ?? "", decls, depth + 1);
	}
	return [];
};

/**
 * Variant names of a component prop from .d.ts sources. Looks at `<prop>?: <type>` first (in the component's props),
 * then at type aliases and consts whose name contains the prop name ("Variant", "VARIANTS").
 * @param {{ file: string, text: string }[]} sources
 * @param {string} component
 * @param {string} prop
 * @returns {string[]}
 */
export const extractVariants = (sources, component, prop) => {
	const decls = collectDeclarations(sources);
	const unique = (list) => [...new Set(list.filter((v) => v.trim()))];
	const propPattern = new RegExp(`(?:^|[\\s;{,])(?:readonly\\s+)?["']?${prop}["']?\\??\\s*:\\s*`, "g");
	// The component's own files first, so a "variant" prop of another component does not win.
	const ordered = [...sources].sort((a, b) => Number(!path.basename(a.file).startsWith(component)) - Number(!path.basename(b.file).startsWith(component)));
	for (const { text } of ordered) {
		for (const m of text.matchAll(propPattern)) {
			const { expr } = readTypeExpression(text, (m.index ?? 0) + m[0].length, true);
			const found = unique(resolveLiterals(expr, decls));
			if (found.length) return found;
		}
	}
	const named = new RegExp(prop, "i");
	for (const [name, expr] of decls.types) {
		if (!named.test(name)) continue;
		const found = unique(resolveLiterals(expr, decls));
		if (found.length) return found;
	}
	for (const [name, expr] of decls.consts) {
		if (!named.test(name)) continue;
		const tuple = /^\s*(?:readonly\s+)?\[([\s\S]*)\]\s*$/.exec(expr);
		const found = unique(tuple ? splitTopLevel(tuple[1], ",").flatMap((p) => resolveLiterals(p, decls)) : objectMembers(expr).map((m) => m.key));
		if (found.length) return found;
	}
	return [];
};

const slug = (text) =>
	text
		.normalize("NFKD")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
/** "body-screen", "bodyScreen" and "body_screen" compare equal. */
const normalizeKey = (text) => text.toLowerCase().replace(/[^a-z0-9]/g, "");
const WEIGHT_SUFFIX = /-(thin|hairline|extra-?light|ultra-?light|light|regular|normal|book|medium|semi-?bold|demi-?bold|bold|extra-?bold|ultra-?bold|heavy|black|italic)$/;

/**
 * Candidates for one Figma style name, best first: "Body text/Body Large" → body-large; "Body text/Screen" → body-screen;
 * "Titles/Title Section" → title-section; then the last segment alone and the full name.
 */
export const styleNameCandidates = (styleName) => {
	const segments = styleName
		.split("/")
		.map((s) => s.trim())
		.filter(Boolean);
	if (!segments.length) return [];
	const last = slug(segments[segments.length - 1]);
	const groupWord = segments.length > 1 ? slug(segments[0].split(/\s+/)[0] ?? "") : "";
	const groupWords = groupWord ? [...new Set([groupWord, groupWord.replace(/(?:es|s)$/, ""), groupWord.replace(/s$/, "")])].filter(Boolean) : [];
	const lastWords = last.split("-");
	const candidates = [
		...(groupWords.some((w) => lastWords.includes(w)) ? [last] : []),
		...groupWords.map((w) => `${w}-${last}`),
		last,
		slug(segments.join(" ")),
	];
	return [...new Set(candidates.filter(Boolean))];
};

/**
 * @param {string[]} variants
 * @param {Record<string, string>} overrides Figma style name → variant
 * @returns {(styleName: string) => StyleMatch | null}
 */
export const createStyleMatcher = (variants, overrides = {}) => {
	const byKey = new Map(variants.map((v) => [normalizeKey(v), v]));
	const overrideByName = new Map(Object.entries(overrides).map(([name, variant]) => [name.trim().toLowerCase(), variant]));
	return (styleName) => {
		if (typeof styleName !== "string" || !styleName.trim()) return null;
		const override = overrides[styleName] ?? overrideByName.get(styleName.trim().toLowerCase());
		if (override) return { variant: override, via: "override" };
		const candidates = styleNameCandidates(styleName);
		for (const candidate of candidates) {
			const variant = byKey.get(normalizeKey(candidate));
			if (variant) return { variant, via: "rule" };
		}
		// "Body Default Semi-Bold" without such a variant: the base variant plus a weight the variant may not have.
		for (const candidate of candidates) {
			let base = candidate;
			let suffix = "";
			while (WEIGHT_SUFFIX.test(base)) {
				suffix = `${base.match(WEIGHT_SUFFIX)?.[1] ?? ""}${suffix ? `-${suffix}` : ""}`;
				base = base.replace(WEIGHT_SUFFIX, "");
			}
			const variant = base !== candidate ? byKey.get(normalizeKey(base)) : undefined;
			if (variant) return { variant, via: "rule", weightSuffix: suffix };
		}
		return null;
	};
};

/** Overrides file: { "<Figma style name>": "<variant>" }. Missing file = no overrides. */
const readOverrides = (file) => {
	if (!file || !fs.existsSync(file)) return {};
	let raw;
	try {
		raw = readJson(file);
	} catch (error) {
		throw new ConfigError(`${file} is not valid JSON: ${String(error.message).split("\n")[0]}`);
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.values(raw).some((v) => typeof v !== "string")) {
		throw new ConfigError(`${file} must look like { "<Figma text style name>": "<variant>" }.`);
	}
	return raw;
};

/**
 * @param {{ typography: import("../config.mjs").TypographyConfig, dir: string, outDir?: string }} input
 *   overrides default to <outDir>/typography.json when typography.overrides is not set
 * @returns {TypographyMap}
 */
export const loadTypographyMap = ({ typography, dir, outDir = ".pixel-perfect" }) => {
	const { files, problem } = findTypographySources(typography, dir);
	const sources = files.map((file) => ({ file, text: fs.readFileSync(file, "utf8") }));
	const variants = extractVariants(sources, typography.component, typography.prop);
	const overridesFile = typography.overrides ? path.resolve(dir, typography.overrides) : path.join(dir, outDir, "typography.json");
	const overrides = readOverrides(overridesFile);
	const problems = [
		...(problem ? [problem] : []),
		...(files.length && !variants.length ? [`no string variants found for ${typography.component} "${typography.prop}" in ${files.map((f) => path.relative(dir, f)).join(", ")}`] : []),
		...(variants.length ? Object.entries(overrides).filter(([, v]) => !variants.includes(v)).map(([name, v]) => `override "${name}" → "${v}" is not a ${typography.component} variant`) : []),
	];
	const matchStyle = createStyleMatcher(variants, overrides);
	return {
		component: typography.component,
		prop: typography.prop,
		variants,
		files,
		overridesFile: fs.existsSync(overridesFile) ? overridesFile : null,
		problems,
		matchStyle,
		variantForStyle: (styleName) => matchStyle(styleName)?.variant ?? null,
	};
};

/** "@acme/uikit/index.css" → "@acme/uikit", "pkg/x.css" → "pkg". */
export const packageNameOf = (specifier) => {
	const parts = specifier.replace(/^~/, "").split("/");
	return parts.slice(0, specifier.replace(/^~/, "").startsWith("@") ? 2 : 1).join("/");
};

/**
 * Typography components in the UI kits the global stylesheet imports (a folder or .d.ts named *Typography*),
 * for init and doctor to suggest "typography" in pp.config.json.
 * @param {string} dir
 * @param {string[]} packages package names
 * @returns {{ component: string, from: string }[]}
 */
export const findTypographyCandidates = (dir, packages) =>
	[...new Set(packages)].flatMap((name) => {
		const pkgDir = findPackageDir(name, dir);
		if (!pkgDir) return [];
		const root = TYPE_ROOTS.map((r) => path.join(pkgDir, r)).find((r) => fs.existsSync(r)) ?? pkgDir;
		const components = new Set(
			listDts(root)
				.map((f) => /^([A-Z][A-Za-z0-9]*Typography[A-Za-z0-9]*)(?:\.|$)/.exec(path.basename(f))?.[1] ?? /^([A-Z][A-Za-z0-9]*Typography)$/.exec(path.basename(path.dirname(f)))?.[1])
				.filter((c) => typeof c === "string"),
		);
		return [...components].map((component) => ({ component, from: name }));
	});
