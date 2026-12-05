import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// No dependency on the browser or the image libraries: the Stop hook imports this module too.

/**
 * Fingerprint of the source as git sees it: the diff against HEAD plus the untracked files (path, size, mtime).
 * Equal fingerprints mean no code changed between two checks.
 * @param {{ diff: string, untracked: { path: string, size: number, mtimeMs: number }[] }} input
 */
export const computeFingerprint = ({ diff, untracked }) =>
	crypto
		.createHash("sha1")
		.update(diff)
		.update("\0")
		.update(
			[...untracked]
				.sort((a, b) => a.path.localeCompare(b.path))
				.map((u) => `${u.path}\t${u.size}\t${Math.round(u.mtimeMs)}`)
				.join("\n"),
		)
		.digest("hex");

/**
 * Entries of `git status --porcelain -z`, paths made relative to the config folder.
 * @param {string} output
 * @param {string} prefix result of `git rev-parse --show-prefix` ("" at the repo root)
 * @returns {{ status: string, path: string }[]}
 */
export const parsePorcelainZ = (output, prefix = "") => {
	const parts = output.split("\0");
	const entries = [];
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		if (part.length < 4) continue;
		const status = part.slice(0, 2);
		// Renames and copies are followed by the original path as a separate entry.
		if (/[RC]/.test(status)) i++;
		const file = part.slice(3);
		if (prefix && !file.startsWith(prefix)) continue;
		entries.push({ status, path: file.slice(prefix.length) });
	}
	return entries;
};

/**
 * Source fingerprint of the whole repository without the output folder: the tree of HEAD, the diff against it and
 * the untracked files. The tree makes a commit count as a change (an agent that commits after every round would
 * otherwise never use up a round); the repository root covers shared packages of a monorepo.
 * Null outside git, without a HEAD commit, or when git is slow.
 * @param {string} dir
 * @param {string} outDir
 */
const gitSourceFingerprint = (dir, outDir) => {
	const run = (cwd, args) => spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 10_000 });
	const top = run(dir, ["rev-parse", "--show-toplevel"]);
	if (top.error || top.status !== 0) return null;
	const root = top.stdout.trim();
	const git = (args) => run(root, args);
	const tree = git(["rev-parse", "HEAD^{tree}"]);
	if (tree.error || tree.status !== 0) return null;
	const relOut = path.relative(root, path.resolve(dir, outDir)).split(path.sep).join("/");
	const exclude = relOut && !relOut.startsWith("..") ? [`:(exclude)${relOut}`] : [];
	const diff = git(["diff", "HEAD", "--no-ext-diff", "--no-color", "--", ".", ...exclude]);
	if (diff.error || diff.status !== 0) return null;
	const status = git(["status", "--porcelain", "-z", "-uall", "--", ".", ...exclude]);
	if (status.error || status.status !== 0) return null;
	const untracked = parsePorcelainZ(status.stdout)
		.filter((e) => e.status === "??")
		.map((e) => {
			try {
				const stat = fs.statSync(path.join(root, e.path));
				return { path: e.path, size: stat.size, mtimeMs: stat.mtimeMs };
			} catch {
				return { path: e.path, size: -1, mtimeMs: 0 };
			}
		});
	return computeFingerprint({ diff: `${tree.stdout.trim()}\n${diff.stdout}`, untracked });
};

const FINGERPRINT_SOURCE = /\.(tsx|jsx|ts|js|mjs|cjs|vue|svelte|css|scss|sass|less|html|mdx|json)$/;
const FINGERPRINT_SKIP = new Set(["node_modules", ".git", ".next", "dist", "build", "out", "coverage", ".turbo", ".cache", ".vercel"]);
const FINGERPRINT_MAX_FILES = 20_000;

/**
 * Fingerprint without git: path, size and modification time of every source file below `dir`. Used outside a git
 * repository (or before the first commit), so a re-check of unchanged code still does not use up a round.
 * Null when the tree is too large to walk quickly.
 * @param {string} dir
 * @param {string} outDir
 */
export const fsSourceFingerprint = (dir, outDir) => {
	const skipOut = path.resolve(dir, outDir);
	/** @type {{ path: string, size: number, mtimeMs: number }[]} */
	const files = [];
	const walk = (folder) => {
		let entries;
		try {
			entries = fs.readdirSync(folder, { withFileTypes: true });
		} catch {
			return true;
		}
		for (const entry of entries) {
			if (entry.name.startsWith(".") || FINGERPRINT_SKIP.has(entry.name)) continue;
			const full = path.join(folder, entry.name);
			if (entry.isDirectory()) {
				if (full === skipOut) continue;
				if (!walk(full)) return false;
			} else if (FINGERPRINT_SOURCE.test(entry.name)) {
				if (files.length >= FINGERPRINT_MAX_FILES) return false;
				try {
					const stat = fs.statSync(full);
					files.push({ path: path.relative(dir, full), size: stat.size, mtimeMs: stat.mtimeMs });
				} catch {
					// A file removed while walking does not matter.
				}
			}
		}
		return true;
	};
	return walk(dir) ? computeFingerprint({ diff: "fs", untracked: files }) : null;
};

/**
 * Fingerprint of the source as "check" records it: git when the project is a repository, file times otherwise.
 * Equal fingerprints mean the code did not change. Null when neither can be read.
 * @param {string} dir config folder
 * @param {string} outDir
 * @returns {string | null}
 */
export const sourceFingerprint = (dir, outDir) => gitSourceFingerprint(dir, outDir) ?? fsSourceFingerprint(dir, outDir);

