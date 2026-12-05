import fs from "node:fs";
import path from "node:path";
import { AuthError, ConfigError, cliCommand, readJson, round, slugify, writeJson } from "./util.mjs";

export const CONFIG_FILE = "pp.config.json";
export const FRAMES_FILE = "frames.json";

/** Largest difference that still passes. Reasons are in skill/pixel-perfect/references/tolerances.md. */
export const DEFAULT_TOLERANCES = {
	position: 1,
	size: 1,
	textWidthPx: 2,
	textWidthRatio: 0.02,
	spacing: 0.5,
	radius: 0.5,
	borderWidth: 0.25,
	fontSize: 0,
	lineHeight: 0.5,
	letterSpacing: 0.1,
	colorDeltaE: 1.5,
	alpha: 0.02,
	shadow: 0.5,
	opacity: 0.02,
};

export const DEFAULT_PIXEL = {
	enabled: true,
	// pixelmatch 8 compares colors as an OKLab (HyAB) distance, not YIQ: 0.1 hid #EF4444 -> #DC2626 (ΔE 7.6).
	// 0.05 catches changes from about ΔE 5 and keeps the reference pages at ≤ 0.37% of the 0.5% limit;
	// smaller shifts on mapped elements are caught by the numeric ΔE 1.5 check.
	threshold: 0.05,
	maxMismatchPercent: 0.5,
	minSsim: 0.98,
	maskText: true,
	maskImages: false,
	deviceScaleFactor: 1,
};

/**
 * @typedef {{
 *   figma: string, route: string, viewport?: { width: number, height: number },
 *   masks?: string[], waitFor?: string, root?: string,
 *   auth?: string, actions?: unknown[], pseudo?: Record<string, string[]>,
 *   colorScheme?: "light" | "dark", time?: string, routes?: string,
 *   locale?: string, timezone?: string, expectStatus?: number,
 *   accept?: { node: string, property: string, reason: string }[],
 * }} FrameConfig
 * @typedef {{
 *   css: string[], tailwindConfig: string | null, arbitrary: "allow" | "forbid",
 *   nearPx: number, nearDeltaE: number, driftAsWarn: boolean, remPx?: number,
 * }} TokensConfig
 * @typedef {{ component: string, prop: string, from: string | null, overrides: string | null }} TypographyConfig
 * @typedef {{
 *   baseUrl: string, outDir: string, frames: Record<string, FrameConfig>,
 *   tolerances: typeof DEFAULT_TOLERANCES, pixel: typeof DEFAULT_PIXEL,
 *   tokens: TokensConfig, typography: TypographyConfig | null, i18n: { files: string[] },
 *   assetsDir: string, maxReportItems: number, ignoreHTTPSErrors: boolean,
 * }} Config
 */

export const findConfigFile = (startDir = process.cwd()) => {
	let dir = path.resolve(startDir);
	while (true) {
		const file = path.join(dir, CONFIG_FILE);
		if (fs.existsSync(file)) return file;
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
};

const SEARCH_SKIP = new Set(["node_modules", "dist", "build", "out", "coverage", "public", "vendor"]);

/**
 * pp.config.json in a subfolder, for callers that start in the workspace root while the npm project sits below it
 * (app/, apps/web/): the Stop hook runs there. Looks two levels down; null when none or more than one is found.
 * @param {string} [startDir]
 * @returns {string | null}
 */
export const findConfigFileBelow = (startDir = process.cwd()) => {
	/** @type {string[]} */
	const found = [];
	const scan = (dir, depth) => {
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (!entry.isDirectory() || entry.name.startsWith(".") || SEARCH_SKIP.has(entry.name)) continue;
			const sub = path.join(dir, entry.name);
			if (fs.existsSync(path.join(sub, CONFIG_FILE))) found.push(path.join(sub, CONFIG_FILE));
			else if (depth < 2) scan(sub, depth + 1);
		}
	};
	scan(path.resolve(startDir), 1);
	return found.length === 1 ? found[0] : null;
};

/**
 * The frame a command works on. Without a name it is the only frame of the project; with several frames the name
 * is required, so a command never works on a frame the caller did not mean.
 * @param {{ frames: Record<string, unknown> }} config
 * @param {string | undefined} arg
 * @param {string} usage e.g. "check <frame>"
 * @returns {string}
 */
export const frameArgument = (config, arg, usage) => {
	if (arg) return arg;
	const names = Object.keys(config.frames);
	if (names.length === 1) return names[0];
	if (!names.length) throw new ConfigError(`Usage: pixel-perfect ${usage}. No frames yet; run pixel-perfect spec <figma-url> --name <name> --route </path> first.`);
	throw new ConfigError(`Usage: pixel-perfect ${usage}. This project has ${names.length} frames, name the one you mean: ${names.join(", ")}.`);
};

/** Local frame list: <outDir>/frames.json lives in the git-ignored output folder, so frame links and routes stay out of the commit. */
export const framesFile = (dir, outDir) => path.join(dir, outDir, FRAMES_FILE);

/** @returns {Record<string, FrameConfig>} frames.json as { "<name>": { figma, route, ...keys } }; missing file = no frames */
const readLocalFrames = (file) => {
	if (!fs.existsSync(file)) return {};
	const shape = `${FRAMES_FILE} must look like {"<name>": {"figma": "<url>", "route": "/path"}}.`;
	let raw;
	try {
		raw = readJson(file);
	} catch (error) {
		throw new ConfigError(`${file} is not valid JSON: ${String(error.message).split("\n")[0]}. Fix it or delete it; "pixel-perfect spec <figma-url> --name <name> --route </path>" writes the entry again.`);
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.values(raw).some((entry) => !entry || typeof entry !== "object" || Array.isArray(entry))) {
		throw new ConfigError(shape);
	}
	return raw;
};

/** pp.config.json "frames" is read for older projects; an entry in frames.json wins key by key. */
const mergeFrames = (committed, local) => {
	const merged = { ...committed };
	for (const [name, entry] of Object.entries(local)) merged[name] = { ...(committed[name] ?? {}), ...entry };
	return merged;
};

/** Policy defaults: an arbitrary value is allowed when no token has the value; a token within 2px (ΔE 3) is "near". */
export const DEFAULT_TOKENS = { css: [], tailwindConfig: null, arbitrary: "allow", nearPx: 2, nearDeltaE: 3, driftAsWarn: true };

const readStringList = (value, key) => {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v.trim())) {
		throw new ConfigError(`"${key}" in ${CONFIG_FILE} must be a list of paths (strings), relative to ${CONFIG_FILE}.`);
	}
	return value;
};

/** @returns {TokensConfig} */
const readTokensConfig = (raw = {}) => {
	const tokens = { ...DEFAULT_TOKENS, ...raw, css: readStringList(raw.css, "tokens.css") };
	if (!["allow", "forbid"].includes(tokens.arbitrary)) {
		throw new ConfigError(`"tokens.arbitrary" must be "allow" or "forbid", got ${JSON.stringify(tokens.arbitrary)}.`);
	}
	for (const key of ["nearPx", "nearDeltaE"]) {
		if (typeof tokens[key] !== "number" || tokens[key] < 0) throw new ConfigError(`"tokens.${key}" must be a number ≥ 0.`);
	}
	if (typeof tokens.driftAsWarn !== "boolean") throw new ConfigError('"tokens.driftAsWarn" must be true or false.');
	// The root font size that rem tokens are converted with; without it the token stylesheets or 16px decide.
	if (tokens.remPx !== undefined && !(typeof tokens.remPx === "number" && tokens.remPx > 0)) throw new ConfigError(`"tokens.remPx" must be a number above 0 (the html font size in px), got ${JSON.stringify(tokens.remPx)}.`);
	return tokens;
};

/** "typography": { "component": "AcmeTypography", "prop": "variant", "from"?: "<package or .d.ts path>", "overrides"?: "<json path>" } */
const readTypographyConfig = (raw) => {
	if (raw === undefined || raw === null) return null;
	if (typeof raw !== "object" || typeof raw.component !== "string" || !raw.component.trim()) {
		throw new ConfigError('"typography" must look like { "component": "AcmeTypography", "prop": "variant", "from": "@acme/uikit" }.');
	}
	return { component: raw.component, prop: typeof raw.prop === "string" && raw.prop ? raw.prop : "variant", from: raw.from ?? null, overrides: raw.overrides ?? null };
};

/**
 * Deviations the team accepted for one frame: [{ node, property, reason }]. Checked findings that match become
 * info, and the report lists them as loosened, so a PASS with accepted deviations is never a plain PASS.
 * @param {FrameConfig} frame
 */
export const frameAccepted = (frame) => {
	if (frame.accept === undefined) return [];
	const shape = 'Frame "accept" must be a list of { "node": "<figma id>", "property": "<width|color|...>", "reason": "<why>" }.';
	if (!Array.isArray(frame.accept)) throw new ConfigError(shape);
	for (const entry of frame.accept) {
		if (!entry || typeof entry.node !== "string" || typeof entry.property !== "string" || typeof entry.reason !== "string" || !entry.reason.trim()) {
			throw new ConfigError(shape);
		}
	}
	return frame.accept;
};

/**
 * Numeric settings over their defaults. A value that is not a number ("off", null, "1px") would make every
 * comparison false and switch the check off without a trace, so it is an error.
 * @template {Record<string, number>} T
 * @param {unknown} raw @param {T} defaults @param {string} key
 * @returns {T}
 */
const readNumbers = (raw, defaults, key) => {
	if (raw === undefined || raw === null) return { ...defaults };
	if (typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError(`"${key}" in ${CONFIG_FILE} must be an object.`);
	for (const [name, value] of Object.entries(raw)) {
		if (!(name in defaults)) throw new ConfigError(`Unknown "${key}.${name}" in ${CONFIG_FILE}. Known: ${Object.keys(defaults).join(", ")}.`);
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new ConfigError(`"${key}.${name}" in ${CONFIG_FILE} must be a number ≥ 0, got ${JSON.stringify(value)}.`);
	}
	return { ...defaults, .../** @type {T} */ (raw) };
};

/** "pixel" settings with their types checked, for the same reason as readNumbers. */
const readPixelConfig = (raw) => {
	if (raw === undefined || raw === null) return { ...DEFAULT_PIXEL };
	if (typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError(`"pixel" in ${CONFIG_FILE} must be an object.`);
	for (const [name, value] of Object.entries(raw)) {
		if (!(name in DEFAULT_PIXEL)) throw new ConfigError(`Unknown "pixel.${name}" in ${CONFIG_FILE}. Known: ${Object.keys(DEFAULT_PIXEL).join(", ")}.`);
		const expected = typeof DEFAULT_PIXEL[name];
		const valid = expected === "boolean" ? typeof value === "boolean" : typeof value === "number" && Number.isFinite(value) && value >= 0;
		if (!valid) throw new ConfigError(`"pixel.${name}" in ${CONFIG_FILE} must be a ${expected === "boolean" ? "true or false" : "number ≥ 0"}, got ${JSON.stringify(value)}.`);
	}
	const pixel = { ...DEFAULT_PIXEL, ...raw };
	if (pixel.deviceScaleFactor < 1 || pixel.deviceScaleFactor > 4) throw new ConfigError(`"pixel.deviceScaleFactor" must be between 1 and 4, got ${pixel.deviceScaleFactor}.`);
	return pixel;
};

/** @returns {{ config: Config, file: string, dir: string }} */
export const loadConfig = (startDir = process.cwd()) => {
	const file = findConfigFile(startDir);
	if (!file) throw new ConfigError(`No ${CONFIG_FILE} found. Run "pixel-perfect init" in the project root first.`);
	let raw;
	try {
		raw = readJson(file);
	} catch (error) {
		throw new ConfigError(`${file} is not valid JSON: ${String(error.message).split("\n")[0]}. Fix the syntax; do not delete the file.`);
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError(`${file} must be a JSON object.`);
	const outDir = raw.outDir ?? ".pixel-perfect";
	const tolerances = readNumbers(raw.tolerances, DEFAULT_TOLERANCES, "tolerances");
	const pixel = readPixelConfig(raw.pixel);
	/** @type {Config} */
	const config = {
		// PP_BASE_URL keeps a personal dev URL (port, https domain) out of the shared pp.config.json.
		baseUrl: process.env.PP_BASE_URL?.trim() || raw.baseUrl || "http://localhost:3000",
		outDir,
		frames: mergeFrames(raw.frames ?? {}, readLocalFrames(framesFile(path.dirname(file), outDir))),
		tolerances,
		pixel,
		tokens: readTokensConfig(raw.tokens),
		typography: readTypographyConfig(raw.typography),
		i18n: { files: readStringList(raw.i18n?.files, "i18n.files") },
		assetsDir: raw.assetsDir ?? "public/figma",
		maxReportItems: raw.maxReportItems ?? 25,
		// For local dev servers on HTTPS with a self-signed or mkcert certificate.
		ignoreHTTPSErrors: raw.ignoreHTTPSErrors === true,
	};
	try {
		// "localhost:3000" parses as a URL with the scheme "localhost:", so the scheme is checked too.
		if (!/^https?:$/.test(new URL(config.baseUrl).protocol)) throw new Error("not http");
	} catch {
		throw new ConfigError(`"baseUrl" must be a full URL like http://localhost:3000, got ${JSON.stringify(config.baseUrl)} (${process.env.PP_BASE_URL?.trim() ? "from PP_BASE_URL" : CONFIG_FILE}).`);
	}
	return { config, file, dir: path.dirname(file) };
};

/** Rewrites only this frame's entry in <outDir>/frames.json; pp.config.json is never touched. */
export const saveFrame = (dir, config, name, frame) => {
	const file = framesFile(dir, config.outDir);
	const local = readLocalFrames(file);
	writeJson(file, { ...local, [name]: { ...(local[name] ?? {}), ...frame } });
};

/**
 * `arg` is a frame name or a Figma URL already in the config.
 * @param {Config} config
 * @param {string} arg
 */
export const resolveFrame = (config, arg) => {
	if (config.frames[arg]) return { name: arg, frame: config.frames[arg] };
	const byUrl = Object.entries(config.frames).find(([, f]) => f.figma === arg);
	if (byUrl) return { name: byUrl[0], frame: byUrl[1] };
	const known = Object.keys(config.frames);
	throw new ConfigError(
		`Unknown frame "${arg}". Known frames: ${known.length ? known.join(", ") : "none"}. ` +
			`Add one with: pixel-perfect spec <figma-url> --name <name> --route </path>`,
	);
};

export const frameDir = (dir, config, name) => path.join(dir, config.outDir, slugify(name));

const AUTH_STATE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const COLOR_SCHEMES = ["light", "dark"];

/** The one command an agent may suggest for a missing or expired session. It never runs it itself. */
export const loginCommand = (state) => `${cliCommand()} login --state ${state}`;

/**
 * The three ways forward when a page needs a session. The developer picks one, never the agent: signing in and
 * pasting a cookie are human steps, and a frame finished without the check is reported as unverified.
 */
export const authChoices = (state) =>
	`Stop and ask the user to choose: (1) sign in: "${loginCommand(state)}" in their own terminal; ` +
	`(2) paste the Cookie header from their own signed-in browser: "${loginCommand(state)} --cookie" in their own terminal; ` +
	`(3) no check: build from spec.md, then "${cliCommand()} finish <frame> --unverified". Never read the saved session files.`;

/** Saved sessions live in <outDir>/auth/<state>.json. The name is a file name, so it is restricted. */
export const authStateFile = (dir, config, state) => {
	if (typeof state !== "string" || !AUTH_STATE_NAME.test(state)) {
		throw new ConfigError(`Invalid session name ${JSON.stringify(state)}. Use letters, digits, "-", "_" or "." (for example "default" or "verified").`);
	}
	return path.join(dir, config.outDir, "auth", `${state}.json`);
};

/** Path of an existing saved session, or a ConfigError that tells the agent to ask the person. */
export const requireAuthStateFile = (dir, config, state) => {
	const file = authStateFile(dir, config, state);
	if (!fs.existsSync(file)) {
		throw new AuthError(`No saved session "${state}". ${authChoices(state)}`);
	}
	return file;
};

/**
 * Frame keys that change what the browser shows. They are legitimate (the design has a dark mode,
 * a modal, a signed-in state), so they are listed in the report but never count as loosened.
 * @param {FrameConfig} frame
 * @returns {Record<string, unknown>}
 */
export const frameConditions = (frame) => {
	if (frame.auth !== undefined && (typeof frame.auth !== "string" || !frame.auth)) {
		throw new ConfigError('Frame "auth" must be a session name, for example "default".');
	}
	if (frame.colorScheme !== undefined && !COLOR_SCHEMES.includes(frame.colorScheme)) {
		throw new ConfigError(`Frame "colorScheme" must be "light" or "dark", got ${JSON.stringify(frame.colorScheme)}.`);
	}
	if (frame.time !== undefined && (typeof frame.time !== "string" || Number.isNaN(Date.parse(frame.time)))) {
		throw new ConfigError(`Frame "time" must be an ISO date string like "2026-06-15T10:00:00Z", got ${JSON.stringify(frame.time)}.`);
	}
	if (frame.routes !== undefined && (typeof frame.routes !== "string" || !frame.routes)) {
		throw new ConfigError('Frame "routes" must be a path to a JSON file, relative to pp.config.json.');
	}
	const size = (value) => Number.isInteger(value) && value >= 200 && value <= 10_000;
	if (frame.viewport !== undefined && (!frame.viewport || typeof frame.viewport !== "object" || !size(frame.viewport.width) || !size(frame.viewport.height))) {
		throw new ConfigError(`Frame "viewport" must look like {"width": 1440, "height": 900} (whole numbers from 200 to 10000), got ${JSON.stringify(frame.viewport)}.`);
	}
	for (const key of /** @type {const} */ (["root", "waitFor", "locale", "timezone"])) {
		if (frame[key] !== undefined && (typeof frame[key] !== "string" || !frame[key].trim())) throw new ConfigError(`Frame "${key}" must be a non-empty string, got ${JSON.stringify(frame[key])}.`);
	}
	if (frame.masks !== undefined && (!Array.isArray(frame.masks) || frame.masks.some((m) => typeof m !== "string" || !m.trim()))) {
		throw new ConfigError('Frame "masks" must be a list of CSS selectors.');
	}
	if (frame.expectStatus !== undefined && !(Number.isInteger(frame.expectStatus) && frame.expectStatus >= 200 && frame.expectStatus <= 599)) {
		throw new ConfigError(`Frame "expectStatus" must be an HTTP status like 404, got ${JSON.stringify(frame.expectStatus)}.`);
	}
	return {
		// Shown in the report header: the page is measured at this size and inside this element, not at the frame size.
		...(frame.viewport ? { viewport: frame.viewport } : {}),
		...(frame.root ? { root: frame.root } : {}),
		...(frame.locale ? { locale: frame.locale } : {}),
		...(frame.timezone ? { timezone: frame.timezone } : {}),
		...(frame.expectStatus ? { expectStatus: frame.expectStatus } : {}),
		...(frame.auth ? { auth: frame.auth } : {}),
		// The text typed by a "fill" step stays out of reports and state files.
		...(frame.actions?.length ? { actions: frame.actions.map((step) => (Array.isArray(step?.fill) ? { fill: [step.fill[0], "(text not shown)"] } : step)) } : {}),
		...(frame.pseudo && Object.keys(frame.pseudo).length ? { pseudo: frame.pseudo } : {}),
		// "light" is the default, so only "dark" changes anything.
		...(frame.colorScheme === "dark" ? { colorScheme: "dark" } : {}),
		...(frame.time ? { time: frame.time } : {}),
		...(frame.routes ? { routes: frame.routes } : {}),
	};
};

/**
 * Mock definitions for browser requests: [{ url (glob), method?, status?, json?, body?, headers? }].
 * @param {string} dir directory of pp.config.json
 * @param {string} file path from the frame's "routes" key, relative to `dir`
 */
export const loadRoutes = (dir, file) => {
	const full = path.resolve(dir, file);
	if (!fs.existsSync(full)) throw new ConfigError(`Frame "routes" file not found: ${file} (relative to pp.config.json).`);
	let list;
	try {
		list = readJson(full);
	} catch (error) {
		throw new ConfigError(`Frame "routes" file ${file} is not valid JSON: ${error.message}`);
	}
	if (!Array.isArray(list)) throw new ConfigError(`Frame "routes" file ${file} must be a JSON array of { "url": "<glob>", "json": ... } objects.`);
	list.forEach((entry, i) => {
		if (!entry || typeof entry.url !== "string" || !entry.url) throw new ConfigError(`${file}[${i}]: "url" (a glob like "**/api/profile") is required.`);
		if (entry.status !== undefined && !Number.isInteger(entry.status)) throw new ConfigError(`${file}[${i}]: "status" must be an integer.`);
		if (entry.body !== undefined && typeof entry.body !== "string") throw new ConfigError(`${file}[${i}]: "body" must be a string (use "json" for objects).`);
	});
	return list;
};

/**
 * Everything that weakens the check. Any entry turns a PASS into PASS_LOOSENED (exit 4),
 * so a PASS cannot be bought by config edits, flags or a hand-made reference.
 * @param {{
 *   config: Config, frame: FrameConfig, spec: any, flags: Record<string, string | boolean>,
 *   url: string, maskedShare: number, pixelRan: boolean, suspiciousCount?: number,
 * }} input
 */
export const collectLoosened = ({ config, frame, spec, flags, url, maskedShare, pixelRan, suspiciousCount = 0 }) => {
	const expectedUrl = new URL(frame.route ?? "/", config.baseUrl).toString();
	const urlDiffers = (() => {
		try {
			return new URL(url).toString() !== expectedUrl;
		} catch {
			return true;
		}
	})();
	const masks = frame.masks ?? [];
	const rootFlag = typeof flags["root-selector"] === "string" ? flags["root-selector"] : null;
	return [
		...(masks.length
			? [
					maskedShare > 2
						? `masks (${masks.join(", ")}) hide ${round(maskedShare, 1)}% of the frame from the pixel gate`
						: `masks (${masks.join(", ")}) hide part of the page from the pixel gate`,
				]
			: []),
		...(config.pixel.maskImages ? ["pixel.maskImages=true (images are not compared)"] : []),
		...Object.entries(config.tolerances).filter(([k, v]) => v > DEFAULT_TOLERANCES[k]).map(([k, v]) => `tolerances.${k}=${v} (default ${DEFAULT_TOLERANCES[k]})`),
		...(config.pixel.threshold > DEFAULT_PIXEL.threshold ? [`pixel.threshold=${config.pixel.threshold} (default ${DEFAULT_PIXEL.threshold})`] : []),
		...(config.pixel.maxMismatchPercent > DEFAULT_PIXEL.maxMismatchPercent ? [`pixel.maxMismatchPercent=${config.pixel.maxMismatchPercent}`] : []),
		...(config.pixel.minSsim < DEFAULT_PIXEL.minSsim ? [`pixel.minSsim=${config.pixel.minSsim}`] : []),
		...(spec.frame?.fileKey === null || spec.frame?.fileVersion === "image" ? ["image-only frame (no Figma data: only the pixel gate runs)"] : []),
		...(spec.frame?.referenceSource === "supplied" ? ["reference.png was supplied with --reference, not exported from Figma by pixel-perfect"] : []),
		...(typeof flags.url === "string" && urlDiffers ? [`--url ${url} differs from baseUrl+route (${expectedUrl})`] : []),
		...(rootFlag !== null && rootFlag !== frame.root ? [`--root-selector ${rootFlag} (a smaller part of the page is compared)`] : []),
		// A wider or narrower window without "root" changes what the frame is compared with (a 1456px window hides a 16px margin).
		...(frame.viewport && !frame.root && rootFlag === null && spec.frame?.width && Math.abs(frame.viewport.width - Math.round(spec.frame.width)) > 1
			? [`viewport ${frame.viewport.width}px wide, the frame is ${Math.round(spec.frame.width)}px and no "root" is set`]
			: []),
		...(!pixelRan ? ["pixel gate not run"] : []),
		// Mocked data can hide a broken data flow, so a person confirms it (unlike auth, actions or dark mode).
		...(frame.routes ? [`browser API responses mocked (${frame.routes})`] : []),
		...(suspiciousCount > 0 ? [`suspicious edits outside the page: ${suspiciousCount} files`] : []),
		...(frameAccepted(frame).length ? [`accepted deviations in frames.json: ${frameAccepted(frame).map((a) => `${a.node} ${a.property}`).join(", ")}`] : []),
	];
};
