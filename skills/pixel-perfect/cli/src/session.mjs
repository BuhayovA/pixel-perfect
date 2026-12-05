import fs from "node:fs";
import path from "node:path";
import { frameArgument, loadConfig, resolveFrame } from "./config.mjs";
import { AuthError, ConfigError, readJson, writeJson } from "./util.mjs";

/** <outDir>/session.json: { frames: { "<name>": { startedAt, mode, ... } }, updatedAt }. The Stop hook reads it. */
export const sessionFile = (dir, config) => path.join(dir, config.outDir, "session.json");

/** Frames of session.json; the old shape { frame, startedAt } becomes one implement-mode frame, an unreadable file none. */
export const readSessionFrames = (file) => {
	let session = null;
	try {
		session = fs.existsSync(file) ? readJson(file) : null;
	} catch {
		// An unreadable session file only drives the hook: it is treated as empty and replaced on the next write.
	}
	if (session?.frames && typeof session.frames === "object") return session.frames;
	if (session?.frame) return { [session.frame]: { startedAt: session.startedAt, mode: "implement" } };
	return {};
};

/**
 * Merges `patch` into one frame of session.json; other frames stay.
 * @param {string} dir config folder
 * @param {{ outDir: string }} config
 * @param {string} name frame name
 * @param {Record<string, unknown>} patch
 */
export const updateSessionFrame = (dir, config, name, patch) => {
	const file = sessionFile(dir, config);
	const frames = readSessionFrames(file);
	frames[name] = { mode: "implement", ...(frames[name] ?? {}), ...patch };
	writeJson(file, { frames, updatedAt: new Date().toISOString() });
};

/** A check stopped because the page needs a session: the hook waits for the user's choice instead of asking for a check. */
export const markAuthBlocked = (dir, config, name) => updateSessionFrame(dir, config, name, { blocked: { reason: "auth", at: new Date().toISOString() } });

/**
 * A command could not open or measure the page (dev server down, HTTP 500, a broken config): the hook then says so
 * once instead of sending the agent back to a check that cannot run. Kept apart from "blocked" (a sign-in stop),
 * which "finish --unverified" relies on.
 */
export const markEnvBlocked = (dir, config, name, message) =>
	updateSessionFrame(dir, config, name, { envBlocked: { at: new Date().toISOString(), message: String(message).split("\n")[0].slice(0, 300) } });

/**
 * Wraps a command that opens the frame's page (check, map): when it stops at a sign-in or at an environment problem,
 * the stop is remembered, so the Stop hook waits for the user instead of asking for another check, and
 * "finish --unverified" knows the page could not be opened.
 */
export const recordAuthStops =
	(run) =>
	async (positionals, flags) => {
		try {
			return await run(positionals, flags);
		} catch (error) {
			if (error instanceof ConfigError) {
				try {
					const { config, dir } = loadConfig();
					const { name } = resolveFrame(config, frameArgument(config, positionals[0], "<command> <frame>"));
					if (error instanceof AuthError) markAuthBlocked(dir, config, name);
					else markEnvBlocked(dir, config, name, error.message);
				} catch {
					// No config or no such frame: there is no session to mark.
				}
			}
			throw error;
		}
	};
