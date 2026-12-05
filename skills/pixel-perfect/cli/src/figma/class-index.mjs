import { createRequire } from "node:module";
import path from "node:path";
import { importTailwindConfig, makeRequirers, resolveFrom } from "../commands/tokens.mjs";
import { ConfigError, readJson } from "../util.mjs";

/**
 * Class → declarations index of a Tailwind 3 project, built with the project's own tailwindcss:
 * the class list of the resolved context (preset, theme.extend, addUtilities, addComponents) is compiled once
 * and every rule whose selector is a single class (no pseudo, outside @media) is kept.
 *
 * @typedef {"preset" | "config" | "plugin" | "tailwind"} ClassSource
 * @typedef {{ decls: Record<string, string>, source: ClassSource }} ClassEntry  decls include the rule's own --tw-* variables
 * @typedef {{
 *   entries: Map<string, ClassEntry>, baseVars: Record<string, string>, theme: Record<string, any>,
 *   version: string | null, ms: number, fallback: boolean, fallbackReason: string | null,
 * }} ClassIndex
 */

/** Class families that carry the values Figma has: sizes, spacing, radius, borders, type and colors. */
const INTERESTING = /^(?:w|min-w|max-w|h|min-h|max-h|size|p[xytrblse]?|m[xytrblse]?|gap(?:-[xy])?|rounded(?:-[a-z]{1,2})?|border(?:-[xytrblse])?|text|bg|leading|tracking|font|opacity)(?:-|$)/;

/** Thrown when a Tailwind internal the index needs is missing; the caller falls back to the resolveConfig index. */
class IndexUnavailable extends Error {}

const loadModule = (requirers, id) => {
	const file = resolveFrom(requirers, id);
	if (!file) throw new IndexUnavailable(`${id} is not resolvable from the project`);
	const mod = createRequire(file)(file);
	return mod?.default && typeof mod !== "function" ? mod.default : mod;
};

/** Loads tailwind.config.* the way the existing tokens path does (jiti for .ts, so a CommonJS preset in a "type": "module" package works). */
const loadUserConfig = async (configFile, requirers, projectDir) => {
	const rel = path.relative(projectDir, configFile) || configFile;
	let userConfig;
	try {
		userConfig = await importTailwindConfig(configFile, requirers);
	} catch (error) {
		if (error instanceof ConfigError) throw error;
		throw new ConfigError(`Failed to load ${rel}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!userConfig || typeof userConfig !== "object") throw new ConfigError(`${rel} does not export a Tailwind config object.`);
	return userConfig;
};

const resolvePreset = (preset) => (typeof preset === "function" ? preset() : preset);

/** The same config without any plugin (its own and its presets'), to tell plugin classes apart. */
const withoutPlugins = (config) => ({
	...config,
	plugins: [],
	...(Array.isArray(config.presets) ? { presets: config.presets.map((p) => withoutPlugins(resolvePreset(p) ?? {})) } : {}),
});

/** Without "presets" Tailwind applies its default config again ("presets": [] would remove it). */
const withoutPresets = (config) => {
	const { presets: _presets, ...rest } = config;
	return { ...rest, plugins: [] };
};

/** "\\32 xl" and "w-1\\/2" → the class name as written in markup. */
const unescapeClass = (selector) =>
	selector.replace(/\\([0-9a-fA-F]{1,6})\s?|\\([\s\S])/g, (_, hex, char) => (hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : char));

/** ".max-w-modal-sm" → "max-w-modal-sm"; null for anything with a pseudo-class, a combinator or a second selector. */
const singleClass = (selector, important) => {
	let s = selector.trim();
	if (typeof important === "string" && s.startsWith(`${important} `)) s = s.slice(important.length + 1).trim();
	const m = /^\.((?:\\[\s\S]|[^\s.:>+~,[\]#()*])+)$/.exec(s);
	return m ? unescapeClass(m[1]) : null;
};

/** Source of a class by which context knows it: full config, without plugins, without presets, Tailwind's defaults. */
const sourceOf = (cls, sets) => {
	if (!sets.noPlugins.has(cls)) return "plugin";
	if (!sets.noPresets.has(cls)) return "preset";
	if (!sets.defaults.has(cls)) return "config";
	return "tailwind";
};

/**
 * @param {{ configFile: string, projectDir: string }} input
 * @returns {Promise<ClassIndex>}
 */
const compileIndex = async ({ configFile, projectDir }) => {
	const started = Date.now();
	const requirers = makeRequirers(projectDir, configFile);
	const userConfig = await loadUserConfig(configFile, requirers, projectDir);
	const resolveConfig = loadModule(requirers, "tailwindcss/resolveConfig");
	const tailwindPath = resolveFrom(requirers, "tailwindcss/package.json");
	if (!tailwindPath) throw new IndexUnavailable("tailwindcss is not resolvable from the project");
	const version = readJson(tailwindPath).version ?? null;
	if (version && !version.startsWith("3.")) throw new IndexUnavailable(`tailwindcss ${version} is not Tailwind 3`);
	const tailwindRequire = [createRequire(tailwindPath)];
	const contextUtils = loadModule(tailwindRequire, "tailwindcss/lib/lib/setupContextUtils");
	const createContext = contextUtils?.createContext;
	if (typeof createContext !== "function") throw new IndexUnavailable("tailwindcss/lib/lib/setupContextUtils has no createContext");
	const postcss = (() => {
		try {
			return loadModule(requirers, "postcss");
		} catch {
			return loadModule(tailwindRequire, "postcss");
		}
	})();
	const tailwindPlugin = loadModule(requirers, "tailwindcss");
	if (typeof postcss !== "function" || typeof tailwindPlugin !== "function") throw new IndexUnavailable("postcss or the tailwindcss PostCSS plugin did not load");

	const classList = (config) => {
		const context = createContext(resolveConfig(config));
		if (typeof context?.getClassList !== "function") throw new IndexUnavailable("this tailwindcss has no context.getClassList (Tailwind 3.1+)");
		return new Set(context.getClassList().map((c) => (Array.isArray(c) ? c[0] : c)));
	};
	const resolved = resolveConfig(userConfig);
	// Tailwind's defaults with the options that change class names; unset keys stay out (separator: undefined breaks Tailwind).
	const defaultsConfig = {
		content: [],
		...Object.fromEntries(["prefix", "separator", "important", "corePlugins"].filter((k) => userConfig[k] !== undefined).map((k) => [k, userConfig[k]])),
	};
	const all = classList(userConfig);
	const sets = {
		noPlugins: classList(withoutPlugins(userConfig)),
		noPresets: classList(withoutPresets(userConfig)),
		defaults: classList(defaultsConfig),
	};
	const prefix = typeof resolved.prefix === "string" ? resolved.prefix : "";
	const wanted = [...all].filter((cls) => {
		if (!sets.noPlugins.has(cls)) return true;
		const bare = prefix && cls.startsWith(prefix) ? cls.slice(prefix.length) : cls;
		return INTERESTING.test(bare);
	});

	/** Compiles `classes` with `config` and keeps the rules whose selector is one class; :root variables go to `vars`. */
	const compile = async (config, classes, vars = {}) => {
		/** @type {Map<string, Record<string, string>>} */
		const found = new Map();
		if (!classes.length) return found;
		const result = await postcss([tailwindPlugin({ ...config, content: [{ raw: classes.join(" "), extension: "html" }] })]).process(
			"@tailwind base;\n@tailwind components;\n@tailwind utilities;\n",
			{ from: undefined },
		);
		const important = resolveConfig(config).important;
		result.root.walkRules((rule) => {
			if (rule.parent?.type !== "root") return;
			/** @type {Record<string, string>} */
			const decls = {};
			rule.walkDecls((decl) => {
				decls[decl.prop] = decl.value;
			});
			for (const selector of rule.selectors ?? [rule.selector]) {
				if (selector.trim() === ":root") {
					for (const [prop, value] of Object.entries(decls)) if (prop.startsWith("--") && !prop.startsWith("--tw-")) vars[prop] = value;
					continue;
				}
				const cls = singleClass(selector, important);
				if (cls) found.set(cls, { ...(found.get(cls) ?? {}), ...decls });
			}
		});
		return found;
	};
	/** @type {Record<string, string>} */
	const baseVars = {};
	const compiled = await compile(userConfig, wanted, baseVars);
	// A default class name can carry a preset or config value (gray-500 → var(--color-gray-500)): compare the declarations.
	const same = (a, b) => Boolean(a && b) && JSON.stringify(a) === JSON.stringify(b);
	const defaultNames = wanted.filter((cls) => compiled.has(cls) && sourceOf(cls, sets) === "tailwind");
	const defaultDecls = await compile(defaultsConfig, defaultNames);
	const overridden = new Set(defaultNames.filter((cls) => !same(defaultDecls.get(cls), compiled.get(cls))));
	const configDecls = await compile(withoutPresets(userConfig), [...overridden]);
	const overriddenSource = (cls) => (same(configDecls.get(cls), compiled.get(cls)) ? "config" : "preset");
	/** @type {Map<string, ClassEntry>} */
	const entries = new Map();
	for (const [cls, decls] of compiled) {
		if (!all.has(cls)) continue;
		const source = sourceOf(cls, sets);
		entries.set(cls, { decls, source: source === "tailwind" && overridden.has(cls) ? overriddenSource(cls) : source });
	}
	return { entries, baseVars, theme: resolved.theme ?? {}, version, ms: Date.now() - started, fallback: false, fallbackReason: null };
};

// -------------------------------------------------------------------------------------------------------------
// Fallback: theme sections of resolveConfig, written as the declarations Tailwind would generate.
// Used when the tailwindcss internals above are missing (older or patched Tailwind 3).
// -------------------------------------------------------------------------------------------------------------

/** Theme section → class prefix and the CSS properties its classes set. */
const THEME_CLASSES = [
	["width", "w", ["width"]],
	["minWidth", "min-w", ["min-width"]],
	["maxWidth", "max-w", ["max-width"]],
	["height", "h", ["height"]],
	["minHeight", "min-h", ["min-height"]],
	["maxHeight", "max-h", ["max-height"]],
	["padding", "p", ["padding"]],
	["padding", "px", ["padding-left", "padding-right"]],
	["padding", "py", ["padding-top", "padding-bottom"]],
	["margin", "m", ["margin"]],
	["gap", "gap", ["gap"]],
	["gap", "gap-x", ["column-gap"]],
	["gap", "gap-y", ["row-gap"]],
	["borderRadius", "rounded", ["border-radius"]],
	["borderWidth", "border", ["border-width"]],
	["lineHeight", "leading", ["line-height"]],
	["letterSpacing", "tracking", ["letter-spacing"]],
	["opacity", "opacity", ["opacity"]],
];
const COLOR_CLASSES = [
	["textColor", "text", "color"],
	["backgroundColor", "bg", "background-color"],
	["borderColor", "border", "border-color"],
];

const classFor = (prefix, key) => (key === "DEFAULT" ? prefix : `${prefix}-${key}`);

const flattenColors = (palette, keys = []) =>
	Object.entries(palette ?? {}).flatMap(([name, value]) => {
		if (value && typeof value === "object" && !Array.isArray(value)) return flattenColors(value, name === "DEFAULT" ? keys : [...keys, name]);
		const parts = name === "DEFAULT" ? keys : [...keys, name];
		return parts.length ? [{ key: parts.join("-"), value }] : [];
	});

const colorText = (value) => {
	let raw = value;
	if (typeof raw === "function") {
		try {
			raw = raw({ opacityValue: "1" });
		} catch {
			return null;
		}
	}
	return typeof raw === "string" ? raw.replace(/<alpha-value>/g, "1") : null;
};

/** @returns {Map<string, Record<string, string>>} */
const themeDeclarations = (theme) => {
	/** @type {Map<string, Record<string, string>>} */
	const out = new Map();
	for (const [section, prefix, props] of THEME_CLASSES) {
		for (const [key, value] of Object.entries(theme[section] ?? {})) {
			if (typeof value !== "string" && typeof value !== "number") continue;
			if (String(key).startsWith("-")) continue;
			out.set(classFor(prefix, key), Object.fromEntries(props.map((p) => [p, String(value)])));
		}
	}
	for (const [key, value] of Object.entries(theme.fontSize ?? {})) {
		const [size, meta] = Array.isArray(value) ? value : [value];
		if (typeof size !== "string") continue;
		const decls = { "font-size": size };
		const extra = typeof meta === "string" ? { lineHeight: meta } : (meta ?? {});
		if (extra.lineHeight !== undefined) decls["line-height"] = String(extra.lineHeight);
		if (extra.letterSpacing !== undefined) decls["letter-spacing"] = String(extra.letterSpacing);
		if (extra.fontWeight !== undefined) decls["font-weight"] = String(extra.fontWeight);
		out.set(`text-${key}`, decls);
	}
	for (const [section, prefix, prop] of COLOR_CLASSES) {
		for (const { key, value } of flattenColors(theme[section] ?? theme.colors)) {
			const text = colorText(value);
			if (text) out.set(`${prefix}-${key}`, { [prop]: text });
		}
	}
	return out;
};

/** @returns {Promise<ClassIndex>} */
const themeIndex = async ({ configFile, projectDir }, reason) => {
	const started = Date.now();
	const requirers = makeRequirers(projectDir, configFile);
	const userConfig = await loadUserConfig(configFile, requirers, projectDir);
	const resolveFile = resolveFrom(requirers, "tailwindcss/resolveConfig");
	if (!resolveFile) {
		throw new ConfigError(
			`tailwindcss/resolveConfig is not resolvable from ${projectDir}. tokens.tailwindConfig needs Tailwind 3 installed in the project ` +
				`(Tailwind 4 has no resolveConfig: keep tokens.css with @theme and remove tokens.tailwindConfig).`,
		);
	}
	const loaded = createRequire(resolveFile)(resolveFile);
	const resolveConfig = typeof loaded === "function" ? loaded : loaded.default;
	const theme = resolveConfig(userConfig).theme ?? {};
	const defaults = themeDeclarations(resolveConfig({ content: [] }).theme ?? {});
	const withoutPreset = themeDeclarations(resolveConfig(withoutPresets(userConfig)).theme ?? {});
	/** @type {Map<string, ClassEntry>} */
	const entries = new Map();
	const same = (a, b) => Boolean(a && b) && JSON.stringify(a) === JSON.stringify(b);
	for (const [cls, decls] of themeDeclarations(theme)) {
		const source = same(defaults.get(cls), decls) ? "tailwind" : same(withoutPreset.get(cls), decls) ? "config" : "preset";
		entries.set(cls, { decls, source });
	}
	const versionPath = resolveFrom(requirers, "tailwindcss/package.json");
	return { entries, baseVars: {}, theme, version: versionPath ? readJson(versionPath).version : null, ms: Date.now() - started, fallback: true, fallbackReason: reason };
};

/**
 * Builds the class index of a Tailwind 3 project. Uses the compiled class list when the tailwindcss internals are
 * available and falls back to the resolveConfig theme (no plugin classes) otherwise; `fallback` says which ran.
 * @param {{ configFile: string, projectDir: string }} input absolute tailwind.config path and the folder of pp.config.json
 * @returns {Promise<ClassIndex>}
 */
export const buildClassIndex = async (input) => {
	try {
		return await compileIndex(input);
	} catch (error) {
		if (error instanceof ConfigError) throw error;
		const reason = error instanceof IndexUnavailable ? error.message : `compiling the class list failed: ${error instanceof Error ? error.message : String(error)}`;
		return themeIndex(input, reason);
	}
};
