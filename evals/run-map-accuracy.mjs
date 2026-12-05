#!/usr/bin/env node
// Mapping accuracy: how many Figma nodes "map" links to the right element of a page that has no data-figma-id.
// The sandbox page keeps the id each element had in data-truth-id (the CLI never reads it), so every link can be
// judged. Cases: the page as designed, a page whose first section is 120px taller (everything below moves), and a
// page with a 60px wider left padding (everything moves sideways).
// Usage (from sandbox/, dev server running): node ../evals/run-map-accuracy.mjs [--frames landing,…] [--min 95]
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sandbox = process.cwd();
const cli = fileURLToPath(new URL("../skills/pixel-perfect/cli/", import.meta.url));
const cliDir = fs.existsSync(cli) ? cli : fileURLToPath(new URL("../cli/", import.meta.url));
const pp = path.join(cliDir, "bin", "pp.mjs");
const { chromium } = createRequire(path.join(cliDir, "package.json"))("playwright");
const config = JSON.parse(fs.readFileSync(path.join(sandbox, "pp.config.json"), "utf8"));
const outRoot = path.join(sandbox, config.outDir ?? ".pixel-perfect");
const localFramesFile = path.join(outRoot, "frames.json");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const localFrames = fs.existsSync(localFramesFile) ? readJson(localFramesFile) : {};
const arg = (name) => {
	const at = process.argv.indexOf(`--${name}`);
	return at > 0 ? process.argv[at + 1] : null;
};
const allFrames = { ...(config.frames ?? {}), ...localFrames };
const wanted = arg("frames")?.split(",") ?? Object.keys(allFrames).filter((name) => !name.startsWith("mapeval-") && !name.endsWith("-wf"));
const minPercent = Number(arg("min") ?? 95);

/** The frame's page without ids, with optional extra CSS that moves things. */
const urlOf = (frame, css) => `${config.baseUrl}/mut/${frame}?noids=1${css ? `&css=${encodeURIComponent(css)}` : ""}`;

const rows = [];
const browser = await chromium.launch();
try {
	for (const frame of wanted) {
		const specFile = path.join(outRoot, frame, "spec.json");
		if (!fs.existsSync(specFile)) {
			process.stderr.write(`${frame}: no spec.json, skipped\n`);
			continue;
		}
		const spec = readJson(specFile);
		const root = spec.nodes[0];
		const sections = spec.nodes.filter((n) => n.parentId === root.id).sort((a, b) => a.box.y - b.box.y);
		const first = sections[0];
		const cases = [
			{ name: "as designed", css: "" },
			...(first ? [{ name: "first section 120px taller", css: `[data-figma-id="${first.id}"]{margin-bottom:120px!important}` }] : []),
			{ name: "60px more left padding", css: `[data-figma-id="${root.id}"]{padding-left:60px!important;box-sizing:border-box!important}` },
		];
		// A frame of its own for the eval, so the working frames keep their map.json and round history.
		const evalName = `mapeval-${frame}`;
		const evalDir = path.join(outRoot, evalName);
		fs.mkdirSync(evalDir, { recursive: true });
		for (const file of ["spec.json", "reference.png"]) if (fs.existsSync(path.join(outRoot, frame, file))) fs.copyFileSync(path.join(outRoot, frame, file), path.join(evalDir, file));
		const frames = fs.existsSync(localFramesFile) ? readJson(localFramesFile) : {};
		frames[evalName] = { figma: allFrames[frame].figma, route: `/mut/${frame}?noids=1` };
		fs.writeFileSync(localFramesFile, `${JSON.stringify(frames, null, "\t")}\n`);

		const required = spec.nodes.filter((n) => n.required && n.kind !== "root");
		for (const testCase of cases) {
			const url = urlOf(frame, testCase.css);
			fs.rmSync(path.join(evalDir, "map.json"), { force: true });
			try {
				execFileSync("node", [pp, "map", evalName, "--url", url, "--write"], { stdio: "pipe", cwd: sandbox });
			} catch (error) {
				// Exit 1 only says that some nodes were not confident; the map file tells the rest.
				if (error.status !== 1) throw new Error(`map ${evalName} failed: ${error.stdout}${error.stderr}`);
			}
			const mapFile = path.join(evalDir, "map.json");
			const map = fs.existsSync(mapFile) ? readJson(mapFile).nodes ?? {} : {};
			const page = await browser.newPage({ viewport: { width: Math.round(spec.frame.width), height: Math.round(spec.frame.height) } });
			await page.goto(url, { waitUntil: "load" });
			await page.waitForSelector("[data-truth-id]");
			const verdicts = await page.evaluate((entries) => {
				const near = (a, b) => Math.abs(a.left - b.left) <= 2 && Math.abs(a.top - b.top) <= 2 && Math.abs(a.width - b.width) <= 2 && Math.abs(a.height - b.height) <= 2;
				return entries.map(([id, selector]) => {
					const el = document.querySelector(selector);
					const truth = [...document.querySelectorAll("[data-truth-id]")].find((node) => node.getAttribute("data-truth-id") === id);
					if (!el || !truth) return { id, verdict: "wrong", why: !el ? "selector matches nothing" : "the node has no element on the page" };
					if (el === truth) return { id, verdict: "correct" };
					// A wrapper or an inner element with the same box measures the same thing.
					if ((el.contains(truth) || truth.contains(el)) && near(el.getBoundingClientRect(), truth.getBoundingClientRect())) return { id, verdict: "correct" };
					return { id, verdict: "wrong", why: `linked to ${el.getAttribute("data-truth-id") ?? el.tagName.toLowerCase()}` };
				});
			}, Object.entries(map));
			await page.close();
			const byId = new Map(verdicts.map((v) => [v.id, v]));
			const linked = required.filter((n) => byId.has(n.id));
			const correct = linked.filter((n) => byId.get(n.id).verdict === "correct");
			const wrong = linked.filter((n) => byId.get(n.id).verdict === "wrong");
			// Layout containers are not required, but a container linked to the wrong element gives wrong padding findings.
			// Later rows of a list are optional; when "map" links one, the link has to be right as well.
			const optional = spec.nodes.filter((n) => !n.required && n.kind !== "layout" && n.kind !== "root");
			const optionalLinked = optional.filter((n) => byId.has(n.id));
			const optionalWrong = optionalLinked.filter((n) => byId.get(n.id).verdict === "wrong");
			const containers = spec.nodes.filter((n) => n.kind === "layout");
			const containerLinked = containers.filter((n) => byId.has(n.id));
			const containerWrong = containerLinked.filter((n) => byId.get(n.id).verdict === "wrong");
			rows.push({
				frame,
				case: testCase.name,
				required: required.length,
				linked: linked.length,
				correct: correct.length,
				containers: containers.length,
				containersLinked: containerLinked.length,
				containersWrong: [...containerWrong, ...optionalWrong].map((n) => `${n.id} ${n.name}: ${byId.get(n.id).why}`),
				optional: optional.length,
				optionalLinked: optionalLinked.length - optionalWrong.length,
				wrong: wrong.map((n) => `${n.id} ${n.name} (${n.kind}): ${byId.get(n.id).why}`),
				missed: required.filter((n) => !byId.has(n.id)).map((n) => `${n.id} ${n.name} (${n.kind})`),
			});
			const r = rows.at(-1);
			process.stderr.write(`${frame} · ${testCase.name}: ${r.correct}/${r.required} correct, ${r.wrong.length} wrong, ${r.missed.length} not linked; containers ${r.containersLinked}/${r.containers} linked, optional rows ${r.optionalLinked}/${r.optional} linked, ${r.containersWrong.length} of them wrong\n`);
		}
		// The eval frame leaves nothing behind in the frame list.
		const after = readJson(localFramesFile);
		delete after[evalName];
		fs.writeFileSync(localFramesFile, `${JSON.stringify(after, null, "\t")}\n`);
		fs.rmSync(evalDir, { recursive: true, force: true });
	}
} finally {
	await browser.close();
}

const total = rows.reduce((sum, r) => sum + r.required, 0);
const correct = rows.reduce((sum, r) => sum + r.correct, 0);
const linked = rows.reduce((sum, r) => sum + r.linked, 0);
const wrong = rows.reduce((sum, r) => sum + r.wrong.length + r.containersWrong.length, 0);
const containers = rows.reduce((sum, r) => sum + r.containers, 0);
const containersLinked = rows.reduce((sum, r) => sum + r.containersLinked, 0);
const recall = total ? (correct / total) * 100 : 0;
const precision = linked ? (correct / linked) * 100 : 100;
fs.writeFileSync(path.join(outRoot, "map-accuracy.json"), `${JSON.stringify({ recall, precision, total, linked, correct, wrong, containers, containersLinked, rows }, null, "\t")}\n`);
console.log(`\nLinked correctly: ${correct}/${total} required nodes (${recall.toFixed(1)}%), containers ${containersLinked}/${containers}. Wrong links: ${wrong} (precision ${precision.toFixed(1)}%). Details: ${path.relative(sandbox, path.join(outRoot, "map-accuracy.json"))}`);
// A wrong link is worse than a missing one: the check would then measure the wrong element.
process.exit(recall >= minPercent && wrong === 0 ? 0 : 1);
