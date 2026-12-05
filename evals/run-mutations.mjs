#!/usr/bin/env node
// Calibration: every seeded defect must make "pixel-perfect check" fail AND name the expected node/property.
// Usage (from sandbox/, dev server running): node ../evals/run-mutations.mjs [--only L01,L02] [--partial] [--mapped]
// --partial keeps data-figma-id only on required nodes (like an agent that maps the minimum).
// --mapped  serves the page without any data-figma-id and links the nodes with "map --write" first, like a fix or
//           audit of an existing page: the defect has to be found through the automatic mapping.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sandbox = process.cwd();
const inSkill = fileURLToPath(new URL("../skills/pixel-perfect/cli/bin/pp.mjs", import.meta.url));
const pp = fs.existsSync(inSkill) ? inSkill : fileURLToPath(new URL("../cli/bin/pp.mjs", import.meta.url));
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
// Seeded defects of frames that are not part of the public sandbox live in a second, optional file.
const mutations = ["mutations.json", "mutations.private.json"].flatMap((name) => (fs.existsSync(path.join(sandbox, name)) ? readJson(path.join(sandbox, name)) : []));
const onlyArg = process.argv.indexOf("--only");
const only = onlyArg > 0 ? new Set(process.argv[onlyArg + 1].split(",")) : null;
const partial = process.argv.includes("--partial");
const mapped = process.argv.includes("--mapped");
const config = readJson(path.join(sandbox, "pp.config.json"));
const outRoot = path.join(sandbox, config.outDir ?? ".pixel-perfect");
const localFramesFile = path.join(outRoot, "frames.json");
const readLocalFrames = () => (fs.existsSync(localFramesFile) ? readJson(localFramesFile) : {});
const allFrames = { ...(config.frames ?? {}), ...readLocalFrames() };
const rows = [];

const run = (args) => {
	try {
		execFileSync("node", [pp, ...args], { stdio: "pipe", cwd: sandbox });
		return 0;
	} catch (error) {
		return error.status;
	}
};

/** A frame of its own for --mapped, so the working frames keep their map.json. */
const evalFrame = (frame) => {
	const name = `mapeval-${frame}`;
	const dir = path.join(outRoot, name);
	fs.mkdirSync(dir, { recursive: true });
	for (const file of ["spec.json", "reference.png"]) if (fs.existsSync(path.join(outRoot, frame, file))) fs.copyFileSync(path.join(outRoot, frame, file), path.join(dir, file));
	fs.writeFileSync(localFramesFile, `${JSON.stringify({ ...readLocalFrames(), [name]: { figma: allFrames[frame].figma, route: `/mut/${frame}?noids=1` } }, null, "\t")}\n`);
	return name;
};

const evalFrames = new Set();
// With --mapped the reference page itself is checked first: linked automatically, it must have no finding at all.
// A finding there would be a false one, caused by the mapping.
const references = [];
if (mapped && !only) {
	for (const frame of Object.keys(allFrames).filter((name) => !name.startsWith("mapeval-") && !name.endsWith("-wf"))) {
		if (!allFrames[frame] || !fs.existsSync(path.join(outRoot, frame, "spec.json"))) continue;
		const name = evalFrame(frame);
		evalFrames.add(name);
		const url = `${config.baseUrl}/mut/${frame}?noids=1`;
		for (const file of ["history.json", "last-check.json", "map.json"]) fs.rmSync(path.join(outRoot, name, file), { force: true });
		run(["map", name, "--url", url, "--write"]);
		run(["check", name, "--url", url, "--json"]);
		const report = readJson(path.join(outRoot, name, "report.json"));
		const fails = report.violations.filter((v) => v.severity === "fail");
		references.push({ frame, clean: fails.length === 0, coverage: report.summary.coverage?.percent ?? null, fails: fails.slice(0, 5).map((v) => `${v.nodeId} ${v.check} ${v.property}: expected ${v.expected}, actual ${v.actual}`) });
		process.stderr.write(`REF ${frame} ${fails.length === 0 ? "CLEAN" : `FALSE FINDINGS (${fails.length})`} (coverage ${references.at(-1).coverage}%)\n`);
	}
}
for (const m of mutations) {
	if (only && !only.has(m.id)) continue;
	if (!allFrames[m.frame] || !fs.existsSync(path.join(outRoot, m.frame, "spec.json"))) {
		process.stderr.write(`${m.id} skipped: frame "${m.frame}" has no spec in this sandbox\n`);
		continue;
	}
	// A defect that only removes an id is no defect on a page that has no ids at all.
	if (mapped && m.removeId && !m.css) {
		process.stderr.write(`${m.id} not applicable with --mapped (it only removes a data-figma-id)\n`);
		continue;
	}
	const name = mapped ? evalFrame(m.frame) : m.frame;
	if (mapped) evalFrames.add(name);
	const url = `${config.baseUrl}/mut/${m.frame}?m=${m.id}${partial ? "&partial=1" : ""}${mapped ? "&noids=1" : ""}`;
	// Every seeded defect is its own first round: the round history of the previous one must not stop this check.
	for (const file of ["history.json", "last-check.json", ...(mapped ? ["map.json"] : [])]) fs.rmSync(path.join(outRoot, name, file), { force: true });
	if (mapped) run(["map", name, "--url", url, "--write"]);
	const exit = run(["check", name, "--url", url, "--json"]);
	const report = readJson(path.join(outRoot, name, "report.json"));
	const fails = report.violations.filter((v) => v.severity === "fail");
	const hit = m.expect.find(([id, prop]) => fails.some((v) => v.nodeId === id && v.property.startsWith(prop)));
	// With automatic mapping a defect may also surface as "this node could not be linked": named, so still caught.
	const unlinked = mapped && m.expect.find(([id]) => fails.some((v) => v.nodeId === id && v.check === "coverage"));
	const caught = (exit === 1 || exit === 3) && Boolean(hit || unlinked);
	rows.push({
		id: m.id,
		defect: m.defect,
		exit,
		caught,
		matched: hit ? `${hit[0]} ${hit[1]}` : unlinked ? `${unlinked[0]} (not linked)` : "-",
		rootCauses: report.summary.rootCauses,
		coverage: report.summary.coverage?.percent ?? null,
		pixelFail: Boolean(report.summary.pixelFail),
		pixelPct: report.pixel?.mismatchPercent ?? null,
		top: fails[0] ? `${fails[0].nodeId} ${fails[0].property}` : "-",
	});
	process.stderr.write(`${m.id} ${caught ? "CAUGHT" : "MISSED"} (exit ${exit}, ${report.summary.rootCauses} root causes, coverage ${rows.at(-1).coverage}%, top: ${rows.at(-1).top})\n`);
}

if (mapped) {
	const frames = readLocalFrames();
	for (const name of evalFrames) {
		delete frames[name];
		fs.rmSync(path.join(outRoot, name), { recursive: true, force: true });
	}
	fs.writeFileSync(localFramesFile, `${JSON.stringify(frames, null, "\t")}\n`);
}

const caught = rows.filter((r) => r.caught).length;
const out = path.join(outRoot, mapped ? "mutation-results-mapped.json" : partial ? "mutation-results-partial.json" : "mutation-results.json");
const cleanReferences = references.filter((r) => r.clean).length;
fs.writeFileSync(out, JSON.stringify({ caught, total: rows.length, references, rows }, null, "\t"));
console.log(
	`\nCaught ${caught}/${rows.length}${rows.length ? ` (${((caught / rows.length) * 100).toFixed(1)}%)` : ""}.` +
		`${references.length ? ` Reference pages without a false finding: ${cleanReferences}/${references.length}.` : ""} Results: ${path.relative(sandbox, out)}`,
);
process.exit(rows.length > 0 && caught === rows.length && cleanReferences === references.length ? 0 : 1);
