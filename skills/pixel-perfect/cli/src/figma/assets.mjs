import fs from "node:fs";
import path from "node:path";
import { ensureDir, slugify } from "../util.mjs";
import { fetchWithRetry, getImageFills } from "./rest.mjs";

/**
 * Fallback for when the render quota is used up: vectors are rebuilt as SVG from REST geometry
 * (geometry=paths) and image fills are downloaded as originals.
 */

const hex = (c) => `#${[c.r, c.g, c.b].map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")}`;
const visible = (x) => x && x.visible !== false;

const solidPaint = (paints = []) => paints.filter(visible).find((p) => p.type === "SOLID");

/** Frame-like nodes have their own coordinate space; a group or boolean operation shares the one of its container. */
const OWN_SPACE = new Set(["FRAME", "COMPONENT", "COMPONENT_SET", "INSTANCE", "SECTION"]);

const IDENTITY = [
	[1, 0, 0],
	[0, 1, 0],
];
/** a ∘ b for 2×3 affine matrices as Figma writes them: [[a, c, e], [b, d, f]]. */
const multiply = (a, b) => [
	[a[0][0] * b[0][0] + a[0][1] * b[1][0], a[0][0] * b[0][1] + a[0][1] * b[1][1], a[0][0] * b[0][2] + a[0][1] * b[1][2] + a[0][2]],
	[a[1][0] * b[0][0] + a[1][1] * b[1][0], a[1][0] * b[0][1] + a[1][1] * b[1][1], a[1][0] * b[0][2] + a[1][1] * b[1][2] + a[1][2]],
];
const r2 = (v) => Math.round(v * 100) / 100;
const r5 = (v) => Math.round(v * 100000) / 100000;
const isMatrix = (m) => Array.isArray(m) && m.length === 2 && m.every((row) => Array.isArray(row) && row.length === 3 && row.every((v) => typeof v === "number"));

/**
 * SVG of a vector subtree from REST geometry. strokeGeometry is already the outlined stroke, so it is drawn as a
 * filled path. Paths are in each node's own space: its relativeTransform (rotation, flip, offset) places them, which
 * is what keeps a rotated chevron or a mirrored arrow the right way round.
 * @param {any} rootNode REST node with geometry=paths
 * @param {string[]} [warnings] gets what could not be drawn (the caller shows it to the user)
 */
export const svgFromGeometry = (rootNode, warnings = []) => {
	const origin = rootNode.absoluteBoundingBox;
	const w = r2(origin.width);
	const h = r2(origin.height);
	/** @type {string[]} */
	const defs = [];
	const label = (node) => `${node.name ?? node.type} (${node.id})`;

	/** A solid color, or a linear gradient written into <defs>; other paints cannot be rebuilt here. */
	const paintAttributes = (paints, node, what) => {
		const paint = (paints ?? []).filter(visible).at(-1);
		if (!paint) return null;
		if (paint.type === "SOLID") return `fill="${hex(paint.color)}" fill-opacity="${(paint.color.a ?? 1) * (paint.opacity ?? 1)}"`;
		const handles = paint.gradientHandlePositions;
		if (paint.type === "GRADIENT_LINEAR" && Array.isArray(handles) && handles.length >= 2) {
			const id = `g${defs.length}`;
			const stops = (paint.gradientStops ?? []).map((s) => `<stop offset="${r5(s.position)}" stop-color="${hex(s.color)}" stop-opacity="${(s.color.a ?? 1) * (paint.opacity ?? 1)}"/>`).join("");
			// Handles are fractions of the node box, which is what objectBoundingBox units are.
			defs.push(`<linearGradient id="${id}" x1="${r5(handles[0].x)}" y1="${r5(handles[0].y)}" x2="${r5(handles[1].x)}" y2="${r5(handles[1].y)}">${stops}</linearGradient>`);
			return `fill="url(#${id})"`;
		}
		warnings.push(`${label(node)}: ${what} paint ${paint.type} is not drawn`);
		return null;
	};

	const rootFill = solidPaint(rootNode.fills);
	/** @type {string[]} */
	const parts = [];
	if (rootFill && rootNode.type !== "VECTOR" && rootNode.type !== "BOOLEAN_OPERATION") {
		const r = rootNode.cornerRadius ?? 0;
		parts.push(`<rect width="${w}" height="${h}" rx="${r}" fill="${hex(rootFill.color)}" fill-opacity="${(rootFill.color.a ?? 1) * (rootFill.opacity ?? 1)}"/>`);
	}

	/**
	 * @param {any} node
	 * @param {number[][] | null} space matrix from the node's container space to the SVG; null when a transform is missing
	 * @returns {string}
	 */
	const draw = (node, space) => {
		if (!visible(node)) return "";
		if (node.isMask) {
			warnings.push(`${label(node)}: mask is not applied`);
			return "";
		}
		const bb = node.absoluteBoundingBox;
		// With the transform chain the node is placed exactly; without it (a response saved without geometry transforms)
		// only its bounding box is known, which is right for unrotated nodes.
		const matrix = space && isMatrix(node.relativeTransform) ? multiply(space, node.relativeTransform) : null;
		const hasGeometry = node.fillGeometry?.length || node.strokeGeometry?.length;
		let own = "";
		if (hasGeometry && (matrix || bb)) {
			const fill = paintAttributes(node.fills, node, "fill");
			const stroke = paintAttributes(node.strokes, node, "stroke");
			const g = [];
			if (fill) {
				for (const geo of node.fillGeometry ?? []) {
					const rule = geo.windingRule === "EVENODD" ? "evenodd" : "nonzero";
					g.push(`<path d="${geo.path}" ${fill} fill-rule="${rule}"/>`);
				}
			}
			if (stroke) for (const geo of node.strokeGeometry ?? []) g.push(`<path d="${geo.path}" ${stroke}/>`);
			if (g.length) {
				const transform = matrix
					? `matrix(${r5(matrix[0][0])} ${r5(matrix[1][0])} ${r5(matrix[0][1])} ${r5(matrix[1][1])} ${r2(matrix[0][2])} ${r2(matrix[1][2])})`
					: `translate(${r2(bb.x - origin.x)} ${r2(bb.y - origin.y)})`;
				if (!matrix && typeof node.rotation === "number" && Math.abs(Math.sin(node.rotation)) > 0.001) warnings.push(`${label(node)}: rotated, but the saved response has no relativeTransform; it is drawn unrotated`);
				own = `<g transform="${transform}">${g.join("")}</g>`;
			}
		}
		// A boolean operation's own geometry is the result; its children are the operands.
		const inner = node.type === "BOOLEAN_OPERATION" ? "" : (node.children ?? []).map((child) => draw(child, OWN_SPACE.has(node.type) ? matrix : space)).join("");
		const content = own + inner;
		const opacity = node.opacity ?? 1;
		return content && opacity < 1 ? `<g opacity="${opacity}">${content}</g>` : content;
	};

	const single = rootNode.type === "VECTOR" || rootNode.type === "BOOLEAN_OPERATION";
	const rootMatrix = isMatrix(rootNode.relativeTransform) ? rootNode.relativeTransform : null;
	if (single) {
		// The path is in the node's own space and the SVG is its bounding box: only the rotation part moves it.
		const m = rootMatrix;
		const turned = m && (Math.abs(m[0][1]) > 0.0001 || Math.abs(m[1][0]) > 0.0001 || m[0][0] < 0 || m[1][1] < 0);
		if (turned) {
			const size = rootNode.size ?? { x: origin.width, y: origin.height };
			// Corners of the node's box after the linear part; the offset moves their bounding box to the SVG's origin.
			const xs = [0, m[0][0] * size.x, m[0][1] * size.y, m[0][0] * size.x + m[0][1] * size.y];
			const ys = [0, m[1][0] * size.x, m[1][1] * size.y, m[1][0] * size.x + m[1][1] * size.y];
			const container = [
				[1, 0, -Math.min(...xs) - m[0][2]],
				[0, 1, -Math.min(...ys) - m[1][2]],
			];
			parts.push(draw(rootNode, container));
		} else parts.push(draw({ ...rootNode, relativeTransform: IDENTITY }, IDENTITY));
	} else {
		// Children of a frame are in the frame's space. Children of a group are in the space of the group's container:
		// the group's own offset there is taken out again (a rotated group cannot be undone that way, see below).
		let base = /** @type {number[][] | null} */ (IDENTITY);
		if (!OWN_SPACE.has(rootNode.type)) {
			const m = rootMatrix;
			const plain = m && Math.abs(m[0][1]) < 0.0001 && Math.abs(m[1][0]) < 0.0001 && m[0][0] > 0 && m[1][1] > 0;
			base = plain
				? [
						[1, 0, -m[0][2]],
						[0, 1, -m[1][2]],
					]
				: null;
		}
		for (const child of rootNode.children ?? []) parts.push(draw(child, base));
	}
	const body = parts.join("");
	if (!body) warnings.push(`${label(rootNode)}: nothing to draw (the response has no vector geometry: fetch it with geometry=paths)`);
	return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" fill="none" xmlns="http://www.w3.org/2000/svg">${defs.length ? `<defs>${defs.join("")}</defs>` : ""}${body}</svg>\n`;
};

/**
 * Downloads the original image fill (not a render of the node), so children of the node are not baked
 * into the picture. Files are named <id>.<ext> without @2x because fills are not scaled renders.
 * @param {string} fileKey
 * @param {Map<string, any>} rawById REST nodes by id
 * @param {{ id: string }[]} imageNodes normalized spec nodes of kind image
 * @param {string} assetsDir
 * @returns {Promise<Record<string, string>>}
 */
export const downloadImageFills = async (fileKey, rawById, imageNodes, assetsDir) => {
	/** @type {Record<string, string>} */
	const images = {};
	if (!imageNodes.length) return images;
	ensureDir(assetsDir);
	const urls = await getImageFills(fileKey);
	for (const n of imageNodes) {
		const ref = (rawById.get(n.id)?.fills ?? []).find((f) => f.type === "IMAGE" && visible(f))?.imageRef;
		const url = ref ? urls[ref] : undefined;
		if (!url) continue;
		const { res, body } = await fetchWithRetry(url, {}, { timeoutMs: 120_000, what: `Download of the image fill of ${n.id}` });
		if (!res.ok) continue;
		const type = res.headers.get("content-type") ?? "";
		const ext = type.includes("jpeg") ? "jpg" : type.includes("webp") ? "webp" : "png";
		const file = path.join(assetsDir, `${slugify(n.id)}.${ext}`);
		fs.writeFileSync(file, body);
		images[n.id] = file;
	}
	return images;
};

/** Index of a REST document by node id. */
export const indexRawNodes = (rawRoot) => {
	const rawById = new Map();
	const index = (n) => {
		rawById.set(n.id, n);
		for (const c of n.children ?? []) index(c);
	};
	index(rawRoot);
	return rawById;
};

/**
 * @param {string} fileKey
 * @param {any} rawRoot REST document with geometry=paths
 * @param {{ id: string, kind: string }[]} nodes normalized spec nodes
 * @param {string} assetsDir
 * @returns {Promise<{ svgs: Record<string, string>, images: Record<string, string>, warnings: string[] }>} warnings: what the SVGs lack
 */
export const exportAssetsFromGeometry = async (fileKey, rawRoot, nodes, assetsDir) => {
	const rawById = indexRawNodes(rawRoot);
	ensureDir(assetsDir);
	/** @type {Record<string, string>} */
	const svgs = {};
	/** @type {string[]} */
	const warnings = [];
	for (const n of nodes.filter((x) => x.kind === "asset")) {
		const raw = rawById.get(n.id);
		if (!raw) continue;
		const file = path.join(assetsDir, `${slugify(n.id)}.svg`);
		const svg = svgFromGeometry(raw, warnings);
		// An SVG without a single path would count as an exported asset and render as nothing.
		if (!/<path |<rect /.test(svg)) continue;
		fs.writeFileSync(file, svg);
		svgs[n.id] = file;
	}
	const images = await downloadImageFills(fileKey, rawById, nodes.filter((x) => x.kind === "image"), assetsDir);
	return { svgs, images, warnings };
};
