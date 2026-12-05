import fs from "node:fs";
import path from "node:path";
import { findConfigFile, findConfigFileBelow, frameDir, loadConfig } from "../config.mjs";
import { sourceFingerprint } from "../fingerprint.mjs";
import { readSessionFrames, sessionFile, updateSessionFrame } from "../session.mjs";
import { cliCommand, log, readJson } from "../util.mjs";

const SOURCE = /\.(tsx|jsx|ts|js|mjs|cjs|vue|svelte|css|scss|html)$/;
const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", ".pixel-perfect", ".turbo", ".cache"]);
const ACTIVE_WINDOW_MS = 4 * 60 * 60 * 1000;
const DEFAULT_ROUNDS = 8;
/** An edit this close to the check's own timestamp still belongs to the checked state (file system clocks differ a little). */
const EDIT_GRACE_MS = 1000;
/** Reminders in a row for the same state (no new check in between) before the hook lets the agent stop. */
export const MAX_REMINDERS = 2;

/** Newest modification time of a source file below `dir`, at any depth. Unreadable entries (broken links) are skipped. */
const newestSourceMtime = (dir) => {
	let newest = 0;
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return 0;
	}
	for (const entry of entries) {
		if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			newest = Math.max(newest, newestSourceMtime(full));
		} else if (SOURCE.test(entry.name)) {
			try {
				newest = Math.max(newest, fs.statSync(full).mtimeMs);
			} catch {
				// A broken symlink or a file removed meanwhile.
			}
		}
	}
	return newest;
};

const readJsonIfExists = (file) => {
	try {
		return fs.existsSync(file) ? readJson(file) : null;
	} catch {
		return null;
	}
};

/** Per-frame last-check.json first; the old global file counts only when it belongs to this frame. */
const readLastCheck = (frameOutDir, outRoot, name) => {
	const perFrame = readJsonIfExists(path.join(frameOutDir, "last-check.json"));
	if (perFrame) return perFrame;
	const global = readJsonIfExists(path.join(outRoot, "last-check.json"));
	return global?.frame === name ? global : null;
};

const toMs = (value) => Date.parse(value ?? "") || 0;

const STOP_REASON = { "no-progress": "the report stopped changing", cycle: "the edits go in circles", "same-code": "the same code was checked again and again" };

/**
 * Decision for one frame. `state` names what the verdict rests on, so a repeated reminder for the same state is counted.
 * @param {{
 *   name: string, entry: any, last: any, frameRel: string, projectDir: string, command: string,
 *   sourceChanged: (last: any) => boolean,
 * }} input
 * @returns {{ done: boolean, line: string, state?: string }}
 */
export const judgeFrame = ({ name, entry, last, frameRel, projectDir, command, sourceChanged }) => {
	const checkCommand = `${command} check ${name}`;
	const where = projectDir ? ` (working directory: ${projectDir}/)` : "";
	if (entry.mode === "audit") {
		return { done: true, line: `pixel-perfect: audit of "${name}" reported. Show the findings; do not edit code.` };
	}
	if (entry.unverified && toMs(entry.finishedAt) && toMs(entry.finishedAt) >= toMs(last?.at)) {
		return { done: true, line: `pixel-perfect: "${name}" finished WITHOUT a check (--unverified, the user's choice): built from the Figma spec only, never compared with the page. Tell the user it is unverified.` };
	}
	// The last check stopped at a sign-in: the agent waits for the user, the hook must not send it back to "check".
	const blockedAt = toMs(entry.blocked?.at);
	if (entry.blocked?.reason === "auth" && blockedAt > toMs(last?.at) && blockedAt > toMs(entry.finishedAt)) {
		return {
			done: true,
			line: `pixel-perfect: "${name}" needs a signed-in session. Wait for the user's choice (login, login --cookie, or no check). If they chose no check, run "${command} finish ${name} --unverified"${where} before saying it is done.`,
		};
	}
	// The last command could not open or measure the page. The agent saw the message in its own turn; sending it back
	// to a check that cannot run would repeat forever.
	const envAt = toMs(entry.envBlocked?.at);
	if (envAt > toMs(last?.at) && envAt > toMs(entry.finishedAt)) {
		return {
			done: true,
			line: `pixel-perfect: "${name}" could not be checked: ${String(entry.envBlocked.message).replace(/[.\s]*$/, "")}. If you cannot fix that yourself (start the dev server as a background process, correct the frame entry), tell the user what is needed; do not report the frame as matching.`,
		};
	}
	// finish re-checked the frame without the ids and marked it later than its last check; a newer check goes back to the normal rules.
	if (last?.status === "PASS" && toMs(entry.finishedAt) && toMs(entry.finishedAt) >= toMs(last.at)) {
		return { done: true, line: `pixel-perfect: "${name}" finished (mapping saved, ids removed, checked ${last.at}).` };
	}
	const startedAt = toMs(entry.startedAt);
	const sameDesign = !last || ((!entry.nodesHash || !last.nodesHash || entry.nodesHash === last.nodesHash) && (!entry.fileVersion || !last.fileVersion || entry.fileVersion === last.fileVersion));
	if (!last || toMs(last.at) < startedAt || !sameDesign) {
		const why = !last ? "has not been checked yet" : !sameDesign ? "was checked against another version of the design" : "has no check newer than its spec";
		return { done: false, state: `unchecked ${entry.startedAt}`, line: `pixel-perfect: "${name}" ${why}. Not done: run "${checkCommand}"${where} and fix the report until it exits 0.` };
	}
	if (last.status === "PASS") {
		if (sourceChanged(last)) {
			return { done: false, state: `changed ${last.at}`, line: `pixel-perfect: source files changed after the last PASS of "${name}". Not done: run "${checkCommand}"${where} again before finishing.` };
		}
		return { done: false, state: `unfinished ${last.at}`, line: `pixel-perfect: "${name}" passes the check but is not finished. Run "${command} finish ${name}"${where}: it saves the mapping, removes the data-figma-id attributes and checks again.` };
	}
	if (last.status === "PASS_LOOSENED") {
		return { done: true, line: `pixel-perfect: "${name}" passes only with loosened limits. Tell the user which limits are loosened; do not keep fixing.` };
	}
	const budget = Number.isInteger(last.budget) ? last.budget : DEFAULT_ROUNDS;
	// The check itself decided that more edits will not help (round limit, no progress, edits going in circles).
	if (last.stop || Number(last.round) >= budget) {
		const why = STOP_REASON[last.stop?.reason] ?? `${budget} rounds used`;
		return { done: true, line: `pixel-perfect: "${name}" stopped (${why}). Do not edit or check again: hand off the remaining root causes (${frameRel}/report.md) and wait for the user.` };
	}
	const causes = last.rootCauses ?? last.fail;
	return {
		done: false,
		state: `fail ${last.at}`,
		line: `pixel-perfect: last check of "${name}" FAILED (${causes} root causes, round ${last.round ?? "?"}/${budget}). Not done: open ${frameRel}/report.md, fix the root causes, run "${checkCommand}"${where}.`,
	};
};

/**
 * Counts reminders for one unchanged state. After MAX_REMINDERS the frame is released: an agent that cannot go on
 * (it waits for an answer, the fix is outside its task) must be able to end its turn.
 * @param {{ done: boolean, line: string, state?: string }} verdict
 * @param {{ state?: string, count?: number } | undefined} previous the frame's "reminder" in session.json
 * @returns {{ verdict: { done: boolean, line: string }, reminder: { state: string, count: number } | null }}
 */
export const limitReminders = (verdict, previous, name) => {
	if (verdict.done || !verdict.state) return { verdict, reminder: null };
	const count = previous?.state === verdict.state ? (previous.count ?? 0) + 1 : 1;
	if (count > MAX_REMINDERS) {
		return {
			verdict: {
				done: true,
				line: `pixel-perfect: "${name}" is still not done and nothing changed after ${MAX_REMINDERS} reminders. Tell the user where it stands and what blocks you (it is NOT finished); do not report it as matching.`,
			},
			reminder: { state: verdict.state, count },
		};
	}
	// The last reminder says so: in a host where a released hook prints nothing, this line is the agent's last word on it.
	const last = count === MAX_REMINDERS ? " Last reminder: if you cannot finish it now, tell the user it is NOT finished and what blocks you." : "";
	return { verdict: { ...verdict, line: `${verdict.line}${last}` }, reminder: { state: verdict.state, count } };
};

/** Claude Code passes the hook input as JSON on stdin; only read when asked for, because another host may leave stdin open. */
const readStdinJson = () => {
	try {
		return JSON.parse(fs.readFileSync(0, "utf8"));
	} catch {
		return null;
	}
};

/**
 * "Stop" hook of an agent host. One line per active frame; silent when no pixel-perfect work is active.
 * Kiro (default): exit 0 = nothing left to do, exit 1 = at least one frame is not finished (an agent hook reads the lines).
 * Claude Code (--claude): not finished = {"decision":"block","reason":…} on stdout, exit 0; finished = exit 0, no output.
 */
export const runHook = async (positionals, flags = {}) => {
	if (positionals[0] !== "stop") {
		log.out("Usage: pixel-perfect hook stop [--claude]");
		return 2;
	}
	const claude = Boolean(flags.claude);
	if (claude) readStdinJson();
	// The hook starts in the workspace root; the config may sit in a subfolder (app/).
	const above = findConfigFile();
	const configFile = above ?? findConfigFileBelow();
	if (!configFile) return 0;
	let loaded;
	try {
		loaded = loadConfig(path.dirname(configFile));
	} catch {
		// A broken config is reported by the commands themselves; the hook must never trap the agent on it.
		return 0;
	}
	const { config, dir } = loaded;
	const outRoot = path.join(dir, config.outDir);
	const frames = readSessionFrames(sessionFile(dir, config));
	// Reports and commands are named relative to the folder the host opened; the config may sit in a subfolder of it.
	const recordedRoot = readJsonIfExists(configFile)?.kit?.workspaceRoot;
	const workspaceRoot = recordedRoot ? path.resolve(dir, recordedRoot) : above ? dir : process.cwd();
	const projectDir = path.relative(workspaceRoot, dir).split(path.sep).join("/");
	const command = cliCommand(dir);
	let fingerprint;
	const sourceChanged = (last) => {
		// The fingerprint that "check" recorded tells a real change from a touched file; file times are the fallback.
		if (last.fingerprint) {
			fingerprint ??= sourceFingerprint(dir, config.outDir);
			if (fingerprint) return fingerprint !== last.fingerprint;
		}
		return newestSourceMtime(dir) > toMs(last.at) + EDIT_GRACE_MS;
	};
	const lines = [];
	let allDone = true;
	for (const [name, entry] of Object.entries(frames)) {
		const frameOutDir = frameDir(dir, config, name);
		const last = readLastCheck(frameOutDir, outRoot, name);
		// A frame nobody touched for 4 hours is abandoned; it must not chase the developer in unrelated chats.
		const lastActivity = Math.max(toMs(entry.startedAt), toMs(last?.at), toMs(entry.blocked?.at), toMs(entry.envBlocked?.at));
		if (Date.now() - lastActivity > ACTIVE_WINDOW_MS) continue;
		const frameRel = path.relative(workspaceRoot, frameOutDir).split(path.sep).join("/");
		const judged = judgeFrame({ name, entry, last, frameRel, projectDir, command, sourceChanged });
		const { verdict, reminder } = limitReminders(judged, entry.reminder, name);
		if (reminder && (reminder.state !== entry.reminder?.state || reminder.count !== entry.reminder?.count)) {
			try {
				updateSessionFrame(dir, config, name, { reminder });
			} catch {
				// A read-only folder only loses the reminder count.
			}
		}
		lines.push(verdict.line);
		if (!verdict.done) allDone = false;
	}
	if (claude) {
		if (!allDone) log.out(JSON.stringify({ decision: "block", reason: lines.join("\n") }));
		return 0;
	}
	for (const line of lines) log.out(line);
	return allDone ? 0 : 1;
};
