import path from "node:path";
import { findConfigFile, frameArgument, frameDir, loadConfig, resolveFrame } from "./config.mjs";
import { withFrameLock } from "./lock.mjs";
import { ConfigError, loadDotEnv, log, parseArgs } from "./util.mjs";

const HELP = [
	"pixel-perfect — numeric Figma-to-code verification",
	"",
	"Usage:",
	"  pixel-perfect init [--kiro] [--kiro-dir <dir>] [--claude] [--npm] [--base-url <url>]",
	"                                                    install or update config, skill and Kiro files (re-run = update; remembers the Kiro folder)",
	"                                                    --kiro-dir copies the CLI into <dir>/skills/pixel-perfect/cli (self-contained, nothing in package.json);",
	"                                                    --npm keeps the CLI in node_modules and uses npx. Run init from the kit package, not from an installed copy.",
	"  pixel-perfect spec <figma-url | frame> [--name <name>] [--route </path>] [--assets] [--force] [--audit | --mode implement|fix]",
	"                                                    download the frame: spec.md, spec.json, reference.png, assets",
	"                                                    --audit = read-only session (no --assets, the Stop hook never asks for edits)",
	"  pixel-perfect scaffold <frame> [--out <file.tsx>] [--component <Name>] [--raw]",
	"                                                    generate a React + Tailwind starting point with data-figma-id",
	"                                                    (exact token matches become utilities; --raw keeps arbitrary values)",
	"  pixel-perfect tokens <frame>                                 map Figma values to the project's CSS tokens",
	"  pixel-perfect check <frame> [--url <url>] [--no-pixel] [--json] [--more-rounds]",
	"                                                    measure the page and compare with Figma; exit 3 (STOP) when more edits will not help:",
	"                                                    the round budget is used, the report did not change for 3 rounds, or the edits go in circles.",
	"                                                    --more-rounds: the user grants 4 more rounds after a STOP (one grant per stop)",
	"  pixel-perfect map <frame> [--write]",
	"                                                    match Figma nodes to page elements and propose .pixel-perfect/<frame>/map.json",
	"                                                    (node id -> CSS selector), so the source needs no data-figma-id; --write saves confident pairs",
	"  pixel-perfect map <frame> --set <nodeId>=<selector> [--set ...] [--unset <nodeId> ...]",
	"                                                    edit single map.json entries (agents: use this instead of rewriting map.json through the shell);",
	"                                                    --set opens the page and requires the selector to match exactly one element, --unset removes the entry",
	"  pixel-perfect finish <frame> [--keep-ids] [--unverified]",
	"                                                    last step after the final check: save map.json, remove this frame's data-figma-id from the code, re-check;",
	"                                                    --unverified: no session and the user chose no check (removes the ids, reports UNVERIFIED)",
	"  pixel-perfect login [--state <name>] [--path </route>] [--cookie]",
	"                                                    a person signs in once in a browser window (run it in your own terminal);",
	"                                                    --cookie: paste the Cookie header of your own signed-in browser instead (hidden input);",
	"                                                    saves the session for frames with \"auth\": \"<name>\"",
	"  pixel-perfect doctor                                         check token, dependencies, browser, config, dev server, .kiro copy, saved logins",
	"  pixel-perfect spec --image <file.png> --name <name> --route </path>",
	"                                                    no Figma file: pixel-only check against an image",
	"  pixel-perfect hook stop [--claude]                           one status line per frame of the session for an agent \"Stop\" hook",
	"                                                    (Kiro: exit 1 = not done; --claude: Claude Code hook output, reads the hook input from stdin)",
	"",
	"Exit codes: 0 = PASS / ok, 1 = FAIL (fix the root causes, check again), 2 = configuration or environment problem,",
	"            3 = FAIL and STOP (hand off to the user; no more edits), 4 = passes only with loosened limits (a person decides).",
	"A command for one frame needs its name when the project has several frames.",
	'Done means "pixel-perfect check <frame>" exits with 0.',
	"check, map, finish and spec take a per-frame lock (.pixel-perfect/<frame>/.lock): run them one after another, never in parallel.",
].join("\n");

/**
 * Commands load on demand, so `init` and `--help` work before the CLI's dependencies
 * (playwright, pixelmatch, pngjs) are installed.
 */
const COMMANDS = {
	init: () => import("./commands/init.mjs").then((m) => m.runInit),
	spec: () => import("./commands/spec.mjs").then((m) => m.runSpec),
	scaffold: () => import("./commands/scaffold.mjs").then((m) => m.runScaffold),
	tokens: () => import("./commands/tokens.mjs").then((m) => m.runTokens),
	check: () => import("./commands/check.mjs").then((m) => m.runCheck),
	map: () => import("./commands/map.mjs").then((m) => m.runMap),
	finish: () => import("./commands/finish.mjs").then((m) => m.runFinish),
	login: () => import("./commands/login.mjs").then((m) => m.runLogin),
	doctor: () => import("./commands/doctor.mjs").then((m) => m.runDoctor),
	hook: () => import("./commands/hook.mjs").then((m) => m.runHook),
};

/** Commands that read or write one frame's files; two of them must never run at the same time for the same frame. */
const LOCKED_COMMANDS = new Set(["check", "map", "finish", "spec"]);

/** Flags that may be given more than once; parseArgs keeps only the last value of a flag. */
const REPEATABLE_FLAGS = ["set", "unset"];

/**
 * Takes every `--set x` / `--set=x` (and the other repeatable flags) out of argv, so each value is kept.
 * @param {string[]} argv
 * @returns {{ rest: string[], repeated: Record<string, string[]> }}
 */
const takeRepeatableFlags = (argv) => {
	/** @type {string[]} */
	const rest = [];
	/** @type {Record<string, string[]>} */
	const repeated = {};
	for (let i = 0; i < argv.length; i++) {
		const match = argv[i].match(/^--([^=]+)(?:=(.*))?$/s);
		if (!match || !REPEATABLE_FLAGS.includes(match[1])) {
			rest.push(argv[i]);
			continue;
		}
		let value = match[2];
		if (value === undefined && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) value = argv[++i];
		if (value === undefined) throw new ConfigError(`--${match[1]} needs a value, e.g. --set <nodeId>=<selector> or --unset <nodeId>.`);
		(repeated[match[1]] ??= []).push(value);
	}
	return { rest, repeated };
};

/**
 * The frame a command works on, resolved the way the commands resolve it; null when it cannot be resolved yet
 * (the command then reports its own error, or "spec" names a new frame only after reading Figma).
 * @param {string} command
 * @param {string[]} positionals
 * @param {Record<string, unknown>} flags
 */
const lockTarget = (command, positionals, flags) => {
	let loaded;
	try {
		loaded = loadConfig();
	} catch {
		return null;
	}
	const { config, dir } = loaded;
	let name = null;
	if (command === "spec") {
		// Same order as runSpec: --name, then a frame name given as the argument (--audit <arg> carries it as the flag value).
		const arg = typeof flags.audit === "string" ? flags.audit : positionals[0];
		if (typeof flags.name === "string") name = flags.name;
		else if (arg && Object.hasOwn(config.frames, arg)) name = arg;
	} else {
		// The command reports a missing or unknown frame itself; without a frame there is nothing to lock.
		try {
			name = resolveFrame(config, frameArgument(config, positionals[0], command)).name;
		} catch {
			name = null;
		}
	}
	return name ? { frame: name, frameOutDir: frameDir(dir, config, name) } : null;
};

const main = async () => {
	const [command, ...rest] = process.argv.slice(2);
	const configFile = findConfigFile();
	loadDotEnv(configFile ? path.dirname(configFile) : process.cwd());
	if (!command || command === "--help" || command === "-h" || command === "help") {
		log.out(HELP);
		return 0;
	}
	const loadCommand = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : null;
	if (!loadCommand) {
		log.out(`Unknown command "${command}".\n\n${HELP}`);
		return 2;
	}
	const { rest: plain, repeated } = takeRepeatableFlags(rest);
	const { positionals, flags } = parseArgs(plain);
	Object.assign(flags, repeated);
	if (flags.help) {
		log.out(HELP);
		return 0;
	}
	const run = await loadCommand();
	const target = LOCKED_COMMANDS.has(command) ? lockTarget(command, positionals, flags) : null;
	if (!target) return run(positionals, flags);
	return withFrameLock({ ...target, command }, () => run(positionals, flags));
};

main().then(
	(code) => process.exit(code),
	(error) => {
		if (error instanceof ConfigError) {
			log.out(`pixel-perfect: ${error.message}`);
			process.exit(2);
		}
		log.out(`pixel-perfect: unexpected error: ${error.stack ?? error}`);
		process.exit(2);
	},
);
