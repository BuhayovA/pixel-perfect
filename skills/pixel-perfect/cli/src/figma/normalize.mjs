import { composite } from "../diff/color.mjs";
import { round } from "../util.mjs";

/**
 * Normalized spec node. Every number is in CSS pixels relative to the frame root.
 * Fields marked "optional" were added after kit 0.3.0: a spec.json written by an older kit does not have them,
 * so every reader treats a missing one as "unknown" and keeps the old behaviour.
 * @typedef {{
 *   id: string, name: string, type: string, kind: "root" | "text" | "box" | "image" | "asset" | "layout",
 *   required: boolean, repeatOf?: string, parentId: string | null, path: string, depth: number, index: number,
 *   box: { x: number, y: number, width: number, height: number },
 *   opacity: number,
 *   layout: null | {
 *     mode: "HORIZONTAL" | "VERTICAL" | "GRID", wrap: boolean, gap: number, counterGap: number,
 *     padding: { top: number, right: number, bottom: number, left: number },
 *     main: string, cross: string,
 *     grid: null | { columns: string, rows: string, columnGap: number, rowGap: number },
 *     strokesIncluded?: boolean, reverseZ?: boolean, alignContent?: string,
 *   },
 *   sizing: {
 *     horizontal: string, vertical: string, absolute: boolean, grow: number,
 *     minWidth: number | null, maxWidth: number | null, minHeight: number | null, maxHeight: number | null,
 *     grid: null | { row: number, column: number, rowSpan: number, columnSpan: number, horizontal: string, vertical: string },
 *     constraints?: { horizontal: string, vertical: string },
 *   },
 *   fills: Paint[], strokes: null | Stroke, radius: number[], effects: Effect[],
 *   text: null | TextSpec, clips: boolean, styleNames: string[], styleKinds?: string[], variables: boolean,
 *   mask?: "box" | "vector", hasAbsoluteChildren?: boolean,
 *   rotation?: number, unrotated?: { width: number, height: number },
 *   renderBox?: { x: number, y: number, width: number, height: number },
 * }} SpecNode
 *   strokesIncluded: Figma "Strokes: Included" in the auto-layout settings (the stroke takes layout space like a CSS border).
 *   mask: a Figma mask layer, kept as a clipping wrapper around the layers it masks. rotation: Figma degrees (counter-clockwise);
 *   box is then the axis-aligned bounding box and unrotated the node's own size when it can be derived.
 *   renderBox: where the node's pixels really are (strokes and effects outside the box), for assets only.
 * @typedef {{ type: "solid", color: Rgba }
 *   | { type: "gradient", kind: string, stops: { position: number, color: Rgba }[], angle?: number, cssStops?: number[], center?: { x: number, y: number }, radii?: { x: number, y: number }, rotated?: boolean }
 *   | { type: "image", scaleMode: string }} Paint
 *   gradient.angle is a CSS angle (0 = to top, 90 = to right); cssStops are the stop positions in % along the CSS gradient line.
 * @typedef {{ r: number, g: number, b: number, a: number }} Rgba  0-255 channels, alpha 0-1
 * @typedef {{
 *   color: Rgba, paint: "solid" | "gradient", align: string,
 *   weights: { top: number, right: number, bottom: number, left: number }, dashed: boolean,
 * }} Stroke  for a gradient stroke, color is its first stop (only a representative; CSS cannot be compared)
 * @typedef {{ type: "drop-shadow" | "inner-shadow" | "layer-blur" | "background-blur", x: number, y: number, blur: number, spread: number, color: Rgba | null }} Effect
 * @typedef {{
 *   characters: string, family: string, weight: number, style: string, italic: boolean, size: number, lineHeight: number,
 *   lineHeightAuto: boolean, letterSpacing: number, align: string, verticalAlign: string, autoResize: string,
 *   textCase: string, decoration: string, color: Rgba | null, mixed: boolean, lines: number, runs?: TextRun[],
 *   truncate?: boolean, maxLines?: number, paragraphSpacing?: number, paragraphIndent?: number,
 *   list?: "ORDERED" | "UNORDERED" | "MIXED", gradient?: Paint,
 * }} TextSpec
 * @typedef {{
 *   start: number, end: number, weight?: number, size?: number, family?: string, italic?: boolean,
 *   decoration?: string, color?: Rgba, letterSpacing?: number, lineHeight?: number, textCase?: string,
 * }} TextRun  a part of the text styled differently from the base style; start/end index into characters
 */

const VECTOR_TYPES = new Set(["VECTOR", "BOOLEAN_OPERATION", "STAR", "LINE", "REGULAR_POLYGON"]);
/** Shapes CSS can draw. Inside a small icon next to real vector paths they are part of the drawing. */
const SHAPE_TYPES = new Set(["ELLIPSE", "RECTANGLE"]);
/** Largest side of a container whose mix of shapes and vector paths is exported as one icon. */
const ICON_MAX = 96;
/** From this many instances of one component under one parent on, they are rows of a list, not separate controls. */
const LIST_MIN_ITEMS = 3;
/** Line ends CSS can draw; arrows and other markers stay in the exported SVG. */
const PLAIN_CAPS = new Set(["NONE", "ROUND", "SQUARE"]);

/** @param {{ r: number, g: number, b: number, a?: number }} c @param {number} [opacity] */
const toRgba = (c, opacity = 1) => ({
	r: Math.round(c.r * 255),
	g: Math.round(c.g * 255),
	b: Math.round(c.b * 255),
	a: round((c.a ?? 1) * opacity, 3),
});

const visible = (item) => item && item.visible !== false;

/** U+2028, Figma's line break inside a paragraph (Shift+Enter). Written as a code so no editor turns it into a real line end. */
const LINE_SEPARATOR = String.fromCharCode(0x2028);

/**
 * Where a gradient runs, from Figma's three handles (start, end, width; each 0-1 of the node box).
 * A CSS linear gradient always spans the box along its angle, so the Figma stop positions are projected onto that line.
 * @param {any} paint @param {{ width: number, height: number } | undefined} size
 */
const gradientGeometry = (paint, size) => {
	const h = paint.gradientHandlePositions;
	if (!Array.isArray(h) || h.length < 2 || !size?.width || !size?.height) return {};
	const W = size.width;
	const H = size.height;
	const S = { x: h[0].x * W, y: h[0].y * H };
	const dx = h[1].x * W - S.x;
	const dy = h[1].y * H - S.y;
	const length = Math.hypot(dx, dy);
	if (!(length > 0.01)) return {};
	const angle = round(((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360, 2);
	if (paint.type === "GRADIENT_LINEAR") {
		const ux = dx / length;
		const uy = dy / length;
		const line = Math.abs(W * ux) + Math.abs(H * uy);
		const cssStops = (paint.gradientStops ?? []).map((s) => round((((S.x + s.position * dx - W / 2) * ux + (S.y + s.position * dy - H / 2) * uy) / line + 0.5) * 100, 2));
		return { angle, cssStops };
	}
	const center = { x: round(S.x), y: round(S.y) };
	if (paint.type === "GRADIENT_ANGULAR") return { angle, center };
	const other = h[2] ? Math.hypot(h[2].x * W - S.x, h[2].y * H - S.y) : length;
	const horizontal = Math.abs(dx) >= Math.abs(dy);
	const rotated = Math.abs(dx) > 1 && Math.abs(dy) > 1;
	return { center, radii: { x: round(horizontal ? length : other), y: round(horizontal ? other : length) }, ...(rotated ? { rotated: true } : {}) };
};

/** @param {any[]} [paints] @param {{ width: number, height: number }} [size] node size, for gradient angles @returns {Paint[]} */
const normalizePaints = (paints = [], size) =>
	paints.filter(visible).flatMap((p) => {
		const opacity = p.opacity ?? 1;
		if (opacity === 0) return [];
		if (p.type === "SOLID") return [{ type: "solid", color: toRgba(p.color, opacity) }];
		if (typeof p.type === "string" && p.type.startsWith("GRADIENT_")) {
			return [
				{
					type: "gradient",
					kind: p.type.slice(9).toLowerCase(),
					stops: (p.gradientStops ?? []).map((s) => ({ position: round(s.position, 3), color: toRgba(s.color, opacity) })),
					...gradientGeometry(p, size),
				},
			];
		}
		if (p.type === "IMAGE") return [{ type: "image", scaleMode: p.scaleMode ?? "FILL" }];
		return [];
	});

/** @returns {Stroke | null} */
const normalizeStroke = (node) => {
	const paints = normalizePaints(node.strokes);
	const solid = paints.find((p) => p.type === "solid");
	const gradient = paints.find((p) => p.type === "gradient");
	if (!solid && !gradient) return null;
	const w = node.individualStrokeWeights ?? {
		top: node.strokeWeight ?? 0,
		right: node.strokeWeight ?? 0,
		bottom: node.strokeWeight ?? 0,
		left: node.strokeWeight ?? 0,
	};
	if (!w.top && !w.right && !w.bottom && !w.left) return null;
	return {
		color: solid ? solid.color : gradient.stops[0]?.color ?? { r: 0, g: 0, b: 0, a: 1 },
		paint: solid ? "solid" : "gradient",
		align: node.strokeAlign ?? "INSIDE",
		weights: { top: w.top, right: w.right, bottom: w.bottom, left: w.left },
		dashed: Array.isArray(node.strokeDashes) && node.strokeDashes.length > 0,
	};
};

/** Corner radii in CSS order: top-left, top-right, bottom-right, bottom-left. Figma stores no radius for an ellipse. */
const normalizeRadius = (node, bb) => {
	const arc = node.arcData;
	const fullEllipse = !arc || Math.abs(arc.endingAngle - arc.startingAngle) >= 2 * Math.PI - 0.001;
	if (node.type === "ELLIPSE" && fullEllipse) {
		const r = round(Math.min(bb.width, bb.height) / 2);
		return [r, r, r, r];
	}
	if (Array.isArray(node.rectangleCornerRadii)) return node.rectangleCornerRadii.map((r) => round(r));
	const r = node.cornerRadius ?? 0;
	return [r, r, r, r];
};

/** @returns {Effect[]} */
const normalizeEffects = (effects = []) =>
	effects.filter(visible).map((e) => ({
		type: /** @type {Effect["type"]} */ (e.type.toLowerCase().replace("_", "-")),
		x: e.offset?.x ?? 0,
		y: e.offset?.y ?? 0,
		blur: e.radius ?? 0,
		spread: e.spread ?? 0,
		color: e.color ? toRgba(e.color) : null,
	}));

/** One color for a stack of solid paints (Figma lists them bottom → top). */
const paintColor = (paints) => {
	const solids = paints.filter((p) => p.type === "solid").map((p) => p.color);
	if (!solids.length) return null;
	return solids.length === 1 ? solids[0] : composite(solids);
};

// Figma keeps one style per text layer plus overrides per character (a bold date inside a sentence).
const textRuns = (node) => {
	const table = node.styleOverrideTable ?? {};
	const overrides = node.characterStyleOverrides ?? [];
	const chars = node.characters ?? "";
	/** @type {TextRun[]} */
	const runs = [];
	let start = 0;
	for (let i = 1; i <= chars.length; i++) {
		const id = overrides[i - 1] ?? 0;
		if (i < chars.length && (overrides[i] ?? 0) === id) continue;
		const o = table[id];
		if (id && o) {
			const fill = paintColor(normalizePaints(o.fills));
			const run = { start, end: i };
			if (o.fontWeight !== undefined) run.weight = o.fontWeight;
			if (o.fontSize !== undefined) run.size = o.fontSize;
			if (o.fontFamily !== undefined) run.family = o.fontFamily;
			if (o.italic !== undefined) run.italic = o.italic;
			if (o.textDecoration !== undefined) run.decoration = o.textDecoration;
			if (fill) run.color = fill;
			if (o.letterSpacing !== undefined) run.letterSpacing = round(o.letterSpacing, 3);
			if (o.lineHeightPx !== undefined) run.lineHeight = round(o.lineHeightPx);
			if (o.textCase !== undefined) run.textCase = o.textCase;
			if (Object.keys(run).length > 2) runs.push(run);
		}
		start = i;
	}
	return runs;
};

/**
 * @param {any} node @param {{ width: number, height: number }} size the text box (unrotated)
 * @param {{ width: number, height: number } | null | undefined} ink absoluteRenderBounds: where the glyphs are
 * @returns {TextSpec}
 */
const normalizeText = (node, size, ink) => {
	const s = node.style ?? {};
	const paints = normalizePaints(node.fills, size);
	const gradient = paints.find((p) => p.type === "gradient");
	const color = paintColor(paints);
	const lineHeight = s.lineHeightPx > 0 ? s.lineHeightPx : s.fontSize * 1.2;
	const raw = node.characters ?? "";
	const autoResize = s.textAutoResize ?? "NONE";
	const paragraphSpacing = s.paragraphSpacing > 0 ? s.paragraphSpacing : 0;
	const paragraphs = raw.split("\n").length;
	// Paragraph spacing adds height that is not a line.
	const byHeight = Math.max(1, Math.round((size.height - paragraphSpacing * (paragraphs - 1)) / lineHeight));
	let lines = byHeight;
	// A fixed-size box can be taller than its text: only the ink shows how many lines there are.
	if ((autoResize === "NONE" || autoResize === "TRUNCATE") && ink?.height > 0) {
		lines = Math.min(byHeight, Math.max(1, Math.round((ink.height - s.fontSize) / lineHeight) + 1));
	}
	const maxLines = Number.isInteger(s.maxLines) && s.maxLines > 0 ? s.maxLines : undefined;
	if (maxLines) lines = Math.min(lines, maxLines);
	const truncate = s.textTruncation === "ENDING" || autoResize === "TRUNCATE";
	const listTypes = new Set((node.lineTypes ?? []).filter((t) => t === "ORDERED" || t === "UNORDERED"));
	const mixed = Object.keys(node.styleOverrideTable ?? {}).length > 0;
	return {
		// A line break inside a paragraph and a paragraph break are both a <br> in the DOM.
		characters: raw.split(LINE_SEPARATOR).join("\n"),
		family: s.fontFamily,
		weight: s.fontWeight,
		style: s.fontStyle ?? "",
		italic: s.italic === true || /italic|oblique/i.test(s.fontStyle ?? ""),
		size: s.fontSize,
		lineHeight: round(lineHeight),
		lineHeightAuto: s.lineHeightUnit === "INTRINSIC_%",
		letterSpacing: round(s.letterSpacing ?? 0, 3),
		align: s.textAlignHorizontal ?? "LEFT",
		verticalAlign: s.textAlignVertical ?? "TOP",
		autoResize,
		textCase: s.textCase ?? "ORIGINAL",
		decoration: s.textDecoration ?? "NONE",
		color,
		mixed,
		lines,
		...(mixed ? { runs: textRuns(node) } : {}),
		...(truncate ? { truncate: true } : {}),
		...(maxLines ? { maxLines } : {}),
		...(paragraphSpacing ? { paragraphSpacing: round(paragraphSpacing) } : {}),
		...(s.paragraphIndent > 0 ? { paragraphIndent: round(s.paragraphIndent) } : {}),
		...(listTypes.size ? { list: /** @type {TextSpec["list"]} */ (listTypes.size > 1 ? "MIXED" : [...listTypes][0]) } : {}),
		...(!color && gradient ? { gradient } : {}),
	};
};

const hasImageFill = (node) => (node.fills ?? []).some((f) => visible(f) && f.type === "IMAGE");

/** Visible leaves of a subtree by what can draw them: vector paths, CSS shapes, anything else (text, images, empty frames). */
const leafContent = (node, acc = { vector: 0, shape: 0, other: 0 }) => {
	if (VECTOR_TYPES.has(node.type)) {
		acc.vector++;
		return acc;
	}
	const kids = (node.children ?? []).filter(visible);
	if (!kids.length) {
		if (SHAPE_TYPES.has(node.type) && !hasImageFill(node)) acc.shape++;
		else acc.other++;
		return acc;
	}
	for (const kid of kids) leafContent(kid, acc);
	return acc;
};

const hasVisual = (fills, stroke, effects) =>
	fills.length > 0 || stroke !== null || effects.some((e) => e.type.endsWith("shadow"));

/**
 * What an instance shows that its component may not: the texts and paints of the subtree. Two instances with the same
 * signature are copies; with different ones each has content of its own.
 */
const overrideSignature = (node) => {
	const parts = [];
	const visit = (n) => {
		if (!visible(n)) return;
		if (n.type === "TEXT") parts.push(`t:${n.characters ?? ""}`);
		const paints = (n.fills ?? []).filter(visible).map((f) => (f.type === "SOLID" ? `${JSON.stringify(toRgba(f.color, f.opacity ?? 1))}` : f.type === "IMAGE" ? `image:${f.imageRef ?? ""}` : f.type));
		parts.push(`f:${paints.join(",")}`);
		for (const child of n.children ?? []) visit(child);
	};
	visit(node);
	return parts.join("|");
};

/**
 * The node's own size from its bounding box and rotation. A rotated node's absoluteBoundingBox is the box around
 * the rotated shape; `size` (REST geometry=paths) is exact, otherwise the size is solved from the angle.
 * @returns {{ width: number, height: number } | null} null when it cannot be derived (near 45°)
 */
const unrotatedSize = (node, bb, radians) => {
	if (node.size && typeof node.size.x === "number") return { width: round(node.size.x), height: round(node.size.y) };
	const c = Math.abs(Math.cos(radians));
	const s = Math.abs(Math.sin(radians));
	const det = c * c - s * s;
	if (Math.abs(det) < 0.05) return null;
	const width = (bb.width * c - bb.height * s) / det;
	const height = (bb.height * c - bb.width * s) / det;
	return width >= 0 && height >= 0 ? { width: round(width), height: round(height) } : null;
};

/**
 * A straight horizontal or vertical LINE with a plain stroke is a box CSS can draw (a divider), not an SVG:
 * its Figma box has no thickness, so as an asset it would be an image 0px high.
 * @returns {null | { box: { x: number, y: number, width: number, height: number }, fills: Paint[], strokes: Stroke | null, radius: number[] }}
 */
const lineAsBox = (node, bb, origin, stroke) => {
	if (node.type !== "LINE" || !stroke || stroke.paint !== "solid") return null;
	if (!PLAIN_CAPS.has(node.strokeCap ?? "NONE")) return null;
	const horizontal = bb.height < 0.01 && bb.width > 0;
	const vertical = bb.width < 0.01 && bb.height > 0;
	const weight = node.strokeWeight ?? 0;
	if ((!horizontal && !vertical) || !(weight > 0)) return null;
	// A square or round cap extends the line by half its weight on both ends.
	const cap = (node.strokeCap ?? "NONE") === "NONE" ? 0 : weight / 2;
	const x = bb.x - origin.x;
	const y = bb.y - origin.y;
	const box = horizontal
		? { x: round(x - cap), y: round(y - weight / 2), width: round(bb.width + cap * 2), height: round(weight) }
		: { x: round(x - weight / 2), y: round(y - cap), width: round(weight), height: round(bb.height + cap * 2) };
	const r = node.strokeCap === "ROUND" ? round(weight / 2) : 0;
	if (!stroke.dashed) return { box, fills: [{ type: "solid", color: stroke.color }], strokes: null, radius: [r, r, r, r] };
	const weights = { top: horizontal ? weight : 0, right: 0, bottom: 0, left: vertical ? weight : 0 };
	return { box, fills: [], strokes: { color: stroke.color, paint: "solid", align: "INSIDE", weights, dashed: true }, radius: [0, 0, 0, 0] };
};

/**
 * Invisible subtrees are dropped. Vector-only subtrees collapse into one "asset" node.
 * @param {any} rootDoc
 * @param {Record<string, { name: string, styleType: string }>} styles
 * @returns {SpecNode[]}
 */
// components/componentSets come from the same REST response; they give instances their component names.
export const normalizeTree = (rootDoc, styles = {}, components = {}, componentSets = {}) => {
	const origin = rootDoc.absoluteBoundingBox;
	/** @type {SpecNode[]} */
	const out = [];
	/** First instance per "parent + component", to tell repeated list items from the first one. */
	const firstInstances = new Map();
	/** Instance id -> how many visible instances of the same component its parent holds. */
	const sameComponentSiblings = new Map();

	/**
	 * @param {any} node @param {string | null} parentId @param {string} parentPath @param {number} depth @param {number} index
	 * @param {string | null} parentLayout @param {string | null} inheritedRepeat @param {boolean} [asMask] the node is a Figma mask
	 */
	const walk = (node, parentId, parentPath, depth, index, parentLayout, inheritedRepeat, asMask = false) => {
		if (!visible(node) || node.opacity === 0) return;
		const bb = node.absoluteBoundingBox;
		if (!bb) return;
		const isRoot = parentId === null;
		let box = {
			x: round(bb.x - origin.x),
			y: round(bb.y - origin.y),
			width: round(bb.width),
			height: round(bb.height),
		};
		const radians = typeof node.rotation === "number" && Math.abs(Math.sin(node.rotation)) > 0.001 ? node.rotation : 0;
		const unrotated = radians ? unrotatedSize(node, bb, radians) : null;
		const ownSize = unrotated ?? { width: bb.width, height: bb.height };
		let fills = node.type === "TEXT" ? [] : normalizePaints(node.fills, ownSize);
		let stroke = normalizeStroke(node);
		let effects = normalizeEffects(node.effects);
		let radius = normalizeRadius(node, bb);
		const line = isRoot || asMask ? null : lineAsBox(node, bb, origin, stroke);
		if (line) ({ box, fills, strokes: stroke, radius } = line);
		// A mask paints nothing itself: it only cuts the layers above it.
		if (asMask) {
			fills = [];
			stroke = null;
			effects = [];
		}
		// A frame with its own fill, stroke or shadow stays a box so its CSS gets checked; its vector children become the assets.
		const content = leafContent(node);
		const pureVector = content.vector > 0 && content.shape === 0 && content.other === 0;
		// An icon drawn with a circle or a rectangle next to vector paths is still one drawing.
		const mixedIcon = content.vector > 0 && content.shape > 0 && content.other === 0 && bb.width <= ICON_MAX && bb.height <= ICON_MAX;
		const asset = !isRoot && !asMask && !line && (pureVector || mixedIcon) && (VECTOR_TYPES.has(node.type) || !hasVisual(fills, stroke, effects));

		/** @type {SpecNode["kind"]} */
		let kind = "layout";
		if (isRoot) kind = "root";
		else if (asMask) kind = "layout";
		else if (node.type === "TEXT") kind = "text";
		else if (asset) kind = "asset";
		else if (fills.some((f) => f.type === "image")) kind = "image";
		else if (hasVisual(fills, stroke, effects)) kind = "box";

		// Repeated instances of one component under one parent are list items: only the first is required
		// ("data-figma-id on the first item only"). Two instances whose texts or fills differ are two controls (a
		// "Cancel" button next to "Save") and both stay required. Three or more are a list (table rows, cards, menu
		// items) even when every row has its own sample data: the page shows real data and often another number of
		// rows, so a missing fourth row must not fail the check; "map" still links the rows it finds, and a linked
		// row is checked like any other node.
		let repeatOf = inheritedRepeat;
		if (!repeatOf && node.type === "INSTANCE" && node.componentId) {
			const key = `${parentId}|${node.type}|${node.componentId}`;
			const signature = overrideSignature(node);
			const first = firstInstances.get(key);
			if (first === undefined) firstInstances.set(key, { id: node.id, signature });
			else if (first.signature === signature || (sameComponentSiblings.get(node.id) ?? 1) >= LIST_MIN_ITEMS) repeatOf = first.id;
		}

		const path = parentPath ? `${parentPath} / ${node.name}` : node.name;
		const layout =
			!asMask && node.layoutMode && node.layoutMode !== "NONE"
				? {
						mode: node.layoutMode,
						wrap: node.layoutWrap === "WRAP",
						gap: node.itemSpacing ?? 0,
						counterGap: node.counterAxisSpacing ?? node.itemSpacing ?? 0,
						padding: {
							top: node.paddingTop ?? 0,
							right: node.paddingRight ?? 0,
							bottom: node.paddingBottom ?? 0,
							left: node.paddingLeft ?? 0,
						},
						main: node.primaryAxisAlignItems ?? "MIN",
						cross: node.counterAxisAlignItems ?? "MIN",
						grid:
							node.layoutMode === "GRID"
								? {
										columns: (node.gridColumnsSizing ?? "").trim().replace(/\s+/g, " "),
										rows: (node.gridRowsSizing ?? "").trim().replace(/\s+/g, " "),
										columnGap: node.gridColumnGap ?? 0,
										rowGap: node.gridRowGap ?? 0,
									}
								: null,
						// Figma's default is "excluded": the stroke takes no layout space, unlike a CSS border.
						strokesIncluded: node.strokesIncludedInLayout === true,
						...(node.itemReverseZIndex === true ? { reverseZ: true } : {}),
						...(node.layoutWrap === "WRAP" && node.counterAxisAlignContent === "SPACE_BETWEEN" ? { alignContent: "SPACE_BETWEEN" } : {}),
					}
				: null;
		// The slot ("fill", "text") tells a color style from a text style when the styles table has no styleType.
		const styleEntries = Object.entries(node.styles ?? {})
			.map(([slot, id]) => ({ name: styles[id]?.name, kind: String(styles[id]?.styleType ?? slot.replace(/s$/, "")).toUpperCase() }))
			.filter((entry) => entry.name);
		const absolute = node.layoutPositioning === "ABSOLUTE" || !parentLayout;
		const render = node.absoluteRenderBounds;
		const renderBox =
			kind === "asset" && render && (Math.abs(render.x - bb.x) > 0.5 || Math.abs(render.y - bb.y) > 0.5 || Math.abs(render.width - bb.width) > 0.5 || Math.abs(render.height - bb.height) > 0.5)
				? { x: round(render.x - origin.x), y: round(render.y - origin.y), width: round(render.width), height: round(render.height) }
				: null;

		out.push({
			id: node.id,
			name: node.name,
			type: node.type,
			kind,
			required: kind !== "layout" && !repeatOf,
			...(repeatOf ? { repeatOf } : {}),
			...(node.type === "INSTANCE" && components[node.componentId]
				? {
						componentName: components[node.componentId].name,
						...(componentSets[components[node.componentId].componentSetId]
							? { componentSetName: componentSets[components[node.componentId].componentSetId].name }
							: {}),
					}
				: {}),
			parentId,
			path,
			depth,
			index,
			box,
			opacity: round(node.opacity ?? 1, 3),
			layout,
			sizing: {
				horizontal: node.layoutSizingHorizontal ?? "FIXED",
				vertical: node.layoutSizingVertical ?? "FIXED",
				absolute,
				grow: node.layoutGrow ?? 0,
				minWidth: node.minWidth ?? null,
				maxWidth: node.maxWidth ?? null,
				minHeight: node.minHeight ?? null,
				maxHeight: node.maxHeight ?? null,
				grid:
					parentLayout === "GRID"
						? {
								row: node.gridRowAnchorIndex ?? 0,
								column: node.gridColumnAnchorIndex ?? 0,
								rowSpan: node.gridRowSpan ?? 1,
								columnSpan: node.gridColumnSpan ?? 1,
								horizontal: node.gridChildHorizontalAlign ?? "AUTO",
								vertical: node.gridChildVerticalAlign ?? "AUTO",
							}
						: null,
				...(absolute && !isRoot && node.constraints?.horizontal ? { constraints: { horizontal: node.constraints.horizontal, vertical: node.constraints.vertical ?? "TOP" } } : {}),
			},
			fills,
			strokes: stroke,
			radius,
			effects,
			text: node.type === "TEXT" && !asMask ? normalizeText(node, ownSize, render) : null,
			clips: asMask || node.clipsContent === true,
			styleNames: styleEntries.map((entry) => entry.name),
			styleKinds: styleEntries.map((entry) => entry.kind),
			variables: Boolean(node.boundVariables && Object.keys(node.boundVariables).length),
			...(asMask ? { mask: /** @type {const} */ (VECTOR_TYPES.has(node.type) ? "vector" : "box") } : {}),
			...(radians && kind !== "asset" ? { rotation: round((radians * 180) / Math.PI, 2), ...(unrotated ? { unrotated } : {}) } : {}),
			...(renderBox ? { renderBox } : {}),
		});

		if (asset || asMask || node.type === "TEXT") return;
		// A mask cuts every later sibling (the layers above it). In the DOM that is a clipping wrapper with the mask's
		// box and corner radius around them, so the masked layers move under the mask node.
		/** @type {{ id: string, path: string } | null} */
		let mask = null;
		const perComponent = new Map();
		const instances = (node.children ?? []).filter((child) => visible(child) && child.type === "INSTANCE" && child.componentId);
		for (const child of instances) perComponent.set(child.componentId, (perComponent.get(child.componentId) ?? 0) + 1);
		for (const child of instances) sameComponentSiblings.set(child.id, perComponent.get(child.componentId));
		(node.children ?? []).forEach((child, i) => {
			if (visible(child) && child.isMask === true && child.absoluteBoundingBox) {
				walk(child, node.id, path, depth + 1, i, layout ? layout.mode : null, repeatOf, true);
				mask = { id: child.id, path: `${path} / ${child.name}` };
				return;
			}
			if (mask) walk(child, mask.id, mask.path, depth + 2, i, null, repeatOf);
			else walk(child, node.id, path, depth + 1, i, layout ? layout.mode : null, repeatOf);
		});
	};

	walk(rootDoc, null, "", 0, 0, null, null);
	// A parent of absolutely placed children must be their containing block (position: relative).
	const byId = new Map(out.map((n) => [n.id, n]));
	for (const n of out) {
		const parent = n.parentId ? byId.get(n.parentId) : undefined;
		if (parent && n.sizing.absolute) parent.hasAbsoluteChildren = true;
	}
	return out;
};
