import { cssHints, edgeShadowSide, rgbaToCss } from "../figma/css-hints.mjs";
import { round } from "../util.mjs";
import { composite, deltaE2000, parseDropShadows, parseLinearGradient, toHex } from "./color.mjs";
import { describeContent } from "./i18n.mjs";

/** @typedef {import("../figma/normalize.mjs").SpecNode} SpecNode */
/** @typedef {import("../config.mjs").Config["tolerances"]} Tolerances */
/**
 * @typedef {{
 *   nodeId: string, name: string, path: string, kind: string,
 *   check: "coverage" | "render" | "geometry" | "typography" | "paint" | "stroke" | "radius" | "shadow" | "layout" | "content" | "mapping" | "drift" | "design" | "pixel",
 *   property: string, expected: string, actual: string, delta: number | null,
 *   severity: "fail" | "warn" | "info", hint: string, consequenceOf: string | null,
 *   accepted?: boolean,
 *   token?: { kind: "exact" | "near" | "none", property: string, figma: string, classes: string[], drift?: boolean },
 * }} Violation
 * "drift": the page uses the project token next to the Figma value; "design": one Figma text style has two colors.
 */

const fmt = (v) => `${round(v, 2)}px`;

/** next/font and other loaders rename families ("__Golos_Text_5b1c2e"); reduce both sides to a comparable form. */
export const normalizeFamily = (family) =>
	(family ?? "")
		.replace(/^["']|["']$/g, "")
		.replace(/^_+/, "")
		.replace(/_[0-9a-f]{5,}$/i, "")
		.replace(/[_-]?fallback$/i, "")
		.replace(/[_-]+/g, " ")
		.replace(/\bvariable\b/i, "")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();

const CASE_CSS = { ORIGINAL: "none", UPPER: "uppercase", LOWER: "lowercase", TITLE: "capitalize" };
const ALIGN_CSS = { LEFT: ["left", "start"], CENTER: ["center"], RIGHT: ["right", "end"], JUSTIFIED: ["justify"] };

const applyCase = (text, mode) => {
	if (mode === "uppercase" || mode === "UPPER") return text.toUpperCase();
	if (mode === "lowercase" || mode === "LOWER") return text.toLowerCase();
	return text;
};
const cleanText = (text) => text.replace(/\s+/g, " ").trim();
/** Line breaks become <br> (no text) in the DOM, so equality ignores whitespace entirely. */
const textKey = (text) => text.replace(/\s+/g, "");

const colorFails = (expected, actual, tol) => {
	const dE = deltaE2000(expected, actual);
	const dA = Math.abs(expected.a - actual.a);
	return { fails: dE > tol.colorDeltaE || dA > tol.alpha, dE, dA };
};

const effectiveRadius = (r, box) => Math.min(r, box.width / 2, box.height / 2);
const isRing = (s) => s.x === 0 && s.y === 0 && s.blur === 0 && s.spread > 0;

/**
 * @param {{ nodes: SpecNode[] }} spec
 * @param {{ elements: Record<string, any>, duplicates: string[] }} measured
 * @param {Tolerances} tol
 */
/**
 * How to link a node that has no element. Implement builds new code, so the id goes into it; fix and audit work on
 * existing code (shared layout included), so the link goes into map.json and the code stays as it is.
 * @param {string} mode session mode: implement, fix or audit
 */
export const unmappedHint = (mode, frame) => {
	const text =
		mode === "fix" || mode === "audit"
			? `Link the nodes through map.json, not data-figma-id (${mode} mode keeps the code as it is): run "map <frame> --write", or link one node with "map <frame> --set <node id>=<css selector>" (map-proposal.md lists candidates). Nodes outside what you were asked to check (shared header, sidebar): ask the user for a Figma link to the part they mean and set "root".`
			: `Add data-figma-id="<node id>" to the element that renders each node; build what is missing. For an existing page use "map <frame> --write" instead.`;
	return frame ? text.replaceAll("<frame>", frame) : text;
};

const isMapMode = (mode) => mode === "fix" || mode === "audit";

/**
 * Note for a container whose box is inferred from its children (no element linked to it).
 * @param {{ mode?: string, frame?: string }} options
 * @param {string} nodeId
 * @param {"position" | "size"} what
 */
export const inferredContainerNote = (options, nodeId, what) => {
	const frame = options.frame ?? "<frame>";
	const consequence = what === "position" ? "so the offset is somewhere between it and its children" : "so the size difference is somewhere between it and its children";
	if (isMapMode(options.mode)) {
		return `This container is not linked to an element; its box is inferred from its children, ${consequence}. For a precise finding link it without editing the code: "map ${frame} --set ${nodeId}=<css selector>" (or "map ${frame} --write"). `;
	}
	return what === "position"
		? `This container has no data-figma-id; its box is inferred from its children, ${consequence}. Add data-figma-id to it for a precise finding. `
		: "Inferred from children (no data-figma-id on this container). ";
};

const AXIS_SIDES = { x: ["left"], y: ["top"], w: ["left", "right"], h: ["top", "bottom"] };

/**
 * What on the page can explain an offset or size that the design does not: the element's own margins and the
 * unmapped elements between it and its mapped parent (collected by measure/collect.mjs). A value that equals the
 * unexplained difference is named as the likely cause, so the agent reads it instead of guessing.
 * @param {{ margin?: Record<string, number>, wrappers?: { element: string, facts: { property: string, px: number }[], notes: string[] }[] } | undefined} el
 * @param {{ x?: number, y?: number, w?: number, h?: number }} residual unexplained difference per axis, px
 * @param {number} tolerance
 * @returns {string} sentences ending with a space, or ""
 */
export const describeSurroundings = (el, residual = {}, tolerance = 1) => {
	if (!el) return "";
	/** @type {{ owner: string, property: string, px: number }[]} */
	const facts = [];
	for (const [side, value] of Object.entries(el.margin ?? {})) {
		if (Math.abs(value) >= 0.5) facts.push({ owner: "this element", property: `margin-${side}`, px: value });
	}
	const wrappers = el.wrappers ?? [];
	for (const w of wrappers) for (const f of w.facts) facts.push({ owner: w.element, property: f.property, px: f.px });
	if (!facts.length && !wrappers.some((w) => w.notes.length)) return "";
	const parts = [];
	const own = facts.filter((f) => f.owner === "this element");
	if (own.length) parts.push(`This element has ${own.map((f) => `${f.property} ${fmt(f.px)}`).join(", ")}.`);
	if (wrappers.length) {
		const listed = wrappers.map((w) => `${w.element} (${[...w.facts.map((f) => `${f.property} ${fmt(f.px)}`), ...w.notes].join(", ")})`);
		parts.push(`Not in the design, between this element and its mapped parent: ${listed.join("; ")}.`);
	}
	const likely = [];
	for (const [axis, sides] of Object.entries(AXIS_SIDES)) {
		const delta = residual[axis];
		if (typeof delta !== "number" || Math.abs(delta) <= tolerance) continue;
		const onAxis = facts.filter((f) => sides.some((side) => f.property.endsWith(`-${side}`)));
		const single = onAxis.find((f) => Math.abs(Math.abs(f.px) - Math.abs(delta)) <= tolerance);
		const total = onAxis.reduce((sum, f) => sum + f.px, 0);
		if (single) likely.push(`${single.property} ${fmt(single.px)} on ${single.owner}`);
		else if (onAxis.length > 1 && Math.abs(Math.abs(total) - Math.abs(delta)) <= tolerance) likely.push(`${onAxis.map((f) => `${f.property} on ${f.owner}`).join(" + ")} = ${fmt(total)}`);
	}
	if (likely.length) parts.push(`Likely cause: ${[...new Set(likely)].join("; ")} (equals the unexplained difference).`);
	return `${parts.join(" ")} `;
};

/**
 * Token matcher contract (figma/token-match.mjs). Only what compare uses.
 * @typedef {{ class: string, px?: number, hex?: string, delta?: number, deltaE?: number, source?: string }} TokenClass
 * @typedef {{
 *   matchLength: (property: string, px: number) => { kind: "exact" | "near" | "none", classes: TokenClass[] },
 *   matchColor: (use: "text" | "bg" | "border", color: { r: number, g: number, b: number, a: number }) => { kind: "exact" | "near" | "none", classes: TokenClass[] },
 *   policy: { arbitrary: "allow" | "forbid", nearPx: number, nearDeltaE: number, driftAsWarn: boolean },
 * }} TokenMatcher
 * @typedef {{
 *   mode?: string, frame?: string, tokens?: TokenMatcher | null,
 *   accepted?: { node: string, property: string, reason: string }[],
 *   i18n?: import("./i18n.mjs").I18nIndex | null,
 * }} CompareOptions
 */

const ARBITRARY_PREFIX = {
	width: "w",
	"max-width": "max-w",
	"min-width": "min-w",
	height: "h",
	"padding-top": "pt",
	"padding-right": "pr",
	"padding-bottom": "pb",
	"padding-left": "pl",
	gap: "gap",
	"column-gap": "gap-x",
	"row-gap": "gap-y",
	"border-radius": "rounded",
	"border-top-left-radius": "rounded-tl",
	"border-top-right-radius": "rounded-tr",
	"border-bottom-right-radius": "rounded-br",
	"border-bottom-left-radius": "rounded-bl",
	"font-size": "text",
	"line-height": "leading",
	color: "text",
	"background-color": "bg",
};

/** Tailwind arbitrary value class; spaces are not allowed inside the brackets. */
const arbitraryClass = (cssProperty, value) => `${ARBITRARY_PREFIX[cssProperty] ?? cssProperty}-[${String(value).replace(/\s+/g, "_")}]`;

const describeClasses = (classes) => classes.map((c) => c.class).join(" / ");
const describeSources = (classes) => [...new Set(classes.map((c) => c.source).filter(Boolean))].join(", ");

/** What to do when no token has the Figma value, under the team policy for arbitrary values. */
const noTokenAdvice = (policy, cssProperty, value) =>
	policy?.arbitrary === "forbid"
		? "list it under Missing tokens (team rule forbids arbitrary values)"
		: `arbitrary value ${arbitraryClass(cssProperty, value)}`;

/** Typography findings that change the size of the text's own box. */
const TEXT_SIZE_CAUSES = /^(font-family|font-loading|font-weight|font-size|font-style|line-height|letter-spacing|text-transform|wrapping)$/;

const SOFT_LABEL = {
	drift: "design drift",
	design: "a design inconsistency",
	accepted: "an accepted deviation",
	content: "a text that differs from Figma",
};

/** Token property and tolerance of a length finding; null when tokens do not cover it. */
const lengthFindingKind = (property, tol) => {
	// Side and corner properties ask for their own class family (pt-*, gap-x-*, rounded-tl-*), not the shorthand.
	if (property.startsWith("padding-")) return { tokenProperty: property, tolerance: tol.spacing };
	if (property === "column-gap") return { tokenProperty: "gap-x", tolerance: tol.spacing };
	if (property === "row-gap") return { tokenProperty: "gap-y", tolerance: tol.spacing };
	if (/(^|-)gap$/.test(property)) return { tokenProperty: "gap", tolerance: tol.spacing };
	const corner = /^border-(top|bottom)-(left|right)-radius$/.exec(property);
	if (corner) return { tokenProperty: `radius-${corner[1][0]}${corner[2][0]}`, tolerance: tol.radius };
	if (/radius$/.test(property)) return { tokenProperty: "radius", tolerance: tol.radius };
	if (property === "font-size") return { tokenProperty: "font-size", tolerance: Math.max(tol.fontSize, 0.01) };
	if (property === "line-height") return { tokenProperty: "line-height", tolerance: tol.lineHeight };
	return null;
};

/**
 * One Figma length against the project's tokens.
 * @param {TokenMatcher} tokens
 * @param {string[]} tokenProperties first one names the class family; the others may also carry the value (width → max-width)
 * @param {string} cssProperty property the hint sets (width, padding-top, ...)
 * @param {number} figmaPx
 * @param {number} actualPx
 * @param {number} tolerance
 * @returns {{ drift: boolean, note: string, exactClass: string | null, token: object }}
 */
export const lengthTokenAdvice = (tokens, tokenProperties, cssProperty, figmaPx, actualPx, tolerance) => {
	const matches = tokenProperties.map((p) => tokens.matchLength(p, figmaPx));
	const exact = matches.find((m) => m.kind === "exact" && m.classes.length);
	const value = fmt(figmaPx);
	const all = matches.flatMap((m) => m.classes);
	const token = { kind: exact ? "exact" : matches.some((m) => m.kind === "near") ? "near" : "none", property: cssProperty, figma: value, classes: all.map((c) => c.class) };
	if (exact) {
		const best = exact.classes[0];
		return { drift: false, exactClass: best.class, note: `Token: ${best.class}${best.source ? ` (${best.source})` : ""}.`, token };
	}
	const used = matches.flatMap((m) => (m.kind === "near" ? m.classes.filter((c) => typeof c.px === "number" && Math.abs(c.px - actualPx) <= tolerance) : []));
	if (used.length) {
		const sources = describeSources(used);
		return {
			drift: true,
			exactClass: null,
			note: `Figma ${value} has no token; the page uses ${fmt(actualPx)} = ${describeClasses(used)}${sources ? ` (${sources})` : ""}. Design drift: keep the token and mention it in the hand-off, or ask the designer.`,
			token: { ...token, drift: true },
		};
	}
	const nearest = all.find((c) => typeof c.px === "number");
	const advice = noTokenAdvice(tokens.policy, cssProperty, value);
	const note = nearest
		? `No exact token for ${value}; nearest ${nearest.class} ${fmt(nearest.px)}${nearest.source ? ` (${nearest.source})` : ""}: ask the designer, or ${advice}.`
		: `No token for ${value}: ${advice}.`;
	return { drift: false, exactClass: null, note, token };
};

/** Puts "(class)" right after "property: value" in a hint, or appends the note when the hint has no such text. */
const withTokenClass = (hint, cssProperty, value, advice) => {
	const needle = `${cssProperty}: ${value}`;
	if (advice.exactClass && hint.includes(needle)) return hint.replace(needle, `${needle} (${advice.exactClass})`);
	return `${hint} ${advice.note}`;
};

/**
 * Size, padding, gap, radius, font-size and line-height failures get the token class, the "no token" advice, or
 * become design drift when the page uses the token next to the Figma value.
 */
const applyLengthTokens = ({ violations, byId, geo, tol, tokens, hintFor, soften }) => {
	const driftAsWarn = tokens.policy?.driftAsWarn !== false;
	const markDrift = (v, note, token) => {
		v.token = token;
		if (driftAsWarn) soften(v, "drift", { severity: "warn", check: "drift", hint: note });
		else v.hint = `${note} ${v.hint}`;
	};
	for (const v of violations) {
		if (v.severity !== "fail") continue;
		const node = byId.get(v.nodeId);
		if (!node) continue;
		const kind = lengthFindingKind(v.property, tol);
		if (kind && v.check !== "geometry") {
			const figmaPx = parseFloat(v.expected);
			const actualPx = parseFloat(v.actual);
			if (Number.isNaN(figmaPx) || Number.isNaN(actualPx)) continue;
			const advice = lengthTokenAdvice(tokens, [kind.tokenProperty], v.property, figmaPx, actualPx, kind.tolerance);
			if (advice.drift) markDrift(v, advice.note, advice.token);
			else {
				v.token = advice.token;
				v.hint = withTokenClass(v.hint, v.property, fmt(figmaPx), advice);
			}
			continue;
		}
		if (v.check !== "geometry" || v.property !== "size") continue;
		const g = geo.get(v.nodeId);
		if (!g) continue;
		const css = hintFor(node).css;
		const axes = [];
		if (Math.abs(g.resW) > tol.size) {
			const property = css.includes(`max-width: ${fmt(node.box.width)}`) ? "max-width" : "width";
			axes.push({ mode: node.sizing.horizontal, property, tokenProperties: property === "width" ? ["width", "max-width"] : ["max-width", "width"], figma: node.box.width, actual: g.box.width });
		}
		if (Math.abs(g.resH) > tol.size) {
			// The root grows with the page (min-height): its height is not a token question.
			axes.push({ mode: node.kind === "root" ? "HUG" : node.sizing.vertical, property: "height", tokenProperties: ["height"], figma: node.box.height, actual: g.box.height });
		}
		const definite = axes.filter((a) => a.mode === "FIXED" || a.mode === "FILL");
		if (!definite.length) continue;
		const results = definite.map((a) => ({ axis: a, advice: lengthTokenAdvice(tokens, a.tokenProperties, a.property, a.figma, a.actual, tol.size) }));
		v.token = results[0].advice.token;
		if (definite.length === axes.length && results.every((r) => r.advice.drift)) {
			markDrift(v, results.map((r) => r.advice.note).join(" "), results[0].advice.token);
			continue;
		}
		for (const { axis, advice } of results) v.hint = withTokenClass(v.hint, axis.property, fmt(axis.figma), advice);
	}
};

/**
 * Hint for a text color finding when another text with the same Figma text style (same size and weight) has the
 * color the page renders: the design uses two colors for one style. Null when that is not the case.
 * @param {SpecNode | undefined} node
 * @param {SpecNode[]} nodes
 */
const designInconsistency = (node, nodes, els, tol) => {
	const own = node?.text?.color;
	const actual = els[node?.id]?.font?.color;
	if (!own || !actual || node.text.mixed || !node.styleNames?.length) return null;
	for (const style of node.styleNames) {
		const group = nodes.filter(
			(n) => n.text?.color && !n.text.mixed && n.styleNames?.includes(style) && n.text.size === node.text.size && n.text.weight === node.text.weight,
		);
		const ownCount = group.filter((n) => !colorFails(own, n.text.color, tol).fails).length;
		// Members whose Figma color is what the page renders here.
		const same = group.filter((n) => n.id !== node.id && colorFails(own, n.text.color, tol).fails && !colorFails(n.text.color, actual, tol).fails);
		if (!same.length || same.length < ownCount) continue;
		const listed = same.slice(0, 4).map((n) => `${n.name} ${n.id}`);
		const more = same.length > listed.length ? `, …and ${same.length - listed.length} more` : "";
		return `Figma uses ${toHex(own)} here but ${toHex(same[0].text.color)} for the same style "${style}" elsewhere in this frame (nodes ${listed.join(", ")}${more}). Ask the designer; keep the style's color.`;
	}
	return null;
};

/** frames.json "accept" property names: the finding's own property, or a short form (width → size, padding → padding-*). */
const acceptMatches = (entry, v) => {
	if (entry.node !== v.nodeId) return false;
	const p = entry.property.trim().toLowerCase();
	if (p === "*" || p === v.property) return true;
	if ((p === "width" || p === "height") && v.property === "size") return true;
	if ((p === "padding" || p === "margin") && v.property.startsWith(`${p}-`)) return true;
	if ((p === "radius" || p === "border-radius") && /radius$/.test(v.property)) return true;
	if (p === "gap" && /(^|-)gap$/.test(v.property)) return true;
	if ((p === "stroke" || p === "border") && /^(stroke|border-(top|right|bottom|left))/.test(v.property)) return true;
	if ((p === "text" || p === "content") && v.check === "content") return true;
	return false;
};

/**
 * Consequences whose cause is soft (drift, design, accepted, changed text) get the cause's severity: warn, or info
 * for accepted deviations. Repeats until stable so chains (text → wrapper → section) follow through.
 * @returns {Map<Violation, string>} softened consequence → cause kind
 */
const softenConsequences = ({ violations, softened, contentFollow, isLayoutCause, typographyFollow = new Map() }) => {
	/** @type {Map<Violation, string>} */
	const softCause = new Map();
	for (const v of contentFollow) {
		softCause.set(v, "content");
		if (v.severity === "fail") v.severity = "warn";
	}
	const kindOf = (v) => softened.get(v)?.kind ?? softCause.get(v) ?? null;
	const geometric = (c) => ["geometry", "layout", "drift"].includes(c.check) || softened.has(c) || softCause.has(c);
	for (let changed = true; changed; ) {
		changed = false;
		for (const v of violations) {
			if (v.severity !== "fail" || !v.consequenceOf || softCause.has(v)) continue;
			// A text box that follows its own typography findings is as soft as those findings.
			const causes = typographyFollow.has(v)
				? typographyFollow.get(v)
				: violations.filter((c) => c !== v && c.nodeId === v.consequenceOf && (v.consequenceOf === v.nodeId ? isLayoutCause(c) : geometric(c)));
			// A real failure on the cause (or one not settled yet) keeps this a failure.
			if (!causes.length || causes.some((c) => c.severity === "fail")) continue;
			const kinds = causes.map(kindOf).filter(Boolean);
			if (!kinds.length) continue;
			const kind = kinds.find((k) => k !== "accepted") ?? "accepted";
			softCause.set(v, kind);
			v.severity = kind === "accepted" ? "info" : "warn";
			changed = true;
		}
	}
	return softCause;
};

/**
 * @param {CompareOptions} [options] session mode (implement, fix, audit) chooses the hint for unmapped nodes;
 *   tokens, accepted deviations and message files refine findings
 */
export const compareSpec = (spec, measured, tol, options = {}) => {
	/** @type {Violation[]} */
	const violations = [];
	const byId = new Map(spec.nodes.map((n) => [n.id, n]));
	const els = measured.elements;
	/** @type {Map<string, any>} */
	const geo = new Map();

	/** @param {SpecNode} node @param {Omit<Violation, "nodeId" | "name" | "path" | "kind" | "consequenceOf"> & { consequenceOf?: string | null }} v */
	const add = (node, v) =>
		violations.push({ nodeId: node.id, name: node.name, path: node.path, kind: node.kind, consequenceOf: null, ...v });

	const hintFor = (node) => {
		const parent = node.parentId ? byId.get(node.parentId) : undefined;
		const { css, tailwind } = cssHints(node, parent);
		return { css: css.join("; "), tailwind: tailwind.join(" ") };
	};

	// For auto-width text, compare the text itself, not the stretched block around it.
	const actualBox = (node, el) => {
		if (node.kind !== "text") return el.box;
		let box = { ...el.box };
		if (el.display === "inline" && el.font.lineHeight) {
			const height = Math.max(1, el.lineCount) * el.font.lineHeight;
			box = { ...box, y: box.y + box.height / 2 - height / 2, height };
		}
		if (node.text?.autoResize === "WIDTH_AND_HEIGHT" && el.textBox) {
			// The text range includes CSS trailing letter-spacing after the last glyph; Figma's box does not.
			box = { ...box, x: el.textBox.x, width: el.textBox.width - el.font.letterSpacing };
		}
		return box;
	};

	// Pass 1: coverage, rendering, geometry.
	for (const node of spec.nodes) {
		const el = els[node.id];
		if (!el) {
			if (node.required) {
				add(node, {
					check: "coverage",
					property: "data-figma-id",
					expected: `element with data-figma-id="${node.id}"`,
					actual: "missing",
					delta: null,
					severity: "fail",
					hint: `"${node.path}" (${node.kind}, ${node.box.width}×${node.box.height} at ${node.box.x},${node.box.y}). ${unmappedHint(options.mode, options.frame).replaceAll("<node id>", node.id)}`,
				});
			}
			continue;
		}
		if (!el.rendered) {
			add(node, {
				check: "render",
				property: "visibility",
				expected: "visible",
				actual: "display:none / hidden / zero size",
				delta: null,
				severity: "fail",
				hint: "The element exists but is not rendered at this viewport. Check responsive classes and conditional rendering.",
			});
			continue;
		}
		const box = actualBox(node, el);
		const exp = node.box;
		// Only auto-width text may differ by a font-version amount; fixed and fill text keep the normal size tolerance.
		const widthTol = node.kind === "text" && node.text?.autoResize === "WIDTH_AND_HEIGHT" ? Math.max(tol.textWidthPx, exp.width * tol.textWidthRatio) : tol.size;
		geo.set(node.id, {
			box,
			widthTol,
			dx: box.x - exp.x,
			dy: box.y - exp.y,
			dw: box.width - exp.width,
			dh: box.height - exp.height,
			posFail: false,
			sizeFail: false,
		});
	}

	// Pass 1b: wrappers without data-figma-id get a box rebuilt from their measured children, so small font
	// differences still propagate up the tree instead of piling up into false findings.
	const deepestFirst = [...spec.nodes].sort((a, b) => b.depth - a.depth);
	for (const node of deepestFirst) {
		if (geo.has(node.id) || node.kind === "root") continue;
		// Without auto layout (a group, a plain frame) every child is placed by coordinates, so all of them define the box.
		const byCoordinates = !node.layout;
		const kids = spec.nodes.filter((n) => n.parentId === node.id && geo.has(n.id) && (byCoordinates || !n.sizing.absolute));
		if (!kids.length) {
			// A later list item without ids is built like the first one, so it grows like the first one.
			const first = node.repeatOf && byId.get(node.repeatOf)?.parentId === node.parentId ? geo.get(node.repeatOf) : null;
			if (!first) continue;
			geo.set(node.id, {
				box: { ...node.box, width: node.box.width + first.dw, height: node.box.height + first.dh },
				widthTol: tol.size,
				dx: 0,
				dy: 0,
				dw: first.dw,
				dh: first.dh,
				posFail: false,
				sizeFail: false,
				virtual: true,
				derived: true,
			});
			continue;
		}
		const union = (boxes) => {
			const x = Math.min(...boxes.map((b) => b.x));
			const y = Math.min(...boxes.map((b) => b.y));
			return { x, y, width: Math.max(...boxes.map((b) => b.x + b.width)) - x, height: Math.max(...boxes.map((b) => b.y + b.height)) - y };
		};
		const expU = union(kids.map((k) => k.box));
		const actU = union(kids.map((k) => geo.get(k.id).box));
		// A hugging axis follows its content. A fixed/fill axis keeps the Figma size, and the offset is corrected
		// for alignment (centered content moves by half of its size change).
		const axisBox = (pos, size, mode, align) => {
			const dU = actU[size] - expU[size];
			const hug = mode === "HUG";
			const correction = hug ? 0 : align === "CENTER" ? dU / 2 : align === "MAX" ? dU : 0;
			return {
				pos: actU[pos] - (expU[pos] - node.box[pos]) - correction,
				size: hug ? node.box[size] + dU : node.box[size],
			};
		};
		const l = node.layout;
		const rowMain = l?.mode === "HORIZONTAL";
		const alignX = !l || l.mode === "GRID" ? "MIN" : rowMain ? l.main : l.cross;
		const alignY = !l || l.mode === "GRID" ? "MIN" : rowMain ? l.cross : l.main;
		// A group is exactly as big as its children.
		const group = node.type === "GROUP";
		const ax = axisBox("x", "width", group ? "HUG" : node.sizing.horizontal, alignX);
		const ay = axisBox("y", "height", group ? "HUG" : node.sizing.vertical, alignY);
		const box = { x: ax.pos, y: ay.pos, width: ax.size, height: ay.size };
		geo.set(node.id, {
			box,
			widthTol: tol.size,
			dx: box.x - node.box.x,
			dy: box.y - node.box.y,
			dw: box.width - node.box.width,
			dh: box.height - node.box.height,
			posFail: false,
			sizeFail: false,
			virtual: true,
			// Only a conduit for sizes and shifts: its own box is inferred from the children, so it is never reported.
			derived: byCoordinates,
		});
	}

	// Pass 2: geometry with tolerance propagation. An error already explained by measured children or siblings
	// (e.g. text 1.5px narrower because of a different font version) is not a new error. Only the residual counts.
	const childrenOf = (node) =>
		spec.nodes.filter((n) => n.parentId === node.id && geo.has(n.id) && !(n.sizing.absolute && node.layout));
	const nearestMappedAncestor = (node) => {
		let cur = node.parentId ? byId.get(node.parentId) : undefined;
		while (cur && (!geo.has(cur.id) || geo.get(cur.id).derived)) cur = cur.parentId ? byId.get(cur.parentId) : undefined;
		return cur;
	};
	// Part of the "w" or "h" size delta that the node's content or FILL siblings explain.
	const explainedSize = (node, axis) => {
		const mode = axis === "w" ? node.sizing.horizontal : node.sizing.vertical;
		const d = (n) => (axis === "w" ? geo.get(n.id).dw : geo.get(n.id).dh);
		const size = (n) => (axis === "w" ? n.box.width : n.box.height);
		const parent = node.parentId ? byId.get(node.parentId) : undefined;
		if (mode === "HUG" && node.layout && node.layout.mode !== "GRID") {
			const kids = childrenOf(node);
			if (!kids.length) return 0;
			const alongMain = (node.layout.mode === "HORIZONTAL") === (axis === "w");
			if (alongMain && !node.layout.wrap) return kids.reduce((sum, k) => sum + d(k), 0);
			const widest = kids.reduce((best, k) => (size(k) > size(best) ? k : best), kids[0]);
			return d(widest);
		}
		if (mode === "FILL" && parent?.layout && parent.layout.mode !== "GRID" && geo.has(parent.id)) {
			const alongMain = (parent.layout.mode === "HORIZONTAL") === (axis === "w");
			const parentMode = axis === "w" ? parent.sizing.horizontal : parent.sizing.vertical;
			if (geo.get(parent.id).virtual && parentMode === "HUG") {
				// This parent's size was inferred from its children, this one included: it cannot explain the child.
				// Only siblings that do not stretch decide how big a hugging parent is.
				if (alongMain) return 0;
				const sizing = childrenOf(parent).filter((s) => s.id !== node.id && (axis === "w" ? s.sizing.horizontal : s.sizing.vertical) !== "FILL");
				if (!sizing.length) return 0;
				return d(sizing.reduce((best, s) => (size(s) > size(best) ? s : best), sizing[0]));
			}
			if (!alongMain) return d(parent);
			const siblings = childrenOf(parent);
			const fills = siblings.filter((s) => (axis === "w" ? s.sizing.horizontal : s.sizing.vertical) === "FILL");
			const others = siblings.filter((s) => !fills.includes(s)).reduce((sum, s) => sum + d(s), 0);
			const weight = (s) => (s.sizing.grow > 0 ? s.sizing.grow : 1);
			const totalWeight = fills.reduce((sum, s) => sum + weight(s), 0) || 1;
			return ((d(parent) - others) * weight(node)) / totalWeight;
		}
		return 0;
	};
	// Lines of a wrapped layout: siblings whose vertical ranges in the design overlap share one line.
	const rowsOf = (siblings) => {
		const rows = [];
		for (const s of [...siblings].sort((a, b) => a.box.y - b.box.y)) {
			const last = rows.at(-1);
			if (last && s.box.y < last.end - 0.5) {
				last.items.push(s);
				last.end = Math.max(last.end, s.box.y + s.box.height);
			} else rows.push({ items: [s], end: s.box.y + s.box.height });
		}
		return rows.map((row) => row.items.sort((a, b) => a.index - b.index));
	};
	// Shift along "x" or "y" expected from sibling and parent size deltas under the parent's alignment.
	const predictedShift = (node, parent, axis) => {
		if (!parent?.layout || parent.layout.mode === "GRID" || node.sizing.absolute) return 0;
		const row = parent.layout.mode === "HORIZONTAL";
		const isMain = row === (axis === "x");
		const sizeAxis = axis === "x" ? "w" : "h";
		const d = (n) => (geo.has(n.id) ? (sizeAxis === "w" ? geo.get(n.id).dw : geo.get(n.id).dh) : 0);
		const dParent = geo.has(parent.id) ? d(parent) : 0;
		const wrapped = parent.layout.wrap && row;
		const lines = wrapped ? rowsOf(childrenOf(parent)) : null;
		const line = lines?.find((items) => items.includes(node));
		if (!isMain) {
			// In a wrapped row the lines below move by the growth of the lines above, and alignment works inside the line.
			const before = lines && line ? lines.slice(0, lines.indexOf(line)).reduce((sum, items) => sum + Math.max(...items.map(d)), 0) : 0;
			const room = line ? Math.max(...line.map(d)) : dParent;
			if (parent.layout.cross === "CENTER") return before + (room - d(node)) / 2;
			if (parent.layout.cross === "MAX") return before + room - d(node);
			return before;
		}
		const siblings = line ?? childrenOf(parent).sort((a, b) => a.index - b.index);
		const position = siblings.findIndex((s) => s.id === node.id);
		const before = siblings.slice(0, Math.max(0, position)).reduce((sum, s) => sum + d(s), 0);
		const total = siblings.reduce((sum, s) => sum + d(s), 0);
		if (parent.layout.main === "CENTER") return before + (dParent - total) / 2;
		if (parent.layout.main === "MAX") return before + dParent - total;
		if (parent.layout.main === "SPACE_BETWEEN" && siblings.length > 1) return before + (position * (dParent - total)) / (siblings.length - 1);
		return before;
	};

	// Children of an unmapped group move with the group, so they shift like the group does inside its own parent.
	const layoutShift = (node, axis) => {
		let current = node;
		let parent = current.parentId ? byId.get(current.parentId) : undefined;
		while (parent && geo.get(parent.id)?.derived) {
			current = parent;
			parent = current.parentId ? byId.get(current.parentId) : undefined;
		}
		return predictedShift(current, parent, axis);
	};

	for (const node of spec.nodes) {
		const g = geo.get(node.id);
		if (!g) continue;
		if (g.derived) {
			Object.assign(g, { resW: 0, resH: 0, resX: 0, resY: 0, sizeFail: false, posFail: false });
			continue;
		}
		if (node.kind === "text") {
			// A text that fills its parent is as wide as the parent lets it be.
			const dw = node.sizing.horizontal === "FILL" ? g.dw - explainedSize(node, "w") : g.dw;
			g.resW = Math.abs(dw) > g.widthTol ? dw : 0;
			g.resH = g.dh;
		} else {
			g.resW = node.kind === "root" ? g.dw : g.dw - explainedSize(node, "w");
			// Pages grow with their content, so the root height is checked like a hugging container.
			// A root that is as tall as the design (min-height) is right, whatever its content did.
			g.resH =
				node.kind === "root"
					? Math.abs(g.dh) <= tol.size
						? 0
						: g.dh - explainedSize({ ...node, sizing: { ...node.sizing, vertical: "HUG" } }, "h")
					: g.dh - explainedSize(node, "h");
		}
		g.sizeFail = Math.abs(g.resW) > tol.size || Math.abs(g.resH) > tol.size;
		const ancestor = nearestMappedAncestor(node);
		let relX = g.dx;
		let relY = g.dy;
		if (ancestor) {
			const ag = geo.get(ancestor.id);
			relX = g.box.x - ag.box.x - (node.box.x - ancestor.box.x);
			relY = g.box.y - ag.box.y - (node.box.y - ancestor.box.y);
		}
		g.resX = relX - layoutShift(node, "x");
		g.resY = relY - layoutShift(node, "y");
		g.posFail = node.kind !== "root" && (Math.abs(g.resX) > tol.position || Math.abs(g.resY) > tol.position);
	}

	for (const node of spec.nodes) {
		const g = geo.get(node.id);
		if (!g || (!g.posFail && !g.sizeFail)) continue;
		const parent = node.parentId ? byId.get(node.parentId) : undefined;
		const hint = hintFor(node);

		if (g.posFail) {
			const where = [];
			if (parent?.layout) {
				const p = parent.layout.padding;
				where.push(
					`parent "${parent.name}" (${parent.id}) padding ${fmt(p.top)} ${fmt(p.right)} ${fmt(p.bottom)} ${fmt(p.left)}, gap ${fmt(parent.layout.gap)}, ` +
						`justify ${parent.layout.main}, align ${parent.layout.cross}`,
				);
			}
			add(node, {
				check: "geometry",
				property: "position",
				expected: `x ${fmt(node.box.x)}, y ${fmt(node.box.y)}`,
				actual: `x ${fmt(g.box.x)}, y ${fmt(g.box.y)}`,
				delta: round(Math.max(Math.abs(g.resX), Math.abs(g.resY))),
				severity: "fail",
				hint: `${g.virtual ? inferredContainerNote(options, node.id, "position") : ""}Off by dx ${fmt(g.resX)}, dy ${fmt(g.resY)} relative to its parent after accounting for sibling sizes. ${describeSurroundings(els[node.id], { x: g.resX, y: g.resY }, tol.position)}Check ${
					where.join("; ") || "the parent's padding and gap"
				}, and margins on this element or earlier siblings.`,
			});
		}
		if (g.sizeFail) {
			const textNote =
				node.kind === "text"
					? ` Text size depends on font, size, line-height and letter-spacing; fix typography findings for this node first.${
							els[node.id]?.lineCount && node.text && els[node.id].lineCount !== node.text.lines
								? ` It renders on ${els[node.id].lineCount} line(s), Figma has ${node.text.lines}.`
								: ""
						}`
					: "";
			add(node, {
				check: "geometry",
				property: "size",
				expected: `${fmt(node.box.width)} × ${fmt(node.box.height)} (${node.sizing.horizontal} × ${node.sizing.vertical})`,
				actual: `${fmt(g.box.width)} × ${fmt(g.box.height)}`,
				delta: round(Math.max(Math.abs(g.resW), Math.abs(g.resH))),
				severity: "fail",
				hint: `${g.virtual ? inferredContainerNote(options, node.id, "size") : ""}Unexplained size difference ${fmt(g.resW)} × ${fmt(g.resH)}. ${describeSurroundings(els[node.id], { w: g.resW, h: g.resH }, tol.size)}Expected sizing: ${hint.css}.${textNote}${
					node.strokes?.align === "OUTSIDE" && els[node.id]?.border.top.width
						? " Figma stroke is OUTSIDE: it must not add to the size. Use outline or box-shadow instead of border."
						: ""
				}${node.parentId ? "" : ' On the frame root: the "Size:" lines of the report show which parent takes the width.'}`,
			});
		}
	}

	// Pass 3: style checks.
	const styleCtx = { tokens: options.tokens ?? null, i18n: options.i18n ?? null };
	for (const node of spec.nodes) {
		const el = els[node.id];
		if (!el?.rendered) continue;
		const hint = hintFor(node);

		if (node.text) checkText(node, el, tol, add, styleCtx);
		if (node.kind !== "text" && node.kind !== "asset") checkPaint(node, el, tol, add, hint, styleCtx);
		if (node.kind === "asset" && !el.isSvg && !el.isImage) {
			add(node, {
				check: "paint",
				property: "asset",
				expected: "exported SVG/PNG asset",
				actual: `<${el.tag}> without svg/img`,
				delta: null,
				severity: "warn",
				hint: "Render this vector with the exported asset (pixel-perfect spec --assets) as <svg> or <img>, sized exactly to the node box.",
			});
		}
		// The stroke of a vector or line is part of its exported SVG; it is not a CSS border.
		if (node.kind !== "text" && node.kind !== "asset") checkStroke(node, el, tol, add, hint);
		if (node.kind !== "text" && node.kind !== "asset") checkRadius(node, el, tol, add);
		checkShadows(node, el, tol, add, hint);
		if (Math.abs(node.opacity - el.opacity) > tol.opacity) {
			add(node, {
				check: "paint",
				property: "opacity",
				expected: String(node.opacity),
				actual: String(el.opacity),
				delta: round(Math.abs(node.opacity - el.opacity), 3),
				// An exported image or SVG may already carry the layer's opacity; setting it again would halve it twice.
				severity: node.kind === "asset" ? "warn" : "fail",
				hint:
					node.kind === "asset"
						? `Figma shows this layer at opacity ${node.opacity}. If the exported file already looks that faint (compare it in the crop), leave the element at 1; otherwise set opacity: ${node.opacity} on it.`
						: `Set opacity: ${node.opacity} on this element (not on a parent).`,
			});
		}
	}

	// Pass 4: padding and gap fail when a child is actually misplaced or when they explain the container's size error,
	// otherwise they are info.
	for (const node of spec.nodes) {
		const el = els[node.id];
		if (!node.layout || !el?.rendered) continue;
		const kids = spec.nodes.filter((n) => n.parentId === node.id && geo.has(n.id));
		const childMisplaced = kids.some((k) => {
			return violations.some((x) => x.nodeId === k.id && x.property === "position");
		});
		const hint = hintFor(node);
		const p = node.layout.padding;
		const strokeIn = node.strokes && node.strokes.align === "INSIDE" ? node.strokes.weights : null;
		/** @type {{ property: string, expected: number, actual: number, axis: "w" | "h", total: number, hint: string }[]} */
		const found = [];
		for (const side of /** @type {const} */ (["top", "right", "bottom", "left"])) {
			const actual = el.padding[side];
			if (node.layout.strokesIncluded === false) {
				// Figma "Strokes: Excluded" (its default): the padding is measured from the outer edge, the stroke takes no
				// space. In CSS the content starts after border + padding, so that sum is what has to match, whether the
				// stroke is a border (padding = Figma padding − border) or a ring that takes no space (padding = Figma padding).
				const border = el.border[side].width;
				// A stroke wider than the padding overlaps the content in Figma; a CSS border cannot do that.
				if (p[side] < border) continue;
				const wanted = p[side] - border;
				if (Math.abs(actual - wanted) > tol.spacing) {
					found.push({
						property: `padding-${side}`,
						expected: wanted,
						actual,
						axis: side === "left" || side === "right" ? "w" : "h",
						total: actual - wanted,
						hint:
							`Set padding-${side}: ${fmt(wanted)}` +
							(border ? ` (Figma padding ${fmt(p[side])} is measured from the outer edge and the ${fmt(border)} border takes part of it)` : "") +
							`. Full container rule: ${hint.css}`,
					});
				}
				continue;
			}
			const expected = p[side];
			// Figma may count an INSIDE stroke as part of the padding; CSS border-box keeps them separate.
			const alt = strokeIn ? expected - strokeIn[side] : expected;
			if (Math.abs(actual - expected) > tol.spacing && Math.abs(actual - alt) > tol.spacing) {
				found.push({
					property: `padding-${side}`,
					expected,
					actual,
					axis: side === "left" || side === "right" ? "w" : "h",
					total: actual - expected,
					hint: `Set padding-${side}: ${fmt(expected)}. Full container rule: ${hint.css}`,
				});
			}
		}
		if (node.layout.mode === "GRID" && node.layout.grid) {
			// A grid has a gap per axis; an axis with a single track has none to compare.
			const cells = spec.nodes.filter((n) => n.parentId === node.id && n.sizing.grid);
			const tracks = (key) => new Set(cells.map((n) => n.sizing.grid[key])).size;
			for (const [property, key, expected, actual] of [
				["column-gap", "column", node.layout.grid.columnGap, el.gap.column],
				["row-gap", "row", node.layout.grid.rowGap, el.gap.row],
			]) {
				if (tracks(key) < 2 || Math.abs(actual - expected) <= tol.spacing) continue;
				found.push({
					property,
					expected,
					actual,
					axis: key === "column" ? "w" : "h",
					total: (actual - expected) * (tracks(key) - 1),
					hint: `Use ${property}: ${fmt(expected)} on this grid instead of margins on children.`,
				});
			}
		} else if (kids.length > 1) {
			const row = node.layout.mode === "HORIZONTAL";
			const actualGap = row ? el.gap.column : el.gap.row;
			// A negative Figma spacing (overlapping items) cannot be a CSS gap: negative margins do it, and the children's
			// positions show whether they are right.
			if (node.layout.main !== "SPACE_BETWEEN" && node.layout.gap >= 0 && Math.abs(actualGap - node.layout.gap) > tol.spacing) {
				found.push({
					property: "gap",
					expected: node.layout.gap,
					actual: actualGap,
					axis: row ? "w" : "h",
					total: node.layout.wrap ? 0 : (actualGap - node.layout.gap) * (kids.length - 1),
					hint: `Use gap: ${fmt(node.layout.gap)} on this container instead of margins on children.`,
				});
			}
			// Wrapped lines have their own spacing in Figma. It only shows when the children really sit on several lines.
			const counter = node.layout.wrap && node.layout.alignContent !== "SPACE_BETWEEN" ? node.layout.counterGap : undefined;
			const lines = new Set(kids.filter((k) => !k.sizing.absolute).map((k) => Math.round(row ? k.box.y : k.box.x))).size;
			const actualCounter = row ? el.gap.row : el.gap.column;
			if (typeof counter === "number" && counter >= 0 && lines > 1 && Math.abs(actualCounter - counter) > tol.spacing) {
				found.push({
					property: row ? "row-gap" : "column-gap",
					expected: counter,
					actual: actualCounter,
					axis: row ? "h" : "w",
					total: (actualCounter - counter) * (lines - 1),
					hint: `Use ${row ? "row-gap" : "column-gap"}: ${fmt(counter)} on this wrapping container (Figma spacing between the wrapped lines).`,
				});
			}
		}
		// The container's own size error equals what these paddings and gaps add up to: they are its cause.
		const g = geo.get(node.id);
		const explainsSize = (axis) => {
			const total = found.filter((f) => f.axis === axis).reduce((sum, f) => sum + f.total, 0);
			return Math.abs(total) > tol.spacing && Math.abs((axis === "w" ? g.resW : g.resH) - total) <= tol.size;
		};
		const severity = childMisplaced || (g?.sizeFail && (explainsSize("w") || explainsSize("h"))) ? "fail" : "info";
		for (const f of found) {
			add(node, {
				check: "layout",
				property: f.property,
				expected: fmt(f.expected),
				actual: fmt(f.actual),
				delta: round(Math.abs(f.actual - f.expected)),
				severity,
				hint: f.hint,
			});
		}
	}

	// Findings that were failures and became drift, design or accepted: they still explain their consequences,
	// which then are no defect either.
	/** @type {Map<Violation, { kind: "drift" | "design" | "accepted", check: string }>} */
	const softened = new Map();
	const soften = (v, kind, changes) => {
		const before = softened.get(v);
		if (before || v.severity === "fail") softened.set(v, { kind, check: before?.check ?? v.check });
		Object.assign(v, changes);
	};

	// Pass 4b: project tokens for lengths. The page using the token next to the Figma value is design drift.
	if (options.tokens) applyLengthTokens({ violations, byId, geo, tol, tokens: options.tokens, hintFor, soften });

	// Pass 4c: one text style with two colors in the same frame is a design inconsistency, not a code defect.
	for (const v of violations) {
		if (v.check !== "typography" || v.property !== "color" || v.severity !== "fail") continue;
		const found = designInconsistency(byId.get(v.nodeId), spec.nodes, els, tol);
		if (found) soften(v, "design", { severity: "warn", check: "design", hint: found });
	}

	// Pass 4d: deviations the team accepted for this frame (frames.json "accept").
	for (const entry of options.accepted ?? []) {
		for (const v of violations) {
			if (!acceptMatches(entry, v)) continue;
			soften(v, "accepted", { severity: "info", accepted: true, hint: `Accepted: ${entry.reason.trim().replace(/\.$/, "")}.` });
		}
	}

	// Pass 5: collapse follow-up findings so the report names one cause per defect.
	// (a) Wrong padding/gap explains the children's offsets and the container's own size.
	const isLayoutCause = (v) => (v.check === "layout" && v.severity === "fail") || softened.get(v)?.check === "layout";
	const layoutFail = new Set(violations.filter(isLayoutCause).map((v) => v.nodeId));
	for (const v of violations) {
		if (v.check !== "geometry" || v.consequenceOf) continue;
		const node = byId.get(v.nodeId);
		if (v.property === "position" && node?.parentId && layoutFail.has(node.parentId)) v.consequenceOf = node.parentId;
		// A child that fills the container gets narrower or wider with the container's padding.
		const fills = node?.sizing.horizontal === "FILL" || node?.sizing.vertical === "FILL";
		if (v.property === "size" && fills && node?.parentId && layoutFail.has(node.parentId)) v.consequenceOf = node.parentId;
		if (v.property === "size" && layoutFail.has(v.nodeId)) v.consequenceOf = v.nodeId;
	}
	// (a2) A text that says something else than Figma has another size; its own box follows from the content finding.
	const contentNodes = new Set(violations.filter((v) => v.check === "content").map((v) => v.nodeId));
	/** @type {Set<Violation>} */
	const contentFollow = new Set();
	for (const v of violations) {
		if (v.check !== "geometry" || v.property !== "size" || v.consequenceOf || !contentNodes.has(v.nodeId)) continue;
		v.consequenceOf = v.nodeId;
		contentFollow.add(v);
		const g = geo.get(v.nodeId);
		const position = violations.find((p) => p.nodeId === v.nodeId && p.check === "geometry" && p.property === "position" && !p.consequenceOf);
		// The offset is at most what the size change can move the text (alignment inside its parent).
		if (position && Math.abs(g.resX) <= Math.abs(g.resW) + tol.position && Math.abs(g.resY) <= Math.abs(g.resH) + tol.position) {
			position.consequenceOf = v.nodeId;
			contentFollow.add(position);
		}
	}
	// (a3) A text whose font, size, spacing, case or wrapping is off has another box: its size follows from those
	// findings and is not a second root cause (it goes away with them, or comes back alone in the next round).
	/** @type {Map<Violation, Violation[]>} */
	const typographyFollow = new Map();
	for (const v of violations) {
		if (v.check !== "geometry" || v.property !== "size" || v.consequenceOf || byId.get(v.nodeId)?.kind !== "text") continue;
		const causes = violations.filter((c) => c.nodeId === v.nodeId && (c.check === "typography" || c.check === "drift" || c.check === "design") && TEXT_SIZE_CAUSES.test(c.property));
		if (!causes.length) continue;
		v.consequenceOf = v.nodeId;
		typographyFollow.set(v, causes);
	}
	// (b) Siblings shifted by the same residual as the first one follow it (e.g. a stray margin).
	const positionFails = violations.filter((v) => v.check === "geometry" && v.property === "position" && !v.consequenceOf);
	const byParent = new Map();
	for (const v of positionFails) {
		const parentId = byId.get(v.nodeId)?.parentId ?? "";
		if (!byParent.has(parentId)) byParent.set(parentId, []);
		byParent.get(parentId).push(v);
	}
	for (const group of byParent.values()) {
		group.sort((a, b) => (byId.get(a.nodeId)?.index ?? 0) - (byId.get(b.nodeId)?.index ?? 0));
		const first = group[0];
		const fg = geo.get(first.nodeId);
		for (const v of group.slice(1)) {
			const g = geo.get(v.nodeId);
			if (Math.abs(g.resX - fg.resX) <= 0.5 && Math.abs(g.resY - fg.resY) <= 0.5) v.consequenceOf = first.nodeId;
		}
	}
	// (c) A size error matching a child's size error follows that child (also a child whose size follows its text).
	for (const v of violations) {
		if (v.check !== "geometry" || v.property !== "size" || v.consequenceOf) continue;
		const kidFail = violations.find(
			(k) => k.property === "size" && (!k.consequenceOf || contentFollow.has(k) || typographyFollow.has(k)) && byId.get(k.nodeId)?.parentId === v.nodeId,
		);
		const g = geo.get(v.nodeId);
		const kg = kidFail ? geo.get(kidFail.nodeId) : null;
		if (kg && Math.abs(g.resW - kg.resW) <= 0.5 && Math.abs(g.resH - kg.resH) <= 0.5) v.consequenceOf = kidFail.nodeId;
	}
	// (c2) A hugging container that grew by exactly the unexplained offset of one child (a stray margin on it)
	// follows that child: the margin is the cause, the container only wraps it.
	for (const v of violations) {
		if (v.check !== "geometry" || v.property !== "size" || v.consequenceOf) continue;
		const node = byId.get(v.nodeId);
		const g = geo.get(v.nodeId);
		if (!node?.layout || !g) continue;
		const pushes = (k, axis) => {
			const kg = geo.get(k.nodeId);
			const residual = axis === "w" ? g.resW : g.resH;
			const offset = axis === "w" ? kg.resX : kg.resY;
			const hugs = (axis === "w" ? node.sizing.horizontal : node.sizing.vertical) === "HUG";
			return hugs && Math.abs(residual) > tol.size && Math.abs(residual - offset) <= 0.5;
		};
		const quiet = (axis) => Math.abs(axis === "w" ? g.resW : g.resH) <= tol.size;
		const child = violations.find(
			(k) =>
				k.check === "geometry" && k.property === "position" && !k.consequenceOf && byId.get(k.nodeId)?.parentId === v.nodeId &&
				((pushes(k, "w") && (quiet("h") || pushes(k, "h"))) || (pushes(k, "h") && quiet("w"))),
		);
		if (child) v.consequenceOf = child.nodeId;
	}
	// (d) A consequence of drift, a design inconsistency, an accepted deviation or a changed text is no defect either.
	const softCause = softenConsequences({ violations, softened, contentFollow, isLayoutCause, typographyFollow });
	for (const v of violations) {
		const kind = softCause.get(v);
		if (contentFollow.has(v)) {
			v.hint = `Follows from this text's content finding: the page text differs from Figma, so its box differs too. ${v.hint}`;
		} else if (typographyFollow.has(v)) {
			const properties = [...new Set(typographyFollow.get(v).map((c) => c.property))].join(", ");
			v.hint = `Follows from this text's ${properties} finding${kind ? ` (${SOFT_LABEL[kind]})` : ""}: the box changes with it${kind ? "; nothing to fix here unless that changes" : "; fix that first"}. ${v.hint}`;
		} else if (v.consequenceOf && v.consequenceOf !== v.nodeId) {
			const cause = `${byId.get(v.consequenceOf)?.name} (${v.consequenceOf})`;
			v.hint = kind ? `Follows from ${cause}: ${SOFT_LABEL[kind]} there; nothing to fix here unless that changes. ${v.hint}` : `Follows from ${cause}; fix that first. ${v.hint}`;
		} else if (v.consequenceOf === v.nodeId) {
			v.hint = `Follows from this element's padding/gap finding${kind ? ` (${SOFT_LABEL[kind]})` : ""}. ${v.hint}`;
		}
	}

	const known = new Set(spec.nodes.map((n) => n.id));
	for (const id of Object.keys(els)) {
		if (known.has(id)) continue;
		violations.push({
			nodeId: id,
			name: "(unknown)",
			path: "",
			kind: "unknown",
			check: "mapping",
			property: "data-figma-id",
			expected: "an id from spec.json",
			actual: id,
			delta: null,
			severity: "warn",
			consequenceOf: null,
			hint: "This data-figma-id is not in the spec (typo, stale id, or an id from another frame).",
		});
	}
	for (const id of measured.duplicates ?? []) {
		const node = byId.get(id);
		if (!node) continue;
		add(node, {
			check: "mapping",
			property: "data-figma-id",
			expected: "one element",
			actual: "several elements",
			delta: null,
			severity: "warn",
			hint: "Only one element with this id is measured (the visible one inside the root). For repeated items keep the id on the first item only.",
		});
	}

	const required = spec.nodes.filter((n) => n.required);
	const covered = required.filter((n) => els[n.id]);
	return {
		violations,
		coverage: { required: required.length, covered: covered.length, percent: required.length ? round((covered.length / required.length) * 100, 1) : 100 },
	};
};

const DECORATION_CSS = { UNDERLINE: "underline", STRIKETHROUGH: "line-through", NONE: "none" };

const mostCommon = (values) => {
	const counts = new Map();
	for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
	return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
};

/**
 * Parts of a text layer styled differently in Figma (a bold date inside "Earnings for 15/06/2026").
 * Characters are matched by the common start and end of the two strings, so dynamic data in the
 * middle (a different date or amount) does not shift the parts around it.
 * @param {SpecNode} node
 */
const checkRuns = (node, el, tol, add) => {
	const runs = node.text.runs;
	if (!runs?.length || !el.runs?.length) return;
	const chars = node.text.characters;
	const fig = [];
	for (let i = 0; i < chars.length; i++) if (!/\s/.test(chars[i])) fig.push({ ch: chars[i].toLowerCase(), i });
	const dom = [];
	for (const run of el.runs) for (let k = 0; k < run.text.length; k++) if (!/\s/.test(run.text[k])) dom.push({ ch: run.text[k].toLowerCase(), run });
	let prefix = 0;
	while (prefix < fig.length && prefix < dom.length && fig[prefix].ch === dom[prefix].ch) prefix++;
	let suffix = 0;
	while (suffix < fig.length - prefix && suffix < dom.length - prefix && fig[fig.length - 1 - suffix].ch === dom[dom.length - 1 - suffix].ch) suffix++;
	const delta = dom.length - fig.length;
	const unverified = [];
	for (const run of runs) {
		const positions = fig.map((f, j) => (f.i >= run.start && f.i < run.end ? j : -1)).filter((j) => j >= 0);
		if (!positions.length) continue;
		const a = positions[0];
		const b = positions[positions.length - 1] + 1;
		const from = a <= prefix ? a : a >= fig.length - suffix ? a + delta : null;
		const to = b <= prefix ? b : b >= fig.length - suffix ? b + delta : null;
		const label = `"${chars.slice(run.start, run.end).trim().slice(0, 30)}"`;
		if (from === null || to === null || from >= to) {
			unverified.push(label);
			continue;
		}
		const part = dom.slice(from, to).map((d) => d.run);
		const fix = `In Figma only this part of the text has its own style. Wrap it in its own element inside the text element (e.g. <span className="...">) and style that element.`;
		if (run.weight !== undefined) {
			const actual = mostCommon(part.map((r) => r.weight));
			if (actual !== run.weight) add(node, { check: "typography", property: `font-weight of ${label}`, expected: String(run.weight), actual: String(actual), delta: null, severity: "fail", hint: fix });
		}
		if (run.size !== undefined) {
			const actual = mostCommon(part.map((r) => r.size));
			if (Math.abs(actual - run.size) > tol.fontSize) add(node, { check: "typography", property: `font-size of ${label}`, expected: fmt(run.size), actual: fmt(actual), delta: round(actual - run.size, 2), severity: "fail", hint: fix });
		}
		if (run.family !== undefined) {
			const actual = mostCommon(part.map((r) => r.family));
			if (normalizeFamily(actual) !== normalizeFamily(run.family)) add(node, { check: "typography", property: `font-family of ${label}`, expected: run.family, actual, delta: null, severity: "fail", hint: fix });
		}
		if (run.italic !== undefined) {
			const actual = mostCommon(part.map((r) => r.italic));
			if (actual !== run.italic) add(node, { check: "typography", property: `font-style of ${label}`, expected: run.italic ? "italic" : "normal", actual: actual ? "italic" : "normal", delta: null, severity: "fail", hint: fix });
		}
		if (run.decoration !== undefined) {
			const want = DECORATION_CSS[run.decoration] ?? "none";
			const actual = mostCommon(part.map((r) => r.decoration));
			if (want === "none" ? actual !== "none" : !actual.includes(want)) add(node, { check: "typography", property: `text-decoration of ${label}`, expected: want, actual, delta: null, severity: "fail", hint: fix });
		}
		if (run.color) {
			const actual = part.find((r) => r.color)?.color;
			if (actual && colorFails(run.color, actual, tol).fails) add(node, { check: "typography", property: `color of ${label}`, expected: toHex(run.color), actual: toHex(actual), delta: null, severity: "fail", hint: fix });
		}
	}
	if (unverified.length) {
		add(node, {
			check: "typography",
			property: "styled parts of the text",
			expected: unverified.join(", "),
			actual: "not checked: the text differs from the design around these parts",
			delta: null,
			severity: "warn",
			hint: "Render the design's sample text for the check, or compare these parts by eye in the crops.",
		});
	}
};

/** "#292F35" or "#292F35CC" → { r, g, b, a }; null for anything else. */
const hexToRgba = (hex) => {
	const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(hex ?? "");
	if (!m) return null;
	const n = parseInt(m[1], 16);
	return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: m[2] ? round(parseInt(m[2], 16) / 255, 3) : 1 };
};

/**
 * Severity, check and hint of a color finding. Without a token matcher: the raw value. With one: the token class,
 * or the nearest token and what to do when none matches; the page using the near token is design drift.
 * @param {TokenMatcher | null} tokens
 * @param {"text" | "bg" | "border"} use
 * @param {string} cssProperty
 * @param {{ r: number, g: number, b: number, a: number }} expected
 * @param {{ r: number, g: number, b: number, a: number }} actual
 * @param {number} dE
 */
const colorAdvice = (tokens, use, cssProperty, expected, actual, dE, tol) => {
	const css = rgbaToCss(expected);
	const plain = { severity: /** @type {const} */ ("fail"), hint: `Set ${cssProperty}: ${css} (ΔE ${round(dE, 1)}).` };
	if (!tokens) return plain;
	const match = tokens.matchColor(use, expected);
	const best = match.classes[0];
	const token = { kind: match.kind, property: cssProperty, figma: toHex(expected), classes: match.classes.map((c) => c.class) };
	if (match.kind === "exact" && best) {
		return { ...plain, token, hint: `Set ${cssProperty}: ${css} (${best.class}${best.source ? `, ${best.source}` : ""}). Now ΔE ${round(dE, 1)}.` };
	}
	const used = match.kind === "near" ? match.classes.filter((c) => hexToRgba(c.hex) && !colorFails(hexToRgba(c.hex), actual, tol).fails) : [];
	if (used.length) {
		const sources = describeSources(used);
		return {
			severity: tokens.policy?.driftAsWarn === false ? "fail" : "warn",
			...(tokens.policy?.driftAsWarn === false ? {} : { check: "drift" }),
			token: { ...token, drift: true },
			hint: `Figma ${toHex(expected)} has no token; the page uses ${toHex(actual)} = ${describeClasses(used)}${sources ? ` (${sources})` : ""}. Design drift: keep the token and mention it in the hand-off, or ask the designer.`,
		};
	}
	const nearest = best ? `nearest ${best.class} ${best.hex ?? ""}${best.deltaE !== undefined ? ` (ΔE ${round(best.deltaE, 1)})` : ""}`.replace(/ {2,}/g, " ") : "no token is close";
	const advice =
		tokens.policy?.arbitrary === "forbid"
			? "Ask the designer, and list it under Missing tokens (team rule forbids arbitrary values)."
			: `Ask the designer, or use the arbitrary value ${arbitraryClass(cssProperty, css)}.`;
	return { ...plain, token, hint: `No exact token for ${toHex(expected)}; ${nearest}. ${advice} Now ΔE ${round(dE, 1)} from the page.` };
};

/** @param {SpecNode} node @param {{ tokens: TokenMatcher | null, i18n: any }} ctx */
const checkText = (node, el, tol, add, ctx) => {
	const t = node.text;
	const f = el.font;
	const famExpected = normalizeFamily(t.family);
	const famActual = normalizeFamily(f.families[0]);
	if (famExpected !== famActual) {
		add(node, {
			check: "typography",
			property: "font-family",
			expected: t.family,
			actual: f.families.join(", "),
			delta: null,
			severity: "fail",
			hint: `Use the "${t.family}" font for this text (load it in the project; next/font names are fine).`,
		});
	} else if (!f.loaded) {
		add(node, {
			check: "typography",
			property: "font-loading",
			expected: `"${t.family}" ${t.weight} loaded`,
			actual: "fallback font rendered",
			delta: null,
			severity: "fail",
			hint: `No loaded font face "${t.family}" with weight ${t.weight}: the browser draws a fallback font. Import this family with this weight.`,
		});
	}
	if (t.weight !== f.weight) {
		add(node, { check: "typography", property: "font-weight", expected: String(t.weight), actual: String(f.weight), delta: Math.abs(t.weight - f.weight), severity: "fail", hint: `Set font-weight: ${t.weight}.` });
	}
	// Collected since kit 0.1.8; an older measurement has no style and is not judged.
	if (f.style !== undefined) {
		const wantItalic = t.italic ?? /italic|oblique/i.test(t.style ?? "");
		const isItalic = /italic|oblique/.test(f.style);
		if (wantItalic !== isItalic) {
			add(node, { check: "typography", property: "font-style", expected: wantItalic ? "italic" : "normal", actual: isItalic ? "italic" : "normal", delta: null, severity: "fail", hint: `Set font-style: ${wantItalic ? "italic" : "normal"}.` });
		}
	}
	if (Math.abs(t.size - f.size) > tol.fontSize) {
		add(node, { check: "typography", property: "font-size", expected: fmt(t.size), actual: fmt(f.size), delta: round(Math.abs(t.size - f.size)), severity: "fail", hint: `Set font-size: ${fmt(t.size)}.` });
	}
	if (f.lineHeight === null) {
		add(node, {
			check: "typography",
			property: "line-height",
			expected: fmt(t.lineHeight),
			actual: "normal",
			delta: null,
			severity: "fail",
			hint: `Set line-height: ${fmt(t.lineHeight)} explicitly; "normal" depends on font metrics and never matches Figma.`,
		});
	} else if (Math.abs(t.lineHeight - f.lineHeight) > tol.lineHeight) {
		add(node, { check: "typography", property: "line-height", expected: fmt(t.lineHeight), actual: fmt(f.lineHeight), delta: round(Math.abs(t.lineHeight - f.lineHeight)), severity: "fail", hint: `Set line-height: ${fmt(t.lineHeight)}.` });
	}
	if (Math.abs(t.letterSpacing - f.letterSpacing) > tol.letterSpacing) {
		const em = t.size ? round(t.letterSpacing / t.size, 4) : 0;
		add(node, {
			check: "typography",
			property: "letter-spacing",
			expected: fmt(t.letterSpacing),
			actual: fmt(f.letterSpacing),
			delta: round(Math.abs(t.letterSpacing - f.letterSpacing), 3),
			severity: "fail",
			hint: `Set letter-spacing: ${fmt(t.letterSpacing)} (= ${em}em). Figma percent ÷ 100 = em.`,
		});
	}
	if (t.color) {
		const c = colorFails(t.color, f.color, tol);
		if (c.fails) {
			add(node, { check: "typography", property: "color", expected: toHex(t.color), actual: toHex(f.color), delta: round(c.dE, 2), ...colorAdvice(ctx.tokens, "text", "color", t.color, f.color, c.dE, tol) });
		}
	}
	const expectedCase = CASE_CSS[t.textCase] ?? "none";
	const figmaText = cleanText(applyCase(t.characters, t.textCase));
	const domText = cleanText(applyCase(el.text, f.transform));
	if (textKey(figmaText) !== textKey(domText)) {
		const sameIgnoringCase = textKey(figmaText).toLowerCase() === textKey(domText).toLowerCase();
		add(node, {
			check: sameIgnoringCase ? "typography" : "content",
			property: sameIgnoringCase ? "text-transform" : "text",
			expected: sameIgnoringCase ? expectedCase : `"${figmaText.slice(0, 80)}"`,
			actual: sameIgnoringCase ? f.transform : `"${domText.slice(0, 80)}"`,
			delta: null,
			severity: sameIgnoringCase ? "fail" : "warn",
			hint: sameIgnoringCase
				? `Set text-transform: ${expectedCase}.`
				: `Text differs from Figma (real data, or a copy change).${ctx.i18n ? ` ${describeContent(ctx.i18n, { figmaText, pageText: domText })}` : " Translated text is changed in the translation tool, not in code: report it, do not edit it."}`,
		});
	}
	const wantDecoration = t.decoration === "UNDERLINE" ? "underline" : t.decoration === "STRIKETHROUGH" ? "line-through" : "none";
	if (!f.decoration.includes(wantDecoration) && !(wantDecoration === "none" && f.decoration === "none")) {
		add(node, { check: "typography", property: "text-decoration", expected: wantDecoration, actual: f.decoration, delta: null, severity: "fail", hint: `Set text-decoration-line: ${wantDecoration}.` });
	}
	// Several lines: the CSS value decides. One line: only the place of the text inside its element shows the alignment,
	// so a centered label that sits left is found, and a flex-centered one passes whatever text-align says.
	if (t.autoResize !== "WIDTH_AND_HEIGHT") {
		const wrapped = t.lines > 1 || el.lineCount > 1;
		const left = el.textBox ? el.textBox.x - (el.box.x + el.padding.left + el.border.left.width) : 0;
		const right = el.textBox ? el.box.x + el.box.width - el.padding.right - el.border.right.width - (el.textBox.x + el.textBox.width) : 0;
		const expectedAlign = ALIGN_CSS[t.align]?.[0] ?? t.align;
		const misplaced = {
			LEFT: Math.abs(left) > tol.position,
			RIGHT: Math.abs(right) > tol.position,
			CENTER: Math.abs(left - right) > tol.position * 2,
		}[t.align];
		const wrongOneLine = !wrapped && el.textBox && left + right > tol.position && misplaced;
		if (wrapped ? !ALIGN_CSS[t.align]?.includes(f.align) : wrongOneLine) {
			add(node, {
				check: "typography",
				property: "text-align",
				expected: expectedAlign,
				actual: wrapped ? f.align : `${f.align}: text starts ${fmt(left)} from the left edge and ends ${fmt(right)} from the right edge`,
				delta: null,
				severity: "fail",
				hint: `Set text-align: ${expectedAlign}.`,
			});
		}
	}
	const rules = cssHints(node, undefined).css;
	// Figma "Truncate text": the lines past the limit are cut with an ellipsis. Without a clamp in CSS the text runs on,
	// the box grows, and the size finding would point at the font instead.
	const cut = (f.lineClamp !== undefined && f.lineClamp !== "none") || (f.textOverflow === "ellipsis" && /nowrap|pre$/.test(f.whiteSpace ?? ""));
	if ((t.truncate || t.maxLines) && f.lineClamp !== undefined && !cut && el.lineCount > t.lines) {
		const clamp = rules.filter((x) => /line-clamp|text-overflow|-webkit-box|overflow: hidden|white-space: nowrap/.test(x)).join("; ");
		add(node, {
			check: "typography",
			property: "wrapping",
			expected: `at most ${t.lines} line(s), cut with an ellipsis (Figma "Truncate text")`,
			actual: `${el.lineCount} lines, not cut`,
			delta: null,
			severity: "fail",
			hint: `Figma truncates this text. Add ${clamp || `-webkit-line-clamp: ${t.lines} with display: -webkit-box, -webkit-box-orient: vertical and overflow: hidden`}.`,
		});
	}
	// A fixed-height text box taller than its lines: Figma places the text by its vertical alignment. The element box
	// matches either way and the pixel gate masks text, so only the place of the first line shows it.
	const fixedBox = t.autoResize === "NONE" || t.autoResize === "TRUNCATE";
	const figmaFree = node.box.height - t.lines * t.lineHeight;
	if (fixedBox && node.rotation === undefined && el.textBox && f.lineHeight && el.display !== "inline" && el.lineCount === t.lines && figmaFree > 2) {
		// The range box is the glyph area; the line box around it is line-height tall with the leading split in two halves.
		const glyphs = el.textBox.height - (el.lineCount - 1) * f.lineHeight;
		const firstLine = el.textBox.y - (f.lineHeight - glyphs) / 2 - el.box.y;
		const free = el.box.height - el.lineCount * f.lineHeight;
		const wanted = t.verticalAlign === "CENTER" ? free / 2 : t.verticalAlign === "BOTTOM" ? free : 0;
		if (Math.abs(firstLine - wanted) > Math.max(2, tol.position * 2)) {
			const rule = rules.find((x) => x.startsWith("padding-top"));
			add(node, {
				check: "typography",
				property: "vertical-align",
				expected: `${t.verticalAlign.toLowerCase()}: text starts ${fmt(wanted)} below the top of its ${fmt(el.box.height)} box`,
				actual: `text starts ${fmt(firstLine)} below the top`,
				delta: round(Math.abs(firstLine - wanted)),
				severity: "fail",
				hint: rule ? `The Figma text box is taller than its text and aligns it to the ${t.verticalAlign.toLowerCase()}. Use ${rule} with box-sizing: border-box.` : "The Figma text box is taller than its text and keeps it at the top: remove the vertical centering (padding, flex alignment) from this element.",
			});
		}
	}
	// List markers are drawn by Figma and are not in the text, so the content check cannot miss them.
	if (t.list && el.list && (el.list.items === 0 || el.list.marker === "none")) {
		add(node, {
			check: "typography",
			property: "list",
			expected: `${t.list === "ORDERED" ? "numbered" : "bulleted"} list with markers`,
			actual: el.list.items === 0 ? "no <li> elements" : "list-style-type: none",
			delta: null,
			severity: "warn",
			hint: `Figma shows this text as a ${t.list === "ORDERED" ? "numbered" : "bulleted"} list. Render one <li> per line inside <${t.list === "ORDERED" ? "ol" : "ul"}> with visible markers (or draw the markers yourself and compare with the reference).`,
		});
	}
	// Specs from an older kit still carry Figma's in-paragraph line break (U+2028) as it came.
	const hardLines = t.characters.split(String.fromCharCode(0x2028)).join("\n").split("\n").length;
	if (t.autoResize === "WIDTH_AND_HEIGHT" && el.lineCount > hardLines) {
		add(node, {
			check: "typography",
			property: "wrapping",
			expected: `${hardLines} line(s) (auto width, explicit line breaks only)`,
			actual: `${el.lineCount} lines`,
			delta: null,
			severity: "fail",
			hint: "Figma text is auto-width and never wraps. Add white-space: nowrap or give the container the Figma width.",
		});
	}
	checkRuns(node, el, tol, add);
};

/** @param {SpecNode} node */
const checkPaint = (node, el, tol, add, hint, ctx) => {
	const solids = node.fills.filter((f) => f.type === "solid").map((f) => f.color);
	const hasGradient = node.fills.some((f) => f.type === "gradient");
	const hasImage = node.fills.some((f) => f.type === "image");
	const actual = el.background.color;
	if (hasImage) {
		if (!el.isImage) {
			add(node, { check: "paint", property: "image", expected: "image", actual: `<${el.tag}> without image`, delta: null, severity: "fail", hint: "Render the exported image (pixel-perfect spec --assets) with <img> and object-fit: cover, sized to the node box." });
		} else if (el.tag === "img" || el.innerImage) {
			const fill = node.fills.find((f) => f.type === "image");
			const want = fill && fill.type === "image" && fill.scaleMode === "FIT" ? "contain" : "cover";
			if (el.objectFit !== want && !(want === "cover" && el.objectFit === "fill")) {
				add(node, { check: "paint", property: "object-fit", expected: want, actual: el.objectFit, delta: null, severity: "fail", hint: `Figma image scale mode is ${fill?.scaleMode}: use object-fit: ${want}.` });
			}
		}
		if (el.isImage && !el.imageComplete) {
			add(node, { check: "paint", property: "image", expected: "loaded image", actual: "broken or not loaded", delta: null, severity: "fail", hint: "The image did not load. Check the src path." });
		}
		return;
	}
	if (hasGradient && !/gradient\(/.test(el.background.image)) {
		add(node, { check: "paint", property: "background-image", expected: "gradient", actual: el.background.image, delta: null, severity: "fail", hint: hint.css });
	} else if (hasGradient) {
		// The top Figma gradient (last in the list) is the first CSS background layer.
		const top = /** @type {any} */ ([...node.fills].reverse().find((f) => f.type === "gradient"));
		const rule = hint.css.split("; ").find((x) => x.startsWith("background-image")) ?? hint.css;
		const fn = { linear: "linear-gradient", radial: "radial-gradient", angular: "conic-gradient" }[top.kind];
		// A spec from an older kit has no angle: only the kind of gradient can be compared then.
		const dom = top.kind === "linear" && typeof top.angle === "number" ? parseLinearGradient(el.background.image, el.box) : null;
		if (fn && !el.background.image.includes(`${fn}(`)) {
			add(node, { check: "paint", property: "background-image", expected: `${fn}(…)`, actual: el.background.image.slice(0, 120), delta: null, severity: "fail", hint: `Figma has a ${top.kind} gradient here. Use ${rule}` });
		} else if (dom) {
			const apart = (a, b) => Math.abs(((((a - b) % 360) + 540) % 360) - 180);
			// The same gradient can be written the other way round: the opposite angle with the stops reversed.
			const lastStop = top.stops[top.stops.length - 1]?.color;
			const reversed = apart(dom.angle, top.angle + 180) <= 5 && dom.first && lastStop && !colorFails(lastStop, dom.first, tol).fails;
			if (apart(dom.angle, top.angle) > 5 && !reversed) {
				add(node, { check: "paint", property: "gradient-angle", expected: `${top.angle}deg`, actual: `${round(dom.angle, 1)}deg`, delta: round(apart(dom.angle, top.angle), 1), severity: "fail", hint: `The gradient runs in another direction than in Figma. Use ${rule}` });
			}
		}
	}
	if (solids.length) {
		const expected = composite(solids);
		const c = colorFails(expected, actual, tol);
		if (c.fails) {
			add(node, {
				check: "paint",
				property: "background-color",
				expected: toHex(expected),
				actual: toHex(actual),
				delta: round(c.dE, 2),
				...colorAdvice(ctx.tokens, "bg", "background-color", expected, actual, c.dE, tol),
			});
		}
	} else if (!hasGradient && actual.a > 0.05 && node.kind !== "root") {
		add(node, {
			check: "paint",
			property: "background-color",
			expected: "none",
			actual: toHex(actual),
			delta: null,
			severity: "warn",
			hint: "Figma has no fill here. Remove the background unless it is intentional.",
		});
	}
};

/** @param {SpecNode} node */
const checkStroke = (node, el, tol, add, hint) => {
	const s = node.strokes;
	const rings = el.boxShadow.filter(isRing);
	const sides = /** @type {const} */ (["top", "right", "bottom", "left"]);
	if (s?.paint === "gradient") {
		add(node, {
			check: "stroke",
			property: "gradient-stroke",
			expected: "gradient stroke",
			actual: "not measured",
			delta: null,
			severity: "warn",
			hint: "Figma stroke is a gradient; a CSS border cannot be one (use border-image or a masked pseudo-element). Compare it by eye in the crops.",
		});
		return;
	}
	if (!s) {
		for (const side of sides) {
			if (el.border[side].width > tol.borderWidth && el.border[side].color.a > 0.05) {
				add(node, { check: "stroke", property: `border-${side}`, expected: "none", actual: `${fmt(el.border[side].width)} ${toHex(el.border[side].color)}`, delta: el.border[side].width, severity: "fail", hint: `Figma has no stroke here. Remove border-${side}.` });
			}
		}
		return;
	}
	/** @type {any[]} */
	const sideFails = [];
	const addSide = (v) => sideFails.push(v);
	/** Sides whose border has the right width and color but is solid where Figma has dashes. */
	const solidSides = [];
	for (const side of sides) {
		const want = s.weights[side];
		const b = el.border[side];
		if (!want) {
			if (b.width > tol.borderWidth && b.color.a > 0.05) {
				add(node, { check: "stroke", property: `border-${side}`, expected: "none", actual: fmt(b.width), delta: b.width, severity: "fail", hint: `Figma has no stroke on the ${side} side. Remove border-${side}.` });
			}
			continue;
		}
		const viaBorder = Math.abs(b.width - want) <= tol.borderWidth && !colorFails(s.color, b.color, tol).fails;
		const viaOutline = Math.abs(el.outline.width - want) <= tol.borderWidth && !colorFails(s.color, el.outline.color, tol).fails;
		const viaRing = rings.some((r) => Math.abs(r.spread - want) <= tol.borderWidth && !colorFails(s.color, r.color, tol).fails);
		// A CENTER stroke is half inside and half outside: the inset and the outset ring of width/2 that the hint suggests.
		const halfRing = (inset) => rings.some((r) => r.inset === inset && Math.abs(r.spread - want / 2) <= tol.borderWidth && !colorFails(s.color, r.color, tol).fails);
		const viaHalfRings = s.align === "CENTER" && halfRing(true) && halfRing(false);
		// One side of a stroke that takes no layout space is drawn as a hard one-axis shadow ("0 1px 0 0 C" = bottom edge).
		const edgeOn = (inset, width) =>
			el.boxShadow.some((shadow) => {
				const edge = edgeShadowSide(shadow);
				return Boolean(edge) && edge.side === side && shadow.inset === inset && Math.abs(edge.width - width) <= tol.borderWidth && !colorFails(s.color, shadow.color, tol).fails;
			});
		const viaEdge = s.align === "INSIDE" ? edgeOn(true, want) : s.align === "OUTSIDE" ? edgeOn(false, want) : edgeOn(true, want / 2) && edgeOn(false, want / 2);
		if (viaBorder || viaOutline || viaRing || viaHalfRings || viaEdge) {
			if (s.dashed && viaBorder && b.style === "solid") solidSides.push(side);
			continue;
		}
		const actual = b.width ? `${fmt(b.width)} ${toHex(b.color)}` : el.outline.width ? `outline ${fmt(el.outline.width)} ${toHex(el.outline.color)}` : "none";
		addSide({
			check: "stroke",
			property: `stroke-${side}`,
			expected: `${fmt(want)} ${toHex(s.color)} (${s.align})`,
			actual,
			delta: null,
			severity: "fail",
			hint: s.align === "INSIDE" ? `Use border-${side}: ${fmt(want)} solid ${rgbaToCss(s.color)} with box-sizing: border-box.` : `Figma stroke is ${s.align}. ${hint.css.split("; ").find((x) => x.startsWith("outline") || x.startsWith("box-shadow")) ?? hint.css}`,
		});
	}
	const stroked = sides.filter((side) => s.weights[side]);
	if (sideFails.length > 1 && sideFails.length === stroked.length && sideFails.every((v) => v.actual === sideFails[0].actual)) {
		add(node, { ...sideFails[0], property: "stroke", hint: sideFails[0].hint.replace(/border-(top|right|bottom|left)/, "border") });
	} else {
		for (const v of sideFails) add(node, v);
	}
	if (solidSides.length) {
		add(node, { check: "stroke", property: "border-style", expected: "dashed", actual: "solid", delta: null, severity: "fail", hint: "Figma stroke is dashed: add border-style: dashed (border-dashed)." });
	}
};

/** @param {SpecNode} node */
const checkRadius = (node, el, tol, add) => {
	const names = ["top-left", "top-right", "bottom-right", "bottom-left"];
	const uniform = node.radius.every((r) => r === node.radius[0]) && el.radius.every((r) => r === el.radius[0]);
	if (uniform) {
		const expected = effectiveRadius(node.radius[0], node.box);
		const actual = effectiveRadius(el.radius[0], el.box);
		if (Math.abs(expected - actual) > tol.radius) {
			const r = node.radius[0];
			add(node, {
				check: "radius",
				property: "border-radius",
				expected: fmt(r),
				actual: fmt(el.radius[0]),
				delta: round(Math.abs(expected - actual)),
				severity: "fail",
				hint: `Set border-radius: ${fmt(r >= Math.min(node.box.width, node.box.height) / 2 ? 9999 : r)}.`,
			});
		}
		return;
	}
	node.radius.forEach((r, i) => {
		const expected = effectiveRadius(r, node.box);
		const actual = effectiveRadius(el.radius[i], el.box);
		if (Math.abs(expected - actual) > tol.radius) {
			add(node, {
				check: "radius",
				property: `border-${names[i]}-radius`,
				expected: fmt(r),
				actual: fmt(el.radius[i]),
				delta: round(Math.abs(expected - actual)),
				severity: "fail",
				hint: `Set border-${names[i]}-radius: ${fmt(r >= Math.min(node.box.width, node.box.height) / 2 ? 9999 : r)}.`,
			});
		}
	});
};

/** @param {SpecNode} node */
const checkShadows = (node, el, tol, add, hint) => {
	// The effects of an icon or illustration are drawn inside its exported file, not by CSS on the element.
	if (node.kind === "asset") return;
	const isText = node.kind === "text";
	const expected = node.effects.filter((e) => e.type === "drop-shadow" || e.type === "inner-shadow");
	// filter: drop-shadow() draws the same shadow as box-shadow, and for a layer without a fill of its own (a group)
	// it is the only correct one: the shadow follows the content. Both are accepted; a filter shadow has no spread.
	const actualList = isText ? el.font.textShadow : [...el.boxShadow.filter((s) => !isRing(s) || s.blur > 0), ...parseDropShadows(el.filter)];
	const remaining = [...actualList];
	const property = isText ? "text-shadow" : "box-shadow";
	// text-shadow has no spread value and no inset.
	const spreadOf = (shadow) => (isText || shadow.fromFilter ? 0 : shadow.spread);
	// A hard one-axis shadow in the stroke's color is one side of that stroke (see checkStroke), not an extra shadow.
	const isStrokeEdge = (shadow) => Boolean(node.strokes && edgeShadowSide(shadow)) && !colorFails(node.strokes.color, shadow.color, tol).fails;
	const describe = (shadow, color) => `${shadow.inset ? "inset " : ""}${[shadow.x, shadow.y, shadow.blur, ...(isText ? [] : [shadow.spread])].map(fmt).join(" ")} ${color}`;
	for (const e of expected) {
		const inset = e.type === "inner-shadow";
		let bestIndex = -1;
		let bestScore = Number.POSITIVE_INFINITY;
		remaining.forEach((a, i) => {
			if (a.inset !== inset) return;
			const score = Math.abs(a.x - e.x) + Math.abs(a.y - e.y) + Math.abs(a.blur - e.blur) + Math.abs(spreadOf(a) - spreadOf(e));
			if (score < bestScore) {
				bestScore = score;
				bestIndex = i;
			}
		});
		const label = describe({ ...e, inset }, toHex(e.color));
		if (bestIndex < 0) {
			const rules = hint.css.split("; ");
			add(node, { check: "shadow", property, expected: label, actual: "none", delta: null, severity: "fail", hint: rules.find((x) => x.startsWith(property)) ?? rules.find((x) => x.startsWith("filter: drop-shadow")) ?? `Add ${property}: ${describe({ ...e, inset }, rgbaToCss(e.color))}` });
			continue;
		}
		const a = remaining.splice(bestIndex, 1)[0];
		const geomOff = [a.x - e.x, a.y - e.y, a.blur - e.blur, spreadOf(a) - spreadOf(e)].some((d) => Math.abs(d) > tol.shadow);
		const colorOff = colorFails(e.color, a.color, { ...tol, colorDeltaE: tol.colorDeltaE * 2 }).fails;
		if (geomOff || colorOff) {
			add(node, {
				check: "shadow",
				property,
				expected: label,
				actual: describe(a, toHex(a.color)),
				delta: null,
				severity: "fail",
				hint: `Use ${property}: ${describe({ ...e, inset }, rgbaToCss(e.color))}.`,
			});
		}
	}
	for (const extra of remaining) {
		// A filter shadow was never judged as an extra one (it may belong to an icon inside); stroke edges are strokes.
		if (extra.fromFilter || isStrokeEdge(extra)) continue;
		add(node, { check: "shadow", property, expected: "none", actual: describe(extra, toHex(extra.color)), delta: null, severity: "fail", hint: "Figma has no such shadow. Remove it." });
	}
	for (const e of node.effects) {
		const blurOf = (value) => {
			const m = /blur\(([\d.]+)px\)/.exec(value ?? "");
			return m ? Number(m[1]) : null;
		};
		// Figma blur radius B renders like CSS blur(B/2).
		if (e.type === "layer-blur") {
			const actual = blurOf(el.filter);
			if (actual === null || Math.abs(actual - e.blur / 2) > tol.shadow) {
				add(node, { check: "shadow", property: "filter", expected: `blur(${fmt(e.blur / 2)})`, actual: el.filter, delta: null, severity: "fail", hint: `Use filter: blur(${fmt(e.blur / 2)}) (Figma layer blur ${e.blur} ÷ 2).` });
			}
		}
		if (e.type === "background-blur") {
			const actual = blurOf(el.backdropFilter);
			if (actual === null || Math.abs(actual - e.blur / 2) > tol.shadow) {
				add(node, { check: "shadow", property: "backdrop-filter", expected: `blur(${fmt(e.blur / 2)})`, actual: el.backdropFilter, delta: null, severity: "fail", hint: `Use backdrop-filter: blur(${fmt(e.blur / 2)}) (Figma background blur ${e.blur} ÷ 2).` });
			}
		}
	}
};
