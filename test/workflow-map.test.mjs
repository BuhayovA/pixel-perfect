import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { describeChange, mergeNodeMap, parseMapEdits, probeProblem, unknownEditIds } from "../skills/pixel-perfect/cli/src/commands/map.mjs";
import { linkContainers, localShifts, matchNodes, SELECTOR_KINDS, selectorRank } from "../skills/pixel-perfect/cli/src/diff/match.mjs";
import { ConfigError } from "../skills/pixel-perfect/cli/src/util.mjs";

describe("map --set / --unset parsing", () => {
	test("splits at the first '=' so selectors may contain '='", () => {
		const edits = parseMapEdits({ set: ['12:34=input[name="email"]', "5:6 = h1.title"], unset: ["7:8"] });
		assert.deepEqual(edits, {
			set: [
				{ id: "12:34", selector: 'input[name="email"]' },
				{ id: "5:6", selector: "h1.title" },
			],
			unset: ["7:8"],
		});
	});

	test("a single flag value (not an array) works too", () => {
		assert.deepEqual(parseMapEdits({ set: "1:2=#a" }), { set: [{ id: "1:2", selector: "#a" }], unset: [] });
		assert.deepEqual(parseMapEdits({}), { set: [], unset: [] });
	});

	test("rejects values without an id or a selector, a bare flag, duplicates and set+unset of one id", () => {
		assert.throws(() => parseMapEdits({ set: ["1:2"] }), ConfigError);
		assert.throws(() => parseMapEdits({ set: ["=h1"] }), ConfigError);
		assert.throws(() => parseMapEdits({ set: ["1:2="] }), ConfigError);
		assert.throws(() => parseMapEdits({ unset: true }), ConfigError);
		assert.throws(() => parseMapEdits({ set: ["1:2=h1", "1:2=h2"] }), /more than once/);
		assert.throws(() => parseMapEdits({ set: ["1:2=h1"], unset: ["1:2"] }), /both in --set and --unset/);
	});

	test("ids must exist in spec.json; --unset also accepts a leftover map.json entry", () => {
		const specIds = new Set(["1:1", "1:2"]);
		const existing = { "9:9": "p.old" };
		assert.deepEqual(unknownEditIds({ set: [{ id: "1:2" }], unset: ["9:9"] }, specIds, existing), []);
		assert.deepEqual(unknownEditIds({ set: [{ id: "3:3" }], unset: ["4:4"] }, specIds, existing), [
			"--set 3:3: no node with this id in spec.json",
			"--unset 4:4: no node with this id in spec.json or map.json",
		]);
	});
});

describe("map.json merge", () => {
	test("keeps other entries, adds, changes and removes", () => {
		const existing = { "1:1": "main", "1:2": "h1", "1:3": "p:nth-of-type(2)" };
		const { nodes, changes } = mergeNodeMap(existing, {
			set: [
				{ id: "1:3", selector: "p.subtitle" },
				{ id: "1:4", selector: "button[type=submit]" },
				{ id: "1:1", selector: "main" },
			],
			unset: ["1:2", "5:5"],
		});
		assert.deepEqual(nodes, { "1:1": "main", "1:3": "p.subtitle", "1:4": "button[type=submit]" });
		assert.deepEqual(
			changes.map((c) => c.action),
			["changed", "added", "unchanged", "removed", "absent"],
		);
		assert.deepEqual(existing, { "1:1": "main", "1:2": "h1", "1:3": "p:nth-of-type(2)" }, "the input is not mutated");
		assert.deepEqual(changes.map(describeChange), [
			"changed 1:3: p:nth-of-type(2) → p.subtitle",
			"added 1:4 → button[type=submit]",
			"unchanged 1:1 → main",
			"removed 1:2 (was h1)",
			"5:5 was not in map.json, nothing to remove",
		]);
	});

	test("a --set selector qualifies only when it matches exactly one free element", () => {
		assert.equal(probeProblem({ id: "1:2", selector: "h1", count: 1, otherId: null }), null);
		assert.match(probeProblem({ id: "1:2", selector: "p", count: 3 }), /matches 3 elements; it must match exactly one/);
		assert.match(probeProblem({ id: "1:2", selector: ".none", count: 0 }), /matches no element/);
		assert.match(probeProblem({ id: "1:2", selector: "a[", count: -1 }), /not a valid CSS selector/);
		assert.match(probeProblem({ id: "1:2", selector: "h2", count: 1, otherId: "1:5" }), /element of node 1:5/);
	});
});

describe("selector ranking in the matcher", () => {
	test("stable kinds come before structural ones", () => {
		const order = ["id", "testid", "name", "for", "aria-label", "role", "placeholder", "class", "tag", "nth-of-type"];
		for (let i = 1; i < order.length; i++) assert.ok(selectorRank(order[i - 1]) < selectorRank(order[i]), `${order[i - 1]} before ${order[i]}`);
		assert.equal(selectorRank(undefined), SELECTOR_KINDS.length);
	});

	test("of two equivalent elements (a label and the span inside it) the one with the stable selector is kept", () => {
		const box = { x: 10, y: 20, width: 80, height: 18 };
		const candidates = [
			{ kind: "text", text: "Email", box, selector: "form > label:nth-of-type(1) > span", selectorKind: "nth-of-type" },
			{ kind: "text", text: "Email", box: { ...box, width: 81 }, selector: 'label[for="email"]', selectorKind: "for" },
		];
		const nodes = [{ id: "1:2", kind: "text", box, text: { characters: "Email" } }];
		const { pairs } = matchNodes({ nodes, candidates });
		assert.equal(pairs.length, 1);
		assert.equal(pairs[0].candidate, 1);
		assert.equal(pairs[0].status, "confident");
	});

	test("a stable selector never wins over a clearly better geometric match", () => {
		const nodes = [{ id: "1:2", kind: "box", box: { x: 0, y: 0, width: 200, height: 40 } }];
		const candidates = [
			{ kind: "box", box: { x: 0, y: 0, width: 200, height: 40 }, selector: "div:nth-of-type(2)", selectorKind: "nth-of-type" },
			{ kind: "box", box: { x: 0, y: 300, width: 120, height: 40 }, selector: "#footer", selectorKind: "id" },
		];
		assert.equal(matchNodes({ nodes, candidates }).pairs[0].candidate, 0);
	});
});

describe("matching on a page that moved", () => {
	const text = (id, characters, y, x = 80) => ({ id, kind: "text", box: { x, y, width: 200, height: 24 }, text: { characters } });
	const icon = (id, y, x = 80) => ({ id, kind: "asset", box: { x, y, width: 24, height: 24 } });
	const nodes = [text("1:1", "Welcome back", 100), text("1:2", "Recent activity", 400), icon("1:3", 440), icon("1:4", 480)];
	// The hero on the page is 140px taller than in the design: everything from "Recent activity" on sits 140px lower.
	const candidates = [
		{ kind: "text", box: { x: 80, y: 100, width: 300, height: 24 }, text: "Welcome back", selectorKind: "tag" },
		{ kind: "text", box: { x: 80, y: 540, width: 300, height: 24 }, text: "Recent activity", selectorKind: "tag" },
		{ kind: "asset", box: { x: 80, y: 580, width: 24, height: 24 }, selectorKind: "tag" },
		{ kind: "asset", box: { x: 80, y: 620, width: 24, height: 24 }, selectorKind: "tag" },
	];

	test("icons below a taller section are matched through the shift of the texts around them", () => {
		const corrected = matchNodes({ nodes, candidates });
		assert.deepEqual(corrected.pairs.map((p) => [p.nodeId, p.candidate]), [["1:1", 0], ["1:2", 1], ["1:3", 2], ["1:4", 3]]);
		assert.deepEqual(corrected.unmatched, []);
		const plain = matchNodes({ nodes, candidates, options: { shiftCorrection: false } });
		assert.ok(plain.unmatched.some((u) => u.nodeId === "1:3" || u.nodeId === "1:4"), "without the correction an icon 140px away is not found");
	});

	test("a text that occurs twice is no anchor, and a page in place needs no shift", () => {
		const shifts = localShifts(nodes, candidates);
		assert.equal(shifts[0], null, "the first text did not move");
		for (const shift of shifts.slice(1)) assert.ok(Math.abs(shift.y - 140) < 10 && Math.abs(shift.x) < 1, `expected about 140px down, got ${JSON.stringify(shift)}`);
		const repeated = [text("2:1", "Save", 100), text("2:2", "Save", 300)];
		const page = [
			{ kind: "text", box: { x: 80, y: 180, width: 200, height: 24 }, text: "Save" },
			{ kind: "text", box: { x: 80, y: 380, width: 200, height: 24 }, text: "Save" },
		];
		assert.deepEqual(localShifts(repeated, page), [null, null]);
		const inPlace = candidates.map((c, i) => ({ ...c, box: { ...c.box, y: nodes[i].box.y } }));
		assert.deepEqual(localShifts(nodes, inPlace), [null, null, null, null]);
	});
});

describe("containers linked by structure", () => {
	// Design: section (layout) > [title, row (layout) > [a, b]]. Page: div.section > [h2, div.wrap > div.row > [span, span]].
	const nodes = [
		{ id: "0:1", parentId: null, kind: "root", box: { x: 0, y: 0, width: 800, height: 600 } },
		{ id: "1:1", parentId: "0:1", kind: "layout", box: { x: 0, y: 0, width: 800, height: 200 } },
		{ id: "1:2", parentId: "1:1", kind: "text", box: { x: 40, y: 40, width: 200, height: 32 } },
		{ id: "1:3", parentId: "1:1", kind: "layout", box: { x: 40, y: 100, width: 300, height: 40 } },
		{ id: "1:4", parentId: "1:3", kind: "text", box: { x: 40, y: 100, width: 100, height: 40 } },
		{ id: "1:5", parentId: "1:3", kind: "text", box: { x: 160, y: 100, width: 100, height: 40 } },
		{ id: "2:1", parentId: "0:1", kind: "text", box: { x: 40, y: 300, width: 200, height: 32 } },
	];
	const group = (parent, box, flex = false) => ({ kind: "group", box, parent, flex, selector: "x" });
	const leaf = (parent, box) => ({ kind: "text", box, parent, text: "t", selector: "y" });
	const candidates = [
		group(-1, { x: 0, y: 0, width: 800, height: 200 }), // 0 div.section
		leaf(0, { x: 40, y: 40, width: 200, height: 32 }), // 1 h2
		group(0, { x: 40, y: 100, width: 720, height: 40 }), // 2 div.wrap, full width
		group(2, { x: 40, y: 100, width: 300, height: 40 }, true), // 3 div.row, flex
		leaf(3, { x: 40, y: 100, width: 100, height: 40 }), // 4
		leaf(3, { x: 160, y: 100, width: 100, height: 40 }), // 5
		leaf(-1, { x: 40, y: 300, width: 200, height: 32 }), // 6 outside the section
	];
	const links = new Map([["1:2", 1], ["1:4", 4], ["1:5", 5], ["2:1", 6]]);

	test("each container gets the element that holds exactly its linked descendants and fits its size", () => {
		const found = linkContainers({ nodes: nodes.slice(1), links, candidates });
		assert.deepEqual(found.map((f) => [f.nodeId, f.candidate]), [["1:3", 3], ["1:1", 0]]);
	});

	test("an element that also holds something of another node is not the container", () => {
		// Without the section element the only common ancestor of the section's texts is nothing: no link.
		const flat = candidates.map((c, i) => (i === 0 ? { ...c, kind: "box" } : c));
		assert.deepEqual(linkContainers({ nodes: nodes.slice(1), links, candidates: flat }).map((f) => f.nodeId), ["1:3"]);
	});

	test("a container far from the design size, or without linked descendants, stays unlinked", () => {
		const tiny = candidates.map((c, i) => (i === 2 || i === 3 ? { ...c, box: { ...c.box, width: 2000, height: 400 } } : c));
		assert.ok(!linkContainers({ nodes: nodes.slice(1), links, candidates: tiny }).some((f) => f.nodeId === "1:3"));
		assert.deepEqual(linkContainers({ nodes: nodes.slice(1), links: new Map(), candidates }), []);
	});
});
