import { cssLengthPx, parseChannelColor, parseCssColor, resolveCssVars } from "../commands/tokens.mjs";
import { deltaE2000 } from "../diff/color.mjs";

/**
 * Swaps Tailwind arbitrary values for project utilities (color, spacing, radius, font family) only when
 * a token has the same value, so "check" results do not change. Colors match within deltaE 0.5.
 */

/** Tailwind v4 opacity modifier steps are whole percent. */
const alphaSuffix = (a) => {
	if (a >= 0.999) return "";
	const pct = Math.round(a * 100);
	return Math.abs(pct / 100 - a) < 0.0015 ? `/${pct}` : null;
};

/** @param {{ name: string, value: string, color: any, px: number | null }[]} tokens */
export const buildTokenIndex = (tokens) => {
	const colors = tokens
		.filter((t) => t.name.startsWith("--color-") && t.color && t.color.a >= 0.999)
		.map((t) => ({ utility: t.name.slice(8), color: t.color }));
	const radius = new Map(tokens.filter((t) => t.name.startsWith("--radius-") && t.px !== null).map((t) => [t.px, t.name.slice(9)]));
	const fonts = tokens
		.filter((t) => t.name.startsWith("--font-") && !/^--font-(weight|size)/.test(t.name))
		.map((t) => ({ utility: t.name.slice(7), first: t.value.split(",")[0].trim().replace(/^["']|["']$/g, "").toLowerCase() }));
	const spacingToken = tokens.find((t) => t.name === "--spacing");
	// Tailwind v4's default spacing scale is 0.25rem = 4px when the project does not override --spacing.
	const spacing = spacingToken?.px ?? 4;
	return { colors, radius, fonts, spacing };
};

const COLOR_PREFIXES = ["bg", "text", "border", "outline", "fill", "stroke"];
const SPACING_PREFIXES = ["p", "px", "py", "pt", "pr", "pb", "pl", "m", "mx", "my", "mt", "mr", "mb", "ml", "gap", "gap-x", "gap-y"];

/**
 * @param {string[]} classes
 * @param {ReturnType<typeof buildTokenIndex> | ReturnType<typeof buildTailwind3Index>} index
 */
export const tokenizeClasses = (classes, index) => {
	if ("kind" in index && index.kind === "tailwind3") return tokenizeTailwind3(classes, index);
	return tokenizeTailwind4(classes, index);
};

const tokenizeTailwind4 = (classes, index) =>
	classes.map((cls) => {
		const m = /^([a-z-]+)-\[(.+)\]$/.exec(cls);
		if (!m) return cls;
		const [, prefix, rawValue] = m;
		const value = rawValue.replace(/_/g, " ");

		if (COLOR_PREFIXES.includes(prefix)) {
			const color = parseCssColor(value);
			if (!color) return cls;
			const suffix = alphaSuffix(color.a);
			if (suffix === null) return cls;
			const match = index.colors.find((c) => deltaE2000(c.color, color) < 0.5);
			return match ? `${prefix}-${match.utility}${suffix}` : cls;
		}
		const px = /^(-?[\d.]+)px$/.exec(value);
		if (px && SPACING_PREFIXES.includes(prefix)) {
			const n = Number(px[1]);
			const step = n / index.spacing;
			if (n >= 0 && Number.isInteger(step * 4)) return `${prefix}-${step}`;
			return cls;
		}
		if (px && prefix === "rounded" && index.radius.has(Number(px[1]))) return `rounded-${index.radius.get(Number(px[1]))}`;
		if (prefix === "font" && /^'.+'$/.test(value)) {
			const family = value.slice(1, -1).toLowerCase();
			const match = index.fonts.find((f) => f.first === family);
			return match ? `font-${match.utility}` : cls;
		}
		return cls;
	});

// ---------------------------------------------------------------------------------------------------------
// Tailwind 3: the index comes from a resolved tailwind.config theme. A class is produced only when the theme has
// a key with exactly the same value, so the class exists and the computed style is unchanged.
// ---------------------------------------------------------------------------------------------------------

const COLOR_THEME_SECTION = { bg: "backgroundColor", text: "textColor", border: "borderColor", outline: "outlineColor", fill: "fill", stroke: "stroke" };
const SPACING_TABLES = new Set(["padding", "margin", "gap"]);
/** Class prefix → theme section that supplies its values. */
const LENGTH_PREFIX_TABLE = new Map([
	...["p", "px", "py", "pt", "pr", "pb", "pl"].map((p) => [p, "padding"]),
	...["m", "mx", "my", "mt", "mr", "mb", "ml"].map((p) => [p, "margin"]),
	...["gap", "gap-x", "gap-y"].map((p) => [p, "gap"]),
	...["rounded", "rounded-t", "rounded-r", "rounded-b", "rounded-l", "rounded-tl", "rounded-tr", "rounded-br", "rounded-bl"].map((p) => [p, "borderRadius"]),
	...["border", "border-t", "border-r", "border-b", "border-l", "border-x", "border-y"].map((p) => [p, "borderWidth"]),
	["outline", "outlineWidth"],
	["leading", "lineHeight"],
]);
const LENGTH_TABLES = [...new Set(LENGTH_PREFIX_TABLE.values())];

const round2 = (n) => Math.round(n * 100) / 100;
const classFor = (prefix, key) => (key === "DEFAULT" ? prefix : `${prefix}-${key}`);
/** Numeric keys (the default scale) win over names, then the shorter key. */
const keyRank = (key) => (/^\d/.test(key) ? 0 : 1) * 1000 + key.length;

/** "1.5rem" → 24, "12px" → 12, 0 → 0. Anything else (%, calc, unitless ratios) is not a length. */
const toPx = (value, remPx = 16) => {
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value !== "string") return null;
	const m = /^(-?\d*\.?\d+)(px|rem)?$/.exec(value.trim());
	// calc(0.5rem - 2px), as shadcn writes its radius scale once var(--radius) is resolved.
	if (!m) return value.trim().startsWith("calc(") ? cssLengthPx(value, remPx) : null;
	if (!m[2] && Number(m[1]) !== 0) return null;
	return m[2] === "rem" ? Number(m[1]) * remPx : Number(m[1]);
};

/**
 * Nested palettes become class keys the way Tailwind names them: primary.DEFAULT → primary, gray.500 → gray-500.
 * @returns {{ key: string, value: unknown }[]}
 */
export const flattenPalette = (palette, prefix = []) =>
	Object.entries(palette ?? {}).flatMap(([name, value]) => {
		if (value && typeof value === "object" && !Array.isArray(value)) return flattenPalette(value, name === "DEFAULT" ? prefix : [...prefix, name]);
		const parts = name === "DEFAULT" ? prefix : [...prefix, name];
		return parts.length ? [{ key: parts.join("-"), value }] : [];
	});

/**
 * hsl(var(--primary)), rgb(var(--x) / <alpha-value>), var(--x) and plain hex/rgb/hsl values become a color.
 * A variable that tokens.css does not define makes the color unresolvable (null).
 */
const resolveThemeColor = (value, cssVars) => {
	let raw = value;
	if (typeof raw === "function") {
		try {
			raw = raw({ opacityValue: "1" });
		} catch {
			return null;
		}
	}
	if (typeof raw !== "string") return null;
	let missing = false;
	const text = raw
		.replace(/<alpha-value>/g, "1")
		.replace(/var\((--[A-Za-z0-9_-]+)(?:\s*,\s*([^)]+))?\)/g, (_, name, fallback) => {
			const resolved = cssVars[name] ?? fallback;
			if (resolved === undefined) missing = true;
			return resolved ?? "";
		})
		.trim();
	if (missing) return null;
	return parseCssColor(text) ?? parseChannelColor(text)?.color ?? null;
};

const buildColorTable = (palette, cssVars, defaultKeys, skipped) =>
	flattenPalette(palette).flatMap(({ key, value }) => {
		const color = resolveThemeColor(value, cssVars);
		if (!color) {
			if (typeof value === "string" && value.includes("var(")) skipped.add(key);
			return [];
		}
		// A translucent theme color cannot stand in for an opaque one, and the alpha modifier is handled separately.
		return color.a >= 0.999 ? [{ utility: key, color, isDefault: defaultKeys.has(key) }] : [];
	});

/** shadcn sets radius to var(--radius); a lone var() resolves from tokens.css, calc() expressions stay unresolved. */
const resolveLengthVar = (value, cssVars) => {
	if (typeof value !== "string" || !value.includes("var(")) return value;
	const m = /^var\((--[A-Za-z0-9_-]+)\)$/.exec(value.trim());
	if (m) return cssVars[m[1]] ?? value;
	// calc(var(--radius) - 2px): the variable inside the expression.
	return resolveCssVars(value, cssVars) ?? value;
};

/** px → best key. Negative and non-length values (full, auto, 1/2, calc) never enter the table. */
const buildLengthTable = (section, cssVars, remPx = 16) => {
	/** @type {Map<number, string>} */
	const table = new Map();
	for (const [key, value] of Object.entries(section ?? {})) {
		const px = toPx(resolveLengthVar(value, cssVars), remPx);
		if (px === null || px < 0 || key.startsWith("-")) continue;
		const known = table.get(round2(px));
		if (known === undefined || keyRank(key) < keyRank(known)) table.set(round2(px), key);
	}
	return table;
};

const buildFontSizes = (fontSize, remPx = 16) =>
	Object.entries(fontSize ?? {}).flatMap(([key, value]) => {
		if (key === "DEFAULT") return [];
		const [size, meta] = Array.isArray(value) ? value : [value];
		const sizePx = toPx(size, remPx);
		if (sizePx === null) return [];
		// text-5xl with letterSpacing or fontWeight in its tuple would change more than the size.
		if (meta && typeof meta === "object" && (meta.letterSpacing !== undefined || meta.fontWeight !== undefined)) return [];
		const rawLineHeight = meta && typeof meta === "object" ? meta.lineHeight : meta;
		if (rawLineHeight === undefined || rawLineHeight === null) return [{ key, size: sizePx, lineHeight: null }];
		const unitless = /^\d*\.?\d+$/.test(String(rawLineHeight));
		const lineHeight = unitless ? sizePx * Number(rawLineHeight) : toPx(rawLineHeight, remPx);
		return lineHeight === null ? [] : [{ key, size: sizePx, lineHeight }];
	});

const firstFamily = (value, cssVars) => {
	const list = Array.isArray(value) ? (typeof value.at(-1) === "object" && !Array.isArray(value.at(-1)) ? value.slice(0, -1) : value) : [value];
	let head = String(Array.isArray(list[0]) ? list[0][0] : list[0] ?? "").split(",")[0].trim();
	const variable = /^var\((--[A-Za-z0-9_-]+)\)$/.exec(head);
	// next/font variables are defined at runtime, so they stay unresolved and the family is skipped.
	if (variable) head = cssVars[variable[1]]?.split(",")[0].trim() ?? "";
	return head.replace(/^["']|["']$/g, "").toLowerCase();
};

/**
 * @param {Record<string, any>} theme resolved by tailwindcss/resolveConfig
 * @param {Record<string, string>} [cssVars] custom properties parsed from tokens.css
 * @param {Set<string>} [defaultColorKeys] keys of Tailwind's own palette, to prefer project colors on ties
 * @param {number} [remPx] px of 1rem (the root font size)
 */
export const buildTailwind3Index = (theme, cssVars = {}, defaultColorKeys = new Set(), remPx = 16) => {
	const skipped = new Set();
	const colors = Object.fromEntries(
		Object.entries(COLOR_THEME_SECTION).map(([prefix, section]) => [prefix, buildColorTable(theme[section] ?? theme.colors, cssVars, defaultColorKeys, skipped)]),
	);
	const lengths = Object.fromEntries(LENGTH_TABLES.map((name) => [name, buildLengthTable(theme[name] ?? (SPACING_TABLES.has(name) ? theme.spacing : undefined), cssVars, remPx)]));
	/** @type {Map<number, string>} alpha → opacity key, for the /50 modifier and opacity-50 */
	const opacity = new Map();
	for (const [key, value] of Object.entries(theme.opacity ?? {})) {
		const alpha = Number(value);
		if (!Number.isFinite(alpha) || key === "DEFAULT") continue;
		const known = opacity.get(alpha);
		if (known === undefined || keyRank(key) < keyRank(known)) opacity.set(alpha, key);
	}
	const fontFamilies = Object.entries(theme.fontFamily ?? {})
		.filter(([key]) => key !== "DEFAULT")
		.map(([key, value]) => ({ key, first: firstFamily(value, cssVars) }))
		.filter((f) => f.first);
	return {
		kind: /** @type {const} */ ("tailwind3"),
		colors,
		lengths,
		opacity,
		fontSizes: buildFontSizes(theme.fontSize, remPx),
		fontFamilies,
		skippedColors: [...skipped],
	};
};

/** "/50" for a translucent color when the theme has that opacity step; "" when opaque; null when it cannot be written. */
export const opacitySuffix = (index, alpha) => {
	if (alpha >= 0.999) return "";
	for (const [value, key] of index.opacity) if (Math.abs(value - alpha) < 0.0015) return `/${key}`;
	return null;
};

/** Theme classes for one Figma length, by what it is used for. Used by the tokens command. */
export const themeClassesForLength = (index, use, px) => {
	const key = (table, prefix) => {
		const found = index.lengths[table].get(round2(px));
		return found === undefined ? [] : [classFor(prefix, found)];
	};
	if (use === "padding") return key("padding", "p");
	if (use === "gap") return key("gap", "gap");
	if (use === "radius") return key("borderRadius", "rounded");
	if (use === "line-height") return key("lineHeight", "leading");
	if (use === "font-size") return index.fontSizes.filter((f) => Math.abs(f.size - px) < 0.01).map((f) => `text-${f.key}`);
	return [];
};

const bestColor = (table, color) => {
	let best = null;
	for (const entry of table) {
		const distance = deltaE2000(entry.color, color);
		if (distance >= 0.5) continue;
		const better = !best || distance < best.distance - 0.01 || (Math.abs(distance - best.distance) <= 0.01 && best.isDefault && !entry.isDefault);
		if (better) best = { ...entry, distance };
	}
	return best;
};

const pxClass = (prefix) => new RegExp(`^${prefix}-\\[(-?[\\d.]+)px\\]$`);
const TEXT_SIZE = pxClass("text");
const LEADING = pxClass("leading");

const tokenizeOneTailwind3 = (cls, index) => {
	const m = /^([a-z-]+)-\[(.+)\]$/.exec(cls);
	if (!m) return cls;
	const [, prefix, rawValue] = m;
	const value = rawValue.replace(/_/g, " ");

	const colorTable = index.colors[prefix];
	const color = colorTable ? parseCssColor(value) : null;
	if (color) {
		const suffix = opacitySuffix(index, color.a);
		if (suffix === null) return cls;
		const match = bestColor(colorTable, color);
		return match ? `${prefix}-${match.utility}${suffix}` : cls;
	}
	const px = /^(-?[\d.]+)px$/.exec(value);
	if (px) {
		const table = LENGTH_PREFIX_TABLE.get(prefix);
		const key = table ? index.lengths[table].get(round2(Number(px[1]))) : undefined;
		return key === undefined ? cls : classFor(prefix, key);
	}
	if (prefix === "opacity" && /^[\d.]+$/.test(value)) {
		const key = index.opacity.get(Number(value));
		return key === undefined ? cls : `opacity-${key}`;
	}
	if (prefix === "font" && /^'.+'$/.test(value)) {
		const family = value.slice(1, -1).toLowerCase();
		const match = index.fontFamilies.find((f) => f.first === family);
		return match ? `font-${match.key}` : cls;
	}
	return cls;
};

/** @param {string[]} classes @param {ReturnType<typeof buildTailwind3Index>} index */
const tokenizeTailwind3 = (classes, index) => {
	const sizeAt = classes.findIndex((c) => TEXT_SIZE.test(c));
	const leadingAt = classes.findIndex((c) => LEADING.test(c));
	const replaced = new Map();
	const dropped = new Set();
	if (sizeAt >= 0) {
		const size = Number(TEXT_SIZE.exec(classes[sizeAt])?.[1]);
		const leading = leadingAt >= 0 ? Number(LEADING.exec(classes[leadingAt])?.[1]) : null;
		const candidates = index.fontSizes.filter((f) => Math.abs(f.size - size) < 0.01);
		// text-sm sets font-size and line-height together: it replaces the pair only if both are the theme's values.
		const pair = leading === null ? undefined : candidates.find((f) => f.lineHeight !== null && Math.abs(f.lineHeight - leading) < 0.01);
		const sizeOnly = candidates.find((f) => f.lineHeight === null);
		if (pair) {
			replaced.set(sizeAt, `text-${pair.key}`);
			dropped.add(leadingAt);
		} else if (sizeOnly) {
			replaced.set(sizeAt, `text-${sizeOnly.key}`);
		}
	}
	return classes.flatMap((cls, i) => {
		if (dropped.has(i)) return [];
		return [replaced.get(i) ?? tokenizeOneTailwind3(cls, index)];
	});
};
