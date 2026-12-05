import fs from "node:fs";
import path from "node:path";
import {
	cssLengthPx,
	findPackageDir,
	parseChannelColor,
	parseCssColor,
	readCssVariables,
	readStylesheetFacts,
	readThemeVariableNames,
	resolveCssVars,
	resolveRemPx,
	resolveTailwindConfigPath,
	resolveTokenFiles,
} from "../commands/tokens.mjs";
import { DEFAULT_TOLERANCES } from "../config.mjs";
import { deltaE2000, toHex } from "../diff/color.mjs";
import { round } from "../util.mjs";
import { buildClassIndex } from "./class-index.mjs";
import { cssHints } from "./css-hints.mjs";
import { loadTypographyMap } from "./typography-map.mjs";

/**
 * Figma values → project token classes, for Tailwind 3 (class index of the project's own Tailwind) and
 * Tailwind 4 (@theme variables in tokens.css). Used by tokens, spec, scaffold, check and doctor.
 *
 * @typedef {"preset" | "config" | "plugin" | "tailwind"} TokenSource
 * @typedef {{ class: string, px: number, delta: number, source: TokenSource, also?: Record<string, number | string>, overrides?: string[] }} LengthClass
 *   overrides: properties in `also` whose value differs from the node's, where a class next to it sets the node's value (text-sm with leading-[22px])
 * @typedef {{ class: string, hex: string, deltaE: number, source: TokenSource, misuse?: "text" | "bg" | "border", byStyle?: boolean }} ColorClass
 *   misuse: the role the token's name says it has when it is another one than the use ("text-primary" as a background);
 *   byStyle: the token is named like the node's Figma color style
 * @typedef {{ kind: "exact" | "near" | "none", classes: LengthClass[] }} LengthMatch  for "none", classes are the closest tokens (outside the near limit)
 * @typedef {{ kind: "exact" | "near" | "none", classes: ColorClass[] }} ColorMatch
 * @typedef {{
 *   fontSize?: number, lineHeight?: number, letterSpacing?: number, fontWeight?: number, width?: number, height?: number,
 *   styleNames?: string[],
 * }} MatchContext  other values of the same node: a class that also sets them counts only when they match too;
 *   styleNames: the node's Figma styles, a color token named like one of them wins among equal colors
 * @typedef {{
 *   property: string, use?: "text" | "bg" | "border", figma: string, arbitrary: string,
 *   kind: "exact" | "near" | "none", classes: (LengthClass | ColorClass)[],
 * }} ClassifiedValue
 * @typedef {{
 *   kind: "tailwind3" | "tailwind4",
 *   matchLength: (property: string, px: number, context?: MatchContext) => LengthMatch,
 *   matchColor: (use: "text" | "bg" | "border", color: { r: number, g: number, b: number, a: number }, context?: MatchContext) => ColorMatch,
 *   classify: (arbitraryClass: string, context?: MatchContext) => ClassifiedValue | null,
 *   tokenize: (classes: string[], context?: MatchContext) => string[],
 *   typography: null | import("./typography-map.mjs").TypographyMap,
 *   policy: { arbitrary: "allow" | "forbid", nearPx: number, nearDeltaE: number, driftAsWarn: boolean },
 *   summary: {
 *     classes: number, sources: string[], skippedColors: string[], fallback: boolean,
 *     fallbackReason: string | null, bySource: Record<string, number>, ms: number,
 *     tailwindConfig: string | null, tailwindVersion: string | null, cssFiles: string[], missingCss: string[],
 *     remPx?: number, remPxSource?: "config" | "css" | "default", notes?: string[],
 *   },
 * }} TokenMatcher
 */

const EXACT_PX = 0.5;
const EXACT_DELTA_E = 0.5;
/**
 * Exact and near limits for properties where 0.5px / nearPx are too coarse: a letter-spacing of 0 is not "exact"
 * for 0.4px, and a 1px border is not the 1.5px one. Other properties use EXACT_PX and policy.nearPx.
 */
const EXACT_PX_BY_PROPERTY = { "letter-spacing": 0.05, "border-width": 0.25, "border-top": 0.25, "border-right": 0.25, "border-bottom": 0.25, "border-left": 0.25 };
const NEAR_PX_CAP = { "letter-spacing": 0.1, "border-width": 1, "border-top": 1, "border-right": 1, "border-bottom": 1, "border-left": 1 };

/** The check tolerance (pp.config.json "tolerances") that judges a matcher property on the page. */
const toleranceKey = (property) => {
	if (property === "font-size") return "fontSize";
	if (property === "line-height") return "lineHeight";
	if (property === "letter-spacing") return "letterSpacing";
	if (property.startsWith("radius")) return "radius";
	if (property.startsWith("border")) return "borderWidth";
	if (/^(padding|margin|gap)/.test(property)) return "spacing";
	return "size";
};

/**
 * Largest difference that still counts as the token having "exactly" the Figma value. It is never wider than the
 * tolerance of the check: a token called exact must pass the check when the page uses it. Font size is compared
 * exactly by the check, so 13.5px is not text-sm (14px).
 * @param {string} property matcher property, side names without "-width"
 * @param {Record<string, number>} tolerances
 */
const exactLimitFor = (property, tolerances) => {
	const base = EXACT_PX_BY_PROPERTY[property] ?? EXACT_PX;
	const tolerance = tolerances[toleranceKey(property)];
	// A tolerance of 0 still allows float noise (0.875rem × 16).
	return typeof tolerance === "number" ? Math.min(base, Math.max(tolerance, 0.01)) : base;
};
/** How close a value the class also sets must be to the node's own value (text-sm also sets line-height 20px). */
const COMPANION_TOLERANCE = { "line-height": 0.5, "letter-spacing": 0.05, "font-weight": 0, width: 0.5, height: 0.5 };
const SOURCE_RANK = { config: 0, plugin: 0, preset: 1, tailwind: 2 };
const MAX_CLASSES = 8;
/** Closest tokens listed for a value without an exact or near token. */
const NEAREST_FOR_NONE = 3;

const sides = (prefix, cssPrefix, suffix = "") => ({
	[`${prefix}-top`]: { props: [`${cssPrefix}-top${suffix}`] },
	[`${prefix}-right`]: { props: [`${cssPrefix}-right${suffix}`] },
	[`${prefix}-bottom`]: { props: [`${cssPrefix}-bottom${suffix}`] },
	[`${prefix}-left`]: { props: [`${cssPrefix}-left${suffix}`] },
});

/**
 * Matcher property → CSS properties its classes set, all to one value, and the properties they may set besides.
 * "padding" is p-* (all sides); "padding-x", "padding-top", ... are px-*, pt-*, ...
 * @type {Record<string, { props: string[], also?: string[] }>}
 */
const LENGTH_PROPERTIES = {
	width: { props: ["width"], also: ["height"] },
	"min-width": { props: ["min-width"] },
	"max-width": { props: ["max-width"] },
	height: { props: ["height"], also: ["width"] },
	"min-height": { props: ["min-height"] },
	"max-height": { props: ["max-height"] },
	padding: { props: ["padding"] },
	"padding-x": { props: ["padding-left", "padding-right"] },
	"padding-y": { props: ["padding-top", "padding-bottom"] },
	...sides("padding", "padding"),
	margin: { props: ["margin"] },
	"margin-x": { props: ["margin-left", "margin-right"] },
	"margin-y": { props: ["margin-top", "margin-bottom"] },
	...sides("margin", "margin"),
	gap: { props: ["gap"] },
	"gap-x": { props: ["column-gap"] },
	"gap-y": { props: ["row-gap"] },
	radius: { props: ["border-radius"] },
	"radius-tl": { props: ["border-top-left-radius"] },
	"radius-tr": { props: ["border-top-right-radius"] },
	"radius-br": { props: ["border-bottom-right-radius"] },
	"radius-bl": { props: ["border-bottom-left-radius"] },
	"border-width": { props: ["border-width"] },
	...sides("border", "border", "-width"),
	"font-size": { props: ["font-size"], also: ["line-height", "letter-spacing", "font-weight"] },
	"line-height": { props: ["line-height"], also: ["letter-spacing"] },
	"letter-spacing": { props: ["letter-spacing"] },
};
// Side names in the contract style: "border-top-width" is the CSS name, so keep both spellings.
for (const side of ["top", "right", "bottom", "left"]) LENGTH_PROPERTIES[`border-${side}-width`] = LENGTH_PROPERTIES[`border-${side}`];

const COLOR_PROPERTIES = { text: "color", bg: "background-color", border: "border-color" };

/** Arbitrary class prefix (as cssHints writes it) → matcher property. */
const ARBITRARY_LENGTH = {
	w: "width",
	"min-w": "min-width",
	"max-w": "max-width",
	h: "height",
	"min-h": "min-height",
	"max-h": "max-height",
	p: "padding",
	px: "padding-x",
	py: "padding-y",
	pt: "padding-top",
	pr: "padding-right",
	pb: "padding-bottom",
	pl: "padding-left",
	m: "margin",
	mx: "margin-x",
	my: "margin-y",
	mt: "margin-top",
	mr: "margin-right",
	mb: "margin-bottom",
	ml: "margin-left",
	gap: "gap",
	"gap-x": "gap-x",
	"gap-y": "gap-y",
	rounded: "radius",
	"rounded-tl": "radius-tl",
	"rounded-tr": "radius-tr",
	"rounded-br": "radius-br",
	"rounded-bl": "radius-bl",
	border: "border-width",
	"border-t": "border-top",
	"border-r": "border-right",
	"border-b": "border-bottom",
	"border-l": "border-left",
	text: "font-size",
	leading: "line-height",
	tracking: "letter-spacing",
};
const ARBITRARY_COLOR = { text: "text", bg: "bg", border: "border" };

/** Tailwind 4 spacing utilities (any multiple of a quarter step is a valid class): matcher property → class prefix. */
const SPACING_PREFIX = Object.fromEntries(Object.entries(ARBITRARY_LENGTH).filter(([prefix]) => /^(w|min-w|max-w|h|min-h|max-h|p[xytrbl]?|m[xytrbl]?|gap(-[xy])?)$/.test(prefix)).map(([prefix, property]) => [property, prefix]));

/** Tailwind 4 border width utilities by matcher property. */
const BORDER_PREFIX = {
	"border-width": "border",
	"border-top": "border-t",
	"border-right": "border-r",
	"border-bottom": "border-b",
	"border-left": "border-l",
	"border-top-width": "border-t",
	"border-right-width": "border-r",
	"border-bottom-width": "border-b",
	"border-left-width": "border-l",
};

/** @typedef {{ px: number } | { em: number } | { ratio: number }} Length */

/**
 * "1.5rem" → { px: 24 }, "0.025em" → { em }, "1.25" → { ratio }, "calc(1.5 / 1.125)" → { ratio },
 * "calc(0.5rem - 2px)" → { px: 6 } (shadcn's radius scale); null for %, auto and calc that is not a length.
 * @param {unknown} value @param {number} [remPx] px of 1rem
 */
const parseLength = (value, remPx = 16) => {
	if (typeof value === "number") return Number.isFinite(value) ? { px: value } : null;
	if (typeof value !== "string") return null;
	const v = value.trim();
	const calc = /^calc\(\s*(-?[\d.]+)\s*([*/])\s*(-?[\d.]+)\s*\)$/.exec(v);
	if (calc) return { ratio: calc[2] === "*" ? Number(calc[1]) * Number(calc[3]) : Number(calc[1]) / Number(calc[3]) };
	const m = /^(-?\d*\.?\d+)(px|rem|em)?$/.exec(v);
	if (!m) {
		const px = v.startsWith("calc(") ? cssLengthPx(v, remPx) : null;
		return px === null ? null : { px };
	}
	const n = Number(m[1]);
	if (m[2] === "px") return { px: n };
	if (m[2] === "rem") return { px: n * remPx };
	if (m[2] === "em") return { em: n };
	return n === 0 ? { px: 0 } : { ratio: n };
};

/** A length in px; em and unitless line-heights need the font size. */
const lengthPx = (length, property, fontSize) => {
	if (!length) return null;
	if ("px" in length) return length.px;
	if (typeof fontSize !== "number") return null;
	if ("em" in length) return length.em * fontSize;
	return property === "line-height" ? length.ratio * fontSize : null;
};

const contextValue = (context, property) => {
	const camel = property.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
	const value = context?.[camel] ?? context?.[property];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
};

const parseColor = (text) => parseCssColor(text) ?? parseChannelColor(text)?.color ?? null;

const formatStep = (n) => String(round(n, 4));

/**
 * @typedef {{ class: string, value: Length, also: Record<string, Length | number | null>, source: TokenSource }} LengthEntry
 * @typedef {{ class: string, color: { r: number, g: number, b: number, a: number }, alphaCapable: boolean, source: TokenSource }} ColorEntry
 * @typedef {{
 *   lengths: Map<string, LengthEntry[]>, colors: Record<string, ColorEntry[]>, families: { class: string, first: string, variable?: string, source: TokenSource }[],
 *   opacity: { class: string, value: number }[], alphaSuffix: (alpha: number) => string | null,
 *   spacing: { px: number, source: TokenSource } | null, skippedColors: string[],
 * }} Tables
 */

const firstFamily = (value) =>
	String(value ?? "")
		.split(",")[0]
		.trim()
		.replace(/^["']|["']$/g, "")
		.toLowerCase();

const alnum = (text) => String(text ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * next/font puts the family behind a variable that only exists at runtime (--font-sans: var(--font-inter)), so the
 * family name cannot be read. The variable's own name usually says it: "--font-geist-sans" → "geistsans".
 * @param {unknown} raw unresolved font-family value
 * @returns {string | null}
 */
const fontVariableKey = (raw) => {
	const m = /^\s*var\(\s*--font-([A-Za-z0-9_-]+)/.exec(String(raw ?? ""));
	return m ? alnum(m[1]) : null;
};

/** Whether a font utility stands for a Figma family: by its first family, or by the name of its next/font variable. */
const familyMatches = (entry, family) => {
	if (entry.first) return entry.first === family;
	const key = alnum(family);
	return Boolean(entry.variable) && key.length >= 3 && (entry.variable === key || entry.variable.startsWith(key));
};

/** What a color token is for, by the words of its name; null when the name does not say. "on-primary" and "*-foreground" are text. */
const TOKEN_ROLE_WORDS = {
	text: /(?:^|-)(?:text|foreground|fg|ink|content|label|heading|title|link|icon)(?:-|$)|(?:^|-)on-/,
	bg: /(?:^|-)(?:bg|background|surface|fill|card|popover|canvas|layer|overlay|page|panel|paper)(?:-|$)/,
	border: /(?:^|-)(?:border|outline|ring|stroke|divider|separator|input|line)(?:-|$)/,
};

/** @param {string} name token name without the utility prefix @returns {Set<"text" | "bg" | "border">} */
const tokenRoles = (name) => {
	if (/(?:^|-)(?:foreground|fg)(?:-|$)|(?:^|-)on-/.test(name)) return new Set(["text"]);
	return new Set(/** @type {("text" | "bg" | "border")[]} */ (Object.keys(TOKEN_ROLE_WORDS)).filter((role) => TOKEN_ROLE_WORDS[role].test(name)));
};

/**
 * Tables from the Tailwind 3 class index: a class enters a property's table when its declarations set exactly that
 * property (plus allowed companions), with var() resolved through tokens.css and the :root variables of addBase.
 * @param {import("./class-index.mjs").ClassIndex} index
 * @param {Record<string, string>} cssVars
 * @param {number} [remPx] px of 1rem
 * @returns {Tables}
 */
const tailwind3Tables = (index, cssVars, remPx = 16) => {
	const length = (value) => parseLength(value, remPx);
	/** @type {Map<string, LengthEntry[]>} */
	const lengths = new Map(Object.keys(LENGTH_PROPERTIES).map((p) => [p, []]));
	/** @type {Record<string, ColorEntry[]>} */
	const colors = { text: [], bg: [], border: [] };
	const families = [];
	const opacity = [];
	const skipped = new Set();
	const vars = { ...index.baseVars, ...cssVars };
	for (const [cls, entry] of index.entries) {
		const local = Object.fromEntries(Object.entries(entry.decls).filter(([prop]) => prop.startsWith("--")));
		const props = Object.keys(entry.decls).filter((prop) => !prop.startsWith("--"));
		if (!props.length) continue;
		const scope = { ...vars, ...local };
		const value = (prop) => resolveCssVars(entry.decls[prop], scope);
		for (const [property, spec] of Object.entries(LENGTH_PROPERTIES)) {
			if (!spec.props.every((p) => props.includes(p)) || !props.every((p) => spec.props.includes(p) || spec.also?.includes(p))) continue;
			const parsed = spec.props.map((p) => length(value(p)));
			if (!parsed[0] || parsed.some((p) => JSON.stringify(p) !== JSON.stringify(parsed[0]))) continue;
			const ownSize = property === "font-size" ? lengthPx(parsed[0], property) : undefined;
			const also = Object.fromEntries(
				props.filter((p) => !spec.props.includes(p)).map((p) => {
					if (p === "font-weight") return [p, Number(value(p))];
					const companion = length(value(p));
					// text-5xl: line-height 1 is relative to its own font size.
					return [p, ownSize !== undefined && ownSize !== null ? (lengthPx(companion, p, ownSize) ?? companion) : companion];
				}),
			);
			lengths.get(property)?.push({ class: cls, value: parsed[0], also, source: entry.source });
		}
		for (const [use, prop] of Object.entries(COLOR_PROPERTIES)) {
			if (props.length !== 1 || props[0] !== prop) continue;
			const raw = entry.decls[prop];
			const resolved = value(prop);
			const color = resolved === null ? null : parseColor(resolved.trim());
			if (!color) {
				if (/var\(/.test(raw) && resolved === null) skipped.add(cls.replace(/^(text|bg|border)-/, ""));
				continue;
			}
			colors[use].push({ class: cls, color, alphaCapable: /var\(--tw-[a-z-]*opacity/.test(raw), source: entry.source });
		}
		if (props.length === 1 && props[0] === "font-family") {
			const resolved = value("font-family");
			// A next/font variable has no value at build time: the family is then guessed from the variable's name.
			const variable = resolved === null || !firstFamily(resolved) ? fontVariableKey(entry.decls["font-family"]) : null;
			families.push({ class: cls, first: resolved === null ? "" : firstFamily(resolved), ...(variable ? { variable } : {}), source: entry.source });
		}
		if (props.length === 1 && props[0] === "opacity") {
			const n = Number(value("opacity"));
			if (Number.isFinite(n)) opacity.push({ class: cls, value: n });
		}
	}
	/** @type {Map<number, string>} */
	const steps = new Map();
	for (const [key, raw] of Object.entries(index.theme.opacity ?? {})) {
		const alpha = Number(raw);
		if (key !== "DEFAULT" && Number.isFinite(alpha) && (!steps.has(alpha) || key.length < (steps.get(alpha)?.length ?? 99))) steps.set(alpha, key);
	}
	const alphaSuffix = (alpha) => {
		if (alpha >= 0.999) return "";
		for (const [value, key] of steps) if (Math.abs(value - alpha) < 0.0015) return `/${key}`;
		return null;
	};
	return { lengths, colors, families, opacity, alphaSuffix, spacing: null, skippedColors: [...skipped].sort() };
};

/** Major version of the tailwindcss the project resolves, or null when it is not installed. */
const installedTailwindMajor = (dir) => {
	const pkgDir = findPackageDir("tailwindcss", dir);
	if (!pkgDir) return null;
	try {
		const major = Number.parseInt(String(JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")).version), 10);
		return Number.isFinite(major) ? major : null;
	} catch {
		return null;
	}
};

/**
 * Tailwind 4's own theme (node_modules/tailwindcss/theme.css: text-xl, rounded-lg, the color palette), minus the
 * namespaces the project resets with "--color-*: initial" (or everything with "--*: initial"). Empty for Tailwind 3.
 * @param {string} dir
 * @param {string[]} files token files of the project
 * @returns {Record<string, string>}
 */
const tailwind4Defaults = (dir, files) => {
	const pkgDir = findPackageDir("tailwindcss", dir);
	const themeFile = pkgDir ? path.join(pkgDir, "theme.css") : null;
	if (!themeFile || !fs.existsSync(themeFile)) return {};
	const resets = files.flatMap((f) => [...fs.readFileSync(f, "utf8").matchAll(/(--[A-Za-z0-9-]*)\*\s*:\s*initial/g)].map((m) => m[1]));
	const defaults = readCssVariables([themeFile]);
	return Object.fromEntries(Object.entries(defaults).filter(([name]) => !resets.some((prefix) => name.startsWith(prefix))));
};

/**
 * Tables from Tailwind 4 @theme variables: --color-*, --radius-*, --text-* (with --text-*--line-height),
 * --leading-*, --tracking-*, --container-*, --font-*, and the --spacing scale for sizes and spacing.
 * Project variables (tokens.css) are "config"; Tailwind's default theme fills the rest as "tailwind".
 * @param {Record<string, string>} projectVars
 * @param {Record<string, string>} [defaultVars]
 * @param {{ remPx?: number, themeNames?: Set<string>, spacingScale?: boolean }} [options] themeNames: variables declared in @theme
 * @returns {Tables}
 */
const tailwind4Tables = (projectVars, defaultVars = {}, options = {}) => {
	const remPx = options.remPx ?? 16;
	const themeNames = options.themeNames?.size ? options.themeNames : null;
	const length = (value) => parseLength(value, remPx);
	// With @theme in the project, a variable outside it (plain :root) is not a utility; it still resolves var().
	const isUtility = (name) => !(name in projectVars) || !themeNames || themeNames.has(name);
	const rawVars = { ...defaultVars, ...projectVars };
	/** @type {(name: string) => TokenSource} */
	const sourceOf = (name) => (name in projectVars ? "config" : "tailwind");
	/** @type {Map<string, LengthEntry[]>} */
	const lengths = new Map(Object.keys(LENGTH_PROPERTIES).map((p) => [p, []]));
	/** @type {Record<string, ColorEntry[]>} */
	const colors = { text: [], bg: [], border: [] };
	const families = [];
	const resolved = (name) => resolveCssVars(rawVars[name] ?? "", rawVars);
	for (const name of Object.keys(rawVars)) {
		if (!isUtility(name)) continue;
		const text = resolved(name);
		const source = sourceOf(name);
		if (text === null) {
			// --font-sans: var(--font-inter) with a next/font variable: keep the utility, matched by the variable's name.
			const font = /^--font-(.+)$/.exec(name);
			const variable = font && !/^(weight|size)/.test(font[1]) ? fontVariableKey(rawVars[name]) : null;
			if (font && variable) families.push({ class: `font-${font[1]}`, first: "", variable, source });
			continue;
		}
		const add = (property, cls, value, also = {}) => {
			if (value) lengths.get(property)?.push({ class: cls, value, also, source });
		};
		let m = /^--color-(.+)$/.exec(name);
		if (m) {
			const color = parseColor(text.trim());
			if (color && color.a >= 0.999) for (const use of Object.keys(colors)) colors[use].push({ class: `${use}-${m[1]}`, color, alphaCapable: true, source });
			continue;
		}
		m = /^--radius-(.+)$/.exec(name);
		if (m) add("radius", `rounded-${m[1]}`, length(text));
		m = /^--container-(.+)$/.exec(name);
		if (m) for (const [property, prefix] of [["max-width", "max-w"], ["width", "w"], ["min-width", "min-w"]]) add(property, `${prefix}-${m[1]}`, length(text));
		m = /^--leading-(.+)$/.exec(name);
		if (m) add("line-height", `leading-${m[1]}`, length(text));
		m = /^--tracking-(.+)$/.exec(name);
		if (m) add("letter-spacing", `tracking-${m[1]}`, length(text));
		m = /^--text-([^-]+(?:-(?!-)[^-]+)*)$/.exec(name);
		if (m) {
			const size = length(text);
			const sizePx = lengthPx(size, "font-size");
			const also = {};
			for (const [suffix, prop] of [["line-height", "line-height"], ["letter-spacing", "letter-spacing"], ["font-weight", "font-weight"]]) {
				const companion = resolved(`--text-${m[1]}--${suffix}`);
				if (companion === null || rawVars[`--text-${m[1]}--${suffix}`] === undefined) continue;
				also[prop] = prop === "font-weight" ? Number(companion) : (lengthPx(length(companion), prop, sizePx ?? undefined) ?? length(companion));
			}
			add("font-size", `text-${m[1]}`, size, also);
		}
		m = /^--font-(.+)$/.exec(name);
		if (m && !/^(weight|size)/.test(m[1])) families.push({ class: `font-${m[1]}`, first: firstFamily(text), source });
	}
	const spacingPx = lengthPx(length(resolved("--spacing") ?? ""), "padding");
	const spacingSource = "--spacing" in projectVars ? "config" : "tailwind";
	return {
		lengths,
		colors,
		families,
		opacity: [],
		// Tailwind 4 takes any whole percent as an opacity modifier.
		alphaSuffix: (alpha) => {
			if (alpha >= 0.999) return "";
			const pct = Math.round(alpha * 100);
			return Math.abs(pct / 100 - alpha) < 0.0015 ? `/${pct}` : null;
		},
		// 0.25rem is Tailwind 4's default when the project does not set --spacing. Tailwind 3 has no such scale:
		// its classes come from the class index only, so no step classes are made up for it.
		spacing: options.spacingScale === false ? null : { px: spacingPx ?? remPx / 4, source: spacingSource },
		skippedColors: [],
	};
};

/**
 * @param {Tables} tables
 * @param {TokenMatcher["policy"]} policy
 * @param {Record<string, number>} [tolerances] check tolerances; they cap what counts as an exact token
 */
const createMatchers = (tables, policy, tolerances = DEFAULT_TOLERANCES) => {
	const rank = (property) => (a, b) =>
		Math.abs(a.delta) - Math.abs(b.delta) ||
		// A class whose own line-height is the node's comes before one that needs a leading class next to it.
		(a.overrides?.length ?? 0) - (b.overrides?.length ?? 0) ||
		// text-sm that also sets the matching line-height is better than a size alone; for sizes one property is better.
		(property === "font-size" ? Object.keys(b.also ?? {}).length - Object.keys(a.also ?? {}).length : Object.keys(a.also ?? {}).length - Object.keys(b.also ?? {}).length) ||
		SOURCE_RANK[a.source] - SOURCE_RANK[b.source] ||
		a.class.length - b.class.length ||
		a.class.localeCompare(b.class);

	/** @type {TokenMatcher["matchLength"]} */
	const matchLength = (property, px, context = {}) => {
		const fontSize = property === "font-size" ? px : contextValue(context, "font-size");
		/** @type {LengthClass[]} */
		const rows = [];
		for (const entry of tables.lengths.get(property) ?? []) {
			const tokenPx = lengthPx(entry.value, property, fontSize);
			if (tokenPx === null) continue;
			/** @type {Record<string, number | string>} */
			const also = {};
			/** @type {string[]} */
			const overrides = [];
			let fits = true;
			for (const [prop, raw] of Object.entries(entry.also)) {
				const value = typeof raw === "number" ? raw : lengthPx(raw, prop, fontSize);
				also[prop] = value === null ? JSON.stringify(raw) : round(value, 3);
				const expected = contextValue(context, prop);
				if (expected === undefined || (value !== null && Math.abs(value - expected) <= (COMPANION_TOLERANCE[prop] ?? 0.5))) continue;
				// text-sm brings line-height 20px, the node has 22px: the leading-[22px] class next to it wins, because
				// Tailwind writes line-height utilities after font-size ones (v4: through --tw-leading). So the size token
				// still counts. A plugin utility comes later in the stylesheet and would win over the leading class.
				if (property === "font-size" && prop === "line-height" && entry.source !== "plugin") overrides.push(prop);
				else fits = false;
			}
			if (!fits) continue;
			rows.push({
				class: entry.class,
				px: round(tokenPx, 3),
				delta: round(tokenPx - px, 2),
				source: entry.source,
				...(Object.keys(also).length ? { also } : {}),
				...(overrides.length ? { overrides } : {}),
			});
		}
		// Tailwind 4: leading-6 is 6 × --spacing, like the size and spacing utilities.
		const prefix = SPACING_PREFIX[property] ?? (property === "line-height" ? "leading" : undefined);
		if (tables.spacing && prefix && px >= 0) {
			// Tailwind 4: p-6 = 6 × --spacing; any quarter step is a valid class.
			const step = Math.round((px / tables.spacing.px) * 4) / 4;
			const tokenPx = step * tables.spacing.px;
			rows.push({ class: `${prefix}-${formatStep(step)}`, px: round(tokenPx, 3), delta: round(tokenPx - px, 2), source: tables.spacing.source });
		}
		const border = BORDER_PREFIX[property];
		if (tables.spacing && border && px > 0) {
			// Tailwind 4: border-2 is 2px, border is 1px.
			const width = Math.max(1, Math.round(px));
			rows.push({ class: width === 1 ? border : `${border}-${width}`, px: width, delta: round(width - px, 2), source: "tailwind" });
		}
		const sorted = [...new Map(rows.sort(rank(property)).map((r) => [r.class, r])).values()];
		const key = property.replace(/^(border-(?:top|right|bottom|left))-width$/, "$1");
		const exactLimit = exactLimitFor(key, tolerances);
		const nearLimit = Math.min(policy.nearPx, NEAR_PX_CAP[key] ?? Number.POSITIVE_INFINITY);
		const exact = sorted.filter((r) => Math.abs(r.delta) <= exactLimit);
		if (exact.length) return { kind: "exact", classes: exact.slice(0, MAX_CLASSES) };
		const near = sorted.filter((r) => Math.abs(r.delta) <= nearLimit);
		// "none" still names the closest tokens, so a hint can say "nearest X".
		return near.length ? { kind: "near", classes: near.slice(0, MAX_CLASSES) } : { kind: "none", classes: sorted.slice(0, NEAREST_FOR_NONE) };
	};

	/** @type {TokenMatcher["matchColor"]} */
	const matchColor = (use, color, context = {}) => {
		/** @type {(ColorClass & { order: number })[]} */
		const rows = [];
		const styleKeys = (context.styleNames ?? []).map(alnum).filter((key) => key.length >= 4);
		for (const entry of tables.colors[use] ?? []) {
			let cls = entry.class;
			if (color.a < 0.999 || entry.color.a < 0.999) {
				const sameAlpha = Math.abs(entry.color.a - color.a) <= 0.02;
				const suffix = !sameAlpha && entry.alphaCapable && entry.color.a >= 0.999 ? tables.alphaSuffix(color.a) : null;
				if (!sameAlpha && suffix === null) continue;
				if (suffix) cls = `${cls}${suffix}`;
			}
			// Several tokens often share one value (background, card and popover are all white). The value cannot tell
			// them apart, so the name does: a token named like the node's Figma color style first, then tokens whose
			// name fits the use, and a token named for another use ("text-primary" as a background) last.
			const name = entry.class.slice(use.length + 1);
			const key = alnum(name);
			const byStyle = styleKeys.some((style) => style === key || style.endsWith(key) || key.endsWith(style));
			const roles = tokenRoles(name);
			const misuse = roles.size && !roles.has(use) ? [...roles][0] : null;
			rows.push({
				class: cls,
				hex: toHex(entry.color),
				deltaE: round(deltaE2000(color, entry.color), 2),
				source: entry.source,
				...(misuse ? { misuse } : {}),
				...(byStyle ? { byStyle } : {}),
				order: (byStyle ? 0 : misuse ? 200 : 100) + SOURCE_RANK[entry.source] * 10 + (roles.has(use) ? 0 : 1),
			});
		}
		rows.sort((a, b) => a.deltaE - b.deltaE || a.order - b.order || a.class.length - b.class.length || a.class.localeCompare(b.class));
		for (const row of rows) delete (/** @type {any} */ (row).order);
		const exact = rows.filter((r) => r.deltaE < EXACT_DELTA_E);
		if (exact.length) return { kind: "exact", classes: exact.slice(0, MAX_CLASSES) };
		const near = rows.filter((r) => r.deltaE <= policy.nearDeltaE);
		return near.length ? { kind: "near", classes: near.slice(0, MAX_CLASSES) } : { kind: "none", classes: rows.slice(0, NEAREST_FOR_NONE) };
	};

	/** @type {TokenMatcher["classify"]} */
	const classify = (arbitraryClass, context = {}) => {
		const m = /^([a-z-]+)-\[(.+)\]$/.exec(arbitraryClass);
		if (!m) return null;
		const [, prefix, rawValue] = m;
		const value = rawValue.replace(/_/g, " ");
		const px = /^(-?\d*\.?\d+)px$/.exec(value);
		if (px && ARBITRARY_LENGTH[prefix]) {
			const n = Number(px[1]);
			if (n < 0) return null;
			const property = ARBITRARY_LENGTH[prefix];
			return { property, figma: `${round(n, 2)}px`, arbitrary: arbitraryClass, ...matchLength(property, n, context) };
		}
		const use = ARBITRARY_COLOR[prefix];
		const color = use ? parseCssColor(value) : null;
		if (!use || !color) return null;
		return { property: COLOR_PROPERTIES[use], use, figma: toHex(color), arbitrary: arbitraryClass, ...matchColor(use, color, context) };
	};

	/** @type {TokenMatcher["tokenize"]} */
	const tokenize = (classes, context = {}) => {
		const dropped = new Set();
		/** @type {Map<string, string>} */
		const replaced = new Map();
		for (const cls of classes) {
			const found = classify(cls, context);
			if (!found || found.kind !== "exact") continue;
			const best = found.classes[0];
			replaced.set(cls, best.class);
			// text-2xs already sets line-height and letter-spacing: the separate classes would repeat them.
			if (found.property !== "font-size" || !("also" in best) || !best.also) continue;
			for (const [prop, prefix] of [["line-height", "leading"], ["letter-spacing", "tracking"]]) {
				if (typeof best.also[prop] !== "number") continue;
				const own = classes.find((c) => c.startsWith(`${prefix}-[`));
				const ownPx = own ? Number(/\[(-?[\d.]+)px\]/.exec(own)?.[1]) : Number.NaN;
				if (own && Math.abs(ownPx - best.also[prop]) <= (COMPANION_TOLERANCE[prop] ?? 0.5)) dropped.add(own);
			}
		}
		return classes.flatMap((cls) => {
			if (dropped.has(cls)) return [];
			if (replaced.has(cls)) return [replaced.get(cls) ?? cls];
			const family = /^font-\['(.+)'\]$/.exec(cls);
			if (family) {
				const name = family[1].replace(/_/g, " ").toLowerCase();
				// A family read from the stylesheet first; one guessed from a next/font variable name only without it.
				const ranked = [...tables.families].sort((a, b) => Number(!a.first) - Number(!b.first) || SOURCE_RANK[a.source] - SOURCE_RANK[b.source]);
				const match = ranked.find((f) => familyMatches(f, name));
				return [match ? match.class : cls];
			}
			const opacity = /^opacity-\[([\d.]+)\]$/.exec(cls);
			if (opacity) {
				const match = tables.opacity.find((o) => Math.abs(o.value - Number(opacity[1])) < 0.001);
				if (match) return [match.class];
				// Tailwind 4 takes any whole percent: opacity-50.
				const pct = Number(opacity[1]) * 100;
				return [tables.spacing && Math.abs(pct - Math.round(pct)) < 1e-6 ? `opacity-${Math.round(pct)}` : cls];
			}
			return [cls];
		});
	};
	return { matchLength, matchColor, classify, tokenize };
};

/** The node's own values that a multi-property class must also match. */
export const nodeMatchContext = (node) => ({
	...(node.text
		? { fontSize: node.text.size, lineHeight: node.text.lineHeight, letterSpacing: node.text.letterSpacing ?? 0, fontWeight: node.text.weight }
		: { width: node.box.width, height: node.box.height }),
	// Color styles only: a text style name ("Body/Default") says nothing about a color token.
	styleNames: (node.styleNames ?? []).filter((_, i) => !node.styleKinds || node.styleKinds[i] !== "TEXT"),
});

/**
 * Every Figma value of one spec node that the tw: hint writes as an arbitrary class, classified against the tokens.
 * The root's width and min-height are the frame size, not a design value, so they are skipped.
 * @param {import("./normalize.mjs").SpecNode} node
 * @param {import("./normalize.mjs").SpecNode | undefined} parent
 * @param {TokenMatcher} matcher
 * @returns {ClassifiedValue[]}
 */
export const classifyNode = (node, parent, matcher) => {
	const context = nodeMatchContext(node);
	return cssHints(node, parent)
		.tailwind.filter((cls) => !(node.kind === "root" && /^(w|min-h)-\[/.test(cls)))
		.map((cls) => matcher.classify(cls, context))
		.filter((v) => v !== null);
};

/**
 * Loads the project's tokens once per command. Tailwind 3 (tokens.tailwindConfig set): class index of the project's
 * own Tailwind, CSS variables from tokens.css (with @import followed). Tailwind 4: @theme variables of tokens.css.
 * @param {{ config: import("../config.mjs").Config, configFile?: string, dir: string, colorScheme?: "light" | "dark" }} input
 * @returns {Promise<TokenMatcher | null>} null when the project has no token source
 */
export const loadTokenMatcher = async ({ config, dir, colorScheme }) => {
	const started = Date.now();
	const { files, missing } = resolveTokenFiles(config.tokens.css, dir);
	const tailwindConfig = resolveTailwindConfigPath(config.tokens.tailwindConfig, dir);
	if (!files.length && !tailwindConfig) return null;
	const rawVars = files.length ? readCssVariables(files, { colorScheme }) : {};
	const cssVars = Object.fromEntries(Object.entries(rawVars).map(([name, value]) => [name, resolveCssVars(value, rawVars) ?? value]));
	const { remPx, source: remPxSource } = resolveRemPx(config.tokens, files);
	/** What the reader of doctor/tokens should know about how the tokens were read. */
	const notes = [];
	if (remPx !== 16) notes.push(`1rem is ${remPx}px (${remPxSource === "config" ? '"tokens.remPx"' : "html font-size in the token stylesheets"}): rem tokens are converted with it`);
	const policy = {
		arbitrary: config.tokens.arbitrary,
		nearPx: config.tokens.nearPx,
		nearDeltaE: config.tokens.nearDeltaE,
		driftAsWarn: config.tokens.driftAsWarn,
	};
	const index = tailwindConfig ? await buildClassIndex({ configFile: tailwindConfig, projectDir: dir }) : null;
	// Without tokens.tailwindConfig the tokens are read as Tailwind 4 @theme variables. An installed Tailwind 3 has no
	// spacing scale to multiply (w-360 and p-4.25 do not exist there), so no step classes are offered for it.
	const installed = index ? null : installedTailwindMajor(dir);
	if (installed === 3) notes.push('tailwindcss 3 is installed but "tokens.tailwindConfig" is not set: only CSS variables are read; set it to get the theme classes');
	const facts = !index && files.length ? readStylesheetFacts(files) : null;
	if (facts?.jsConfig) notes.push(`the stylesheet loads a JavaScript config (@config "${facts.jsConfig}"): its theme is not read, only @theme variables are`);
	const tables = index
		? tailwind3Tables(index, cssVars, remPx)
		: tailwind4Tables(rawVars, installed === 3 ? {} : tailwind4Defaults(dir, files), { remPx, themeNames: readThemeVariableNames(files), spacingScale: installed !== 3 });
	/** @type {Record<string, number>} */
	const bySource = {};
	if (index) for (const entry of index.entries.values()) bySource[entry.source] = (bySource[entry.source] ?? 0) + 1;
	else {
		const entries = [...[...tables.lengths.values()].flat(), ...Object.values(tables.colors).flat(), ...tables.families];
		for (const entry of entries) bySource[entry.source] = (bySource[entry.source] ?? 0) + 1;
	}
	let typography = null;
	if (config.typography) {
		try {
			typography = loadTypographyMap({ typography: config.typography, dir, outDir: config.outDir });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			typography = {
				component: config.typography.component,
				prop: config.typography.prop,
				variants: [],
				files: [],
				overridesFile: null,
				problems: [message],
				matchStyle: () => null,
				variantForStyle: () => null,
			};
		}
	}
	return {
		kind: index ? "tailwind3" : "tailwind4",
		...createMatchers(tables, policy, { ...DEFAULT_TOLERANCES, ...(config.tolerances ?? {}) }),
		typography,
		policy,
		summary: {
			classes: Object.values(bySource).reduce((a, b) => a + b, 0),
			sources: Object.keys(bySource).sort((a, b) => SOURCE_RANK[a] - SOURCE_RANK[b]),
			bySource,
			skippedColors: tables.skippedColors,
			fallback: Boolean(index?.fallback),
			fallbackReason: index?.fallbackReason ?? null,
			ms: Date.now() - started,
			tailwindConfig: tailwindConfig ? path.relative(dir, tailwindConfig) : null,
			tailwindVersion: index?.version ?? null,
			cssFiles: files.map((f) => path.relative(dir, f)),
			missingCss: missing,
			remPx,
			remPxSource,
			notes,
		},
	};
};
