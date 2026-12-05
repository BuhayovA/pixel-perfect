import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_FILE } from "../config.mjs";
import { findTypographyCandidates, packageNameOf } from "../figma/typography-map.mjs";
import { findPackageCssImports } from "./tokens.mjs";
import { cliCommand, ConfigError, ensureDir, log, readJson, writeJson } from "../util.mjs";

/** The CLI folder (bin/, src/, package.json). It always sits inside the skill folder: <skill>/cli. */
const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
/** The skill folder this CLI belongs to: SKILL.md, references/, assets/ and cli/. Every copy of the skill can run init. */
const SKILL_ROOT = path.resolve(CLI_ROOT, "..");
const KIRO_ASSETS = path.join(SKILL_ROOT, "assets", "kiro");

/** The CLI's own package.json is the one file that travels with every copy of the CLI, so the version is read from it. */
export const KIT_VERSION = readJson(path.join(CLI_ROOT, "package.json")).version;
/** Appended to the installed SKILL.md so doctor can tell which kit version a project's copy came from. */
export const SKILL_STAMP_PATTERN = /<!-- pixel-perfect-kit (\S+) -->\s*$/;
/** Agent files of kit versions before 0.2.0; init removes them on update. */
const OLD_AGENT_FILES = ["pixel-perfect.json", "pixel-perfect-verifier.json"];
const HOOK_FILE = path.join("hooks", "pixel-perfect.json");
const NPX_COMMAND = "npx --no-install pixel-perfect";
/** Never copied into a project: installed dependencies, OS files and the CLI's tests. */
const SKIPPED_NAMES = new Set([".DS_Store", "node_modules", "test"]);
/** "pixel-perfect <subcommand>" in the skill and host files is replaced by the command that works in this install. */
const COMMAND_PATTERN = /\bpixel-perfect (?=(?:init|spec|scaffold|tokens|check|map|finish|login|doctor|hook)\b)/g;
/** Project rules a team keeps next to the skill; an update must not remove them. */
const PROJECT_RULES = path.join("references", "project.md");
const CLAUDE_HOOK_MARK = "pixel-perfect";

export const MODES = { npm: "npm", selfContained: "self-contained" };

const toPosix = (from, to) => path.relative(from, to).split(path.sep).join("/") || ".";

const readJsonIfExists = (file) => {
	try {
		return fs.existsSync(file) ? readJson(file) : null;
	} catch {
		return null;
	}
};

/** JSON with tabs, short arrays of strings kept on one line (the format of the files in assets/kiro/). */
const formatJson = (value) =>
	`${JSON.stringify(value, null, "\t").replace(/\[\n\t+([^[\]{}]*?)\n\t*\]/g, (_match, inner) => `[${inner.split(/,\n\t+/).join(", ")}]`)}\n`;

/**
 * @param {string} src @param {string} dest @param {string[]} written
 * @param {(relative: string) => boolean} [skip] relative path below the first `src`
 */
const copyDir = (src, dest, written, skip = () => false, base = src) => {
	ensureDir(dest);
	for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
		if (SKIPPED_NAMES.has(entry.name)) continue;
		const from = path.join(src, entry.name);
		if (skip(path.relative(base, from))) continue;
		const to = path.join(dest, entry.name);
		if (entry.isDirectory()) copyDir(from, to, written, skip, base);
		else {
			fs.copyFileSync(from, to);
			written.push(to);
		}
	}
};

/** @returns {string[]} every file below `dir` */
const listFiles = (dir) =>
	fs.existsSync(dir)
		? fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
				const full = path.join(dir, entry.name);
				return entry.isDirectory() ? (SKIPPED_NAMES.has(entry.name) ? [] : listFiles(full)) : [full];
			})
		: [];

/** Puts `note` under the first heading of a markdown file. */
const addNote = (file, note) => {
	if (!note || !fs.existsSync(file)) return;
	fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/^(# .+\n)/m, `$1\n${note}\n`));
};

/**
 * @param {string} projectDir the npm project relative to the workspace root ("" when they are the same folder)
 * @param {string} command how the CLI is run in this install
 */
const buildNote = (projectDir, command) => {
	const inSubfolder = Boolean(projectDir) && !projectDir.startsWith("..");
	return [
		inSubfolder
			? `In this repository the project is \`${projectDir}/\`. Run every pixel-perfect command with the working directory set to \`${projectDir}/\` (the shell tool's cwd parameter), one command per call, without \`cd\` or \`&&\`. All pixel-perfect files (pp.config.json, .pixel-perfect/) are in \`${projectDir}/\`.`
			: "",
		`Run the CLI as \`${command}\`${command === NPX_COMMAND ? "" : " (the first run installs its dependencies and Chromium by itself; give it up to 5 minutes)"}.`,
	]
		.filter(Boolean)
		.join(" ");
};

const withCommand = (text, command) => text.replace(COMMAND_PATTERN, `${command} `);

/** Rewrites the copied skill so its commands run the way this install needs. */
const adaptSkill = (skillDest, command, note) => {
	for (const file of listFiles(skillDest).filter((f) => f.endsWith(".md") && !f.split(path.sep).includes("cli"))) {
		fs.writeFileSync(file, withCommand(fs.readFileSync(file, "utf8"), command));
	}
	addNote(path.join(skillDest, "SKILL.md"), note);
};

/** Rewrites copied Kiro files (steering, hook, agents) so commands run from `projectDir` and with `command`. */
const adaptKiroFiles = (kiroRoot, projectDir, command, note) => {
	const inSubfolder = Boolean(projectDir) && !projectDir.startsWith("..");
	const rewrite = (prompt) => {
		const text = withCommand(prompt, command);
		if (!inSubfolder) return text;
		return text.replaceAll(" in the workspace root", ` with the working directory set to ${projectDir}/ (cwd parameter, no cd)`).replaceAll(" .pixel-perfect/", ` ${projectDir}/.pixel-perfect/`).replaceAll("(.pixel-perfect/", `(${projectDir}/.pixel-perfect/`);
	};
	for (const name of ["pixel-perfect.md", "pixel-perfect-routing.md"]) {
		const file = path.join(kiroRoot, "steering", name);
		if (!fs.existsSync(file)) continue;
		fs.writeFileSync(file, withCommand(fs.readFileSync(file, "utf8"), command));
		if (name === "pixel-perfect.md") addNote(file, note);
	}
	const hooksFile = path.join(kiroRoot, HOOK_FILE);
	if (fs.existsSync(hooksFile)) {
		const hooks = readJson(hooksFile);
		for (const hook of hooks.hooks) if (hook.action?.prompt) hook.action.prompt = rewrite(hook.action.prompt);
		fs.writeFileSync(hooksFile, formatJson(hooks));
	}
	const agentsDir = path.join(kiroRoot, "agents");
	for (const name of fs.existsSync(agentsDir) ? fs.readdirSync(agentsDir) : []) {
		if (!name.startsWith("figma-")) continue;
		const file = path.join(agentsDir, name);
		const agent = readJson(file);
		if (typeof agent.description === "string") agent.description = withCommand(agent.description, command);
		agent.prompt = note ? `${rewrite(agent.prompt)} ${note}` : rewrite(agent.prompt);
		fs.writeFileSync(file, formatJson(agent));
	}
};

/** Appends the kit version to the installed SKILL.md. */
const stampSkill = (skillDir) => {
	const file = path.join(skillDir, "SKILL.md");
	if (!fs.existsSync(file)) return;
	const text = fs.readFileSync(file, "utf8").replace(SKILL_STAMP_PATTERN, "").trimEnd();
	fs.writeFileSync(file, `${text}\n\n<!-- pixel-perfect-kit ${KIT_VERSION} -->\n`);
};

/**
 * Re-running init replaces the hook file with the kit's. The on/off value that the file had stays, matched by hook
 * name, or taken from the only previous hook when the name changed between kit versions.
 * @returns {boolean | null} the enabled value after the update, null when there is no hook file
 */
const keepHookEnabled = (hookFile, previousHooks) => {
	if (!fs.existsSync(hookFile)) return null;
	const hooks = readJson(hookFile);
	for (const hook of hooks.hooks) {
		const previous = previousHooks.find((p) => p.name === hook.name) ?? (previousHooks.length === 1 ? previousHooks[0] : null);
		if (typeof previous?.enabled === "boolean") hook.enabled = previous.enabled;
	}
	fs.writeFileSync(hookFile, formatJson(hooks));
	return hooks.hooks[0]?.enabled ?? null;
};

/** Appends the lines that are not in the file yet. @returns {boolean} whether the file changed */
const appendMissingLines = (file, lines) => {
	const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
	const missing = lines.filter((line) => !current.split(/\r?\n/).includes(line));
	if (!missing.length) return false;
	fs.appendFileSync(file, `${current && !current.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
	return true;
};

const TAILWIND_CONFIGS = ["tailwind.config.ts", "tailwind.config.js", "tailwind.config.mjs", "tailwind.config.cjs"];

/** Tailwind 3 config of the project, when tailwindcss 3 is installed (Tailwind 4 keeps its tokens in CSS). */
const detectTailwind3Config = (cwd) => {
	const file = TAILWIND_CONFIGS.find((f) => fs.existsSync(path.join(cwd, f)));
	const version = readJsonIfExists(path.join(cwd, "node_modules", "tailwindcss", "package.json"))?.version;
	return file && typeof version === "string" && version.startsWith("3.") ? file : null;
};

/**
 * Token sources for pp.config.json. With a Tailwind 3 config, theme colors usually point to CSS variables of a UI kit
 * that the global stylesheet imports (@import "@acme/ui/index.css"); tokens.css gets those packages and the
 * stylesheet itself, so the colors resolve. Existing non-empty values are kept.
 * @returns {{ tokens: Record<string, unknown>, notes: string[], packages: string[] }}
 */
const prefillTokens = (cwd, tokens = {}) => {
	const tailwindConfig = tokens.tailwindConfig ?? detectTailwind3Config(cwd);
	if (!tailwindConfig) return { tokens, notes: [], packages: [] };
	const imports = findPackageCssImports(cwd);
	const packages = imports.flatMap((i) => i.specifiers);
	const css = Array.isArray(tokens.css) && tokens.css.length ? tokens.css : [...new Set([...packages, ...imports.map((i) => i.stylesheet)])];
	const changed = (css.length > 0 && css !== tokens.css) || tailwindConfig !== tokens.tailwindConfig;
	const notes = changed
		? [`tokens: tailwindConfig "${tailwindConfig}", css ${css.length ? css.map((c) => `"${c}"`).join(", ") : "[] (no global stylesheet with package @import found; add the stylesheet that defines the theme's CSS variables)"}.`]
		: [];
	return { tokens: { ...tokens, tailwindConfig, css }, notes, packages };
};

/**
 * A team's project profile: a folder with any of project.md (rules the agent reads with the skill), pp.config.json
 * (defaults for a new config) and steering/*.md (extra Kiro steering files).
 * @param {string | undefined} flag --profile value
 * @param {string} cwd
 */
const readProfile = (flag, cwd) => {
	if (typeof flag !== "string") return null;
	const dir = path.resolve(cwd, flag);
	if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new ConfigError(`--profile ${flag}: no such folder. A profile is a folder with project.md, pp.config.json and/or steering/*.md.`);
	const rules = path.join(dir, "project.md");
	const config = readJsonIfExists(path.join(dir, CONFIG_FILE));
	const steeringDir = path.join(dir, "steering");
	const steering = fs.existsSync(steeringDir) ? fs.readdirSync(steeringDir).filter((f) => f.endsWith(".md")).map((f) => path.join(steeringDir, f)) : [];
	return { dir, rules: fs.existsSync(rules) ? fs.readFileSync(rules, "utf8") : null, config, steering };
};

/**
 * Adds the Stop hook to .claude/settings.json without touching other settings. Nothing happens when a pixel-perfect
 * Stop hook is already there.
 * @returns {boolean} whether the file was written
 */
const installClaudeHook = (claudeRoot, command) => {
	const file = path.join(claudeRoot, "settings.json");
	const settings = readJsonIfExists(file) ?? {};
	if (fs.existsSync(file) && !readJsonIfExists(file)) {
		log.out(`NOTE: ${file} is not valid JSON, so the Stop hook was not added. Add it by hand: {"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "${command} hook stop --claude"}]}]}}`);
		return false;
	}
	const stop = Array.isArray(settings.hooks?.Stop) ? settings.hooks.Stop : [];
	const ours = (group) => (group.hooks ?? []).some((h) => typeof h.command === "string" && h.command.includes(CLAUDE_HOOK_MARK) && h.command.includes("hook stop"));
	const entry = { hooks: [{ type: "command", command: `${command} hook stop --claude`, timeout: 30 }] };
	const next = stop.some(ours) ? stop.map((group) => (ours(group) ? entry : group)) : [...stop, entry];
	if (JSON.stringify(next) === JSON.stringify(stop)) return false;
	writeJson(file, { ...settings, hooks: { ...(settings.hooks ?? {}), Stop: next } });
	return true;
};

/**
 * Sets a project up. Without a host flag it writes pp.config.json only. Host files: Kiro (--kiro: .kiro),
 * Claude Code (--claude: .claude), any other agent that reads a skills folder (--dir <folder>, e.g. .agents/skills).
 * --kiro-dir puts the Kiro files elsewhere, for repos that commit a template (.kiro.template) and ignore .kiro; the
 * choice is remembered in pp.config.json (kit.kiroDir).
 * The skill folder carries its own CLI (<skill>/cli), so nothing is added to the project's package.json; --npm is
 * for projects that depend on the kit package and run it with npx.
 * --profile <folder> adds a team's project rules. Running init again is the update: files are replaced with this
 * kit's version; the developer's hook on/off value and references/project.md stay.
 */
export const runInit = async (_positionals, flags) => {
	if (!fs.existsSync(path.join(SKILL_ROOT, "SKILL.md"))) {
		throw new ConfigError(`init needs the skill folder around this CLI (${SKILL_ROOT} has no SKILL.md). Run it from the kit: node <kit>/skills/pixel-perfect/cli/bin/pp.mjs init`);
	}
	const cwd = process.cwd();
	const configFile = path.join(cwd, CONFIG_FILE);
	/** @type {string[]} */
	const written = [];
	/** @type {string[]} */
	const removed = [];
	const updating = fs.existsSync(configFile);
	const profile = readProfile(flags.profile, cwd);
	const config = updating
		? readJson(configFile)
		: {
				baseUrl: "http://localhost:3000",
				outDir: ".pixel-perfect",
				assetsDir: "public/figma",
				tokens: { css: [] },
				...(profile?.config ?? {}),
				...(typeof flags["base-url"] === "string" ? { baseUrl: flags["base-url"] } : {}),
			};
	// Without --kiro-dir an update goes where the first install went.
	const kiroDirFlag = typeof flags["kiro-dir"] === "string" ? flags["kiro-dir"] : (config.kit?.kiroDir ?? ".kiro");
	const kiroRoot = path.resolve(cwd, kiroDirFlag);
	const otherDir = typeof flags.dir === "string" ? path.resolve(cwd, flags.dir) : null;
	// Without a host flag a project that was installed for Kiro before is updated there; otherwise only the config is
	// written: the skill that runs this command is already where its agent reads it (a plugin, a skills folder).
	const installKiro = Boolean(flags.kiro || flags["kiro-dir"] || (config.kit?.kiroDir && !flags.claude && !otherDir));
	const mode = flags.npm ? MODES.npm : flags["self-contained"] ? MODES.selfContained : (config.kit?.mode ?? MODES.selfContained);
	const selfContained = mode === MODES.selfContained;
	// The folder the IDE opens is the parent of the Kiro dir. When the project sits below it (e.g. app/),
	// every command has to run from there, so the copied files say so.
	const workspaceRoot = installKiro ? path.dirname(kiroRoot) : path.resolve(cwd, config.kit?.workspaceRoot ?? ".");
	const projectDir = path.relative(workspaceRoot, cwd).split(path.sep).join("/");

	const kit = {
		version: KIT_VERSION,
		kiroDir: installKiro ? toPosix(cwd, kiroRoot) : (config.kit?.kiroDir ?? null),
		workspaceRoot: toPosix(cwd, workspaceRoot),
		mode,
		...(profile ? { profile: path.basename(profile.dir) } : config.kit?.profile ? { profile: config.kit.profile } : {}),
	};
	const tokenSetup = prefillTokens(cwd, config.tokens);
	const typographyHints = config.typography ? [] : findTypographyCandidates(cwd, tokenSetup.packages.map(packageNameOf));
	if (!updating || JSON.stringify(config.kit) !== JSON.stringify(kit) || tokenSetup.notes.length) {
		writeJson(configFile, { ...config, tokens: tokenSetup.notes.length ? tokenSetup.tokens : config.tokens, kit });
		written.push(configFile);
	}

	// Kiro reads <workspace>/.kiro, not the template folder, so the CLI path points there.
	const targets = [];
	if (installKiro) targets.push({ skillsDir: path.join(kiroRoot, "skills"), liveSkillsDir: path.join(workspaceRoot, ".kiro", "skills"), host: "kiro" });
	if (flags.claude) targets.push({ skillsDir: path.resolve(cwd, ".claude", "skills"), liveSkillsDir: path.resolve(cwd, ".claude", "skills"), host: "claude" });
	if (otherDir) targets.push({ skillsDir: otherDir, liveSkillsDir: otherDir, host: "other" });
	/** @type {string[]} */
	const skillCopies = [];
	const commands = {};
	for (const target of targets) {
		const skillDest = path.join(target.skillsDir, "pixel-perfect");
		// An installed copy that runs its own init only refreshes the config and host files.
		const inPlace = path.resolve(skillDest) === SKILL_ROOT;
		const command = selfContained ? `node ${toPosix(cwd, path.join(target.liveSkillsDir, "pixel-perfect", "cli", "bin", "pp.mjs"))}` : NPX_COMMAND;
		commands[target.host] = command;
		if (inPlace) continue;
		const keptRules = fs.existsSync(path.join(skillDest, PROJECT_RULES)) ? fs.readFileSync(path.join(skillDest, PROJECT_RULES), "utf8") : null;
		fs.rmSync(skillDest, { recursive: true, force: true });
		/** @type {string[]} */
		const copied = [];
		// The host templates stay in the kit; in npm mode the CLI stays in node_modules.
		copyDir(SKILL_ROOT, skillDest, copied, (relative) => relative === "assets" || (!selfContained && relative === "cli"));
		const rules = profile?.rules ?? keptRules;
		if (rules !== null) {
			fs.writeFileSync(path.join(skillDest, PROJECT_RULES), rules);
			copied.push(path.join(skillDest, PROJECT_RULES));
		}
		adaptSkill(skillDest, command, buildNote(target.host === "kiro" ? projectDir : "", command));
		stampSkill(skillDest);
		skillCopies.push(`${skillDest} (${copied.length} files${rules !== null ? ", with references/project.md" : ""})`);
	}
	/** @type {boolean | null} */
	let hookEnabled = null;
	if (installKiro) {
		const hookFile = path.join(kiroRoot, HOOK_FILE);
		// The value of the folder that is written, not of another copy: a committed template must not take over one
		// developer's choice from their own .kiro (the installer that syncs .kiro keeps that one).
		const previousHooks = readJsonIfExists(hookFile)?.hooks ?? [];
		copyDir(KIRO_ASSETS, kiroRoot, written);
		for (const file of profile?.steering ?? []) {
			const to = path.join(kiroRoot, "steering", path.basename(file));
			ensureDir(path.dirname(to));
			fs.copyFileSync(file, to);
			written.push(to);
		}
		adaptKiroFiles(kiroRoot, projectDir, commands.kiro, buildNote(projectDir, commands.kiro));
		hookEnabled = keepHookEnabled(hookFile, previousHooks);
		for (const name of OLD_AGENT_FILES) {
			const old = path.join(kiroRoot, "agents", name);
			if (!fs.existsSync(old)) continue;
			fs.rmSync(old);
			removed.push(old);
		}
	}
	let claudeHook = false;
	if (flags.claude && !flags["no-hook"]) {
		// $CLAUDE_PROJECT_DIR keeps the command valid whatever folder the session's shell is in.
		const hookCommand = selfContained ? `node "$CLAUDE_PROJECT_DIR"/.claude/skills/pixel-perfect/cli/bin/pp.mjs` : NPX_COMMAND;
		claudeHook = installClaudeHook(path.resolve(cwd, ".claude"), hookCommand);
		if (claudeHook) written.push(path.join(cwd, ".claude", "settings.json"));
	}
	// Shared files (.gitignore, env example) are the repository's, so they live in the workspace root, not in a subfolder.
	const gitignore = path.join(workspaceRoot, ".gitignore");
	const outDirLine = `${String(config.outDir ?? ".pixel-perfect").replace(/^\.\//, "").replace(/\/+$/, "")}/`;
	if (appendMissingLines(gitignore, [outDirLine, ".env.local"])) written.push(gitignore);
	// The example env file is committed, so every developer sees which secret to add without reading docs.
	const envExample = [workspaceRoot, cwd].flatMap((dir) => [".env.example", "env.example"].map((name) => path.join(dir, name))).find((file) => fs.existsSync(file)) ?? path.join(workspaceRoot, ".env.example");
	const exampleText = fs.existsSync(envExample) ? fs.readFileSync(envExample, "utf8") : "";
	const tokenFile = path.relative(workspaceRoot, path.join(cwd, ".env.local")).split(path.sep).join("/");
	if (!/^FIGMA_TOKEN=/m.test(exampleText)) {
		fs.appendFileSync(
			envExample,
			`${exampleText && !exampleText.endsWith("\n") ? "\n" : ""}# pixel-perfect: personal read-only Figma token, put it into ${tokenFile} (figma.com/settings → Security → Personal access tokens)\nFIGMA_TOKEN=\n# pixel-perfect: optional, your own dev server address when it differs from baseUrl in pp.config.json\n# PP_BASE_URL=\n`,
		);
		written.push(envExample);
	}
	const rel = (f) => path.relative(workspaceRoot, f) || ".";
	const kiroRel = rel(kiroRoot);
	const runCommand = commands.kiro ?? commands.claude ?? commands.other ?? cliCommand();
	const needsSync = selfContained && installKiro && path.resolve(kiroRoot) !== path.join(workspaceRoot, ".kiro");
	log.out(
		[
			`pixel-perfect ${updating ? "updated" : "installed"} (kit ${KIT_VERSION}, ${mode}${kit.profile ? `, profile ${kit.profile}` : ""}):`,
			...written.map((f) => `  ${rel(f)}`),
			...skillCopies.map((f) => `  ${rel(f.split(" (")[0])} (${f.split(" (")[1]}`),
			...(removed.length ? ["Removed old agent files:", ...removed.map((f) => `  ${rel(f)}`)] : []),
			"",
			...(targets.length ? [] : [`Config only: no host files were copied (the skill in ${SKILL_ROOT} is used as it is). For host files add --kiro, --claude or --dir <skills folder>.`, ""]),
			...(projectDir && installKiro ? [`Kiro files point to ${projectDir}/: agents run pixel-perfect commands from there.`, ""] : []),
			...(tokenSetup.notes.length ? [...tokenSetup.notes.map((n) => `pp.config.json ${n}`), ""] : []),
			...(typographyHints.length
				? [
						`Typography component found: ${typographyHints.map((h) => `${h.component} (${h.from})`).join(", ")}. To map Figma text styles to it, add to pp.config.json: ` +
							`"typography": { "component": "${typographyHints[0].component}", "prop": "variant", "from": "${typographyHints[0].from}" }`,
						"",
					]
				: []),
			...(hookEnabled === null
				? []
				: [
						`Kiro Stop hook (${path.join(kiroRel, HOOK_FILE)}): ${hookEnabled ? "on" : "off"}. It is opt-in per developer: set "enabled": true in your own .kiro copy to turn it on. Updating keeps your value.`,
						"",
					]),
			...(flags.claude ? [claudeHook ? "Claude Code Stop hook added to .claude/settings.json (silent unless a checked frame is not finished)." : flags["no-hook"] ? "Claude Code Stop hook not installed (--no-hook)." : "Claude Code Stop hook already in .claude/settings.json.", ""] : []),
			"Next:",
			...(needsSync ? [`  0. Copy ${kiroRel}/ to .kiro/ (the CLI runs from .kiro; its first run installs its own dependencies).`] : []),
			`  1. Put FIGMA_TOKEN=... into ${tokenFile} (figma.com/settings → Security → Personal access tokens, read-only scopes).`,
			'  2. Set "baseUrl" and "tokens.css" in pp.config.json (or PP_BASE_URL in .env.local for your own address).',
			`  3. ${runCommand} doctor`,
			`  4. ${runCommand} spec <figma-frame-url> --name <name> --route </path>`,
			"Update later: get the new kit and run the same init command from it again; commit the result.",
		].join("\n"),
	);
	return 0;
};
