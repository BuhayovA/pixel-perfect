import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { authStateFile, loadConfig, loginCommand } from "../config.mjs";
import { launchChromium } from "../measure/browser.mjs";
import { ConfigError, ensureDir, isSamePagePath, log } from "../util.mjs";

/**
 * A saved session is a credential. The folder and the file get owner-only permissions before anything is written,
 * so the content is never readable by others, not even for a moment.
 */
const prepareSecretFile = (file) => {
	const dir = ensureDir(path.dirname(file));
	try {
		fs.chmodSync(dir, 0o700);
		if (!fs.existsSync(file)) fs.writeFileSync(file, "", { mode: 0o600 });
		fs.chmodSync(file, 0o600);
	} catch {
		// File systems without POSIX permissions (Windows): nothing to restrict here.
	}
};

/** Resolves on Enter; rejects if the window is closed first or stdin ends, so nothing half-saved is reported as done. */
const waitForEnter = (browser) =>
	new Promise((resolve, reject) => {
		const rl = readline.createInterface({ input: process.stdin });
		let settled = false;
		const settle = (error) => {
			if (settled) return;
			settled = true;
			browser.off("disconnected", handleClosed);
			rl.close();
			if (error) reject(error);
			else resolve();
		};
		const handleClosed = () => settle(new ConfigError("The browser window was closed before Enter was pressed, so no session was saved. Run the command again."));
		browser.once("disconnected", handleClosed);
		rl.once("line", () => settle());
		rl.once("close", () => settle(new ConfigError("Input ended before Enter was pressed, so no session was saved. Run the command in an interactive terminal.")));
	});

const BRACKETED_PASTE = /\x1b\[20[01]~/g;
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Reads one line without echoing it. Raw mode also lifts the terminal's line length limit (4096 bytes on Linux),
 * which a long Cookie header can exceed.
 */
const readHidden = (prompt) =>
	new Promise((resolve, reject) => {
		const { stdin, stdout } = process;
		let value = "";
		const finish = (error) => {
			stdin.off("data", handleData);
			stdin.setRawMode(false);
			stdin.pause();
			stdout.write("\n");
			if (error) reject(error);
			else resolve(value);
		};
		const handleData = (chunk) => {
			for (const char of chunk) {
				if (char === "\r" || char === "\n") return finish();
				if (char === "\u0003" || char === "\u0004") return finish(new ConfigError("Cancelled, no session was saved."));
				if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
				else value += char;
			}
		};
		stdout.write(prompt);
		stdin.setEncoding("utf8");
		stdin.setRawMode(true);
		stdin.resume();
		stdin.on("data", handleData);
	});

/**
 * Parses the value of a "cookie" request header ("a=1; b=2", with or without the "Cookie:" prefix).
 * Error messages never quote a value: it is a signed-in session.
 * @param {string} text
 * @returns {{ name: string, value: string }[]} one entry per name, the first one wins (the browser sends the most specific path first)
 */
export const parseCookieHeader = (text) => {
	const body = text.replace(BRACKETED_PASTE, "").trim().replace(/^cookie\s*:\s*/i, "");
	const cookies = new Map();
	body.split(";").forEach((part, index) => {
		const pair = part.trim();
		if (!pair) return;
		const eq = pair.indexOf("=");
		if (eq <= 0) throw new ConfigError(`Part ${index + 1} of the pasted text is not "name=value". Copy the whole value of the "cookie" request header.`);
		const name = pair.slice(0, eq).trim();
		if (!COOKIE_NAME.test(name)) throw new ConfigError(`Part ${index + 1} of the pasted text has no valid cookie name. Copy the whole value of the "cookie" request header.`);
		if (!cookies.has(name)) cookies.set(name, pair.slice(eq + 1).trim());
	});
	if (!cookies.size) throw new ConfigError("Nothing to save: the pasted text has no cookies.");
	return [...cookies].map(([name, value]) => ({ name, value }));
};

/** Playwright storage state with the cookies bound to the dev server's host, like the browser had them. */
export const cookieStorageState = (cookies, baseUrl) => {
	const { hostname, protocol } = new URL(baseUrl);
	return {
		cookies: cookies.map(({ name, value }) => ({ name, value, domain: hostname, path: "/", expires: -1, httpOnly: false, secure: protocol === "https:", sameSite: "Lax" })),
		origins: [],
	};
};

const flagText = (flags, key, fallback) => {
	if (flags[key] === undefined) return fallback;
	if (typeof flags[key] !== "string") throw new ConfigError(`--${key} needs a value, for example --${key} ${fallback}.`);
	return flags[key];
};

/**
 * Asks for the Cookie header of the user's own signed-in browser, opens the route with it and saves the session
 * only when the page opens without a redirect (an expired or wrong cookie lands on the login page).
 * @returns {Promise<string[]>} names of the saved cookies
 */
const savePastedCookies = async ({ config, file, url, route }) => {
	const { host } = new URL(url);
	log.out(`In your own browser, signed in on ${host}: DevTools → Network → click any request to ${host} → Headers → Request Headers → copy the value of "cookie".`);
	if (route === "/") log.out(`Tip: add --path </a page that needs sign-in> so the cookies are tested on a protected page.`);
	const cookies = parseCookieHeader(await readHidden("Paste it here (input is hidden) and press Enter: "));
	const browser = await launchChromium();
	try {
		const context = await browser.newContext({ storageState: cookieStorageState(cookies, config.baseUrl), ignoreHTTPSErrors: config.ignoreHTTPSErrors });
		const page = await context.newPage();
		try {
			await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
		} catch (error) {
			throw new ConfigError(`Could not open ${url}: ${error.message.split("\n")[0]}. Is the dev server running?`);
		}
		// A client router can still redirect to the login page after hydration.
		await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
		const landed = new URL(page.url());
		if (!isSamePagePath(new URL(url).pathname, landed.pathname)) {
			throw new ConfigError(
				`With these cookies ${url} redirected to ${landed.pathname}, so no session was saved. Copy the header again from a request to ${host} while you are signed in there, or sign in with the window instead (without --cookie).`,
			);
		}
		prepareSecretFile(file);
		await context.storageState({ path: file, indexedDB: true });
	} finally {
		await browser.close().catch(() => {});
	}
	log.out(`Opened ${url} with the pasted cookies, no redirect.`);
	return cookies.map((cookie) => cookie.name);
};

/** A person signs in in a visible window; the session is saved when they press Enter. */
const saveWindowLogin = async ({ config, file, url }) => {
	const browser = await launchChromium({ headless: false });
	try {
		const context = await browser.newContext({ viewport: null, ignoreHTTPSErrors: config.ignoreHTTPSErrors });
		const page = await context.newPage();
		try {
			await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
		} catch (error) {
			throw new ConfigError(`Could not open ${url}: ${error.message.split("\n")[0]}. Is the dev server running?`);
		}
		log.out("Sign in in the browser window (any method your app offers). When the page you need is open, come back here and press Enter.");
		await waitForEnter(browser);
		prepareSecretFile(file);
		await context.storageState({ path: file, indexedDB: true });
	} finally {
		await browser.close().catch(() => {});
	}
};

/**
 * `pixel-perfect login [--state <name>] [--path </route>] [--cookie]`: a person signs in by hand in a visible
 * browser, or pastes the Cookie header of their own signed-in browser (--cookie), and the Playwright storage state
 * (cookies, localStorage, IndexedDB) is saved for frames with "auth".
 */
export const runLogin = async (positionals, flags) => {
	const state = flagText(flags, "state", "default");
	const route = flagText(flags, "path", "/");
	if (flags.cookie !== undefined && flags.cookie !== true) {
		throw new ConfigError("Do not put cookies on the command line: they stay in the shell history. Run with --cookie alone and paste the header when asked.");
	}
	// Signing in and pasting a cookie are human steps (SSO, 2FA, captcha); an agent shell has no window and no keyboard.
	if (!process.stdin.isTTY) {
		throw new ConfigError(
			`"login" waits for a person to sign in in a window (or to paste a cookie with --cookie). It cannot run from an agent shell. Ask the user to run "${loginCommand(state)}" (or with --cookie) in their own terminal, then check again. Never read the saved session files.`,
		);
	}
	const { config, dir } = loadConfig();
	const file = authStateFile(dir, config, state);
	const url = new URL(route, config.baseUrl).toString();

	let names = null;
	if (flags.cookie) names = await savePastedCookies({ config, file, url, route });
	else await saveWindowLogin({ config, file, url });
	// The file is a signed-in session: readable by the owner only.
	fs.chmodSync(file, 0o600);
	log.out(`Saved session "${state}" to ${path.relative(dir, file)}${names ? ` (cookies: ${names.join(", ")})` : ""}.`);
	// Exit 1 means "not ignored"; other codes (ignored, no git) need no warning.
	if (spawnSync("git", ["check-ignore", "-q", file], { cwd: dir }).status === 1) {
		log.out(`Warning: ${path.relative(dir, file)} is not ignored by git and holds a signed-in session. Add "${config.outDir}/" to .gitignore before committing.`);
	}
	log.out(`Add "auth": "${state}" to the frame in .pixel-perfect/frames.json.`);
	return 0;
};
