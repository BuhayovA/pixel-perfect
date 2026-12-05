import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigError, ensureDir } from "./util.mjs";

/** A lock older than this is treated as left over by a crashed or killed run. */
export const LOCK_STALE_MS = 15 * 60 * 1000;
/** An unreadable lock may be one that another process is writing right now; it is only replaced when it is older than this. */
const UNREADABLE_GRACE_MS = 10_000;

export const LOCK_NAME = ".lock";

/** @typedef {{ pid: number, command: string, startedAt: string, host: string }} LockInfo */

/** @param {string} frameOutDir <outDir>/<frame-slug> */
export const lockFile = (frameOutDir) => path.join(frameOutDir, LOCK_NAME);

/**
 * True while the process exists. EPERM means it exists but belongs to another user.
 * @param {number} pid
 */
export const isProcessAlive = (pid) => {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error.code === "EPERM";
	}
};

/** @returns {LockInfo | null} null when the file is missing, empty or not JSON */
const readLock = (file) => {
	try {
		const info = JSON.parse(fs.readFileSync(file, "utf8"));
		return info && typeof info === "object" ? info : null;
	} catch {
		return null;
	}
};

const ageOf = (file, now) => {
	try {
		return now - fs.statSync(file).mtimeMs;
	} catch {
		return 0;
	}
};

/**
 * A lock is stale when its process is gone (same host only: a pid of another machine says nothing here),
 * when it is older than LOCK_STALE_MS, or when it stayed unreadable past a short grace period.
 * @param {LockInfo | null} info
 * @param {{ file: string, now: number, staleMs: number, host: string }} context
 */
export const isStaleLock = (info, { file, now, staleMs, host }) => {
	if (!info) return ageOf(file, now) > UNREADABLE_GRACE_MS;
	const started = Date.parse(info.startedAt);
	if (!Number.isFinite(started) || now - started > staleMs) return true;
	return info.host === host && !isProcessAlive(info.pid);
};

const clockTime = (iso) => {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "unknown time";
	return [date.getHours(), date.getMinutes(), date.getSeconds()].map((part) => String(part).padStart(2, "0")).join(":");
};

/** @param {LockInfo | null} info @param {string} frame */
export const lockConflictMessage = (info, frame) =>
	`"${info?.command ?? "another command"}" is already running for frame "${frame}" ` +
	`(pid ${info?.pid ?? "unknown"}, started ${info?.startedAt ? clockTime(info.startedAt) : "unknown time"}). ` +
	"Wait for it to finish; never run check, map or finish for the same frame in parallel.";

/** Creates the file only if it does not exist yet ("wx"), so two processes can never both win. */
const tryCreate = (file, info) => {
	let fd;
	try {
		fd = fs.openSync(file, "wx");
	} catch (error) {
		if (error.code === "EEXIST") return false;
		throw error;
	}
	try {
		fs.writeSync(fd, `${JSON.stringify(info)}\n`);
	} finally {
		fs.closeSync(fd);
	}
	return true;
};

/**
 * Takes the per-frame lock or throws a ConfigError (exit code 2) naming the run that holds it.
 * A stale lock is replaced. The returned function releases the lock; it only removes a lock this call created.
 * @param {{ frameOutDir: string, frame: string, command: string, now?: () => number, staleMs?: number, pid?: number, host?: string }} input
 * @returns {{ release: () => void, file: string, info: LockInfo }}
 */
export const acquireFrameLock = ({ frameOutDir, frame, command, now = Date.now, staleMs = LOCK_STALE_MS, pid = process.pid, host = os.hostname() }) => {
	const file = lockFile(ensureDir(frameOutDir));
	/** @type {LockInfo} */
	const info = { pid, command, startedAt: new Date(now()).toISOString(), host };
	// Two attempts: the second one follows the removal of a stale lock; losing that race to another run is a conflict.
	for (let attempt = 0; attempt < 2; attempt++) {
		if (tryCreate(file, info)) {
			let released = false;
			const release = () => {
				if (released) return;
				released = true;
				const current = readLock(file);
				// Never remove a lock that a later run took over after this one was declared stale.
				if (current && (current.pid !== info.pid || current.startedAt !== info.startedAt || current.host !== info.host)) return;
				fs.rmSync(file, { force: true });
			};
			return { release, file, info };
		}
		const holder = readLock(file);
		if (!isStaleLock(holder, { file, now: now(), staleMs, host })) throw new ConfigError(lockConflictMessage(holder, frame));
		fs.rmSync(file, { force: true });
	}
	throw new ConfigError(lockConflictMessage(readLock(file), frame));
};

const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 };

/**
 * Runs `run` while holding the frame's lock. The lock is released when `run` settles, on process exit,
 * and on SIGINT/SIGTERM (the process then exits with 130/143, as it would without the handler).
 * @template T
 * @param {{ frameOutDir: string, frame: string, command: string }} input
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
export const withFrameLock = async (input, run) => {
	const { release } = acquireFrameLock(input);
	const onSignal = (signal) => {
		release();
		process.exit(SIGNAL_EXIT_CODES[signal] ?? 1);
	};
	process.once("exit", release);
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	try {
		return await run();
	} finally {
		process.off("exit", release);
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		release();
	}
};
