import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { judgeFrame, limitReminders, MAX_REMINDERS } from "../skills/pixel-perfect/cli/src/commands/hook.mjs";
import { continuesSession } from "../skills/pixel-perfect/cli/src/commands/spec.mjs";
import { findConfigFileBelow, frameArgument, loadConfig } from "../skills/pixel-perfect/cli/src/config.mjs";
import { describeSurroundings } from "../skills/pixel-perfect/cli/src/diff/compare.mjs";
import { DEFAULT_ROUND_BUDGET, extendBudget, findingAges, loadHistory, progressOf, recordRound, saveHistory, signatureOf, stopVerdict } from "../skills/pixel-perfect/cli/src/history.mjs";
import { cssPropertiesOf, provenanceNote, provenanceTargets } from "../skills/pixel-perfect/cli/src/measure/provenance.mjs";
import { formatStatusLine, stopLines } from "../skills/pixel-perfect/cli/src/report/render.mjs";
import { ConfigError, isSamePagePath, parseArgs } from "../skills/pixel-perfect/cli/src/util.mjs";

const fail = (nodeId, property, actual, check = "layout") => ({ nodeId, check, property, actual, severity: "fail", consequenceOf: null });
const report = (violations, extra = {}) => ({ violations, summary: {}, pixel: null, ...extra });
const empty = () => ({ version: 1, startedAt: null, budget: DEFAULT_ROUND_BUDGET, rounds: [] });
/** Runs rounds of new code, each with the given findings. */
const play = (rounds, history = empty()) =>
	rounds.reduce((h, findings, i) => recordRound(h, { round: (h.rounds.at(-1)?.round ?? 0) + 1, sameCode: false, fingerprint: `f${i}-${h.rounds.length}`, status: "FAIL", rootCauses: Object.keys(findings).length, findings }), history);

describe("round history", () => {
	it("a finding with the same value for three rounds of edits stops the loop (the 28-round incident)", () => {
		const stuck = { "1:2|geometry|position": "x 16px, y 0px" };
		assert.equal(stopVerdict(play([stuck])), null);
		assert.equal(stopVerdict(play([stuck, stuck])), null);
		assert.deepEqual(stopVerdict(play([stuck, stuck, stuck])), { reason: "no-progress", rounds: 3 });
	});

	it("progress resets the count: another finding or another value is not 'no progress'", () => {
		const a = { "1:2|layout|padding-top": "98px" };
		const b = { "1:2|layout|padding-top": "97px" };
		assert.equal(stopVerdict(play([a, a, b])), null);
		assert.equal(stopVerdict(play([a, { ...a, "9:9|radius|border-radius": "4px" }, a])), null);
	});

	it("the same report for the third time with others in between is a circle", () => {
		const a = { "1:2|layout|gap": "8px" };
		const b = { "1:3|layout|gap": "12px" };
		assert.equal(stopVerdict(play([a, b, a])), null, "one way back is an undone edit, not a circle yet");
		assert.equal(stopVerdict(play([a, b, a, b])), null);
		assert.deepEqual(stopVerdict(play([a, b, a, b, a])), { reason: "cycle", rounds: 3, since: 1 });
	});

	it("the last round of the budget that still fails is a stop; a pass never is", () => {
		const rounds = Array.from({ length: DEFAULT_ROUND_BUDGET }, (_, i) => ({ [`1:${i}|layout|gap`]: "1px" }));
		assert.equal(stopVerdict(play(rounds.slice(0, -1))), null);
		assert.deepEqual(stopVerdict(play(rounds)), { reason: "limit", rounds: DEFAULT_ROUND_BUDGET });
		const passed = recordRound(play(rounds.slice(0, -1)), { round: 8, sameCode: false, fingerprint: "x", status: "PASS", rootCauses: 0, findings: {} });
		assert.equal(stopVerdict(passed), null);
	});

	it("checking the same code again keeps the round and stops after three identical results", () => {
		const a = { "1:2|layout|gap": "8px" };
		let h = play([a]);
		for (let i = 0; i < 2; i++) h = recordRound(h, { round: 1, sameCode: true, fingerprint: "f0-0", status: "FAIL", rootCauses: 1, findings: a });
		assert.equal(h.rounds.length, 1);
		assert.equal(stopVerdict(h)?.reason, "same-code");
		// A map.json change gives another report for the same code: the repeat count starts again.
		const mapped = recordRound(h, { round: 1, sameCode: true, fingerprint: "f0-0", status: "FAIL", rootCauses: 1, findings: { "1:9|layout|gap": "2px" } });
		assert.equal(stopVerdict(mapped), null);
	});

	it("more rounds: one grant extends the budget once and forgets the rounds before it", () => {
		const stuck = { "1:2|geometry|position": "x 16px" };
		const stopped = play([stuck, stuck, stuck]);
		const extended = extendBudget(stopped);
		assert.equal(extended.budget, DEFAULT_ROUND_BUDGET + 4);
		const next = play([stuck], extended);
		assert.equal(stopVerdict(next), null, "the first round after the grant is not 'no progress'");
		assert.equal(stopVerdict(play([stuck, stuck], next))?.reason, "no-progress");
	});

	it("ages and progress compare with the round before", () => {
		const h = play([{ a: "1", b: "2" }, { a: "1", c: "3" }, { a: "1", c: "4" }]);
		assert.deepEqual(findingAges(h), { a: 3, c: 1 });
		assert.deepEqual(progressOf(h), { fixed: [], added: [], unchanged: ["a"], changed: ["c"] });
		assert.deepEqual(progressOf(play([{ a: "1", b: "2" }, { a: "1", c: "3" }])), { fixed: ["b"], added: ["c"], unchanged: ["a"], changed: [] });
	});

	it("signature: sub-pixel noise is no change, unmapped nodes and the pixel gate are one entry each", () => {
		const one = signatureOf(report([fail("1:2", "size", "100.24px × 20px", "geometry"), fail("1:5", "data-figma-id", "missing", "coverage"), fail("1:6", "data-figma-id", "missing", "coverage")]));
		const two = signatureOf(report([fail("1:2", "size", "100.2px × 20.1px", "geometry"), fail("1:5", "data-figma-id", "missing", "coverage"), fail("1:6", "data-figma-id", "missing", "coverage")]));
		assert.deepEqual(one, two);
		assert.equal(one["coverage|unmapped"], "2 nodes");
		const pixel = signatureOf(report([fail("0:1", "pixels", "1.09% different", "pixel")], { summary: { pixelFail: true }, pixel: { mismatchPercent: 1.09 } }));
		assert.deepEqual(pixel, { "pixel|gate": "1%" });
		// Next to a numeric finding the pixel gate is not part of the signature: its share jitters between renders.
		const both = signatureOf(report([fail("1:2", "gap", "8px"), fail("0:1", "pixels", "1.09% different", "pixel")], { summary: { pixelFail: true }, pixel: { mismatchPercent: 1.09 } }));
		assert.deepEqual(both, { "1:2|layout|gap": "8px" });
	});

	it("history is kept per session start and survives a round trip", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-history-"));
		const h = { ...play([{ a: "1" }]), startedAt: "2026-01-01T00:00:00.000Z" };
		saveHistory(dir, h);
		assert.equal(loadHistory(dir, "2026-01-01T00:00:00.000Z").rounds.length, 1);
		assert.equal(loadHistory(dir, "2026-02-02T00:00:00.000Z").rounds.length, 0, "a new spec session starts empty");
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("the status line starts with STOP and the stop text tells the agent to hand off", () => {
		const stop = { reason: "no-progress", rounds: 3 };
		const line = formatStatusLine({ status: "FAIL", round: 3, maxRounds: 8, rootCauses: 1, previousRootCauses: 1, seconds: 2, stop });
		assert.match(line, /^STOP \(no progress\) · round 3\/8/);
		const text = stopLines({ stop, status: "FAIL", frame: "pricing" }).join("\n");
		assert.match(text, /Stop editing code for "pricing"/);
		assert.match(text, /--more-rounds/);
		assert.deepEqual(stopLines({ stop, status: "PASS", frame: "pricing" }), []);
	});
});

describe("spec keeps a running session", () => {
	const previous = { startedAt: "2026-06-01T10:00:00.000Z", mode: "fix", nodesHash: "abc" };
	const at = (iso) => Date.parse(iso);
	it("the same design and mode within the idle window continues (rounds are not reset)", () => {
		assert.equal(continuesSession(previous, { nodesHash: "abc", mode: null, now: at("2026-06-01T11:00:00.000Z") }), true);
		assert.equal(continuesSession(previous, { nodesHash: "abc", mode: "fix", lastCheckAt: "2026-06-01T15:30:00.000Z", now: at("2026-06-01T16:00:00.000Z") }), true);
	});
	it("a changed design, another mode, a finished frame or a long pause starts a new session", () => {
		assert.equal(continuesSession(previous, { nodesHash: "other", mode: null, now: at("2026-06-01T11:00:00.000Z") }), false);
		assert.equal(continuesSession(previous, { nodesHash: "abc", mode: "audit", now: at("2026-06-01T11:00:00.000Z") }), false);
		assert.equal(continuesSession({ ...previous, finishedAt: "2026-06-01T10:30:00.000Z" }, { nodesHash: "abc", mode: null, now: at("2026-06-01T11:00:00.000Z") }), false);
		assert.equal(continuesSession(previous, { nodesHash: "abc", mode: null, now: at("2026-06-02T11:00:00.000Z") }), false);
		assert.equal(continuesSession(undefined, { nodesHash: "abc", mode: null }), false);
	});
});

describe("stop hook", () => {
	const base = { name: "pricing", frameRel: ".pixel-perfect/pricing", projectDir: "", command: "pixel-perfect", sourceChanged: () => false };
	const entry = { startedAt: "2026-06-01T10:00:00.000Z", mode: "implement", nodesHash: "abc" };
	const last = (extra) => ({ at: "2026-06-01T10:05:00.000Z", status: "FAIL", round: 2, budget: 8, rootCauses: 3, nodesHash: "abc", ...extra });

	it("a failing check is not done; a stopped one is, and says hand off", () => {
		assert.equal(judgeFrame({ ...base, entry, last: last() }).done, false);
		const stopped = judgeFrame({ ...base, entry, last: last({ stop: { reason: "no-progress", rounds: 3 } }) });
		assert.equal(stopped.done, true);
		assert.match(stopped.line, /hand off/);
		assert.equal(judgeFrame({ ...base, entry, last: last({ round: 8 }) }).done, true, "budget used");
	});

	it("an environment failure newer than the last check releases the agent instead of looping", () => {
		const blocked = { ...entry, envBlocked: { at: "2026-06-01T10:06:00.000Z", message: "Could not open http://localhost:3000/pricing. Is the dev server running?" } };
		const verdict = judgeFrame({ ...base, entry: blocked, last: last() });
		assert.equal(verdict.done, true);
		assert.match(verdict.line, /could not be checked: Could not open/);
		// A later successful measurement goes back to the normal rules.
		assert.equal(judgeFrame({ ...base, entry: blocked, last: last({ at: "2026-06-01T10:07:00.000Z" }) }).done, false);
	});

	it("a pass needs finish; a pass with changed source needs another check", () => {
		const pass = last({ status: "PASS" });
		assert.match(judgeFrame({ ...base, entry, last: pass }).line, /finish pricing/);
		assert.match(judgeFrame({ ...base, entry, last: pass, sourceChanged: () => true }).line, /source files changed/);
		const finished = { ...entry, finishedAt: "2026-06-01T10:06:00.000Z" };
		assert.equal(judgeFrame({ ...base, entry: finished, last: pass }).done, true);
	});

	it("audit, loosened and sign-in states are done", () => {
		assert.equal(judgeFrame({ ...base, entry: { ...entry, mode: "audit" }, last: last() }).done, true);
		assert.equal(judgeFrame({ ...base, entry, last: last({ status: "PASS_LOOSENED" }) }).done, true);
		const auth = { ...entry, blocked: { reason: "auth", at: "2026-06-01T10:06:00.000Z" } };
		assert.match(judgeFrame({ ...base, entry: auth, last: last() }).line, /signed-in session/);
	});

	it("the same reminder is given at most MAX_REMINDERS times in a row", () => {
		const verdict = judgeFrame({ ...base, entry, last: last() });
		let reminder;
		for (let i = 1; i <= MAX_REMINDERS; i++) {
			const result = limitReminders(verdict, reminder, "pricing");
			assert.equal(result.verdict.done, false, `reminder ${i}`);
			reminder = result.reminder;
		}
		assert.match(limitReminders(verdict, { state: verdict.state, count: MAX_REMINDERS - 1 }, "pricing").verdict.line, /Last reminder/);
		const released = limitReminders(verdict, reminder, "pricing");
		assert.equal(released.verdict.done, true);
		assert.match(released.verdict.line, /NOT finished/);
		// A new check is a new state: the count starts again.
		const next = judgeFrame({ ...base, entry, last: last({ at: "2026-06-01T10:09:00.000Z" }) });
		assert.equal(limitReminders(next, reminder, "pricing").reminder.count, 1);
	});
});

describe("arguments and config", () => {
	it("a boolean flag does not swallow the frame name", () => {
		assert.deepEqual(parseArgs(["--no-pixel", "pricing-375"]), { positionals: ["pricing-375"], flags: { "no-pixel": true } });
		assert.deepEqual(parseArgs(["pricing", "--url", "http://x", "--json"]), { positionals: ["pricing"], flags: { url: "http://x", json: true } });
		assert.deepEqual(parseArgs(["--audit", "https://figma.com/x"]).positionals, ["https://figma.com/x"]);
		assert.deepEqual(parseArgs(["--name=a b"]).flags, { name: "a b" });
	});

	it("a frame name is required once the project has several frames", () => {
		assert.equal(frameArgument({ frames: { a: {} } }, undefined, "check <frame>"), "a");
		assert.equal(frameArgument({ frames: { a: {}, b: {} } }, "b", "check <frame>"), "b");
		assert.throws(() => frameArgument({ frames: { a: {}, b: {} } }, undefined, "check <frame>"), /name the one you mean: a, b/);
		assert.throws(() => frameArgument({ frames: {} }, undefined, "check <frame>"), ConfigError);
	});

	it("a locale prefix is the same page, any other prefix is a redirect", () => {
		assert.equal(isSamePagePath("/order", "/en/order"), true);
		assert.equal(isSamePagePath("/order", "/en-US/order/"), true);
		assert.equal(isSamePagePath("/", "/de"), true);
		assert.equal(isSamePagePath("/settings", "/onboarding/settings"), false);
		assert.equal(isSamePagePath("/", "/login"), false);
		assert.equal(isSamePagePath("/order", "/login"), false);
	});

	it("a tolerance that is not a number is an error, not a switched-off check", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-config-"));
		const write = (config) => fs.writeFileSync(path.join(dir, "pp.config.json"), JSON.stringify(config));
		write({ baseUrl: "http://localhost:3000", tolerances: { size: "off" } });
		assert.throws(() => loadConfig(dir), /"tolerances.size" .* must be a number/);
		write({ baseUrl: "http://localhost:3000", pixel: { maxMismatchPercent: "x" } });
		assert.throws(() => loadConfig(dir), /"pixel.maxMismatchPercent"/);
		write({ baseUrl: "http://localhost:3000", tolerances: { sise: 2 } });
		assert.throws(() => loadConfig(dir), /Unknown "tolerances.sise"/);
		write({ baseUrl: "localhost:3000/x y" });
		assert.throws(() => loadConfig(dir), /"baseUrl" must be a full URL/);
		fs.writeFileSync(path.join(dir, "pp.config.json"), "{ broken");
		assert.throws(() => loadConfig(dir), /not valid JSON/);
		write({ baseUrl: "http://localhost:3000", tolerances: { size: 2 }, pixel: { maskImages: true } });
		assert.equal(loadConfig(dir).config.tolerances.size, 2);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("the config is found in a subfolder when the caller starts in the workspace root", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-below-"));
		fs.mkdirSync(path.join(root, "app"));
		fs.mkdirSync(path.join(root, "node_modules", "x"), { recursive: true });
		fs.writeFileSync(path.join(root, "node_modules", "x", "pp.config.json"), "{}");
		assert.equal(findConfigFileBelow(root), null);
		fs.writeFileSync(path.join(root, "app", "pp.config.json"), "{}");
		assert.equal(findConfigFileBelow(root), path.join(root, "app", "pp.config.json"));
		fs.mkdirSync(path.join(root, "web"));
		fs.writeFileSync(path.join(root, "web", "pp.config.json"), "{}");
		assert.equal(findConfigFileBelow(root), null, "two candidates: the caller has to say which");
		fs.rmSync(root, { recursive: true, force: true });
	});
});

describe("what explains a finding", () => {
	it("a wrapper whose padding equals the unexplained offset is named as the likely cause", () => {
		const el = { margin: { top: 0, right: 0, bottom: 0, left: 0 }, wrappers: [{ element: "div.px-4", facts: [{ property: "padding-left", px: 16 }, { property: "padding-right", px: 16 }], notes: [] }] };
		const text = describeSurroundings(el, { x: 16, y: 0 }, 1);
		assert.match(text, /Not in the design, between this element and its mapped parent: div\.px-4 \(padding-left 16px, padding-right 16px\)/);
		assert.match(text, /Likely cause: padding-left 16px on div\.px-4/);
		assert.match(describeSurroundings(el, { w: -32 }, 1), /padding-left on div\.px-4 \+ padding-right on div\.px-4 = 32px/);
	});

	it("an own margin is named; nothing to say gives an empty string", () => {
		assert.match(describeSurroundings({ margin: { top: 8, right: 0, bottom: 0, left: 0 }, wrappers: [] }, { y: 8 }, 1), /This element has margin-top 8px\. Likely cause: margin-top 8px on this element/);
		assert.equal(describeSurroundings({ margin: { top: 0, right: 0, bottom: 0, left: 0 }, wrappers: [] }, { x: 5 }, 1), "");
		assert.equal(describeSurroundings(undefined, { x: 5 }, 1), "");
	});

	it("findings map to the CSS properties that decide them", () => {
		assert.deepEqual(cssPropertiesOf({ check: "layout", property: "gap" }, { layout: { mode: "HORIZONTAL" } }), ["column-gap"]);
		assert.deepEqual(cssPropertiesOf({ check: "layout", property: "gap" }, { layout: { mode: "VERTICAL" } }), ["row-gap"]);
		assert.deepEqual(cssPropertiesOf({ check: "typography", property: "text-decoration" }, {}), ["text-decoration-line"]);
		assert.deepEqual(cssPropertiesOf({ check: "radius", property: "border-radius" }, {}), ["border-top-left-radius"]);
		assert.equal(cssPropertiesOf({ check: "content", property: "text" }, {}), null);
		const targets = provenanceTargets(
			[
				{ nodeId: "1:2", check: "layout", property: "padding-top", severity: "fail", consequenceOf: null },
				{ nodeId: "1:2", check: "typography", property: "color", severity: "fail", consequenceOf: null },
				{ nodeId: "1:3", check: "geometry", property: "position", severity: "fail", consequenceOf: "1:2" },
				{ nodeId: "1:4", check: "coverage", property: "data-figma-id", severity: "fail", consequenceOf: null },
			],
			new Map(),
		);
		assert.deepEqual(targets, [{ id: "1:2", properties: ["padding-top", "color"] }]);
	});

	it("the note names the rule, the style attribute or the parent an inherited value comes from", () => {
		const v = { check: "layout", property: "padding-left" };
		assert.equal(provenanceNote(v, {}, { "padding-left": { value: "1rem", selector: ".px-4", sheet: "layout.css" } }), " Now set by: padding-left: 1rem ← .px-4 (layout.css).");
		assert.equal(provenanceNote(v, {}, { "padding-left": { value: "16px", selector: "style attribute", sheet: "" } }), " Now set by: padding-left: 16px ← the element's style attribute.");
		const color = provenanceNote({ check: "typography", property: "color" }, {}, { color: { value: "#111", selector: ".text-ink", sheet: "<style>", from: "div.card" } });
		assert.match(color, /inherited from div\.card/);
		assert.equal(provenanceNote(v, {}, undefined), "");
		assert.equal(provenanceNote(v, {}, { color: { value: "#111", selector: ".x", sheet: "" } }), "");
	});
});
