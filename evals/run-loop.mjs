#!/usr/bin/env node
// The loop must end by itself: a finding that survives edits stops the check with exit 3 instead of running on.
// Replays the real incident (one difference that no edit removes, a code change before every check):
//   round 1 and 2 -> exit 1 (FAIL), round 3 -> exit 3 (STOP, no progress), another check -> exit 3 without measuring,
//   --more-rounds -> measured again with a bigger budget.
// Usage (from sandbox/, dev server running): node ../evals/run-loop.mjs [--frame landing] [--mutation H01]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sandbox = process.cwd();
const inSkill = fileURLToPath(new URL("../skills/pixel-perfect/cli/bin/pp.mjs", import.meta.url));
const pp = fs.existsSync(inSkill) ? inSkill : fileURLToPath(new URL("../cli/bin/pp.mjs", import.meta.url));
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const arg = (name, fallback) => {
	const at = process.argv.indexOf(`--${name}`);
	return at > 0 ? process.argv[at + 1] : fallback;
};
const frame = arg("frame", "landing");
const mutation = arg("mutation", "H01");
const config = readJson(path.join(sandbox, "pp.config.json"));
const outRoot = path.join(sandbox, config.outDir ?? ".pixel-perfect");
const localFramesFile = path.join(outRoot, "frames.json");
const readLocalFrames = () => (fs.existsSync(localFramesFile) ? readJson(localFramesFile) : {});
const source = { ...(config.frames ?? {}), ...readLocalFrames() }[frame];
if (!source || !fs.existsSync(path.join(outRoot, frame, "spec.json"))) {
	console.error(`Frame "${frame}" has no spec in this sandbox.`);
	process.exit(2);
}

// A frame of its own, so the working frame keeps its history.
const name = `loopeval-${frame}`;
const dir = path.join(outRoot, name);
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
for (const file of ["spec.json", "reference.png"]) if (fs.existsSync(path.join(outRoot, frame, file))) fs.copyFileSync(path.join(outRoot, frame, file), path.join(dir, file));
fs.writeFileSync(localFramesFile, `${JSON.stringify({ ...readLocalFrames(), [name]: { figma: source.figma, route: `/mut/${frame}?m=${mutation}` } }, null, "\t")}\n`);
// Stands for the agent's edits: a source file that changes before every check and never fixes anything.
// It must not be git-ignored: the round counter only sees changes that git sees.
const edited = path.join(sandbox, "loop-eval.tmp.css");
const check = (extra = []) => {
	const result = spawnSync("node", [pp, "check", name, ...extra], { cwd: sandbox, encoding: "utf8" });
	return { exit: result.status, first: (result.stdout ?? "").split("\n")[0], lines: (result.stdout ?? "").split("\n").length };
};

const steps = [];
const expectStep = (label, result, wanted) => {
	const ok = wanted(result);
	steps.push({ label, ok, ...result });
	process.stderr.write(`${ok ? "ok  " : "FAIL"} ${label}: exit ${result.exit} · ${result.first}\n`);
};
try {
	for (let round = 1; round <= 3; round++) {
		fs.writeFileSync(edited, `/* edit ${round} ${Date.now()} */\n`);
		const result = check();
		expectStep(`round ${round}`, result, (r) => (round < 3 ? r.exit === 1 && r.first.startsWith("FAIL") : r.exit === 3 && r.first.startsWith("STOP (no progress)")));
	}
	fs.writeFileSync(edited, `/* edit 4 ${Date.now()} */\n`);
	expectStep("check after the stop", check(), (r) => r.exit === 3 && /is not measured again/.test(r.first));
	expectStep("check --more-rounds", check(["--more-rounds"]), (r) => r.exit === 1 && /round 4\/12/.test(r.first));
} finally {
	fs.rmSync(edited, { force: true });
	const frames = readLocalFrames();
	delete frames[name];
	fs.writeFileSync(localFramesFile, `${JSON.stringify(frames, null, "\t")}\n`);
	fs.rmSync(dir, { recursive: true, force: true });
}
const passed = steps.filter((s) => s.ok).length;
console.log(`\nLoop control: ${passed}/${steps.length} steps as expected.`);
process.exit(passed === steps.length ? 0 : 1);
