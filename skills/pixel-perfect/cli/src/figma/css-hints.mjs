import { composite } from "../diff/color.mjs";
import { round } from "../util.mjs";

/** @typedef {import("./normalize.mjs").SpecNode} SpecNode */
/** @typedef {import("./normalize.mjs").Rgba} Rgba */

/** @param {Rgba} c */
export const rgbaToCss = (c) => {
	const hex = `#${[c.r, c.g, c.b].map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
	return c.a >= 0.999 ? hex : `rgba(${c.r}, ${c.g}, ${c.b}, ${round(c.a, 3)})`;
};

/** Tailwind arbitrary values cannot contain spaces, so they become underscores. */
const tw = (prefix, value) => `${prefix}-[${String(value).replace(/\s+/g, "_")}]`;
const n = (value) => `${round(value, 2)}px`;

const MAIN = { MIN: "flex-start", CENTER: "center", MAX: "flex-end", SPACE_BETWEEN: "space-between" };
const CROSS = { MIN: "flex-start", CENTER: "center", MAX: "flex-end", BASELINE: "baseline" };
const TW_MAIN = { MIN: "justify-start", CENTER: "justify-center", MAX: "justify-end", SPACE_BETWEEN: "justify-between" };
const TW_CROSS = { MIN: "items-start", CENTER: "items-center", MAX: "items-end", BASELINE: "items-baseline" };
const TEXT_CASE = { UPPER: "uppercase", LOWER: "lowercase", TITLE: "capitalize" };
const SMALL_CAPS = { SMALL_CAPS: "small-caps", SMALL_CAPS_FORCED: "all-small-caps" };
const NO_BORDER = { top: 0, right: 0, bottom: 0, left: 0 };

/**
 * Widths of the CSS border that the hint gives this node: a solid INSIDE stroke. Outside and center strokes become
 * an outline or a box-shadow and take no space.
 * @param {SpecNode | undefined} node
 */
export const cssBorder = (node) => {
	const s = node && node.kind !== "asset" && node.kind !== "text" ? node.strokes : null;
	return s && s.paint === "solid" && s.align === "INSIDE" ? s.weights : NO_BORDER;
};

/**
 * CSS padding of an auto-layout node. Figma's default ("Strokes: Excluded") gives the stroke no layout space: children
 * start `padding` away from the outer edge. A CSS border does take space, so the padding is what is left of it.
 * With "Included" (layout.strokesIncluded) Figma works like CSS and the padding stays. A spec from an older kit has no
 * such field and keeps the full padding.
 * @param {SpecNode} node
 */
export const cssPadding = (node) => {
	const p = node.layout?.padding ?? NO_BORDER;
	if (node.layout?.strokesIncluded !== false) return p;
	const b = cssBorder(node);
	return { top: Math.max(0, p.top - b.top), right: Math.max(0, p.right - b.right), bottom: Math.max(0, p.bottom - b.bottom), left: Math.max(0, p.left - b.left) };
};

/**
 * A Figma gradient as a CSS image. `note` says what CSS cannot express or what could not be derived.
 * @param {Extract<import("./normalize.mjs").Paint, { type: "gradient" }>} g
 * @returns {{ value: string, note: string | null }}
 */
export const gradientCss = (g) => {
	const stops = (positions) => g.stops.map((s, i) => `${rgbaToCss(s.color)} ${round(positions ? positions[i] : s.position * 100, positions ? 2 : 1)}%`).join(", ");
	const at = g.center ? ` at ${n(g.center.x)} ${n(g.center.y)}` : "";
	if (g.kind === "linear") {
		if (typeof g.angle === "number" && g.cssStops) return { value: `linear-gradient(${g.angle}deg, ${stops(g.cssStops)})`, note: null };
		return { value: `linear-gradient(${stops()})`, note: "check angle in Figma" };
	}
	if (g.kind === "angular") {
		if (typeof g.angle === "number") return { value: `conic-gradient(from ${g.angle}deg${at}, ${stops()})`, note: "Figma angular gradient: check the start angle against the reference" };
		return { value: `conic-gradient(${stops()})`, note: "Figma angular gradient: check the start angle in Figma" };
	}
	const shape = g.radii ? `ellipse ${n(g.radii.x)} ${n(g.radii.y)}${at}, ` : "";
	const note =
		g.kind === "diamond"
			? "Figma diamond gradient has no CSS equivalent: this radial gradient is an approximation"
			: !g.radii
				? "check angle in Figma"
				: g.rotated
					? "the ellipse is rotated in Figma: compare with the reference"
					: null;
	return { value: `radial-gradient(${shape}${stops()})`, note };
};

/**
 * The side a hard one-axis shadow draws on, when it stands for one side of a stroke ("0 1px 0 0 C" is a bottom
 * edge outside the box, "inset 0 1px 0 0 C" a top edge inside it); null for a real shadow.
 * @param {{ inset: boolean, x: number, y: number, blur: number, spread: number }} shadow measured box-shadow entry
 * @returns {{ side: "top" | "right" | "bottom" | "left", width: number } | null}
 */
export const edgeShadowSide = (shadow) => {
	if (shadow.blur !== 0 || shadow.spread !== 0 || (shadow.x === 0) === (shadow.y === 0)) return null;
	if (shadow.x === 0) return { side: shadow.y > 0 === shadow.inset ? "top" : "bottom", width: Math.abs(shadow.y) };
	return { side: shadow.x > 0 === shadow.inset ? "left" : "right", width: Math.abs(shadow.x) };
};

/** One side of a stroke as a box-shadow that takes no layout space (per-side OUTSIDE and CENTER strokes). */
const edgeShadow = (side, width, color, inset) => {
	const sign = (side === "top" || side === "left") === inset ? 1 : -1;
	const offset = n(sign * width);
	return `${inset ? "inset " : ""}${side === "left" || side === "right" ? `${offset} 0` : `0 ${offset}`} 0 0 ${color}`;
};
// Named utilities avoid the font-[700] ambiguity (family vs weight) in Tailwind v4.
const TW_WEIGHT = {
	100: "font-thin",
	200: "font-extralight",
	300: "font-light",
	400: "font-normal",
	500: "font-medium",
	600: "font-semibold",
	700: "font-bold",
	800: "font-extrabold",
	900: "font-black",
};

/**
 * Raw values are hints; the project's own tokens should replace them.
 * @param {SpecNode} node
 * @param {SpecNode | undefined} parent
 */
export const cssHints = (node, parent) => {
	/** @type {string[]} */
	const css = [];
	/** @type {string[]} */
	const cls = [];
	const parentAxis = parent?.layout?.mode;
	const isAsset = node.kind === "asset";
	// A rotated layer's box is the box around the rotated shape; its own size is `unrotated` when it could be derived.
	const rotated = typeof node.rotation === "number" && !isAsset;
	const own = rotated && node.unrotated ? node.unrotated : node.box;

	const sizeRule = (axis) => {
		const mode = axis === "horizontal" ? node.sizing.horizontal : node.sizing.vertical;
		const value = axis === "horizontal" ? own.width : own.height;
		const dim = axis === "horizontal" ? "width" : "height";
		const short = axis === "horizontal" ? "w" : "h";
		const inGrid = parentAxis === "GRID";
		const isMain = parentAxis && !inGrid && (parentAxis === "HORIZONTAL") === (axis === "horizontal");
		if (mode === "FILL" && inGrid) {
			const prop = axis === "horizontal" ? "justify-self" : "align-self";
			css.push(`${prop}: stretch`);
			cls.push(axis === "horizontal" ? "justify-self-stretch" : "self-stretch");
			return;
		}
		if (mode === "FILL" && parentAxis) {
			if (isMain) {
				// Figma stores proportional fill as layoutGrow (e.g. 946.6 vs 717.4), not only 0/1.
				const grow = node.sizing.grow > 0 ? round(node.sizing.grow, 4) : 1;
				css.push(`flex: ${grow} 1 0`, `min-${dim}: 0`);
				cls.push(grow === 1 ? "flex-1" : tw("flex", `${grow}_1_0`), `min-${short}-0`);
			} else {
				css.push(`align-self: stretch`);
				cls.push("self-stretch");
			}
			return;
		}
		if (mode === "HUG") {
			if (node.kind === "text") return;
			css.push(`${dim}: fit-content`);
			cls.push(`${short}-fit`);
			return;
		}
		if (node.kind === "text" && node.text?.autoResize === "WIDTH_AND_HEIGHT") return;
		if (node.kind === "text" && axis === "vertical" && node.text?.autoResize === "HEIGHT") return;
		css.push(`${dim}: ${n(value)}`);
		cls.push(tw(short, n(value)));
		if (isMain && parentAxis) {
			css.push("flex-shrink: 0");
			cls.push("shrink-0");
		}
	};
	if (node.kind !== "root") {
		sizeRule("horizontal");
		sizeRule("vertical");
	} else {
		css.push(`width: ${n(node.box.width)}`, `min-height: ${n(node.box.height)}`);
		cls.push(tw("w", n(node.box.width)), tw("min-h", n(node.box.height)));
	}
	for (const [key, prop, short] of [
		["minWidth", "min-width", "min-w"],
		["maxWidth", "max-width", "max-w"],
		["minHeight", "min-height", "min-h"],
		["maxHeight", "max-height", "max-h"],
	]) {
		const value = node.sizing[key];
		if (value === null || value === undefined) continue;
		css.push(`${prop}: ${n(value)}`);
		cls.push(tw(short, n(value)));
	}
	const g = node.sizing.grid;
	if (g && !node.sizing.absolute) {
		css.push(`grid-column: ${g.column + 1} / span ${g.columnSpan}`, `grid-row: ${g.row + 1} / span ${g.rowSpan}`);
		cls.push(`col-start-${g.column + 1}`, `col-span-${g.columnSpan}`, `row-start-${g.row + 1}`, `row-span-${g.rowSpan}`);
		const SELF = { MIN: "start", CENTER: "center", MAX: "end" };
		if (SELF[g.horizontal]) {
			css.push(`justify-self: ${SELF[g.horizontal]}`);
			cls.push(`justify-self-${SELF[g.horizontal]}`);
		}
		if (SELF[g.vertical]) {
			css.push(`align-self: ${SELF[g.vertical]}`);
			cls.push(`self-${SELF[g.vertical]}`);
		}
	}
	// Absolute children of an auto-layout frame and every child of a frame or group without auto-layout are placed by
	// coordinates. CSS measures them from the parent's padding box, so a parent border is subtracted.
	const placed = node.sizing.absolute && parent && node.kind !== "root";
	if (placed) {
		const border = cssBorder(parent);
		// The unrotated box shares its center with the bounding box.
		const x = node.box.x + (node.box.width - own.width) / 2 - parent.box.x;
		const y = node.box.y + (node.box.height - own.height) / 2 - parent.box.y;
		const c = node.sizing.constraints;
		css.push("position: absolute");
		cls.push("absolute");
		// A layer pinned to the right or bottom edge keeps that distance when the parent grows.
		if (c?.horizontal === "RIGHT") {
			const right = parent.box.width - x - own.width - border.right;
			css.push(`right: ${n(right)}`);
			cls.push(tw("right", n(right)));
		} else {
			css.push(`left: ${n(x - border.left)}`);
			cls.push(tw("left", n(x - border.left)));
		}
		if (c?.vertical === "BOTTOM") {
			const bottom = parent.box.height - y - own.height - border.bottom;
			css.push(`bottom: ${n(bottom)}`);
			cls.push(tw("bottom", n(bottom)));
		} else {
			css.push(`top: ${n(y - border.top)}`);
			cls.push(tw("top", n(y - border.top)));
		}
	} else if (node.hasAbsoluteChildren) {
		css.push("position: relative");
		cls.push("relative");
	}
	// "First on top" stacking: later siblings go under the earlier ones.
	if (parent?.layout?.reverseZ && !placed && node.index > 0) {
		css.push("position: relative", `z-index: ${-node.index}`);
		cls.push("relative", tw("z", -node.index));
	}
	if (rotated) {
		// Figma counts rotation counter-clockwise, CSS clockwise.
		const note = node.unrotated ? "check the direction against the reference" : "width and height above are the box around the rotated layer, its own size could not be derived";
		css.push(`transform: rotate(${round(-node.rotation, 2)}deg) /* Figma rotation ${node.rotation}°: ${note} */`);
		cls.push(tw("rotate", `${round(-node.rotation, 2)}deg`));
	}

	// Own auto-layout: grid or flex.
	const l = node.layout;
	const p = cssPadding(node);
	if (l?.grid) {
		css.push("display: grid", `grid-template-columns: ${l.grid.columns}`, `grid-template-rows: ${l.grid.rows}`, `column-gap: ${n(l.grid.columnGap)}`, `row-gap: ${n(l.grid.rowGap)}`);
		cls.push("grid", tw("grid-cols", l.grid.columns), tw("grid-rows", l.grid.rows), tw("gap-x", n(l.grid.columnGap)), tw("gap-y", n(l.grid.rowGap)));
		if (p.top || p.right || p.bottom || p.left) {
			css.push(`padding: ${n(p.top)} ${n(p.right)} ${n(p.bottom)} ${n(p.left)}`);
			cls.push(tw("pt", n(p.top)), tw("pr", n(p.right)), tw("pb", n(p.bottom)), tw("pl", n(p.left)));
		}
	} else if (l) {
		const row = l.mode === "HORIZONTAL";
		css.push("display: flex", `flex-direction: ${row ? "row" : "column"}`);
		cls.push("flex", row ? "flex-row" : "flex-col");
		if (l.wrap) {
			css.push("flex-wrap: wrap");
			cls.push("flex-wrap");
		}
		if (l.main !== "MIN") {
			css.push(`justify-content: ${MAIN[l.main] ?? "flex-start"}`);
			cls.push(TW_MAIN[l.main] ?? "justify-start");
		}
		css.push(`align-items: ${CROSS[l.cross] ?? "flex-start"}`);
		cls.push(TW_CROSS[l.cross] ?? "items-start");
		if (l.wrap && l.alignContent === "SPACE_BETWEEN") {
			css.push("align-content: space-between");
			cls.push("content-between");
		}
		// Between wrapped lines Figma has its own spacing (counterGap); "Auto" on an axis is space-between there.
		const counter = l.wrap && l.alignContent !== "SPACE_BETWEEN" && typeof l.counterGap === "number" ? l.counterGap : null;
		const mainGap = l.main !== "SPACE_BETWEEN" ? l.gap : 0;
		if (mainGap < 0) {
			// CSS gap cannot be negative: overlapping items (an avatar stack) get a negative margin after the first one.
			css.push(`> * + * { margin-${row ? "left" : "top"}: ${n(mainGap)} } /* Figma spacing ${n(mainGap)}: gap cannot be negative */`);
			cls.push(`[&>*+*]:${row ? "ml" : "mt"}-[${n(mainGap)}]`);
			if (counter) {
				css.push(`${row ? "row" : "column"}-gap: ${n(counter)}`);
				cls.push(tw(row ? "gap-y" : "gap-x", n(counter)));
			}
		} else if (counter !== null && counter >= 0 && counter !== mainGap) {
			const [mainProp, crossProp, mainCls, crossCls] = row ? ["column-gap", "row-gap", "gap-x", "gap-y"] : ["row-gap", "column-gap", "gap-y", "gap-x"];
			if (mainGap) {
				css.push(`${mainProp}: ${n(mainGap)}`);
				cls.push(tw(mainCls, n(mainGap)));
			}
			if (counter) {
				css.push(`${crossProp}: ${n(counter)}`);
				cls.push(tw(crossCls, n(counter)));
			}
		} else if (mainGap) {
			css.push(`gap: ${n(mainGap)}`);
			cls.push(tw("gap", n(mainGap)));
		}
		if (l.reverseZ) {
			css.push('isolation: isolate /* Figma "First on top": children carry a falling z-index */');
			cls.push("isolate");
		}
		if (p.top || p.right || p.bottom || p.left) {
			css.push(`padding: ${n(p.top)} ${n(p.right)} ${n(p.bottom)} ${n(p.left)}`);
			if (p.top === p.bottom) cls.push(tw("py", n(p.top)));
			else cls.push(tw("pt", n(p.top)), tw("pb", n(p.bottom)));
			if (p.left === p.right) cls.push(tw("px", n(p.left)));
			else cls.push(tw("pl", n(p.left)), tw("pr", n(p.right)));
		}
	}

	// The fill, stroke and effects of an icon or illustration are inside its exported file: on the <img> they would
	// paint a rectangle behind it.
	if (isAsset && (node.fills.length || node.strokes || node.effects.length)) {
		css.push("/* fill, stroke and effects are part of the exported asset: no background, border or shadow on the element */");
	}
	const solid = isAsset ? [] : node.fills.filter((f) => f.type === "solid");
	const gradients = isAsset ? [] : node.fills.filter((f) => f.type === "gradient");
	if (solid.length) {
		// Several solid fills are one color on screen (Figma lists them bottom → top).
		const color = solid.length === 1 ? solid[0].color : composite(solid.map((f) => f.color));
		css.push(`background-color: ${rgbaToCss(color)}`);
		cls.push(tw("bg", rgbaToCss(color)));
	}
	if (gradients.length) {
		// CSS lists background layers top → bottom.
		const layers = [...gradients].reverse().map((f) => gradientCss(/** @type {any} */ (f)));
		const notes = [...new Set(layers.map((x) => x.note).filter(Boolean))];
		const value = layers.map((x) => x.value).join(", ");
		css.push(`background-image: ${value}${notes.length ? ` /* ${notes.join("; ")} */` : ""}`);
		// An old spec has no angle: no class then, a guessed direction would look verified.
		if (layers.every((x) => x.note !== "check angle in Figma")) cls.push(tw("bg", value));
	}
	const image = isAsset ? undefined : node.fills.find((f) => f.type === "image");
	if (image && image.type === "image") {
		if (image.scaleMode === "FIT") css.push("/* image fill (Fit): use <img> with object-fit: contain, exported asset */");
		else if (image.scaleMode === "TILE") css.push("/* image fill (Tile): use the exported asset as a repeating background-image */");
		else if (image.scaleMode === "CROP" || image.scaleMode === "STRETCH") css.push("/* image fill (Crop): use <img> with object-fit: cover, exported asset; the crop is custom, compare it with the reference */");
		else css.push("/* image fill: use <img> with object-fit: cover, exported asset */");
	}

	// INSIDE is a border-box border. OUTSIDE adds no size in Figma, so it becomes an outline.
	// The stroke of an icon or line is inside its exported SVG, not a CSS border.
	const s = isAsset ? null : node.strokes;
	/** Strokes drawn as box-shadow rings; they share the declaration with the real shadows below. */
	const rings = [];
	if (s?.paint === "gradient") {
		css.push("/* gradient stroke: CSS borders cannot be gradients; use border-image or a masked ::before. Not measured by check. */");
	} else if (s && node.kind === "text") {
		// A text stroke outlines the glyphs, not the text box.
		const w = s.weights.top;
		const color = rgbaToCss(s.color);
		if (s.align === "OUTSIDE") {
			css.push(`-webkit-text-stroke: ${n(w * 2)} ${color}`, "paint-order: stroke fill /* Figma OUTSIDE text stroke: the fill covers the inner half */");
			cls.push(`[-webkit-text-stroke:${n(w * 2)}_${color.replace(/\s+/g, "")}]`, "[paint-order:stroke_fill]");
		} else {
			css.push(`-webkit-text-stroke: ${n(w)} ${color}${s.align === "INSIDE" ? " /* Figma INSIDE text stroke: CSS centers it on the glyph edge, compare with the reference */" : ""}`);
			cls.push(`[-webkit-text-stroke:${n(w)}_${color.replace(/\s+/g, "")}]`);
		}
	} else if (s) {
		const w = s.weights;
		const same = w.top === w.right && w.top === w.bottom && w.top === w.left;
		const color = rgbaToCss(s.color);
		const style = s.dashed ? "dashed" : "solid";
		const sides = /** @type {const} */ (["top", "right", "bottom", "left"]);
		if (s.align === "INSIDE") {
			if (same) {
				css.push(`border: ${n(w.top)} ${style} ${color}`, "box-sizing: border-box");
				cls.push(tw("border", n(w.top)), tw("border", color), "box-border");
			} else {
				for (const side of sides) {
					if (!w[side]) continue;
					css.push(`border-${side}: ${n(w[side])} ${style} ${color}`);
					cls.push(tw(`border-${side[0]}`, n(w[side])));
				}
				cls.push(tw("border", color));
			}
			if (s.dashed) cls.push("border-dashed");
		} else if (s.align === "OUTSIDE" && same) {
			css.push(`outline: ${n(w.top)} ${style} ${color} /* Figma OUTSIDE stroke: must not change element size */`);
			// Arbitrary property instead of outline-solid, which Tailwind 3 does not have.
			cls.push(tw("outline", n(w.top)), tw("outline", color), `[outline-style:${style}]`);
		} else if (same) {
			rings.push(`inset 0 0 0 ${n(w.top / 2)} ${color}`, `0 0 0 ${n(w.top / 2)} ${color}`);
		} else {
			// An outline has one width for all sides; a per-side stroke outside the box is one shadow per side.
			for (const side of sides) {
				if (!w[side]) continue;
				if (s.align === "OUTSIDE") rings.push(edgeShadow(side, w[side], color, false));
				else rings.push(edgeShadow(side, w[side] / 2, color, true), edgeShadow(side, w[side] / 2, color, false));
			}
		}
	}

	const [tl, tr, br, bl] = node.radius;
	if ((tl || tr || br || bl) && !isAsset) {
		const max = Math.min(node.box.width, node.box.height) / 2;
		const fix = (r) => (r >= max ? 9999 : r);
		if (tl === tr && tl === br && tl === bl) {
			css.push(`border-radius: ${n(fix(tl))}`);
			cls.push(fix(tl) === 9999 ? "rounded-full" : tw("rounded", n(tl)));
		} else {
			css.push(`border-radius: ${[tl, tr, br, bl].map((r) => n(fix(r))).join(" ")}`);
			cls.push(tw("rounded-tl", n(tl)), tw("rounded-tr", n(tr)), tw("rounded-br", n(br)), tw("rounded-bl", n(bl)));
		}
	}
	if (node.clips && node.kind !== "root") {
		const note = node.mask === "vector" ? " /* Figma vector mask: the layers inside are cut to the mask shape; overflow clips to its box only, use clip-path or mask-image for the shape */" : node.mask ? " /* Figma mask: this wrapper clips the layers inside it */" : "";
		css.push(`overflow: hidden${note}`);
		cls.push("overflow-hidden");
	}

	// text-shadow has no spread and no inset.
	const textShadows = node.effects.filter((e) => e.type === "drop-shadow");
	if (textShadows.length && node.kind === "text") {
		const value = textShadows.map((e) => `${n(e.x)} ${n(e.y)} ${n(e.blur)} ${rgbaToCss(e.color)}`).join(", ");
		css.push(`text-shadow: ${value}`);
		cls.push(`[text-shadow:${value.replace(/\s+/g, "_")}]`);
	}
	// A layer without a fill or stroke of its own (a group, an empty frame) casts the shadow of what is inside it:
	// that is filter: drop-shadow, a box-shadow would draw a rectangle.
	const silhouette = node.kind !== "text" && !isAsset && node.fills.length === 0 && !node.strokes;
	const shadows = isAsset ? [] : node.effects.filter((e) => (e.type === "drop-shadow" && !silhouette) || e.type === "inner-shadow");
	const boxShadows = [
		...rings,
		...(node.kind === "text" ? [] : shadows.map((e) => `${e.type === "inner-shadow" ? "inset " : ""}${n(e.x)} ${n(e.y)} ${n(e.blur)} ${n(e.spread)} ${rgbaToCss(e.color)}`)),
	];
	if (boxShadows.length) {
		const value = boxShadows.join(", ");
		const onlyRings = rings.length === boxShadows.length;
		css.push(`box-shadow: ${value}${onlyRings ? ` /* ${s?.align ?? "CENTER"} stroke */` : ""}`);
		cls.push(tw("shadow", value));
	}
	/** filter functions in Figma's order: one declaration, a second `filter` would replace the first. */
	const filters = [];
	if (silhouette) for (const e of node.effects) if (e.type === "drop-shadow") filters.push(`drop-shadow(${n(e.x)} ${n(e.y)} ${n(e.blur)} ${rgbaToCss(e.color)})`);
	for (const e of isAsset ? [] : node.effects) {
		// Figma blur radius B looks like CSS blur(B/2).
		if (e.type === "layer-blur") filters.push(`blur(${n(e.blur / 2)})`);
		if (e.type === "background-blur") {
			css.push(`backdrop-filter: blur(${n(e.blur / 2)})`);
			cls.push(tw("backdrop-blur", n(e.blur / 2)));
		}
	}
	if (filters.length) {
		const hasShadow = filters.some((f) => f.startsWith("drop-shadow"));
		css.push(`filter: ${filters.join(" ")}${hasShadow ? " /* the layer has no fill: the shadow follows its content */" : ""}`);
		if (hasShadow || filters.length > 1) cls.push(`[filter:${filters.join(" ").replace(/\s+/g, "_")}]`);
		else cls.push(tw("blur", filters[0].slice(5, -1)));
	}
	if (node.opacity < 1) {
		css.push(`opacity: ${node.opacity}`);
		cls.push(tw("opacity", node.opacity));
	}

	const t = node.text;
	if (t) {
		css.push(
			`font-family: "${t.family}"`,
			`font-weight: ${t.weight}`,
			`font-size: ${n(t.size)}`,
			`line-height: ${n(t.lineHeight)}${t.lineHeightAuto ? " /* Figma Auto: still set it explicitly */" : ""}`,
		);
		cls.push(tw("font", `'${t.family}'`), TW_WEIGHT[t.weight] ?? tw("font", t.weight), tw("text", n(t.size)), tw("leading", n(t.lineHeight)));
		if (t.letterSpacing) {
			css.push(`letter-spacing: ${n(t.letterSpacing)}`);
			cls.push(tw("tracking", n(t.letterSpacing)));
		}
		if (t.italic) {
			css.push("font-style: italic");
			cls.push("italic");
		}
		if (t.color) {
			css.push(`color: ${rgbaToCss(t.color)}`);
			cls.push(tw("text", rgbaToCss(t.color)));
		} else if (t.gradient && t.gradient.type === "gradient") {
			const { value, note } = gradientCss(t.gradient);
			css.push(`background-image: ${value}${note ? ` /* ${note} */` : ""}`, "background-clip: text", "color: transparent /* Figma gradient text */");
			cls.push(tw("bg", value), "bg-clip-text", "text-transparent");
		}
		if (t.autoResize !== "WIDTH_AND_HEIGHT" && t.align !== "LEFT") {
			const align = t.align === "JUSTIFIED" ? "justify" : t.align.toLowerCase();
			css.push(`text-align: ${align}`);
			cls.push(`text-${align}`);
		}
		if (TEXT_CASE[t.textCase]) {
			css.push(`text-transform: ${TEXT_CASE[t.textCase]}`);
			cls.push(TEXT_CASE[t.textCase]);
		}
		if (SMALL_CAPS[t.textCase]) {
			css.push(`font-variant-caps: ${SMALL_CAPS[t.textCase]}`);
			cls.push(`[font-variant-caps:${SMALL_CAPS[t.textCase]}]`);
		}
		if (t.decoration === "UNDERLINE") {
			css.push("text-decoration-line: underline");
			cls.push("underline");
		}
		if (t.decoration === "STRIKETHROUGH") {
			css.push("text-decoration-line: line-through");
			cls.push("line-through");
		}
		if (t.paragraphIndent) {
			css.push(`text-indent: ${n(t.paragraphIndent)}`);
			cls.push(tw("indent", n(t.paragraphIndent)));
		}
		if (t.paragraphSpacing) {
			css.push(`> * + * { margin-top: ${n(t.paragraphSpacing)} } /* Figma paragraph spacing: one block element per paragraph, not <br> */`);
			cls.push(`[&>*+*]:mt-[${n(t.paragraphSpacing)}]`);
		}
		if (t.list) {
			const marker = t.list === "ORDERED" ? "decimal" : "disc";
			css.push(`list-style-type: ${marker} /* Figma ${t.list === "ORDERED" ? "numbered" : t.list === "MIXED" ? "bulleted and numbered" : "bulleted"} list: the markers are not in the text; render <${t.list === "ORDERED" ? "ol" : "ul"}> with one <li> per line */`);
			cls.push(`list-${marker}`);
		}
		if (t.autoResize === "WIDTH_AND_HEIGHT") {
			css.push("white-space: nowrap");
			cls.push("whitespace-nowrap");
			// CSS adds letter-spacing after the last glyph and Figma does not; the margin keeps hugging parents the same width.
			if (t.letterSpacing) {
				css.push(`margin-right: ${n(-t.letterSpacing)} /* cancels trailing letter-spacing */`);
				cls.push(tw("mr", n(-t.letterSpacing)));
			}
		}
		const fixedBox = t.autoResize === "NONE" || t.autoResize === "TRUNCATE";
		// "Truncate text" cuts at maxLines, or at the lines that fit a fixed-height box.
		const clamp = t.maxLines ?? (t.truncate ? (t.autoResize === "NONE" ? Math.max(1, Math.floor(own.height / t.lineHeight + 0.01)) : t.autoResize === "TRUNCATE" ? 1 : null) : null);
		if (t.truncate && clamp === 1) {
			// Older specs carry only autoResize TRUNCATE and got the class alone.
			if (t.autoResize !== "TRUNCATE" || t.maxLines) css.push("overflow: hidden", "text-overflow: ellipsis", "white-space: nowrap");
			cls.push("truncate");
		} else if (clamp && (t.truncate || t.maxLines)) {
			css.push("display: -webkit-box", "-webkit-box-orient: vertical", `-webkit-line-clamp: ${clamp}`, "overflow: hidden");
			cls.push(clamp <= 6 ? `line-clamp-${clamp}` : `line-clamp-[${clamp}]`);
		}
		// A fixed-height text box can be taller than its lines: Figma then places the text by its vertical alignment.
		const free = own.height - t.lines * t.lineHeight;
		if (fixedBox && (t.verticalAlign === "CENTER" || t.verticalAlign === "BOTTOM") && free > 0.5) {
			const top = t.verticalAlign === "CENTER" ? free / 2 : free;
			css.push(`padding-top: ${n(top)} /* Figma vertical align ${t.verticalAlign.toLowerCase()} in a ${n(own.height)} box */`, "box-sizing: border-box");
			cls.push(tw("pt", n(top)), "box-border");
		}
	}
	return { css, tailwind: cls };
};
