import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { frameArgument, frameDir, loadConfig, resolveFrame } from "../config.mjs";
import { deltaE2000, parseCssColor, toHex } from "../diff/color.mjs";

// The parser lives next to the other color code; this name is kept for the modules that import it from here.
export { parseCssColor };
import { equalColorTokens, nodeTokenValues, textStyleNames } from "../figma/spec-md.mjs";
import { loadTokenMatcher } from "../figma/token-match.mjs";
import { buildTailwind3Index, flattenPalette, opacitySuffix, themeClassesForLength } from "../figma/tokenize.mjs";
import { ConfigError, log, readJson, round, writeJson } from "../util.mjs";

const HSL_CHANNELS = /^(-?[\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%(?:\s*\/\s*([\d.]+%?))?$/;
const RGB_CHANNELS = /^(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})(?:\s*\/\s*([\d.]+%?))?$/;

/**
 * shadcn / Tailwind 3 store colors as bare channels so that hsl(var(--x) / <alpha-value>) can add alpha:
 * "222 47% 11%" or "222deg 47% 11%" (HSL), "59 130 246" (RGB). Returns the color and the color space, or null.
 */
export const parseChannelColor = (value) => {
	const v = value.trim();
	const hsl = HSL_CHANNELS.exec(v);
	if (hsl) {
		const color = parseCssColor(`hsl(${hsl[1]} ${hsl[2]}% ${hsl[3]}%${hsl[4] ? ` / ${hsl[4]}` : ""})`);
		return color ? { color, space: "hsl" } : null;
	}
	const rgb = RGB_CHANNELS.exec(v);
	if (!rgb || [rgb[1], rgb[2], rgb[3]].some((c) => Number(c) > 255)) return null;
	const color = parseCssColor(`rgb(${rgb[1]} ${rgb[2]} ${rgb[3]}${rgb[4] ? ` / ${rgb[4]}` : ""})`);
	return color ? { color, space: "rgb" } : null;
};

/**
 * A CSS length in px: "12px", "0.75rem", "0" and calc() over px, rem and plain numbers, as it is left after var()
 * was resolved ("calc(0.5rem - 2px)", shadcn's --radius-md). Null for %, em, keywords and anything that is not a length.
 * @param {unknown} value
 * @param {number} [remPx] px of 1rem (the root font size)
 * @returns {number | null}
 */
export const cssLengthPx = (value, remPx = 16) => {
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value !== "string") return null;
	const tokens = value.trim().toLowerCase().replace(/calc\(/g, "(").match(/\(|\)|\*|\/|[+-](?=\s)|-?\d*\.?\d+(?:px|rem|em|%)?|[a-z_][\w-]*|\S/g);
	if (!tokens) return null;
	let at = 0;
	/** @returns {{ v: number, length: boolean }} */
	const factor = () => {
		const token = tokens[at++];
		if (token === "(") {
			const inner = sum();
			if (tokens[at++] !== ")") throw new Error("unbalanced");
			return inner;
		}
		const m = /^(-?\d*\.?\d+)(px|rem)?$/.exec(token ?? "");
		if (!m) throw new Error("not a length");
		return { v: Number(m[1]) * (m[2] === "rem" ? remPx : 1), length: Boolean(m[2]) };
	};
	const product = () => {
		let left = factor();
		while (tokens[at] === "*" || tokens[at] === "/") {
			const op = tokens[at++];
			const right = factor();
			// px × px and anything ÷ px are not lengths.
			if (op === "*" ? left.length && right.length : right.length || right.v === 0) throw new Error("not a length");
			left = { v: op === "*" ? left.v * right.v : left.v / right.v, length: left.length || right.length };
		}
		return left;
	};
	const sum = () => {
		let left = product();
		while (tokens[at] === "+" || tokens[at] === "-") {
			const op = tokens[at++];
			const right = product();
			if (left.length !== right.length) throw new Error("mixed units");
			left = { v: op === "+" ? left.v + right.v : left.v - right.v, length: left.length };
		}
		return left;
	};
	try {
		const result = sum();
		if (at !== tokens.length || !Number.isFinite(result.v)) return null;
		return result.length || result.v === 0 ? result.v : null;
	} catch {
		return null;
	}
};

/**
 * Removes block comments and SCSS line comments. Slashes inside strings and url(...) stay, so
 * url("https://...") and url(//cdn...) survive, while "//    --text: #000;" is dropped.
 */
export const stripCssComments = (css) => {
	let out = "";
	let quote = null;
	let inUrl = false;
	let i = 0;
	while (i < css.length) {
		const ch = css[i];
		const next = css[i + 1];
		if (quote) {
			out += ch;
			if (ch === "\\" && next !== undefined) {
				out += next;
				i += 2;
				continue;
			}
			if (ch === quote) quote = null;
			i++;
			continue;
		}
		if (inUrl) {
			out += ch;
			if (ch === ")") inUrl = false;
			i++;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			out += ch;
			i++;
			continue;
		}
		if (ch === "/" && next === "*") {
			const end = css.indexOf("*/", i + 2);
			i = end < 0 ? css.length : end + 2;
			out += " ";
			continue;
		}
		if (ch === "/" && next === "/") {
			const end = css.indexOf("\n", i);
			i = end < 0 ? css.length : end;
			continue;
		}
		if (css.slice(i, i + 4).toLowerCase() === "url(") {
			// An unquoted url() may contain "//"; a quoted one is handled as a string.
			const rest = css.slice(i + 4).trimStart();
			inUrl = rest[0] !== '"' && rest[0] !== "'";
			out += "url(";
			i += 4;
			continue;
		}
		out += ch;
		i++;
	}
	return out;
};

/**
 * Splits a stylesheet into custom property declarations (with the selectors and at-rules around them) and
 * @import/@use/@forward statements, in source order. Semicolons and braces inside strings and parentheses do not split.
 * @returns {({ type: "decl", name: string, value: string, preludes: string[] } | { type: "import", specs: string[] })[]}
 */
const scanStylesheet = (css) => {
	/** @type {any[]} */
	const items = [];
	/** @type {string[]} */
	const stack = [];
	let buf = "";
	let quote = null;
	let parens = 0;
	const flush = () => {
		const text = buf.trim();
		buf = "";
		if (!text) return;
		const decl = /^(--[A-Za-z0-9_-]+)\s*:\s*([\s\S]*)$/.exec(text);
		if (decl) {
			items.push({ type: "decl", name: decl[1], value: decl[2].replace(/\s*!important\s*$/i, "").trim(), preludes: [...stack] });
			return;
		}
		const imported = /^@(import|use|forward)\s+([\s\S]+)$/i.exec(text);
		if (!imported) return;
		const specs = [...imported[2].matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)|["']([^"']+)["']/g)].map((m) => (m[1] ?? m[2]).trim());
		if (specs.length) items.push({ type: "import", specs });
	};
	for (const ch of css) {
		if (quote) {
			buf += ch;
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			buf += ch;
			continue;
		}
		if (ch === "(") parens++;
		if (ch === ")") parens = Math.max(0, parens - 1);
		if (parens > 0 || ch === "(" || ch === ")") {
			buf += ch;
			continue;
		}
		if (ch === "{") {
			stack.push(buf.trim());
			buf = "";
			continue;
		}
		if (ch === "}") {
			flush();
			stack.pop();
			continue;
		}
		if (ch === ";") {
			flush();
			continue;
		}
		buf += ch;
	}
	flush();
	return items;
};

const DARK_SELECTOR = /(^|[\s>+~])(?:html|:root|body)?\.dark\b|\.theme-dark\b|\[data-(?:theme|mode|color-scheme)=["']?dark["']?\]/i;
const LIGHT_SELECTOR = /^(?:html|:root|body|:host)?(?:\.light|\.theme-light|\[data-(?:theme|mode|color-scheme)=["']?light["']?\])?$/i;

/**
 * "light" for :root, html, .light, [data-theme=light] and @theme; "dark" for .dark, [data-theme=dark] and
 * prefers-color-scheme: dark; "other" for component selectors (used only when no theme scope defines the name).
 * @param {string[]} preludes selectors and at-rules around a declaration, outermost first
 * @returns {"light" | "dark" | "other"}
 */
const declarationScope = (preludes) => {
	if (preludes.some((p) => /^@media\b[^{]*prefers-color-scheme\s*:\s*dark/i.test(p))) return "dark";
	const selector = [...preludes].reverse().find((p) => !p.startsWith("@"));
	if (selector === undefined) return "light";
	const parts = selector.split(",").map((s) => s.trim());
	if (parts.some((s) => DARK_SELECTOR.test(s))) return "dark";
	if (parts.some((s) => s && LIGHT_SELECTOR.test(s))) return "light";
	return "other";
};

/** Imports that never hold project tokens: Tailwind itself (its theme.css would add every default color), Sass modules, URLs. */
const SKIPPED_IMPORT = /^(?:tailwindcss(?:\/|$)|sass:|https?:|\/\/|data:)/i;

/** The folder of an installed package, found the way Node does (node_modules of this folder or a parent); null when missing. */
export const findPackageDir = (name, fromDir) => {
	for (let dir = path.resolve(fromDir); ; dir = path.dirname(dir)) {
		const candidate = path.join(dir, "node_modules", name);
		if (fs.existsSync(path.join(candidate, "package.json"))) return fs.realpathSync(candidate);
		if (dir === path.dirname(dir)) return null;
	}
};

/** First string target of a package.json "exports" entry, by the conditions a stylesheet import uses. */
const exportTarget = (entry) => {
	if (typeof entry === "string") return entry;
	if (Array.isArray(entry)) return entry.map(exportTarget).find(Boolean) ?? null;
	if (!entry || typeof entry !== "object") return null;
	for (const condition of ["style", "sass", "default", "import", "require", "browser", "node"]) {
		const found = exportTarget(entry[condition]);
		if (found) return found;
	}
	return null;
};

/**
 * "@acme/uikit/index.css", "~@acme/uikit/index.css" or "pkg/dist/x.css" → absolute file, through package.json "exports"
 * (with "*" patterns) or the plain file path. Returns null when the package or the file is missing.
 */
export const resolvePackageFile = (specifier, fromDir) => {
	const spec = specifier.replace(/^~/, "");
	const parts = spec.split("/");
	const nameLength = spec.startsWith("@") ? 2 : 1;
	if (parts.length < nameLength || !parts[0]) return null;
	const name = parts.slice(0, nameLength).join("/");
	const sub = parts.slice(nameLength).join("/");
	const pkgDir = findPackageDir(name, fromDir);
	if (!pkgDir) return null;
	const pkg = readJson(path.join(pkgDir, "package.json"));
	const key = sub ? `./${sub}` : ".";
	if (pkg.exports && typeof pkg.exports === "object" && !Array.isArray(pkg.exports) && Object.keys(pkg.exports).some((k) => k.startsWith("."))) {
		let target = exportTarget(pkg.exports[key]);
		if (!target) {
			for (const [pattern, entry] of Object.entries(pkg.exports)) {
				const star = pattern.indexOf("*");
				if (star < 0 || !key.startsWith(pattern.slice(0, star)) || !key.endsWith(pattern.slice(star + 1))) continue;
				const middle = key.slice(star, key.length - (pattern.length - star - 1));
				target = exportTarget(entry)?.replace("*", middle) ?? null;
				if (target) break;
			}
		}
		if (target) {
			const file = path.join(pkgDir, target);
			return fs.existsSync(file) ? file : null;
		}
	}
	const direct = sub ? path.join(pkgDir, sub) : path.join(pkgDir, pkg.style ?? pkg.main ?? "index.css");
	return fs.existsSync(direct) && fs.statSync(direct).isFile() ? direct : null;
};

/** A relative stylesheet import, with the Sass rules for extensions, partials (_name.scss) and index files. */
const resolveRelativeStylesheet = (spec, fromDir) => {
	const base = path.resolve(fromDir, spec);
	const dirName = path.dirname(base);
	const file = path.basename(base);
	const candidates = [
		base,
		...[".css", ".scss", ".sass"].map((ext) => base + ext),
		...[".scss", ".sass", ".css"].map((ext) => path.join(dirName, `_${file}${ext}`)),
		path.join(base, "index.css"),
		path.join(base, "_index.scss"),
		path.join(base, "index.scss"),
	];
	return candidates.find((f) => fs.existsSync(f) && fs.statSync(f).isFile()) ?? null;
};

/** @import target → absolute file or null. Relative first (Sass resolves "variables" next to the file), then packages. */
const resolveStylesheetImport = (spec, fromFile) => {
	if (SKIPPED_IMPORT.test(spec)) return null;
	const fromDir = path.dirname(fromFile);
	if (spec.startsWith("~")) return resolvePackageFile(spec, fromDir);
	if (spec.startsWith("/")) return fs.existsSync(spec) ? spec : null;
	return resolveRelativeStylesheet(spec, fromDir) ?? (spec.startsWith(".") ? null : resolvePackageFile(spec, fromDir));
};

/**
 * pp.config.json "tokens.css" entries → files. An entry is a path relative to pp.config.json or a package
 * specifier ("@acme/uikit/index.css"). Missing entries are returned separately so callers can name them.
 * @returns {{ files: string[], missing: string[] }}
 */
export const resolveTokenFiles = (entries, dir) => {
	/** @type {string[]} */
	const files = [];
	/** @type {string[]} */
	const missing = [];
	for (const entry of entries) {
		const local = path.resolve(dir, entry);
		const file = fs.existsSync(local) ? local : /^[.~/]/.test(entry) && !entry.startsWith("~") ? null : resolvePackageFile(entry, dir);
		if (file) files.push(file);
		else missing.push(entry);
	}
	return { files: [...new Set(files)], missing };
};

/**
 * Every declaration in `files` and the stylesheets they import, in cascade order; each file is read once.
 * @param {string[]} files
 * @param {(css: string, file: string) => void} [onStylesheet] gets every stylesheet without its comments
 */
const collectDeclarations = (files, onStylesheet) => {
	/** @type {{ name: string, value: string, scope: "light" | "dark" | "other", theme: boolean }[]} */
	const declarations = [];
	const seen = new Set();
	const visit = (file) => {
		const real = fs.existsSync(file) ? fs.realpathSync(file) : file;
		if (seen.has(real) || !fs.existsSync(real)) return;
		seen.add(real);
		const css = stripCssComments(fs.readFileSync(real, "utf8"));
		onStylesheet?.(css, real);
		for (const item of scanStylesheet(css)) {
			if (item.type === "import") {
				for (const spec of item.specs) {
					const target = resolveStylesheetImport(spec, real);
					if (target) visit(target);
				}
				continue;
			}
			declarations.push({ name: item.name, value: item.value, scope: declarationScope(item.preludes), theme: item.preludes.some((p) => /^@theme\b/i.test(p)) });
		}
	};
	for (const file of files) visit(file);
	return declarations;
};

/**
 * Names declared inside Tailwind 4 `@theme` blocks. Only those make utilities: `--color-brand` in a plain `:root`
 * is a CSS variable, not a `bg-brand` class. An empty set means the files have no @theme at all.
 * @param {string[]} files
 * @returns {Set<string>}
 */
export const readThemeVariableNames = (files) => new Set(collectDeclarations(files).filter((d) => d.theme).map((d) => d.name));

/**
 * What the token stylesheets say besides variables: the root font size (px of 1rem) and a Tailwind 4 `@config`.
 * `html { font-size: 62.5% }` makes 1rem 10px, and every rem token then is 1.6 times smaller than with the default 16.
 * @param {string[]} files
 * @returns {{ rootFontSize: number | null, jsConfig: string | null }}
 */
export const readStylesheetFacts = (files) => {
	/** @type {number | null} */
	let rootFontSize = null;
	/** @type {string | null} */
	let jsConfig = null;
	collectDeclarations(files, (css) => {
		for (const m of css.matchAll(/(?:^|[}\s,;])(?:html|:root)\s*\{([^{}]*)\}/g)) {
			const size = /(?:^|[;\s])font-size\s*:\s*([\d.]+)(px|%)\s*(?:!important\s*)?(?:;|$)/.exec(m[1].trim());
			if (size) rootFontSize = size[2] === "%" ? (Number(size[1]) / 100) * 16 : Number(size[1]);
		}
		const config = /@config\s+["']([^"']+)["']/.exec(css);
		if (config) jsConfig = config[1];
	});
	return { rootFontSize: rootFontSize && rootFontSize > 0 ? rootFontSize : null, jsConfig };
};

/**
 * px of 1rem for the project's tokens: "tokens.remPx" in pp.config.json, else the root font size the token
 * stylesheets set, else the browser default of 16.
 * @param {{ remPx?: unknown } | undefined} tokensConfig
 * @param {string[]} files
 * @returns {{ remPx: number, source: "config" | "css" | "default" }}
 */
export const resolveRemPx = (tokensConfig, files) => {
	const configured = tokensConfig?.remPx;
	if (typeof configured === "number" && configured > 0) return { remPx: configured, source: "config" };
	const detected = files.length ? readStylesheetFacts(files).rootFontSize : null;
	return detected ? { remPx: detected, source: "css" } : { remPx: 16, source: "default" };
};

/** var(--x) and var(--x, fallback) with one level of nested parentheses in the fallback. */
const VAR_PATTERN = /var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*((?:[^()]|\([^()]*\))*))?\)/g;

/**
 * Custom properties for one color scheme: the scheme's own scope first (.dark for dark), then the light scope
 * (:root, html, .light, @theme), then any other selector. Within a scope the last declaration wins, as in the cascade.
 * @param {string[]} files absolute paths; @import inside them is followed (relative files and packages)
 * @param {{ colorScheme?: "light" | "dark" }} [options]
 * @returns {Record<string, string>} raw values, var() not resolved
 */
export const readCssVariables = (files, options = {}) => {
	const order = options.colorScheme === "dark" ? ["dark", "light", "other"] : ["light", "other"];
	/** @type {Record<string, Record<string, string>>} */
	const byScope = { light: {}, dark: {}, other: {} };
	for (const d of collectDeclarations(files)) byScope[d.scope][d.name] = d.value;
	/** @type {Record<string, string>} */
	const raw = {};
	for (const scope of [...order].reverse()) Object.assign(raw, byScope[scope]);
	return raw;
};

/** Replaces var() references from `vars` (and the fallbacks) up to 8 levels deep; null when a variable is missing. */
export const resolveCssVars = (value, vars, depth = 0) => {
	let missing = false;
	const text = value.replace(VAR_PATTERN, (_, name, fallback) => {
		const found = vars[name] ?? fallback;
		if (found === undefined) {
			missing = true;
			return "";
		}
		if (depth >= 8) return found;
		const inner = resolveCssVars(found.trim(), vars, depth + 1);
		if (inner === null) missing = true;
		return inner ?? "";
	});
	return missing ? null : text;
};

/**
 * Custom properties of the token files as tokens. Comments (also SCSS //) are ignored, @import is followed
 * (relative files and packages such as "@acme/uikit/index.css"), and .dark/.light scopes are picked by colorScheme.
 * @param {string[]} files absolute paths
 * @param {{ colorScheme?: "light" | "dark", remPx?: number }} [options] remPx: px of 1rem (default 16)
 */
export const readCssTokens = (files, options = {}) => {
	const raw = readCssVariables(files, options);
	const remPx = options.remPx ?? 16;
	/** @type {{ name: string, value: string, color: any, px: number | null, channels?: "hsl" | "rgb" }[]} */
	const tokens = [];
	for (const [name, value] of Object.entries(raw)) {
		// An unresolved var() keeps its text, so the token is listed but has no color or length.
		const resolved = resolveCssVars(value, raw) ?? value;
		const channel = parseCssColor(resolved) ? null : parseChannelColor(resolved);
		const color = channel ? channel.color : parseCssColor(resolved);
		// A bare number (a line-height ratio, a z-index, 0) is not a length token.
		const pxValue = /^-?[\d.]+$/.test(resolved.trim()) ? null : cssLengthPx(resolved, remPx);
		tokens.push({ name, value: resolved, color, px: pxValue, ...(channel ? { channels: channel.space } : {}) });
	}
	return tokens;
};

/** Where Next.js and Vite projects keep the global stylesheet, relative to the project folder. */
const GLOBAL_STYLESHEETS = ["app", "src/app", "app/app", "styles", "src/styles", "src"].flatMap((d) =>
	["globals.scss", "globals.css", "global.scss", "global.css", "index.css"].map((f) => path.join(d, f)),
);

/** Global stylesheets that exist in the project, relative to `dir`. */
export const findGlobalStylesheets = (dir) => GLOBAL_STYLESHEETS.filter((f) => fs.existsSync(path.join(dir, f)));

/**
 * Package stylesheets imported by the project's global stylesheet (`@import "@acme/uikit/index.css";`).
 * They usually define the CSS variables that theme colors point to.
 * @returns {{ stylesheet: string, specifiers: string[] }[]}
 */
export const findPackageCssImports = (dir) =>
	findGlobalStylesheets(dir).map((stylesheet) => {
		const file = path.join(dir, stylesheet);
		const specs = scanStylesheet(stripCssComments(fs.readFileSync(file, "utf8")))
			.filter((item) => item.type === "import")
			.flatMap((item) => item.specs)
			.filter((spec) => !SKIPPED_IMPORT.test(spec) && !spec.startsWith(".") && !spec.startsWith("/"))
			// A bare name that is a file next to the stylesheet is a Sass partial, not a package.
			.filter((spec) => !resolveRelativeStylesheet(spec, path.dirname(file)) && resolvePackageFile(spec, dir))
			.map((spec) => spec.replace(/^~/, ""));
		return { stylesheet, specifiers: [...new Set(specs)] };
	});

const DEPRECATED_PALETTES = new Set(["lightBlue", "warmGray", "trueGray", "coolGray", "blueGray"]);
const TS_CONFIG = /\.(ts|mts|cts)$/;
const JS_CONFIG = /\.(js|cjs|mjs)$/;

/** Absolute path of "tokens.tailwindConfig" (relative to pp.config.json), or null when it is not set. */
export const resolveTailwindConfigPath = (value, dir) => {
	if (value === undefined || value === null) return null;
	if (typeof value !== "string" || !value.trim()) {
		throw new ConfigError('"tokens.tailwindConfig" must be a path to tailwind.config.(js|cjs|mjs|ts), relative to pp.config.json.');
	}
	const abs = path.resolve(dir, value);
	if (!fs.existsSync(abs)) throw new ConfigError(`tokens.tailwindConfig points to a missing file: ${value}`);
	if (!JS_CONFIG.test(abs) && !TS_CONFIG.test(abs)) throw new ConfigError(`tokens.tailwindConfig must end in .js, .cjs, .mjs or .ts: ${value}`);
	return abs;
};

/** Same as resolveTailwindConfigPath, read straight from a pp.config.json file. */
export const readTailwindConfigPath = (file, dir) => resolveTailwindConfigPath(readJson(file).tokens?.tailwindConfig, dir);

/** Config files are found from the project first, then from the config's own folder (monorepos hoist differently). */
export const makeRequirers = (projectDir, configFile) =>
	[...new Set([projectDir, path.dirname(configFile)])].map((d) => createRequire(path.join(d, "pixel-perfect-resolve.cjs")));

export const resolveFrom = (requirers, id) => {
	for (const req of requirers) {
		try {
			return req.resolve(id);
		} catch {
			// try the next base directory
		}
	}
	return null;
};

/** A module namespace or a CJS wrapper may nest the config under "default" once or twice. */
const unwrapDefault = (mod) => {
	let value = mod;
	for (let i = 0; i < 3 && value && typeof value === "object" && "default" in value; i++) value = value.default;
	return value;
};

const tsConfigHelp = (rel) =>
	`Cannot load TypeScript config ${rel}: neither jiti nor tsx is resolvable from the project. ` +
	`Point "tokens.tailwindConfig" at a JavaScript file (tailwind.config.js or .mjs), or run the CLI with a TypeScript loader: ` +
	`node --import tsx node_modules/.bin/pixel-perfect <command> (or npx tsx node_modules/.bin/pixel-perfect <command>).`;

/**
 * .js/.cjs/.mjs load with import(). .ts goes through jiti (a Tailwind 3 dependency, so it is usually installed),
 * then tsx, then a plain import() for runs under "node --import tsx". No TypeScript is parsed by hand.
 */
export const importTailwindConfig = async (configFile, requirers) => {
	const rel = path.basename(configFile);
	const fileUrl = pathToFileURL(configFile).href;
	if (!TS_CONFIG.test(configFile)) return unwrapDefault(await import(fileUrl));

	const jitiPath =
		resolveFrom(requirers, "jiti") ??
		(() => {
			// Tailwind 3 depends on jiti, but a strict package manager may not hoist it next to the project.
			const tailwind = resolveFrom(requirers, "tailwindcss/package.json");
			return tailwind ? resolveFrom([createRequire(tailwind)], "jiti") : null;
		})();
	if (jitiPath) {
		const loaded = createRequire(jitiPath)(jitiPath);
		// jiti 2 exposes createJiti(); jiti 1 is the factory function itself.
		const create = typeof loaded.createJiti === "function" ? loaded.createJiti : loaded;
		const loader = create(configFile, { interopDefault: true });
		return unwrapDefault(typeof loader.import === "function" ? await loader.import(configFile, { default: true }) : loader(configFile));
	}
	const tsxApi = resolveFrom(requirers, "tsx/esm/api");
	if (tsxApi) {
		const api = await import(pathToFileURL(tsxApi).href);
		const tsImport = api.tsImport ?? api.default?.tsImport;
		if (typeof tsImport === "function") return unwrapDefault(await tsImport(fileUrl, import.meta.url));
	}
	try {
		return unwrapDefault(await import(fileUrl));
	} catch (error) {
		if (error?.code === "ERR_UNKNOWN_FILE_EXTENSION" || error?.code === "ERR_MODULE_NOT_FOUND") throw new ConfigError(tsConfigHelp(rel));
		throw error;
	}
};

/**
 * Loads tailwind.config.* and resolves it with the project's own tailwindcss/resolveConfig (Tailwind 3).
 * @returns {Promise<{ theme: Record<string, any>, defaultColorKeys: Set<string>, version: string | null }>}
 */
export const loadTailwindTheme = async (configFile, projectDir) => {
	const requirers = makeRequirers(projectDir, configFile);
	const rel = path.relative(projectDir, configFile) || configFile;
	const resolvePath = resolveFrom(requirers, "tailwindcss/resolveConfig");
	if (!resolvePath) {
		throw new ConfigError(
			`tailwindcss/resolveConfig is not resolvable from ${projectDir}. tokens.tailwindConfig needs Tailwind 3 installed in the project ` +
				`(Tailwind 4 has no resolveConfig: keep tokens.css with @theme and remove tokens.tailwindConfig).`,
		);
	}
	let userConfig;
	try {
		userConfig = await importTailwindConfig(configFile, requirers);
	} catch (error) {
		if (error instanceof ConfigError) throw error;
		throw new ConfigError(`Failed to load ${rel}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!userConfig || typeof userConfig !== "object") throw new ConfigError(`${rel} does not export a Tailwind config object.`);
	const loadedResolve = createRequire(resolvePath)(resolvePath);
	const resolveConfig = typeof loadedResolve === "function" ? loadedResolve : loadedResolve.default;
	const theme = resolveConfig(userConfig).theme;
	if (!theme) throw new ConfigError(`tailwindcss/resolveConfig returned no theme for ${rel}.`);

	// Tailwind's own palette is the tie-breaker: a project color (primary) beats an equal default one (blue-600).
	const defaultColorKeys = new Set();
	const colorsPath = resolveFrom(requirers, "tailwindcss/colors");
	if (colorsPath) {
		try {
			const palette = createRequire(colorsPath)(colorsPath);
			// Renamed palettes (lightBlue, warmGray, ...) are getters that print a deprecation warning when read.
			const current = Object.fromEntries(Object.keys(palette).filter((k) => !DEPRECATED_PALETTES.has(k)).map((k) => [k, palette[k]]));
			for (const { key } of flattenPalette(current)) defaultColorKeys.add(key);
		} catch {
			// no tie-breaker, the first exact match wins
		}
	}
	const versionPath = resolveFrom(requirers, "tailwindcss/package.json");
	return { theme, defaultColorKeys, version: versionPath ? readJson(versionPath).version : null };
};

/** Theme index for tokenize/scaffold/tokens. CSS variables from tokens.css resolve hsl(var(--primary)) colors. */
export const loadTailwindIndex = async (configFile, projectDir, cssTokens, remPx = 16) => {
	const { theme, defaultColorKeys, version } = await loadTailwindTheme(configFile, projectDir);
	const cssVars = Object.fromEntries(cssTokens.map((t) => [t.name, t.value]));
	return { index: buildTailwind3Index(theme, cssVars, defaultColorKeys, remPx), version };
};

const COLOR_USE_PREFIX = { fill: "bg", text: "text", stroke: "border" };

/**
 * Every Figma value of the spec that the tw: hints write, grouped by property and value, with its match kind and the
 * nodes that use it; text styles with their typography variant.
 * @param {any} spec
 * @param {import("../figma/token-match.mjs").TokenMatcher} matcher
 */
const matchSpecValues = (spec, matcher) => {
	const byId = new Map(spec.nodes.map((n) => [n.id, n]));
	/** @type {Map<string, any>} */
	const values = new Map();
	/** @type {Map<string, { style: string, variant: string | null, via: string | null, weightSuffix?: string, nodes: string[] }>} */
	const styles = new Map();
	for (const node of spec.nodes) {
		const parent = node.parentId ? byId.get(node.parentId) : undefined;
		const { values: nodeValues, typography: hint } = nodeTokenValues(node, parent, matcher);
		for (const value of nodeValues) {
			const key = `${value.property}|${value.figma}`;
			if (!values.has(key)) values.set(key, { ...value, nodes: [] });
			values.get(key).nodes.push(node.id);
		}
		if (!matcher.typography || !node.text) continue;
		// Only text styles: the name of the layer's color style is not a typography variant to map.
		const style = hint?.styleName ?? textStyleNames(node)[0];
		if (!style) continue;
		if (!styles.has(style)) styles.set(style, { style, variant: hint?.variant ?? null, via: hint?.via ?? null, ...(hint?.weightSuffix ? { weightSuffix: hint.weightSuffix } : {}), nodes: [] });
		styles.get(style)?.nodes.push(node.id);
	}
	return { values: [...values.values()], typography: [...styles.values()] };
};

/** Short summary of the matcher result, with the fix for theme colors whose CSS variables are not read. */
const matcherSummaryLines = (matcher, matched, dir) => {
	const count = (kind) => matched.values.filter((v) => v.kind === kind).length;
	const s = matcher.summary;
	const drift = matched.values.filter((v) => v.kind === "near").slice(0, 5).map((v) => `${v.property} ${v.figma} → ${v.classes[0].class} (${"px" in v.classes[0] ? `${v.classes[0].px}px` : v.classes[0].hex})`);
	const tokenFiles = new Set(s.cssFiles.map((f) => fs.realpathSync(path.resolve(dir, f))));
	// Package stylesheets of the global stylesheet that tokens.css does not list yet.
	const packages = [...new Set(findPackageCssImports(dir).flatMap((f) => f.specifiers))].filter((spec) => !tokenFiles.has(resolvePackageFile(spec, dir) ?? ""));
	const typography = matcher.typography;
	const unmapped = matched.typography.filter((t) => !t.variant).map((t) => `"${t.style}"`);
	return [
		`Token matches: ${count("exact")} exact, ${count("near")} near (design drift${drift.length ? `: ${drift.join(", ")}` : ""}), ${count("none")} without a token (missingTokens in tokens-map.json, policy tokens.arbitrary=${matcher.policy.arbitrary}).`,
		matcher.kind === "tailwind3"
			? `Class index: ${s.classes} classes from ${s.tailwindConfig}${s.tailwindVersion ? ` (tailwindcss ${s.tailwindVersion})` : ""}: ${Object.entries(s.bySource).map(([k, v]) => `${k} ${v}`).join(", ")}; ${(s.ms / 1000).toFixed(1)} s.` +
				(s.fallback ? ` Fallback to the resolveConfig theme (no plugin classes): ${s.fallbackReason}.` : "")
			: "",
		s.missingCss.length ? `tokens.css entries not found: ${s.missingCss.join(", ")}.` : "",
		...(s.notes ?? []).map((note) => `Note: ${note}.`),
		s.skippedColors.length
			? `${s.skippedColors.length} theme colors skipped, their CSS variables are not defined in tokens.css: ${s.skippedColors.slice(0, 10).join(", ")}${s.skippedColors.length > 10 ? ", ..." : ""}. ` +
				(packages.length
					? `Fix: add ${packages.map((p) => `"${p}"`).join(", ")} to "tokens.css" in pp.config.json.`
					: 'Fix: add the stylesheet that defines them (for example the UI kit CSS your global stylesheet imports, "@scope/kit/index.css") to "tokens.css" in pp.config.json.')
			: "",
		typography
			? `Typography: ${typography.component} ${typography.prop} has ${typography.variants.length} variants; ${matched.typography.length - unmapped.length} of ${matched.typography.length} text styles mapped` +
				(unmapped.length ? ` (unmapped: ${unmapped.slice(0, 8).join(", ")}; add them to ${typography.overridesFile ? path.relative(dir, typography.overridesFile) : "the typography overrides file"})` : "") +
				"." +
				(typography.problems.length ? ` Problems: ${typography.problems.join("; ")}.` : "")
			: "",
	];
};

/** Maps every distinct Figma color and length in the frame to project tokens. */
export const runTokens = async (positionals) => {
	const { config, file, dir } = loadConfig();
	const arg = frameArgument(config, positionals[0], "tokens <frame>");
	const { name } = resolveFrame(config, arg);
	const outDir = frameDir(dir, config, name);
	const specFile = path.join(outDir, "spec.json");
	if (!fs.existsSync(specFile)) throw new ConfigError(`No spec for "${name}". Run: pixel-perfect spec ${name}`);
	const spec = readJson(specFile);
	const colorScheme = config.frames[name]?.colorScheme;
	const { files, missing } = resolveTokenFiles(config.tokens.css, dir);
	const tailwindConfig = readTailwindConfigPath(file, dir);
	if (!files.length && !tailwindConfig) {
		throw new ConfigError(
			`No token files found${missing.length ? ` (missing: ${missing.join(", ")})` : ""}. Set "tokens": { "css": ["src/app/globals.css"], "tailwindConfig": "tailwind.config.ts" } in pp.config.json; ` +
				'"css" also takes package stylesheets such as "@acme/uikit/index.css".',
		);
	}
	const { remPx } = resolveRemPx(config.tokens, files);
	const tokens = files.length ? readCssTokens(files, { colorScheme, remPx }) : [];
	const tailwind = tailwindConfig ? await loadTailwindIndex(tailwindConfig, dir, tokens, remPx) : null;
	const matcher = await loadTokenMatcher({ config, configFile: file, dir, colorScheme });
	const matched = matcher ? matchSpecValues(spec, matcher) : null;
	const spacingBase = tokens.find((t) => t.name === "--spacing")?.px ?? null;

	/** @type {Map<string, { color: any, uses: Set<string> }>} */
	const colors = new Map();
	/** @type {Map<number, Set<string>>} */
	const lengths = new Map();
	/** @type {Set<string>} */
	const families = new Set();
	const addColor = (c, use) => {
		const key = toHex(c);
		if (!colors.has(key)) colors.set(key, { color: c, uses: new Set() });
		colors.get(key)?.uses.add(use);
	};
	const addLen = (v, use) => {
		// A negative spacing (overlapping items) is a margin in CSS, not a spacing token.
		if (!v || v < 0) return;
		if (!lengths.has(v)) lengths.set(v, new Set());
		lengths.get(v)?.add(use);
	};
	for (const n of spec.nodes) {
		for (const f of n.fills) if (f.type === "solid") addColor(f.color, "fill");
		if (n.text?.color) addColor(n.text.color, "text");
		if (n.strokes) addColor(n.strokes.color, "stroke");
		if (n.layout) {
			addLen(n.layout.gap, "gap");
			for (const p of Object.values(n.layout.padding)) addLen(p, "padding");
		}
		for (const r of n.radius) addLen(r, "radius");
		if (n.text) {
			addLen(n.text.size, "font-size");
			addLen(n.text.lineHeight, "line-height");
			families.add(n.text.family);
		}
	}
	const colorTokens = tokens.filter((t) => t.color);
	const colorMap = [...colors.entries()].map(([hex, { color: c, uses }]) => {
		const matches = colorTokens
			.map((t) => ({ token: t.name, value: t.value, deltaE: Math.round(deltaE2000(c, t.color) * 100) / 100 }))
			.filter((m) => m.deltaE <= 1.5)
			.sort((a, b) => a.deltaE - b.deltaE)
			.slice(0, 3);
		/** Classes from the Tailwind 3 theme, per use (fill → bg-*, text → text-*, stroke → border-*). */
		const classes = [];
		if (tailwind) {
			const suffix = opacitySuffix(tailwind.index, c.a);
			for (const prefix of new Set([...uses].map((u) => COLOR_USE_PREFIX[u]))) {
				if (suffix === null) break;
				for (const entry of tailwind.index.colors[prefix]) {
					const deltaE = Math.round(deltaE2000(c, entry.color) * 100) / 100;
					if (deltaE <= 1.5) classes.push({ class: `${prefix}-${entry.utility}${suffix}`, value: toHex({ ...entry.color, a: 1 }), deltaE, exact: deltaE < 0.5, isDefault: entry.isDefault });
				}
			}
			// Closest first; on equal distance a project color (bg-primary) comes before Tailwind's own (bg-slate-900).
			classes.sort((a, b) => a.deltaE - b.deltaE || Number(a.isDefault) - Number(b.isDefault));
		}
		return { figma: hex, uses: [...uses], matches, ...(tailwind ? { tailwind: classes.slice(0, 3 * uses.size).map(({ isDefault, ...rest }) => rest) } : {}) };
	});
	const lengthMap = [...lengths.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([value, uses]) => {
			const useList = [...uses];
			const isSpacing = useList.some((u) => u === "padding" || u === "gap");
			const themeKey = tailwind ? (tailwind.index.lengths.padding.get(round(value, 2)) ?? tailwind.index.lengths.gap.get(round(value, 2)) ?? null) : null;
			// Same type as the Tailwind 4 path: a number for "6" and "2.5", a string only for names like "px".
			const themeStep = themeKey !== null && Number.isFinite(Number(themeKey)) ? Number(themeKey) : themeKey;
			const step = tailwind ? themeStep : spacingBase && Number.isInteger(value / spacingBase) ? value / spacingBase : null;
			return {
				figma: `${value}px`,
				uses: useList,
				matches: tokens.filter((t) => t.px !== null && Math.abs(t.px - value) < 0.01).map((t) => t.name),
				tailwindSpacingStep: isSpacing || !tailwind ? step : null,
				...(tailwind ? { tailwind: useList.flatMap((use) => themeClassesForLength(tailwind.index, use, value)) } : {}),
			};
		});
	const fontMap = [...families].sort().map((family) => {
		const key = family.toLowerCase();
		const matches = tokens
			.filter((t) => t.name.startsWith("--font-") && !/^--font-(weight|size)/.test(t.name))
			.filter((t) => t.value.split(",")[0].trim().replace(/^["']|["']$/g, "").toLowerCase() === key)
			.map((t) => t.name);
		const classes = tailwind ? tailwind.index.fontFamilies.filter((f) => f.first === key).map((f) => `font-${f.key}`) : [];
		return { figma: family, matches, ...(tailwind ? { tailwind: classes } : {}) };
	});

	// Design debt: values that exist in the design but in no project token. They stay as arbitrary values.
	// With the matcher, its "none" values are the list: the older lookup below does not know Tailwind's own scale
	// (p-4, red-500) and would call those hardcoded next to an exact class in "values".
	const none = matcher && matched ? matched.values.filter((v) => v.kind === "none") : null;
	const hardcoded = none
		? {
				colors: [...new Set(none.filter((v) => v.use).map((v) => v.figma))],
				lengths: none.filter((v) => !v.use).map((v) => ({ figma: v.figma, uses: [v.property] })),
				fonts: fontMap.filter((f) => !f.matches.length && !f.tailwind?.length).map((f) => f.figma),
			}
		: {
		colors: colorMap.filter((c) => !c.matches.length && !c.tailwind?.length).map((c) => c.figma),
		lengths: lengthMap
			// A spacing step is a token only for padding and gap; a radius of 8px is not "step 2".
			.filter((l) => !l.matches.length && !l.tailwind?.length && !(l.tailwindSpacingStep !== null && l.uses.some((u) => u === "padding" || u === "gap")))
			.map((l) => ({ figma: l.figma, uses: l.uses })),
		fonts: fontMap.filter((f) => !f.matches.length && !f.tailwind?.length).map((f) => f.figma),
	};
	const out = {
		frame: name,
		tokenFiles: files.map((f) => path.relative(dir, f)),
		tailwindConfig: tailwindConfig ? path.relative(dir, tailwindConfig) : null,
		spacingBasePx: spacingBase,
		colors: colorMap,
		lengths: lengthMap,
		fonts: fontMap,
		hardcoded,
		...(tailwind ? { skippedThemeColors: tailwind.index.skippedColors } : {}),
		...(matcher && matched
			? {
					colorScheme: colorScheme ?? "light",
					policy: matcher.policy,
					classIndex: matcher.summary,
					values: matched.values,
					typography: matched.typography,
					missingTokens: matched.values.filter((v) => v.kind === "none"),
					drift: matched.values.filter((v) => v.kind === "near"),
					// Colors several tokens share: the value cannot choose, the element's meaning does.
					sameValue: matched.values.flatMap((v) => {
						const same = equalColorTokens(v);
						return same.length ? [{ property: v.property, figma: v.figma, classes: same.map((c) => c.class), nodes: v.nodes }] : [];
					}),
				}
			: {}),
	};
	writeJson(path.join(outDir, "tokens-map.json"), out);
	const hardcodedCount = hardcoded.colors.length + hardcoded.lengths.length + hardcoded.fonts.length;
	log.out(
		[
			`tokens-map.json written for "${name}": ${colorMap.length} colors (${colorMap.length - hardcoded.colors.length} have a token), ${lengthMap.length} lengths, ${fontMap.length} fonts.`,
			tailwind ? `Tailwind 3 theme from ${path.relative(dir, tailwindConfig)}${tailwind.version ? ` (tailwindcss ${tailwind.version})` : ""}: use the "tailwind" classes in tokens-map.json.` : "",
			!matcher && tailwind?.index.skippedColors.length
				? `Theme colors skipped (their CSS variable is not in tokens.css): ${tailwind.index.skippedColors.slice(0, 10).join(", ")}${tailwind.index.skippedColors.length > 10 ? ", ..." : ""}`
				: "",
			// With the matcher, "Token matches" below replaces this older summary (missingTokens is the precise list).
			matcher
				? ""
				: hardcodedCount
				? `Hardcoded (no project token, design debt): ${[
						hardcoded.colors.length ? `colors ${hardcoded.colors.join(", ")}` : "",
						hardcoded.lengths.length ? `lengths ${hardcoded.lengths.map((l) => l.figma).join(", ")}` : "",
						hardcoded.fonts.length ? `fonts ${hardcoded.fonts.join(", ")}` : "",
					]
						.filter(Boolean)
						.join("; ")}. Keep the raw value and mention it in the hand-off.`
				: "Every color, length and font has a token.",
			!tailwind && spacingBase ? `Tailwind spacing base is ${spacingBase}px: a length L maps to the utility step L/${spacingBase} (e.g. 24px → 6).` : "",
			...(matcher && matched ? matcherSummaryLines(matcher, matched, dir) : []),
		]
			.filter(Boolean)
			.join("\n"),
	);
	return 0;
};
