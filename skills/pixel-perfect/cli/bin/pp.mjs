#!/usr/bin/env node
// Entry point. It must not import the CLI's dependencies (playwright, pixelmatch, pngjs) statically:
// in a self-contained copy (<kiro>/skills/pixel-perfect/cli) they are installed here on first use.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEPENDENCIES = ["playwright", "pixelmatch", "pngjs"];
const SELF_CONTAINED_NAME = "pixel-perfect-cli";
/**
 * Commands that never need the dependencies: `init` is run from the kit package, before anything is installed, and
 * `hook` only reads state files (a Stop hook must not start an `npm ci`).
 */
const NO_DEPENDENCY_COMMANDS = new Set([undefined, "init", "hook", "help", "--help", "-h"]);

/** Same lookup Node does for `import "<name>"`: node_modules in this folder or any parent. */
const isResolvable = (name) => {
	for (let dir = CLI_DIR; ; dir = path.dirname(dir)) {
		if (fs.existsSync(path.join(dir, "node_modules", name, "package.json"))) return true;
		if (dir === path.dirname(dir)) return false;
	}
};

/** True for a copy installed by `pixel-perfect init` (own package.json, not inside someone's node_modules). */
const isSelfContained = () => {
	if (CLI_DIR.split(path.sep).includes("node_modules")) return false;
	try {
		return JSON.parse(fs.readFileSync(path.join(CLI_DIR, "package.json"), "utf8")).name === SELF_CONTAINED_NAME;
	} catch {
		return false;
	}
};

/** @returns {string | null} an error message, null on success */
const installDependencies = () => {
	process.stderr.write("pixel-perfect: installing its dependencies once (npm ci)…\n");
	const windows = process.platform === "win32";
	const result = spawnSync(windows ? "npm.cmd" : "npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], {
		cwd: CLI_DIR,
		stdio: ["ignore", 2, 2],
		shell: windows,
	});
	if (result.error) return `could not start npm (${result.error.message}). Install Node.js with npm, then run: npm ci --omit=dev (in ${CLI_DIR})`;
	if (result.status !== 0) return `npm ci failed (exit ${result.status}). Check the network or proxy, then run: npm ci --omit=dev (in ${CLI_DIR})`;
	return null;
};

/** Written after a complete `npm ci`: an interrupted install leaves package folders behind that look installed. */
const INSTALLED_MARKER = path.join(CLI_DIR, "node_modules", ".pp-installed");
const ownInstallIncomplete = () => fs.existsSync(path.join(CLI_DIR, "node_modules")) && !fs.existsSync(INSTALLED_MARKER);

const command = process.argv[2];
if (!NO_DEPENDENCY_COMMANDS.has(command) && isSelfContained() && (DEPENDENCIES.some((name) => !isResolvable(name)) || ownInstallIncomplete())) {
	const failure = installDependencies();
	if (!failure) {
		try {
			fs.writeFileSync(INSTALLED_MARKER, `${new Date().toISOString()}\n`);
		} catch {
			// A read-only folder only means the install is verified again next time.
		}
	}
	if (failure) {
		process.stderr.write(`pixel-perfect: ${failure}\n`);
		// doctor still runs and reports what is missing; every other command needs the dependencies.
		if (command !== "doctor") process.exit(2);
	}
}

await import("../src/main.mjs");
