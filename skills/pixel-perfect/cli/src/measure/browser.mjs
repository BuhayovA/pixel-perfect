import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { ConfigError, log } from "../util.mjs";

const MISSING_BROWSER = /Executable doesn't exist|playwright install/i;

// Install the browser for the Playwright version this kit pins, not whatever version the project has.
const installChromium = () => {
	const require = createRequire(import.meta.url);
	const cli = path.join(path.dirname(require.resolve("playwright/package.json")), "cli.js");
	log.info("pixel-perfect: Chromium is not installed yet, downloading it once (about 300 MB, 1-2 minutes)...");
	const result = spawnSync(process.execPath, [cli, "install", "chromium"], { stdio: ["ignore", 2, 2] });
	if (result.status !== 0) {
		throw new ConfigError(
			`Could not download Chromium automatically (exit ${result.status}). Check the network or proxy, then run: node ${cli} install chromium`,
		);
	}
};

/**
 * Launch Chromium, downloading it on first use.
 * @param {import("playwright").LaunchOptions} [options]
 */
export const launchChromium = async (options = {}) => {
	let chromium;
	try {
		({ chromium } = await import("playwright"));
	} catch {
		throw new ConfigError("Playwright is not installed. Run the project's package install (npm install, pnpm install, yarn or bun install).");
	}
	// Playwright waits up to 3 minutes for a hung browser by default; agent shells give up sooner.
	options = { timeout: 30_000, ...options };
	try {
		return await chromium.launch(options);
	} catch (error) {
		if (!MISSING_BROWSER.test(error.message)) {
			throw new ConfigError(`Chromium failed to start (${error.message.split("\n")[0]}).`);
		}
	}
	installChromium();
	try {
		return await chromium.launch(options);
	} catch (error) {
		throw new ConfigError(`Chromium failed to start after installing it (${error.message.split("\n")[0]}).`);
	}
};
