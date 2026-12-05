/**
 * Matches Figma nodes to page elements without data-figma-id attributes.
 * Pure functions only (no DOM, no files), so everything here is unit-testable.
 *
 * Figma node: { id, kind, box: {x,y,width,height}, text?: { characters } } (a spec.json node).
 * Candidate:  { kind: "text" | "image" | "asset" | "box", paint?: boolean, box, text?: string } with the box
 *             relative to the frame root, like the spec boxes.
 */

/** @typedef {{ x: number, y: number, width: number, height: number }} Box */
/** @typedef {{ kind: "text" | "image" | "asset" | "box", paint?: boolean, box: Box, text?: string, selectorKind?: string }} Candidate */

/**
 * Kinds of the selectors that collectCandidatesInPage builds, most stable first. ":nth-of-type" paths break as soon as
 * siblings are added, so they come last; a plain tag path is structural but has no position in it.
 */
export const SELECTOR_KINDS = ["data-figma-id", "id", "testid", "name", "for", "aria-label", "role", "placeholder", "class", "tag", "nth-of-type"];

/** Lower = more stable; an unknown or missing kind ranks after every known one. */
export const selectorRank = (kind) => {
	const index = SELECTOR_KINDS.indexOf(kind);
	return index === -1 ? SELECTOR_KINDS.length : index;
};

export const MATCH_DEFAULTS = {
	// A pair at or above this score is accepted without a human.
	confident: 0.55,
	// Below this a pair is not even proposed: the node is unmatched.
	floor: 0.35,
	// The runner-up within this share of the best score makes the pair ambiguous.
	margin: 0.1,
	// Candidates kept per node for the assignment; the full score list still feeds the ambiguity check.
	perNode: 12,
	// Judge candidates also at the place the surrounding texts moved to (a page that is taller than the design).
	shiftCorrection: true,
};

const FORBIDDEN = -1;
// Cost of "no candidate" is 1 - floor; BIG keeps forbidden pairs finite for the solver.
const BIG = 1e6;

export const normalizeText = (text) => String(text ?? "").toLowerCase().replace(/\s+/g, " ").trim();

/** Character bigram counts; a single character counts as its own unit. */
export const textProfile = (text) => {
	const value = normalizeText(text);
	const grams = new Map();
	if (value.length === 1) grams.set(value, 1);
	for (let i = 0; i < value.length - 1; i++) {
		const gram = value.slice(i, i + 2);
		grams.set(gram, (grams.get(gram) ?? 0) + 1);
	}
	return { value, grams, total: Math.max(0, value.length - 1) || (value.length ? 1 : 0) };
};

/** Sørensen–Dice on two prepared profiles: 2·|A∩B| / (|A|+|B|), 1 for equal strings, 0 when one is empty. */
export const diceOfProfiles = (a, b) => {
	if (!a.total || !b.total) return 0;
	if (a.value === b.value) return 1;
	let common = 0;
	const [small, large] = a.grams.size <= b.grams.size ? [a.grams, b.grams] : [b.grams, a.grams];
	for (const [gram, count] of small) common += Math.min(count, large.get(gram) ?? 0);
	return (2 * common) / (a.total + b.total);
};

export const diceSimilarity = (a, b) => diceOfProfiles(textProfile(a), textProfile(b));

/**
 * Minimum-cost assignment (Hungarian algorithm, O(rows² · cols)).
 * @param {number[][]} matrix rows × cols costs, finite numbers
 * @returns {number[]} for every row the chosen column, or -1 when there are more rows than columns
 */
export const hungarian = (matrix) => {
	const rows = matrix.length;
	const cols = rows ? matrix[0].length : 0;
	if (!rows || !cols) return new Array(rows).fill(-1);
	// The algorithm needs rows <= cols; otherwise solve the transpose and map back.
	if (rows > cols) {
		const transposed = Array.from({ length: cols }, (_, j) => matrix.map((row) => row[j]));
		const inverse = hungarian(transposed);
		const result = new Array(rows).fill(-1);
		inverse.forEach((row, col) => {
			if (row >= 0) result[row] = col;
		});
		return result;
	}
	const u = new Float64Array(rows + 1);
	const v = new Float64Array(cols + 1);
	const owner = new Int32Array(cols + 1);
	const way = new Int32Array(cols + 1);
	const minv = new Float64Array(cols + 1);
	const used = new Uint8Array(cols + 1);
	for (let i = 1; i <= rows; i++) {
		owner[0] = i;
		let j0 = 0;
		minv.fill(Infinity);
		used.fill(0);
		do {
			used[j0] = 1;
			const i0 = owner[j0];
			const row = matrix[i0 - 1];
			let delta = Infinity;
			let j1 = 0;
			for (let j = 1; j <= cols; j++) {
				if (used[j]) continue;
				const cur = row[j - 1] - u[i0] - v[j];
				if (cur < minv[j]) {
					minv[j] = cur;
					way[j] = j0;
				}
				if (minv[j] < delta) {
					delta = minv[j];
					j1 = j;
				}
			}
			for (let j = 0; j <= cols; j++) {
				if (used[j]) {
					u[owner[j]] += delta;
					v[j] -= delta;
				} else {
					minv[j] -= delta;
				}
			}
			j0 = j1;
		} while (owner[j0] !== 0);
		do {
			const j1 = way[j0];
			owner[j0] = owner[j1];
			j0 = j1;
		} while (j0);
	}
	const result = new Array(rows).fill(-1);
	for (let j = 1; j <= cols; j++) if (owner[j]) result[owner[j] - 1] = j - 1;
	return result;
};

// How well a candidate kind can stand for a Figma kind. 0 = never.
const KIND_FIT = {
	text: { text: 1 },
	box: { box: 1, text: 0.9 },
	image: { image: 1, asset: 0.9, box: 0.8 },
	asset: { asset: 1, image: 0.95 },
};

/** @returns {number} 0 when the pair is not allowed */
const kindFit = (node, candidate) => {
	const fit = KIND_FIT[node.kind]?.[candidate.kind] ?? 0;
	// A text element can stand for a box only when it paints one (background, border or shadow).
	if (node.kind === "box" && candidate.kind === "text" && !candidate.paint) return 0;
	return fit;
};

const ratio = (a, b) => (Math.max(a, b) > 0 ? Math.min(a, b) / Math.max(a, b) : 1);

/** Position, size and overlap of two boxes in [0, 1]. Text may sit anywhere in a wider block, so its horizontal anchor is the best of left/center/right. */
const geometryScore = (figma, cand, isText) => {
	const fcx = figma.x + figma.width / 2;
	const fcy = figma.y + figma.height / 2;
	const ccx = cand.x + cand.width / 2;
	const ccy = cand.y + cand.height / 2;
	const dx = isText
		? Math.min(Math.abs(figma.x - cand.x), Math.abs(fcx - ccx), Math.abs(figma.x + figma.width - (cand.x + cand.width)))
		: Math.abs(fcx - ccx);
	const dist = Math.hypot(dx, Math.abs(fcy - ccy));
	// Scale follows the node: a 20 px label 40 px off is a different element, a 1440 px section 40 px off is the same one.
	const tau = Math.max(isText ? 32 : 48, 0.35 * Math.max(figma.width, figma.height));
	const pos = Math.exp(-((dist / tau) ** 2));
	const heightRatio = ratio(figma.height, cand.height);
	const widthRatio = ratio(figma.width, cand.width);
	const interW = Math.max(0, Math.min(figma.x + figma.width, cand.x + cand.width) - Math.max(figma.x, cand.x));
	const interH = Math.max(0, Math.min(figma.y + figma.height, cand.y + cand.height) - Math.max(figma.y, cand.y));
	const inter = interW * interH;
	const figmaArea = figma.width * figma.height;
	const candArea = cand.width * cand.height;
	if (isText) {
		// Text keeps its line height, so height must agree closely; width is lenient because block text stretches to its container.
		// Size is added, not multiplied, so it still tells copies apart when everything below a taller section moved.
		return 0.4 * pos + 0.6 * heightRatio ** 3 * (0.5 + 0.5 * widthRatio);
	}
	const union = figmaArea + candArea - inter;
	return 0.5 * pos + 0.3 * heightRatio * widthRatio + 0.2 * (union ? inter / union : 0);
};

const figmaText = (node) => node.text?.characters ?? node.characters ?? "";

/**
 * Score in [0, 1] (higher = better) or -1 when the kinds cannot match.
 * @param {any} node
 * @param {Candidate} candidate
 * @param {{ nodeProfile?: ReturnType<typeof textProfile>, candidateProfile?: ReturnType<typeof textProfile>, shift?: { x: number, y: number } }} [cache]
 */
export const pairScore = (node, candidate, cache = {}) => {
	const fit = kindFit(node, candidate);
	if (!fit) return FORBIDDEN;
	// With a known local shift of the page (see localShifts) the candidate is also judged where the design would put it.
	const shift = cache.shift;
	const here = geometryScore(node.box, candidate.box, node.kind === "text");
	const geometry = shift ? Math.max(here, SHIFTED_WEIGHT * geometryScore(node.box, { ...candidate.box, x: candidate.box.x - shift.x, y: candidate.box.y - shift.y }, node.kind === "text")) : here;
	if (node.kind !== "text") return fit * geometry;
	const textScore = diceOfProfiles(cache.nodeProfile ?? textProfile(figmaText(node)), cache.candidateProfile ?? textProfile(candidate.text));
	const score = fit * (0.6 * textScore + 0.4 * geometry);
	// A clearly different text is a different element, however well it is placed.
	return textScore < MIN_TEXT_SIMILARITY ? Math.min(score, NOT_THE_SAME_TEXT) : score;
};

// A match found only after the shift correction counts a little less than one found in place.
const SHIFTED_WEIGHT = 0.95;
const ANCHOR_TEXT_SIMILARITY = 0.9;
const ANCHOR_MIN_LENGTH = 3;
const ANCHORS_PER_NODE = 3;
// Shifts smaller than this are what the normal position tolerance of the score already absorbs.
const MIN_SHIFT_PX = 8;

/**
 * How far the page is displaced around each node, estimated from texts that are certainly the same on both sides.
 * A page that is being fixed differs from the design: a section 120px taller pushes everything below it down, and a
 * small icon 120px away from its design position would never be matched by position. Texts do not have that problem
 * (their content identifies them), so a text that occurs once in the design and once on the page is an anchor, and
 * the displacement of the nearest anchors is the expected displacement of the nodes around them.
 * @param {any[]} nodes
 * @param {Candidate[]} candidates
 * @returns {({ x: number, y: number } | null)[]} per node; null when there is nothing to correct
 */
export const localShifts = (nodes, candidates) => {
	const count = (values) => values.reduce((map, value) => map.set(value, (map.get(value) ?? 0) + 1), new Map());
	const nodeTexts = nodes.map((n) => (n.kind === "text" ? normalizeText(figmaText(n)) : ""));
	const candidateTexts = candidates.map((c) => (c.kind === "text" ? normalizeText(c.text) : ""));
	const nodeCounts = count(nodeTexts);
	const candidateCounts = count(candidateTexts);
	const candidateProfiles = candidates.map((c, j) => (candidateTexts[j] ? textProfile(c.text) : null));
	/** @type {{ x: number, y: number, dx: number, dy: number }[]} */
	const anchors = [];
	nodes.forEach((node, i) => {
		const text = nodeTexts[i];
		if (text.length < ANCHOR_MIN_LENGTH || nodeCounts.get(text) !== 1) return;
		const profile = textProfile(text);
		let best = -1;
		let bestScore = 0;
		let runnerUp = 0;
		candidateProfiles.forEach((candidateProfile, j) => {
			if (!candidateProfile) return;
			const score = diceOfProfiles(profile, candidateProfile);
			if (score > bestScore) {
				runnerUp = bestScore;
				bestScore = score;
				best = j;
			} else if (score > runnerUp) runnerUp = score;
		});
		// The same text twice on the page (a label and its copy elsewhere) cannot say where this node went.
		if (best < 0 || bestScore < ANCHOR_TEXT_SIMILARITY || runnerUp >= ANCHOR_TEXT_SIMILARITY || candidateCounts.get(candidateTexts[best]) !== 1) return;
		const box = candidates[best].box;
		// Left edge and top: a text block on the page is often wider than the text itself, its start is not.
		anchors.push({ x: node.box.x, y: node.box.y + node.box.height / 2, dx: box.x - node.box.x, dy: box.y + box.height / 2 - (node.box.y + node.box.height / 2) });
	});
	if (!anchors.length) return nodes.map(() => null);
	return nodes.map((node) => {
		const cx = node.box.x;
		const cy = node.box.y + node.box.height / 2;
		const nearest = anchors
			.map((a) => ({ a, distance: Math.hypot(a.x - cx, a.y - cy) }))
			.sort((p, q) => p.distance - q.distance)
			.slice(0, ANCHORS_PER_NODE);
		// Squared inverse distance: the anchor right next to the node decides, one across the page hardly counts
		// (a shift starts at the section that grew, it does not fade in gradually).
		const weights = nearest.map((p) => 1 / (p.distance + 16) ** 2);
		const total = weights.reduce((sum, w) => sum + w, 0);
		const x = nearest.reduce((sum, p, k) => sum + p.a.dx * weights[k], 0) / total;
		const y = nearest.reduce((sum, p, k) => sum + p.a.dy * weights[k], 0) / total;
		return Math.hypot(x, y) < MIN_SHIFT_PX ? null : { x, y };
	});
};

const MIN_TEXT_SIMILARITY = 0.2;
// Below MATCH_DEFAULTS.floor, so such a pair is never proposed.
const NOT_THE_SAME_TEXT = 0.3;

const NEAR_PX = 2;
// An equivalent element with a more stable selector replaces the assigned one when its score is at most this much lower.
const EQUIVALENT_SCORE_SLACK = 0.05;

/** Same kind, same text, same box within 2 px: picking either one measures the same thing, so it is never a real ambiguity. */
const isEquivalent = (a, b) =>
	a.kind === b.kind &&
	normalizeText(a.text) === normalizeText(b.text) &&
	Math.abs(a.box.x - b.box.x) <= NEAR_PX &&
	Math.abs(a.box.y - b.box.y) <= NEAR_PX &&
	Math.abs(a.box.width - b.box.width) <= NEAR_PX &&
	Math.abs(a.box.height - b.box.height) <= NEAR_PX;

/** Splits rows into groups that share no candidate, so each group is a small assignment problem. */
const groupRows = (rowChoices, candidateCount) => {
	const parent = Array.from({ length: rowChoices.length + candidateCount }, (_, i) => i);
	const find = (x) => {
		while (parent[x] !== x) {
			parent[x] = parent[parent[x]];
			x = parent[x];
		}
		return x;
	};
	rowChoices.forEach((choices, row) => {
		for (const col of choices) parent[find(row)] = find(rowChoices.length + col);
	});
	const groups = new Map();
	rowChoices.forEach((choices, row) => {
		if (!choices.length) return;
		const key = find(row);
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(row);
	});
	return [...groups.values()];
};

/**
 * @typedef {{ candidate: number, score: number }} Scored
 * @typedef {{ nodeId: string, candidate: number, score: number, status: "confident" | "ambiguous", reason: string, alternatives: Scored[] }} Pair
 * @typedef {{ nodeId: string, closest: Scored | null }} Unmatched
 */

/**
 * One-to-one assignment of Figma nodes to candidates by maximum total score.
 * Every node may also stay unassigned (a virtual "no match" column costs 1 - floor), so a node that has
 * no real counterpart cannot steal a candidate from a node that does.
 * @param {{ nodes: any[], candidates: Candidate[], options?: Partial<typeof MATCH_DEFAULTS> }} input
 * @returns {{ pairs: Pair[], unmatched: Unmatched[] }}
 */
export const matchNodes = ({ nodes, candidates, options }) => {
	const opts = { ...MATCH_DEFAULTS, ...options };
	const n = nodes.length;
	const m = candidates.length;
	const candidateProfiles = candidates.map((c) => (c.kind === "text" ? textProfile(c.text) : null));
	const scores = new Float64Array(n * m);
	const shifts = opts.shiftCorrection === false ? null : localShifts(nodes, candidates);
	for (let i = 0; i < n; i++) {
		const nodeProfile = nodes[i].kind === "text" ? textProfile(figmaText(nodes[i])) : null;
		const shift = shifts?.[i] ?? undefined;
		for (let j = 0; j < m; j++) scores[i * m + j] = pairScore(nodes[i], candidates[j], { nodeProfile, candidateProfile: candidateProfiles[j] ?? undefined, shift });
	}

	const best = (i) => {
		let top = null;
		for (let j = 0; j < m; j++) if (scores[i * m + j] >= 0 && (!top || scores[i * m + j] > top.score)) top = { candidate: j, score: scores[i * m + j] };
		return top;
	};
	const rowChoices = nodes.map((_, i) => {
		const viable = [];
		for (let j = 0; j < m; j++) if (scores[i * m + j] >= opts.floor) viable.push(j);
		return viable.sort((a, b) => scores[i * m + b] - scores[i * m + a]).slice(0, opts.perNode);
	});

	/** @type {Map<number, number>} node index -> candidate index */
	const assigned = new Map();
	for (const rows of groupRows(rowChoices, m)) {
		const cols = [...new Set(rows.flatMap((i) => rowChoices[i]))];
		const colIndex = new Map(cols.map((j, c) => [j, c]));
		const noMatchCost = 1 - opts.floor;
		const matrix = rows.map((i) => {
			const row = new Array(cols.length + rows.length).fill(noMatchCost);
			for (let c = 0; c < cols.length; c++) row[c] = BIG;
			// The tiny index term makes ties deterministic and prefers the earlier (outer) element.
			for (const j of rowChoices[i]) row[colIndex.get(j)] = 1 - scores[i * m + j] + j * 1e-9;
			return row;
		});
		hungarian(matrix).forEach((col, r) => {
			if (col >= 0 && col < cols.length && matrix[r][col] < BIG) assigned.set(rows[r], cols[col]);
		});
	}

	// Equivalent elements (a label and the span inside it) measure the same thing: keep the one whose selector survives edits.
	const taken = new Set(assigned.values());
	for (const [i, j] of assigned) {
		let pick = j;
		for (let k = 0; k < m; k++) {
			if (taken.has(k) || scores[i * m + k] < scores[i * m + j] - EQUIVALENT_SCORE_SLACK) continue;
			if (!isEquivalent(candidates[j], candidates[k])) continue;
			if (selectorRank(candidates[k].selectorKind) < selectorRank(candidates[pick].selectorKind)) pick = k;
		}
		if (pick === j) continue;
		taken.delete(j);
		taken.add(pick);
		assigned.set(i, pick);
	}

	/** @type {Pair[]} */
	const pairs = [];
	/** @type {Unmatched[]} */
	const unmatched = [];
	nodes.forEach((node, i) => {
		const j = assigned.get(i);
		if (j === undefined) {
			const closest = best(i);
			unmatched.push({ nodeId: node.id, closest: closest && closest.score >= 0.15 ? closest : null });
			return;
		}
		const score = scores[i * m + j];
		const alternatives = [];
		for (let k = 0; k < m; k++) {
			if (k === j || scores[i * m + k] < 0 || isEquivalent(candidates[j], candidates[k])) continue;
			alternatives.push({ candidate: k, score: scores[i * m + k] });
		}
		alternatives.sort((a, b) => b.score - a.score);
		const topAlternatives = alternatives.slice(0, 3);
		const close = topAlternatives.length > 0 && topAlternatives[0].score >= (1 - opts.margin) * score;
		const low = score < opts.confident;
		pairs.push({
			nodeId: node.id,
			candidate: j,
			score,
			status: low || close ? "ambiguous" : "confident",
			reason: low ? "low confidence" : close ? "another element is almost as good" : "",
			alternatives: topAlternatives,
		});
	});
	return { pairs, unmatched };
};

// A container whose page element differs more than this from the design size is left unlinked: the check then
// rebuilds its box from the children, which is weaker but never wrong.
const CONTAINER_MIN_SIZE_FIT = 0.6;
const SIZE_TIE = 0.02;

/**
 * Links layout containers (frames without paint or text of their own) by structure: the page element that holds
 * exactly the elements linked to the node's descendants, and nothing linked to other nodes.
 * Without it a wrong padding or gap of such a container can only show up as an offset of its children.
 * @param {{
 *   nodes: { id: string, parentId: string | null, kind: string, box: Box, layout?: unknown }[],
 *   links: Map<string, number>,
 *   candidates: (Candidate & { parent?: number, flex?: boolean })[],
 * }} input nodes: every spec node; links: node id -> index of the candidate it is linked to (confident pairs and
 *   elements that already carry the id)
 * @returns {{ nodeId: string, candidate: number, score: number }[]}
 */
export const linkContainers = ({ nodes, links, candidates }) => {
	const childrenOf = new Map();
	for (const node of nodes) {
		if (!node.parentId) continue;
		if (!childrenOf.has(node.parentId)) childrenOf.set(node.parentId, []);
		childrenOf.get(node.parentId).push(node);
	}
	/** Candidate indexes linked to the node's descendants. */
	const linkedBelow = (node, into = []) => {
		for (const child of childrenOf.get(node.id) ?? []) {
			if (links.has(child.id)) into.push(links.get(child.id));
			linkedBelow(child, into);
		}
		return into;
	};
	const parentOf = (index) => candidates[index]?.parent ?? -1;
	// How many linked elements sit inside each candidate (itself included).
	const linkedInside = new Int32Array(candidates.length);
	for (const index of links.values()) for (let cur = index; cur >= 0; cur = parentOf(cur)) linkedInside[cur]++;
	const depthOf = (node) => {
		let depth = 0;
		for (let cur = node; cur?.parentId; cur = nodes.find((n) => n.id === cur.parentId)) depth++;
		return depth;
	};
	const taken = new Set(links.values());
	const result = [];
	const containers = nodes.filter((n) => n.kind === "layout" && !links.has(n.id)).map((n) => ({ node: n, depth: depthOf(n) }));
	// Inner containers first: of two nested elements the inner container takes the one that fits it.
	containers.sort((a, b) => b.depth - a.depth);
	for (const { node } of containers) {
		const below = linkedBelow(node);
		if (!below.length) continue;
		// Lowest element that contains all of them.
		const chainOf = (index) => {
			const chain = [];
			for (let cur = index; cur >= 0; cur = parentOf(cur)) chain.push(cur);
			return chain;
		};
		let common = chainOf(below[0]);
		for (const index of below.slice(1)) {
			const chain = new Set(chainOf(index));
			common = common.filter((c) => chain.has(c));
		}
		// From there upwards while the element holds nothing that belongs to another node.
		const options = common.filter((c) => linkedInside[c] === below.length && candidates[c].kind === "group" && !taken.has(c));
		if (!options.length) continue;
		const fit = (c) => ratio(candidates[c].box.width, node.box.width) * ratio(candidates[c].box.height, node.box.height);
		const best = options.reduce((a, b) => {
			const difference = fit(b) - fit(a);
			if (Math.abs(difference) > SIZE_TIE) return difference > 0 ? b : a;
			// Same size: an auto-layout frame is a flex or grid container; otherwise the outer element (later in the chain).
			if (Boolean(candidates[b].flex) !== Boolean(candidates[a].flex)) return candidates[b].flex ? b : a;
			return b;
		});
		if (fit(best) < CONTAINER_MIN_SIZE_FIT) continue;
		taken.add(best);
		result.push({ nodeId: node.id, candidate: best, score: fit(best) });
	}
	return result;
};

/**
 * Mapping sanity check: a text node whose element says something very different from the design
 * while another element on the page carries the design text almost exactly.
 * @param {{ id: string, kind: string, text?: { characters?: string } }[]} nodes spec nodes
 * @param {Record<string, { rendered: boolean, text: string }>} elements measured elements by id
 * @param {string[]} pageTexts texts of all text elements on the page
 * @param {{ low?: number, high?: number }} [limits]
 * @returns {{ nodeId: string, elementText: string, betterText: string }[]}
 */
export const findMappingMismatches = (nodes, elements, pageTexts, { low = 0.3, high = 0.8 } = {}) => {
	const profiles = pageTexts.map((text) => ({ text, profile: textProfile(text) }));
	const found = [];
	for (const node of nodes) {
		if (node.kind !== "text") continue;
		const el = elements[node.id];
		const design = figmaText(node).slice(0, 200);
		if (!el?.rendered || !el.text || !normalizeText(design)) continue;
		const designProfile = textProfile(design);
		if (diceOfProfiles(designProfile, textProfile(el.text)) >= low) continue;
		const better = profiles.find((entry) => diceOfProfiles(designProfile, entry.profile) >= high);
		if (better) found.push({ nodeId: node.id, elementText: el.text, betterText: better.text });
	}
	return found;
};
