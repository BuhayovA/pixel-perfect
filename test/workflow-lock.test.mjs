import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { acquireFrameLock, isProcessAlive, LOCK_STALE_MS, lockFile, withFrameLock } from "../skills/pixel-perfect/cli/src/lock.mjs";
import { ConfigError } from "../skills/pixel-perfect/cli/src/util.mjs";

const BIN = fileURLToPath(new URL("../skills/pixel-perfect/cli/bin/pp.mjs", import.meta.url));
const tmpRoots = [];
const tempDir = () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-lock-"));
	tmpRoots.push(dir);
	return dir;
};
after(() => {
	for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true });
});

/** A pid that belonged to a process which has already exited. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

describe("frame lock", () => {
	test("a second acquisition for the same frame fails and names the running command", () => {
		const frameOutDir = path.join(tempDir(), "login");
		const first = acquireFrameLock({ frameOutDir, frame: "login", command: "check" });
		assert.ok(fs.existsSync(lockFile(frameOutDir)));
		assert.throws(
			() => acquireFrameLock({ frameOutDir, frame: "login", command: "map" }),
			(error) =>
				error instanceof ConfigError &&
				error.message.startsWith(`"check" is already running for frame "login" (pid ${process.pid}, started `) &&
				error.message.includes("never run check, map or finish for the same frame in parallel"),
		);
		first.release();
		assert.equal(fs.existsSync(lockFile(frameOutDir)), false);
		const second = acquireFrameLock({ frameOutDir, frame: "login", command: "map" });
		assert.equal(JSON.parse(fs.readFileSync(lockFile(frameOutDir), "utf8")).command, "map");
		second.release();
	});

	test("the lock file records pid, command, start time and host", () => {
		const frameOutDir = path.join(tempDir(), "f");
		const { release, info } = acquireFrameLock({ frameOutDir, frame: "f", command: "finish" });
		const saved = JSON.parse(fs.readFileSync(lockFile(frameOutDir), "utf8"));
		assert.deepEqual(saved, info);
		assert.equal(saved.pid, process.pid);
		assert.equal(saved.host, os.hostname());
		assert.ok(Number.isFinite(Date.parse(saved.startedAt)));
		release();
	});

	test("a lock whose process is gone is replaced", () => {
		const frameOutDir = path.join(tempDir(), "f");
		fs.mkdirSync(frameOutDir, { recursive: true });
		const pid = deadPid();
		assert.equal(isProcessAlive(pid), false);
		fs.writeFileSync(lockFile(frameOutDir), JSON.stringify({ pid, command: "check", startedAt: new Date().toISOString(), host: os.hostname() }));
		const { release, info } = acquireFrameLock({ frameOutDir, frame: "f", command: "map" });
		assert.equal(info.pid, process.pid);
		release();
	});

	test("a lock older than 15 minutes is replaced even when its process is alive", () => {
		const frameOutDir = path.join(tempDir(), "f");
		fs.mkdirSync(frameOutDir, { recursive: true });
		const old = new Date(Date.now() - LOCK_STALE_MS - 1000).toISOString();
		fs.writeFileSync(lockFile(frameOutDir), JSON.stringify({ pid: process.pid, command: "check", startedAt: old, host: os.hostname() }));
		const { release } = acquireFrameLock({ frameOutDir, frame: "f", command: "check" });
		release();
	});

	test("a lock of a live process on another host is respected until it is stale", () => {
		const frameOutDir = path.join(tempDir(), "f");
		fs.mkdirSync(frameOutDir, { recursive: true });
		fs.writeFileSync(lockFile(frameOutDir), JSON.stringify({ pid: deadPid(), command: "check", startedAt: new Date().toISOString(), host: "other-machine" }));
		assert.throws(() => acquireFrameLock({ frameOutDir, frame: "f", command: "map" }), ConfigError);
	});

	test("release never removes a lock that another run took over", () => {
		const frameOutDir = path.join(tempDir(), "f");
		const { release } = acquireFrameLock({ frameOutDir, frame: "f", command: "check" });
		const foreign = { pid: process.pid + 1, command: "map", startedAt: new Date().toISOString(), host: os.hostname() };
		fs.writeFileSync(lockFile(frameOutDir), JSON.stringify(foreign));
		release();
		assert.deepEqual(JSON.parse(fs.readFileSync(lockFile(frameOutDir), "utf8")), foreign);
	});

	test("withFrameLock releases after success and after a failure", async () => {
		const frameOutDir = path.join(tempDir(), "f");
		const signalListeners = process.listenerCount("SIGINT");
		const value = await withFrameLock({ frameOutDir, frame: "f", command: "check" }, async () => {
			assert.ok(fs.existsSync(lockFile(frameOutDir)));
			return 7;
		});
		assert.equal(value, 7);
		assert.equal(fs.existsSync(lockFile(frameOutDir)), false);
		await assert.rejects(withFrameLock({ frameOutDir, frame: "f", command: "check" }, async () => {
			throw new Error("boom");
		}), /boom/);
		assert.equal(fs.existsSync(lockFile(frameOutDir)), false);
		assert.equal(process.listenerCount("SIGINT"), signalListeners);
	});
});

describe("CLI with the lock", () => {
	/** A project with one frame and a spec, no browser needed. */
	const project = () => {
		const dir = tempDir();
		fs.writeFileSync(path.join(dir, "pp.config.json"), JSON.stringify({ baseUrl: "http://localhost:1", frames: { login: { figma: "https://www.figma.com/design/x/y?node-id=1-1", route: "/login" } } }));
		const frameOutDir = path.join(dir, ".pixel-perfect", "login");
		fs.mkdirSync(frameOutDir, { recursive: true });
		const node = (id, kind, extra = {}) => ({ id, name: `n${id}`, kind, required: true, box: { x: 0, y: 0, width: 10, height: 10 }, ...extra });
		fs.writeFileSync(path.join(frameOutDir, "spec.json"), JSON.stringify({ frame: { width: 100, height: 100 }, nodes: [node("1:1", "root"), node("1:2", "text"), node("1:3", "box")] }));
		return { dir, frameOutDir };
	};
	const run = (cwd, args) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", env: { ...process.env, PP_BASE_URL: "" } });

	test("check refuses to start while another command holds the frame's lock (exit 2)", () => {
		const { dir, frameOutDir } = project();
		fs.writeFileSync(lockFile(frameOutDir), JSON.stringify({ pid: process.pid, command: "map", startedAt: new Date().toISOString(), host: os.hostname() }));
		const result = run(dir, ["check", "login"]);
		assert.equal(result.status, 2);
		assert.match(result.stdout, /"map" is already running for frame "login" \(pid \d+, started \d\d:\d\d:\d\d\)/);
	});

	test("map --unset edits map.json and releases the lock", () => {
		const { dir, frameOutDir } = project();
		const mapFile = path.join(frameOutDir, "map.json");
		fs.writeFileSync(mapFile, JSON.stringify({ version: 1, nodes: { "1:2": "h1", "1:3": "div.card", "9:9": "p.old" } }));
		const result = run(dir, ["map", "login", "--unset", "1:2", "--unset=9:9"]);
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.deepEqual(JSON.parse(fs.readFileSync(mapFile, "utf8")), { version: 1, nodes: { "1:3": "div.card" } });
		assert.match(result.stdout, /removed 1:2 \(was h1\)/);
		assert.match(result.stdout, /removed 9:9 \(was p\.old\)/);
		assert.equal(fs.existsSync(lockFile(frameOutDir)), false);
	});

	test("map --unset of an unknown node id writes nothing (exit 2)", () => {
		const { dir, frameOutDir } = project();
		const result = run(dir, ["map", "login", "--unset", "7:7"]);
		assert.equal(result.status, 2);
		assert.match(result.stdout, /--unset 7:7: no node with this id/);
		assert.equal(fs.existsSync(path.join(frameOutDir, "map.json")), false);
	});
});
