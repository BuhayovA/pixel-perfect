import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { frameNameForNode, frameNameFromLayer } from "../skills/pixel-perfect/cli/src/commands/spec.mjs";
import { svgFromGeometry } from "../skills/pixel-perfect/cli/src/figma/assets.mjs";
import { getNode, parseFigmaRef, RateLimitError, timing } from "../skills/pixel-perfect/cli/src/figma/rest.mjs";

// Naming of frames, the REST client's retries and the SVG fallback. No request leaves the machine: fetch is replaced.

const KEY = "AbCdEfGhIjKlMnOpQrStUv";
const url = (node) => `https://www.figma.com/design/${KEY}/File?node-id=${node}`;

describe("M12: frame names", () => {
	const frames = { desktop: { figma: url("1-2"), route: "/home" }, shot: { figma: "image:shot.png", route: "/" } };

	test("a known URL keeps its frame name, whatever the layer is called", () => {
		assert.equal(frameNameForNode(frames, KEY, "1:2"), "desktop");
		assert.equal(frameNameForNode(frames, KEY, "9:9"), undefined);
		assert.equal(frameNameForNode(frames, "OtherFileKey0123456789ab", "1:2"), undefined);
	});

	test('a second frame called "Desktop" does not take over the first one', () => {
		assert.deepEqual(frameNameFromLayer(frames, "Desktop", KEY, "30:4"), { name: "desktop-30-4", taken: "desktop" });
		assert.deepEqual(frameNameFromLayer(frames, "Desktop", KEY, "1:2"), { name: "desktop", taken: null });
		assert.deepEqual(frameNameFromLayer(frames, "Pricing", KEY, "30:4"), { name: "pricing", taken: null });
		assert.deepEqual(frameNameFromLayer(frames, "Shot", KEY, "30:4"), { name: "shot-30-4", taken: "shot" });
	});

	test("node ids in links", () => {
		assert.deepEqual(parseFigmaRef(url("I5-12%3B3-4")), { fileKey: KEY, nodeId: "I5:12;3:4" });
		assert.deepEqual(parseFigmaRef(`${KEY}:1-2`), { fileKey: KEY, nodeId: "1:2" });
	});
});

describe("M13: REST client", () => {
	const realFetch = globalThis.fetch;
	const realToken = process.env.FIGMA_TOKEN;
	const realInfo = process.stderr.write;
	/** @type {string[]} */
	let logged;
	beforeEach(() => {
		process.env.FIGMA_TOKEN = "test-token";
		timing.networkRetrySeconds = 0;
		logged = [];
		process.stderr.write = /** @type {any} */ ((text) => (logged.push(String(text)), true));
	});
	afterEach(() => {
		globalThis.fetch = realFetch;
		process.stderr.write = realInfo;
		if (realToken === undefined) delete process.env.FIGMA_TOKEN;
		else process.env.FIGMA_TOKEN = realToken;
		timing.networkRetrySeconds = 2;
	});
	const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
	const NODE = { nodes: { "1:2": { document: { id: "1:2", name: "Frame", type: "FRAME" } } } };
	const timeout = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });

	test("a timeout is tried again and says so", async () => {
		let calls = 0;
		globalThis.fetch = /** @type {any} */ (async () => {
			if (++calls === 1) throw timeout();
			return json(NODE);
		});
		const node = await getNode(KEY, "1:2");
		assert.equal(node.document.name, "Frame");
		assert.equal(calls, 2);
		assert.match(logged.join(""), /timed out, trying again \(2\/3\)/);
	});

	test("three timeouts end with a message that names the cause", async () => {
		globalThis.fetch = /** @type {any} */ (async () => {
			throw timeout();
		});
		await assert.rejects(getNode(KEY, "1:2"), /Figma REST \/files\/AbCdEfGhIjKlMnOpQrStUv\/nodes failed after 3 tries: no complete answer within 180 s/);
	});

	test("a short rate limit waits, logs the wait and continues", async () => {
		let calls = 0;
		globalThis.fetch = /** @type {any} */ (async () => (++calls === 1 ? json({}, 429, { "retry-after": "0.01" }) : json(NODE)));
		assert.equal((await getNode(KEY, "1:2")).document.id, "1:2");
		assert.match(logged.join(""), /rate limited, waiting 0\.01 s \(try 1\/5\)/);
	});

	test("a used-up quota is a RateLimitError at once", async () => {
		globalThis.fetch = /** @type {any} */ (async () => json({}, 429, { "retry-after": "86400", "x-figma-plan-tier": "starter" }));
		await assert.rejects(getNode(KEY, "1:2"), (error) => error instanceof RateLimitError && /"starter" plan/.test(error.message));
	});

	test("repeated server errors are not called rate limiting", async () => {
		globalThis.fetch = /** @type {any} */ (async () => json({}, 500, { "retry-after": "0.01" }));
		await assert.rejects(getNode(KEY, "1:2"), /kept answering 500 .*too large/);
	});
});

describe("M17: SVG from REST geometry", () => {
	const BLACK = { type: "SOLID", color: { r: 0, g: 0, b: 0, a: 1 } };
	// A chevron drawn pointing down (12×6) and rotated by 90°: it takes a 6×12 box at 9,6 of the 24×24 icon.
	const chevron = { id: "2", name: "chevron", type: "VECTOR", absoluteBoundingBox: { x: 109, y: 106, width: 6, height: 12 }, relativeTransform: [[0, -1, 15], [1, 0, 6]], size: { x: 12, y: 6 }, strokeGeometry: [{ path: "M0 0L6 6L12 0" }], strokes: [BLACK] };
	const icon = (children, extra = {}) => ({ id: "1", name: "icon", type: "FRAME", absoluteBoundingBox: { x: 100, y: 100, width: 24, height: 24 }, relativeTransform: [[1, 0, 100], [0, 1, 100]], fills: [], children, ...extra });

	test("a rotated vector keeps its rotation", () => {
		assert.match(svgFromGeometry(icon([chevron])), /<g transform="matrix\(0 1 -1 0 15 6\)"><path d="M0 0L6 6L12 0"/);
	});

	test("children of a group are placed in the group's container space", () => {
		const group = icon([{ ...chevron, relativeTransform: [[0, -1, 55], [1, 0, 56]] }], { type: "GROUP", relativeTransform: [[1, 0, 40], [0, 1, 50]] });
		assert.match(svgFromGeometry(group), /matrix\(0 1 -1 0 15 6\)/);
	});

	test("a single rotated vector fills its own bounding box", () => {
		const svg = svgFromGeometry({ ...chevron, absoluteBoundingBox: { x: 9, y: 6, width: 6, height: 12 } });
		assert.match(svg, /^<svg width="6" height="12"/);
		assert.match(svg, /matrix\(0 1 -1 0 6 0\)/);
	});

	test("without transforms (an older saved response) the bounding box places the node, and a rotation is reported", () => {
		const { relativeTransform, ...plain } = chevron;
		const warnings = [];
		assert.match(svgFromGeometry(icon([{ ...plain, rotation: -1.5707963 }], { relativeTransform: undefined }), warnings), /translate\(9 6\)/);
		assert.match(warnings.join("\n"), /chevron \(2\): rotated/);
	});

	test("a linear gradient is drawn, another paint is reported, group opacity is kept", () => {
		const square = (id, fills) => ({ id, name: `s${id}`, type: "VECTOR", absoluteBoundingBox: { x: 100, y: 100, width: 10, height: 10 }, relativeTransform: [[1, 0, 0], [0, 1, 0]], fillGeometry: [{ path: "M0 0H10V10H0Z" }], fills });
		const stops = [{ position: 0, color: { r: 1, g: 0, b: 0, a: 1 } }, { position: 1, color: { r: 0, g: 0, b: 1, a: 1 } }];
		const linear = square("3", [{ type: "GRADIENT_LINEAR", gradientHandlePositions: [{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }, { x: 0, y: 1 }], gradientStops: stops }]);
		const radial = square("4", [{ type: "GRADIENT_RADIAL", gradientStops: stops }]);
		const faded = { id: "5", name: "faded", type: "GROUP", opacity: 0.5, absoluteBoundingBox: { x: 100, y: 100, width: 10, height: 10 }, children: [square("6", [BLACK])] };
		const warnings = [];
		const svg = svgFromGeometry(icon([linear, radial, faded]), warnings);
		assert.match(svg, /<linearGradient id="g0" x1="0" y1="0\.5" x2="1" y2="0\.5">/);
		assert.match(svg, /fill="url\(#g0\)"/);
		assert.match(svg, /<g opacity="0\.5"><g transform=/);
		assert.deepEqual(warnings, ["s4 (4): fill paint GRADIENT_RADIAL is not drawn"]);
	});

	test("no geometry at all is reported, not written as a blank icon", () => {
		const warnings = [];
		svgFromGeometry(icon([]), warnings);
		assert.match(warnings.join("\n"), /nothing to draw/);
	});
});
