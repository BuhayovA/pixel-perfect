import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Error that maps to exit code 2 (configuration or environment problem). */
export class ConfigError extends Error {}

/** The page needs a signed-in session that is missing, expired or not accepted (still exit code 2). */
export class AuthError extends ConfigError {}

/**
 * Flags that never take a value. Without this list `check --no-pixel pricing-375` would read the frame name as the
 * value of --no-pixel and silently work on the first frame of the config.
 */
export const BOOLEAN_FLAGS = new Set([
	"assets", "audit", "claude", "cookie", "force", "help", "json", "keep-ids", "kiro", "more-rounds", "no-hook", "no-pixel", "npm", "raw", "self-contained",
	"unverified", "write",
]);

/**
 * Accepts `--key value`, `--key=value` and bare `--flag`. Flags in BOOLEAN_FLAGS never consume the next argument.
 * @param {string[]} argv
 */
export const parseArgs = (argv) => {
	/** @type {string[]} */
	const positionals = [];
	/** @type {Record<string, string | boolean>} */
	const flags = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg.startsWith("--")) {
			positionals.push(arg);
			continue;
		}
		const [key, inline] = arg.slice(2).split(/=(.*)/s);
		if (inline !== undefined) {
			flags[key] = inline;
			continue;
		}
		const next = argv[i + 1];
		if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith("--")) {
			flags[key] = next;
			i++;
			continue;
		}
		flags[key] = true;
	}
	return { positionals, flags };
};

/** Variables the CLI reads from .env files: the Figma token and its own PP_* settings. */
const ENV_NAMES = /^(FIGMA_TOKEN|PP_[A-Z0-9_]+)$/;

/**
 * Walks up from `startDir` to the first folder with .env.local or .env and loads the kit's variables from both.
 * .env.local wins because many projects commit .env and keep secrets in .env.local.
 * Existing process.env values win over both.
 * @param {string} startDir
 */
export const loadDotEnv = (startDir) => {
	let dir = path.resolve(startDir);
	while (true) {
		const files = [".env.local", ".env"].map((name) => path.join(dir, name)).filter((file) => fs.existsSync(file));
		if (files.length) {
			for (const file of files) {
				for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
					const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
					if (!match) continue;
					const value = match[2].replace(/^(['"])(.*)\1$/, "$2");
					// Only the kit's own variables: a project's NODE_OPTIONS or DEBUG must not reach npm, git or the browser.
					if (!ENV_NAMES.test(match[1])) continue;
					if (process.env[match[1]] === undefined) process.env[match[1]] = value;
				}
			}
			return files;
		}
		const parent = path.dirname(dir);
		if (parent === dir) return [];
		dir = parent;
	}
};

export const ensureDir = (dir) => {
	fs.mkdirSync(dir, { recursive: true });
	return dir;
};

/** Written to a temporary file and renamed, so a reader (the Stop hook, a second command) never sees half a file. */
export const writeJson = (file, data) => {
	ensureDir(path.dirname(file));
	const temp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(temp, `${JSON.stringify(data, null, "\t")}\n`);
	fs.renameSync(temp, file);
};

export const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

/** Drops float noise like 23.999999. */
export const round = (value, digits = 2) => {
	const factor = 10 ** digits;
	return Math.round(value * factor) / factor;
};

export const px = (value) => `${round(value, 2)}px`;

/** Simple ru/uk transliteration; other scripts fall through to the hash fallback in slugify. */
const CYRILLIC = {
	а: "a", б: "b", в: "v", г: "g", ґ: "g", д: "d", е: "e", є: "ye", ё: "yo", ж: "zh", з: "z", и: "i", і: "i", ї: "yi", й: "y",
	к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch",
	ш: "sh", щ: "shch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};

const transliterate = (text) => [...text].map((char) => CYRILLIC[char] ?? char).join("");

/** Names without any Latin letters or digits ("画面", "🙂") get a short hash so two frames never share a folder. */
export const slugify = (name) => {
	const slug = transliterate(name.toLowerCase())
		.normalize("NFKD")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug || `frame-${crypto.createHash("sha1").update(name).digest("hex").slice(0, 6)}`;
};

export const log = {
	info: (message) => process.stderr.write(`${message}\n`),
	out: (message) => process.stdout.write(`${message}\n`),
};

/** "check" compares this to refuse a spec.json that was edited after download. */
export const hashNodes = (nodes) => crypto.createHash("sha256").update(JSON.stringify(nodes)).digest("hex").slice(0, 16);

/** Same idea for binary files: "check" compares reference.png to the hash recorded by "spec". */
export const hashFile = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 16);

const LOCALE_PREFIX = /^\/[a-z]{2,3}(-[a-z]{2,4})?$/i;

/**
 * True when the browser landed on the page that was requested. A locale prefix added by the app
 * (/order -> /en/order, / -> /en) is the same page; anything else (/login, /onboarding/order) is a redirect.
 * @param {string} requestedPath @param {string} landedPath
 */
export const isSamePagePath = (requestedPath, landedPath) => {
	const trim = (p) => p.replace(/\/+$/, "") || "/";
	const want = trim(requestedPath);
	const got = trim(landedPath);
	if (got === want) return true;
	if (want === "/") return LOCALE_PREFIX.test(got);
	return got.endsWith(want) && LOCALE_PREFIX.test(got.slice(0, got.length - want.length));
};

// How to run this CLI from the current directory: npx when the project depends on the kit,
// `node <path>` when the CLI lives inside the skill folder (self-contained install).
export const cliCommand = (from = process.cwd()) => {
	const bin = fileURLToPath(new URL("../bin/pp.mjs", import.meta.url));
	if (bin.split(path.sep).includes("node_modules")) return "npx --no-install pixel-perfect";
	const relative = path.relative(from, bin);
	// A CLI far outside the project (a plugin cache, a kit checkout) is clearer as an absolute path.
	return `node ${!relative || relative.startsWith(path.join("..", "..", "..")) ? bin : relative}`;
};
