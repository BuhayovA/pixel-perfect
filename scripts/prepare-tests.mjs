#!/usr/bin/env node
// Runs before "npm test": the Tailwind 3 tests need the fixture project in test/fixtures/tw3 installed
// (tailwindcss 3 and a small UI kit package that lives in the fixture itself). Installed once.
import { execSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("../test/fixtures/tw3/", import.meta.url));
if (!fs.existsSync(`${fixture}node_modules/tailwindcss/package.json`)) {
	console.error("Installing the Tailwind 3 test fixture once (test/fixtures/tw3)…");
	execSync("npm ci --no-audit --no-fund", { cwd: fixture, stdio: "inherit" });
}
