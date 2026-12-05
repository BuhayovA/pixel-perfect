import { findConfigFile } from "../config.mjs";
import { ConfigError, readJson } from "../util.mjs";
import { cssHints, rgbaToCss } from "./css-hints.mjs";
import { classifyNode, nodeMatchContext } from "./token-match.mjs";

/** @typedef {import("./normalize.mjs").SpecNode} SpecNode */

/**
 * pp.config.json "components": { "<Figma component or set name>": { "import": "@/components/ui/button", "name": "Button" } }.
 * Keys compare case-insensitively and trimmed, because designers rename layers freely.
 * @returns {Map<string, { figmaName: string, import: string, name: string }>}
 */
export const parseComponentMap = (raw) => {
	const map = new Map();
	if (raw === undefined || raw === null) return map;
	if (typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError('"components" must be an object: { "<Figma component name>": { "import": "...", "name": "..." } }.');
	for (const [figmaName, entry] of Object.entries(raw)) {
		if (!entry || typeof entry.import !== "string" || typeof entry.name !== "string" || !entry.import || !entry.name) {
			throw new ConfigError(`components["${figmaName}"] needs string "import" and "name", for example { "import": "@/components/ui/button", "name": "Button" }.`);
		}
		map.set(figmaName.trim().toLowerCase(), { figmaName, import: entry.import, name: entry.name });
	}
	return map;
};

/** Reads the map from the nearest pp.config.json, so callers that only have a spec still get the hints. */
export const loadComponentMap = () => {
	const file = findConfigFile();
	return file ? parseComponentMap(readJson(file).components) : new Map();
};

/**
 * Project component for an instance node, or null. The set name wins over the variant name, because a map entry is
 * written per component ("Button"), not per variant ("Size=lg, State=hover"). Without componentSetName/componentName
 * on the spec node, only the layer name of an INSTANCE can match.
 * @param {SpecNode} node
 * @param {ReturnType<typeof parseComponentMap>} components
 */
export const findComponentHint = (node, components) => {
	if (!components.size) return null;
	const anyNode = /** @type {any} */ (node);
	const names = [anyNode.componentSetName, anyNode.componentName, node.type === "INSTANCE" ? node.name : undefined];
	for (const name of names) {
		const hint = typeof name === "string" ? components.get(name.trim().toLowerCase()) : undefined;
		if (hint) return hint;
	}
	return null;
};

const describe = (node) => {
	const b = node.box;
	const parts = [`${node.type}`, node.kind, `${b.width}×${b.height} @ ${b.x},${b.y}`];
	if (node.text) {
		const t = node.text;
		parts.push(`${t.family} ${t.weight} ${t.size}/${t.lineHeight}${t.letterSpacing ? ` ls ${t.letterSpacing}px` : ""}`);
		if (t.color) parts.push(rgbaToCss(t.color));
	}
	if (node.styleNames.length) parts.push(`style: ${node.styleNames.join(", ")}`);
	return parts.join(" · ");
};

/**
 * Names of the node's Figma text styles. A text layer also carries the name of its color style ("Text/Caption"),
 * which must not pick a typography variant. A spec from an older kit has no style kinds: all names are tried then.
 * @param {SpecNode} node
 * @returns {string[]}
 */
export const textStyleNames = (node) => (node.styleKinds ? node.styleNames.filter((_, i) => node.styleKinds?.[i] === "TEXT") : node.styleNames);

/** Typography variant for a text node: the first of its Figma text style names that maps. */
export const findTypographyHint = (node, typography) => {
	if (!typography || !node.text) return null;
	for (const styleName of textStyleNames(node)) {
		const match = typography.matchStyle(styleName);
		if (match) return { ...match, styleName };
	}
	return null;
};

/** Values the typography component sets, so their own classes are not suggested next to it. */
const TYPOGRAPHY_PROPERTIES = new Set(["font-size", "line-height", "letter-spacing"]);

const valueLabel = (value) => `${value.property} ${value.figma}`;

/** About 30 thousand tokens: past this an agent should not read spec.md in one go. */
const LARGE_SPEC_CHARS = 120_000;

/** "max-w-container-m / max-w-modal-sm = 606px (+2px)" or "text-text-primary = #292F35 (ΔE 1.04)": the closest classes. */
const nearestText = (value) => {
	const best = value.classes[0];
	const ties = value.classes.filter((c) => ("px" in c && "px" in best ? c.px === best.px : "hex" in c && "hex" in best && c.hex === best.hex)).slice(0, 3);
	const names = ties.map((c) => c.class).join(" / ");
	if ("px" in best) return `${names} = ${best.px}px (${best.delta > 0 ? "+" : ""}${best.delta}px)`;
	return `${names} = ${best.hex} (ΔE ${best.deltaE})`;
};

/**
 * The node's classified values without those another class already covers: the typography component sets font size,
 * line-height and letter-spacing; text-xl also sets line-height 28px.
 * @param {SpecNode} node
 * @param {SpecNode | undefined} parent
 * @param {import("./token-match.mjs").TokenMatcher} matcher
 */
export const nodeTokenValues = (node, parent, matcher) => {
	const typography = findTypographyHint(node, matcher.typography);
	const classified = classifyNode(node, parent, matcher).filter((v) => !(typography && TYPOGRAPHY_PROPERTIES.has(v.property)));
	const fontSize = classified.find((v) => v.property === "font-size" && v.kind === "exact");
	const best = /** @type {import("./token-match.mjs").LengthClass | undefined} */ (fontSize?.classes[0]);
	// text-sm with another line-height than the node's does not cover the line-height: that value keeps its own class.
	const covered = new Set(Object.keys(best?.also ?? {}).filter((property) => !best?.overrides?.includes(property)));
	return { values: classified.filter((v) => !covered.has(v.property)), typography };
};

/**
 * Exact color tokens that cannot be told apart by value: the same color, the same source, and no name that fits the
 * use better than the others. Empty when the best token is the clear one.
 * @param {import("./token-match.mjs").ClassifiedValue} value
 * @returns {import("./token-match.mjs").ColorClass[]}
 */
export const equalColorTokens = (value) => {
	if (value.kind !== "exact" || !value.use) return [];
	const classes = /** @type {import("./token-match.mjs").ColorClass[]} */ (value.classes);
	const best = classes[0];
	if (!best || best.byStyle || best.misuse) return [];
	const same = classes.filter((c) => c.deltaE === best.deltaE && c.source === best.source && !c.misuse);
	return same.length > 1 ? same.slice(0, 4) : [];
};

/**
 * tokens:, near:, no token: and component: lines of one node.
 * @param {SpecNode} node
 * @param {SpecNode | undefined} parent
 * @param {import("./token-match.mjs").TokenMatcher} matcher
 * @returns {string[]}
 */
export const tokenLines = (node, parent, matcher) => {
	const { values, typography } = nodeTokenValues(node, parent, matcher);
	// Exact tokens are already in the `tw:` line; only what needs a decision gets its own line (short: spec.md is read by the agent).
	const lines = [];
	const forbid = matcher.policy.arbitrary === "forbid";
	const near = values.filter((v) => v.kind === "near");
	if (near.length) lines.push(`near: ${near.map((v) => `${valueLabel(v)} → ${nearestText(v)}`).join("; ")}`);
	const none = values.filter((v) => v.kind === "none");
	if (forbid && none.length) lines.push(`no token: ${none.map((v) => valueLabel(v)).join(", ")}`);
	// The value alone cannot choose between tokens with one color, and says nothing about a token named for another use.
	const choices = values.map((v) => ({ v, same: equalColorTokens(v) })).filter((x) => x.same.length);
	if (choices.length) lines.push(`same value: ${choices.map(({ v, same }) => `${valueLabel(v)} → ${same.map((c) => c.class).join(" | ")}`).join("; ")}`);
	const misused = values.flatMap((v) => {
		const best = /** @type {import("./token-match.mjs").ColorClass | undefined} */ (v.kind === "exact" && v.use ? v.classes[0] : undefined);
		return best?.misuse ? [`${valueLabel(v)} → ${best.class} is a ${best.misuse === "bg" ? "background" : best.misuse} token by its name`] : [];
	});
	if (misused.length) lines.push(`other role: ${misused.join("; ")}`);
	if (typography) {
		const { component, prop } = /** @type {NonNullable<typeof matcher.typography>} */ (matcher.typography);
		const weight = typography.weightSuffix ? ` The style name ends in "${typography.weightSuffix}" and no such variant exists: check the weight and keep the font-weight class if the variant does not set it.` : "";
		lines.push(
			`component: \`<${component} ${prop}="${typography.variant}">\`${typography.via === "override" ? " (overrides file)" : ""}${weight}`,
		);
	} else if (matcher.typography && node.text && textStyleNames(node).length) {
		lines.push(`component: no ${matcher.typography.component} variant for style ${textStyleNames(node).map((n) => `"${n}"`).join(", ")}`);
	}
	return lines;
};

/**
 * One block per node, grouped by the root's direct children.
 * @param {{ frame: { name: string, id: string, url: string, width: number, height: number, fileVersion: string }, nodes: SpecNode[] }} spec
 * @param {{ components?: ReturnType<typeof parseComponentMap>, tokens?: import("./token-match.mjs").TokenMatcher | null }} [options]
 *   project component map (defaults to pp.config.json) and the token matcher (no token lines without it)
 */
export const renderSpecMarkdown = (spec, options = {}) => {
	const components = options.components ?? loadComponentMap();
	const matcher = options.tokens ?? null;
	const byId = new Map(spec.nodes.map((n) => [n.id, n]));
	const root = spec.nodes[0];
	const near = matcher ? `${matcher.policy.nearPx}px / ΔE ${matcher.policy.nearDeltaE}` : "";
	const lines = [
		`# Spec: ${spec.frame.name}`,
		"",
		`Figma: ${spec.frame.url}  (file version ${spec.frame.fileVersion})`,
		`Frame: ${spec.frame.width}×${spec.frame.height}px. All boxes are relative to the frame's top-left corner.`,
		"",
		"How to use this file:",
		`- Put \`data-figma-id="<id>"\` on the element that implements each node marked **required**. The root element gets \`data-figma-id="${root.id}"\`.`,
		...(matcher
			? [
					"- `css:` is the exact Figma value; `tw:` is the same with project tokens where a token has exactly that value (arbitrary values remain where none does).",
					`- \`near:\` value → nearest token (within ${near}): use the token and report it as design drift in the hand-off.`,
					"- `same value:` several tokens have exactly this color: `tw:` shows one of them, use the one whose meaning fits the element. `other role:` the only token with this color is named for another use: ask the designer, or keep it and mention it in the hand-off.",
					...(matcher.policy.arbitrary === "forbid" ? ['- `no token:` keep the exact value and list it under "Missing tokens (ask UI/UX)".'] : []),
					...(matcher.typography ? [`- \`component:\` render the text with that ${matcher.typography.component} ${matcher.typography.prop} instead of font, size, line-height and letter-spacing classes; keep the color.`] : []),
				]
			: ["- `css:` and `tw:` lines are exact translations of the Figma values. Replace a raw value with a project token when tokens-map.json lists one."]),
		"- Layout nodes (not required) usually become flex containers; their padding and gap decide where children land.",
		"",
	];
	/** Where a note about the size of the file goes: after the "How to use" list. */
	const howToEnd = lines.length - 1;
	/** Children by parent, to count and compare the layers of repeated instances. */
	const childrenOf = new Map();
	for (const n of spec.nodes) {
		if (!n.parentId) continue;
		if (!childrenOf.has(n.parentId)) childrenOf.set(n.parentId, []);
		childrenOf.get(n.parentId).push(n);
	}
	const subtree = (node) => [node, ...(childrenOf.get(node.id) ?? []).flatMap(subtree)];
	const content = (node) => JSON.stringify(subtree(node).map((n) => [n.text?.characters ?? null, n.fills]));
	/**
	 * A repeated instance that shows the same texts and fills as the first one is written as one line: its layers
	 * would repeat the first instance's block and only make the file longer. (Specs from an older kit also mark
	 * instances with other content as repeats; those are written in full.)
	 */
	const isCopy = (node) => {
		const first = node.repeatOf ? byId.get(node.repeatOf) : undefined;
		return Boolean(first) && !byId.get(node.parentId ?? "")?.repeatOf && content(node) === content(first);
	};
	const skipped = new Set();
	const emit = (node) => {
		const indent = "  ".repeat(Math.max(0, node.depth - 1));
		if (skipped.has(node.id)) return;
		if (isCopy(node)) {
			const layers = subtree(node);
			for (const n of layers) skipped.add(n.id);
			const b = node.box;
			lines.push(`${indent}- \`${node.id}\` **${node.name}** · ${b.width}×${b.height} @ ${b.x},${b.y} · repeat of \`${node.repeatOf}\` (same component, same content, ${layers.length} layer${layers.length === 1 ? "" : "s"}): build it like the first one; ids are optional here`);
			return;
		}
		const req = node.required ? " **required**" : "";
		const text = node.text ? ` — "${node.text.characters.replace(/\s+/g, " ").slice(0, 80)}"` : "";
		lines.push(`${indent}- \`${node.id}\` **${node.name}**${req} · ${describe(node)}${text}`);
		const { css, tailwind } = cssHints(node, node.parentId ? byId.get(node.parentId) : undefined);
		if (css.length) lines.push(`${indent}  css: ${css.join("; ")}`);
		const tw = matcher && tailwind.length ? matcher.tokenize(tailwind, nodeMatchContext(node)) : tailwind;
		if (tw.length) lines.push(`${indent}  tw: \`${tw.join(" ")}\``);
		if (matcher) for (const line of tokenLines(node, node.parentId ? byId.get(node.parentId) : undefined, matcher)) lines.push(`${indent}  ${line}`);
		const component = findComponentHint(node, components);
		if (component) lines.push(`${indent}  use <${component.name}> from "${component.import}" (Figma component "${component.figmaName}"; the box must stay exact, check after swapping)`);
		for (const run of node.text?.runs ?? []) {
			const t = node.text;
			const parts = [
				run.weight !== undefined && run.weight !== t.weight && `weight ${run.weight}`,
				run.size !== undefined && run.size !== t.size && `size ${run.size}px`,
				run.family && run.family !== t.family && `font ${run.family}`,
				run.italic !== undefined && run.italic !== /italic/i.test(t.style) && (run.italic ? "italic" : "not italic"),
				run.decoration && run.decoration !== t.decoration && `decoration ${run.decoration.toLowerCase()}`,
				run.color && JSON.stringify(run.color) !== JSON.stringify(t.color) && `color ${rgbaToCss(run.color)}`,
				run.letterSpacing !== undefined && run.letterSpacing !== t.letterSpacing && `letter-spacing ${run.letterSpacing}px`,
				run.lineHeight !== undefined && run.lineHeight !== t.lineHeight && `line-height ${run.lineHeight}px`,
				run.textCase && run.textCase !== t.textCase && `case ${run.textCase.toLowerCase()}`,
			].filter(Boolean);
			if (parts.length) lines.push(`${indent}  part ${JSON.stringify(node.text.characters.slice(run.start, run.end))}: ${parts.join(", ")} (wrap it in its own <span>; checked separately)`);
		}
	};

	lines.push(`## Root \`${root.id}\` ${root.name}`, "");
	emit(root);
	lines.push("");
	const sections = spec.nodes.filter((n) => n.parentId === root.id);
	for (const section of sections) {
		lines.push(`## Section \`${section.id}\` ${section.name}`, "");
		const inSection = (n) => {
			let cur = n;
			while (cur && cur.parentId !== root.id) cur = byId.get(cur.parentId ?? "");
			return cur?.id === section.id;
		};
		for (const node of spec.nodes) if (inSection(node)) emit(node);
		lines.push("");
	}
	// A very large frame does not fit into one read: say so and list the sections, so the file is read part by part.
	const size = lines.reduce((sum, line) => sum + line.length + 1, 0);
	if (size > LARGE_SPEC_CHARS && sections.length > 1) {
		const index = sections.map((section) => `  - \`${section.id}\` ${section.name}: ${subtree(section).length} layers`);
		const note = [
			`- This spec is large (${spec.nodes.length} layers, about ${Math.round(size / 1000)} KB). Read and build it one \`## Section\` at a time, not as a whole:`,
			...index,
		];
		lines.splice(howToEnd, 0, ...note);
	}
	return `${lines.join("\n")}\n`;
};
