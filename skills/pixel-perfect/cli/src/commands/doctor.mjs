import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { findConfigFile, loadConfig } from "../config.mjs";
import { loadTokenMatcher } from "../figma/token-match.mjs";
import { findTypographyCandidates, packageNameOf } from "../figma/typography-map.mjs";
import { launchChromium } from "../measure/browser.mjs";
import { cliCommand, log, readJson } from "../util.mjs";
import { KIT_VERSION, MODES, SKILL_STAMP_PATTERN } from "./init.mjs";
import { findPackageCssImports } from "./tokens.mjs";

/** The CLI folder: bin/, src/, package.json. In self-contained mode it is <kiro>/skills/pixel-perfect/cli. */
const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEPENDENCIES = ["playwright", "pixelmatch", "pngjs"];

/** Version of a dependency that Node finds from the CLI folder (node_modules here or in a parent), null when it is missing. */
const findDependencyVersion = (name) => {
	for (let dir = CLI_ROOT; ; dir = path.dirname(dir)) {
		const file = path.join(dir, "node_modules", name, "package.json");
		if (fs.existsSync(file)) return readJson(file).version;
		if (dir === path.dirname(dir)) return null;
	}
};

/** Dependencies are installed by bin/pp.mjs on the first run of a self-contained copy, so a FIX here means that install failed. */
export const checkDependencies = ({ ok, bad }) => {
	const versions = DEPENDENCIES.map((name) => [name, findDependencyVersion(name)]);
	const missing = versions.filter(([, version]) => version === null).map(([name]) => name);
	if (!missing.length) return ok("dependencies", versions.map(([name, version]) => `${name} ${version}`).join(", "));
	const insideNodeModules = CLI_ROOT.split(path.sep).includes("node_modules");
	bad(
		"dependencies",
		insideNodeModules
			? `${missing.join(", ")} not found. Run the project's package install (npm install, pnpm install, yarn or bun install).`
			: `${missing.join(", ")} not installed in ${CLI_ROOT}. Run any pixel-perfect command again (it runs npm ci there by itself), or run: npm ci --omit=dev (in that folder).`,
	);
};

/** @returns {Promise<{ up: boolean, trusted?: boolean, error?: string }>} */
const probeServer = (baseUrl) =>
	new Promise((resolve) => {
		const url = new URL(baseUrl);
		const https = url.protocol === "https:";
		const port = Number(url.port) || (https ? 443 : 80);
		const socket = https
			? tls.connect({ host: url.hostname, port, servername: url.hostname, rejectUnauthorized: false })
			: net.connect({ host: url.hostname, port });
		const done = (result) => {
			socket.destroy();
			resolve(result);
		};
		socket.setTimeout(5_000, () => done({ up: false, error: "no answer in 5 s" }));
		socket.once("error", (error) => done({ up: false, error: error.code ?? error.message }));
		socket.once(https ? "secureConnect" : "connect", () => done({ up: true, trusted: https ? socket.authorized : undefined }));
	});

/**
 * Compares the kit version with the stamp init wrote into an installed SKILL.md.
 * @returns {{ state: "missing" | "unstamped" | "old" | "current", installed?: string }}
 */
const installedSkillState = (kiroRoot) => {
	const file = path.join(kiroRoot, "skills", "pixel-perfect", "SKILL.md");
	if (!fs.existsSync(file)) return { state: "missing" };
	const installed = SKILL_STAMP_PATTERN.exec(fs.readFileSync(file, "utf8"))?.[1];
	if (!installed) return { state: "unstamped" };
	return { state: installed === KIT_VERSION ? "current" : "old", installed };
};

/**
 * init records where it installed the Kiro files; the copy Kiro reads (<workspace>/.kiro) must match.
 * Self-contained mode: the committed template is the source of truth, so the .kiro copy is compared with it
 * (the running CLI lives in .kiro, so its own version says nothing about a stale copy).
 */
export const checkKiroFiles = ({ dir, file, ok, bad }) => {
	const kit = readJson(file).kit;
	if (!kit?.kiroDir) return;
	const selfContained = kit.mode === MODES.selfContained;
	const workspaceRoot = path.resolve(dir, kit.workspaceRoot ?? ".");
	const source = path.resolve(dir, kit.kiroDir);
	const live = path.join(workspaceRoot, ".kiro");
	const sameFolder = path.resolve(source) === path.resolve(live);
	const installScript = "run the kit's init again (node <kit>/skills/pixel-perfect/cli/bin/pp.mjs init)";
	const syncHint = sameFolder
		? selfContained
			? installScript
			: `run "${cliCommand()} init" again`
		: `copy ${kit.kiroDir} to .kiro`;
	const template = sameFolder ? null : installedSkillState(source);
	const expected = selfContained && template?.installed ? template.installed : KIT_VERSION;
	const { state, installed } = installedSkillState(live);
	if (state === "missing") bad(".kiro skill", `the .kiro copy is missing (.kiro/skills/pixel-perfect/SKILL.md): ${syncHint}.`);
	else if (state === "unstamped" || installed !== expected) {
		bad(".kiro skill", `the .kiro copy is out of date: ${syncHint} (${installed ? `it is kit ${installed}, expected ${expected}` : "it has no version stamp"}).`);
	} else ok(".kiro skill", `kit ${installed}`);
	if (selfContained && state !== "missing") {
		const cliEntry = path.join(live, "skills", "pixel-perfect", "cli", "bin", "pp.mjs");
		if (fs.existsSync(cliEntry)) ok(".kiro CLI", path.relative(workspaceRoot, cliEntry));
		else bad(".kiro CLI", `${path.relative(workspaceRoot, cliEntry)} is missing: ${syncHint}.`);
	}
	// Self-contained: the template is the reference itself, nothing to compare it with.
	if (selfContained || !template) return;
	if (template.state === "old" || template.state === "unstamped") {
		bad(`${kit.kiroDir} skill`, `it was installed by ${template.installed ? `kit ${template.installed}` : "an older kit"}, installed kit is ${KIT_VERSION}: run "${cliCommand()} init --kiro-dir ${kit.kiroDir}" and commit the result.`);
	}
};

/**
 * Token setup: class index (Tailwind 3) or @theme variables (Tailwind 4), theme colors whose CSS variables are not
 * read, and the typography component map. Problems that only make hints less precise are WARN, not FIX.
 */
export const checkTokens = async ({ config, dir, ok, bad, warn }) => {
	const packages = [...new Set(findPackageCssImports(dir).flatMap((i) => i.specifiers))];
	let matcher;
	try {
		matcher = await loadTokenMatcher({ config, dir });
	} catch (error) {
		bad("tokens", error instanceof Error ? error.message : String(error));
		return;
	}
	if (!matcher) {
		warn("tokens", 'no token source: set "tokens.css" (and "tokens.tailwindConfig" for Tailwind 3) in pp.config.json, or hints keep raw values.');
	} else {
		const s = matcher.summary;
		const sources = Object.entries(s.bySource).map(([k, v]) => `${k} ${v}`).join(", ");
		if (matcher.kind === "tailwind3") {
			const line = `${s.classes} classes from ${s.tailwindConfig}${s.tailwindVersion ? ` (tailwindcss ${s.tailwindVersion})` : ""}: ${sources}; ${(s.ms / 1000).toFixed(1)} s`;
			if (s.fallback) warn("class index", `${line}. Fallback to the resolveConfig theme, plugin classes are missing: ${s.fallbackReason}`);
			else ok("class index", line);
		} else ok("tokens", `Tailwind 4 @theme: ${sources} (${s.cssFiles.join(", ")})`);
		for (const note of s.notes ?? []) warn("tokens", `${note}.`);
		if (s.missingCss.length) bad("tokens.css", `not found: ${s.missingCss.join(", ")} (a path relative to pp.config.json or a package stylesheet such as "@acme/ui/index.css").`);
		if (s.skippedColors.length) {
			const fix = packages.length ? `add ${packages.map((p) => `"${p}"`).join(", ")}` : "add the stylesheet that defines them (the UI kit CSS your global stylesheet imports)";
			warn(
				"tokens.css",
				config.tokens.css.length
					? `${s.skippedColors.length} theme colors use CSS variables that tokens.css does not define (${s.skippedColors.slice(0, 5).join(", ")}${s.skippedColors.length > 5 ? ", ..." : ""}) — ${fix}.`
					: `${s.skippedColors.length} theme colors use CSS variables but tokens.css is empty — ${fix}.`,
			);
		}
	}
	const typography = matcher?.typography;
	if (typography) {
		if (typography.variants.length) {
			ok("typography", `${typography.component} ${typography.prop}: ${typography.variants.length} variants (${typography.variants.slice(0, 6).join(", ")}${typography.variants.length > 6 ? ", ..." : ""})`);
		} else bad("typography", typography.problems.join("; ") || `no variants found for ${typography.component}.`);
		if (typography.variants.length && typography.problems.length) warn("typography", typography.problems.join("; "));
		return;
	}
	if (config.typography) return;
	const candidates = findTypographyCandidates(dir, packages.map(packageNameOf));
	if (candidates.length) {
		warn("typography", `not configured; ${candidates[0].component} found in ${candidates[0].from}. Add "typography": { "component": "${candidates[0].component}", "prop": "variant", "from": "${candidates[0].from}" } to pp.config.json to map Figma text styles.`);
	}
};

export const runDoctor = async () => {
	// Lines are printed as soon as each step ends, so a slow step is visible even if the caller times out.
	const results = [];
	const print = (line) => {
		results.push(line);
		log.out(line);
	};
	const ok = (name, detail) => print(`ok    ${name}${detail ? `: ${detail}` : ""}`);
	const bad = (name, fix) => print(`FIX   ${name}: ${fix}`);
	const warn = (name, detail) => print(`WARN  ${name}: ${detail}`);

	const [major, minor] = process.versions.node.split(".").map(Number);
	major >= 20 ? ok("node", process.versions.node) : bad("node", "Node 20+ is required.");
	ok("cli", `${path.relative(process.cwd(), CLI_ROOT) || "."} (kit ${KIT_VERSION})`);
	checkDependencies({ ok, bad });
	process.env.FIGMA_TOKEN ? ok("FIGMA_TOKEN", "set") : bad("FIGMA_TOKEN", "add FIGMA_TOKEN=... to .env.local in the project root (figma.com/settings → Security → Personal access tokens, read-only scopes).");

	try {
		const started = Date.now();
		const browser = await launchChromium();
		await browser.close();
		ok("chromium", `started in ${((Date.now() - started) / 1000).toFixed(1)} s`);
	} catch (error) {
		bad("chromium", error.message);
	}

	if (!findConfigFile()) {
		bad("pp.config.json", 'run "pixel-perfect init" in the project root.');
	} else {
		const { config, file, dir } = loadConfig();
		ok("pp.config.json", file);
		const baseUrl = process.env.PP_BASE_URL || config.baseUrl;
		const fileBaseUrl = readJson(file).baseUrl ?? "http://localhost:3000";
		ok("baseUrl", process.env.PP_BASE_URL ? `${baseUrl} (from PP_BASE_URL${fileBaseUrl === baseUrl ? "" : `; pp.config.json has ${fileBaseUrl}`})` : baseUrl);
		checkKiroFiles({ dir, file, ok, bad });
		// Only the connection is checked: fetching the page would make a dev server compile it first,
		// which can take longer than an agent's command timeout. "check" opens the page anyway.
		const server = await probeServer(baseUrl);
		if (!server.up) bad("dev server", `${baseUrl} is not reachable (${server.error}). Start the dev server or fix baseUrl.`);
		else if (server.trusted === false && !config.ignoreHTTPSErrors) {
			bad("dev server", `${baseUrl} answers, but its certificate is not trusted. For a local dev server add "ignoreHTTPSErrors": true to pp.config.json.`);
		} else ok("dev server", `${baseUrl} answers${server.trusted === false ? " (local certificate, ignoreHTTPSErrors is on)" : ""}`);
		const frameEntries = Object.entries(config.frames ?? {});
		const frames = frameEntries.map(([name]) => name);
		ok("frames", frames.length ? frames.join(", ") : "none yet; pixel-perfect spec <figma-url> --name <name> --route </path> adds one");
		// Only the file's existence is looked at: the sessions inside belong to the person who signed in.
		for (const [name, frame] of frameEntries) {
			if (typeof frame.auth !== "string") continue;
			if (fs.existsSync(path.join(dir, config.outDir, "auth", `${frame.auth}.json`))) ok(`auth "${frame.auth}"`, `saved session found (frame ${name})`);
			else bad(`auth "${frame.auth}"`, `frame ${name} needs a signed-in session that does not exist yet. Ask the user to run: pixel-perfect login --state ${frame.auth} --path ${frame.route ?? "/"} (in their own terminal; the agent must not run it).`);
		}
		await checkTokens({ config, dir, ok, bad, warn });
	}
	return results.some((r) => r.startsWith("FIX")) ? 2 : 0;
};
