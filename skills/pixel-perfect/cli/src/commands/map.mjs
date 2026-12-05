import fs from "node:fs";
import path from "node:path";
import { frameArgument, frameConditions, frameDir, loadConfig, loadRoutes, requireAuthStateFile, resolveFrame } from "../config.mjs";
import { diceSimilarity, linkContainers, matchNodes } from "../diff/match.mjs";
import { framePageOptions, loadNodeMap, openFramePage } from "../measure/capture.mjs";
import { collectCandidatesInPage } from "../measure/collect.mjs";
import { recordAuthStops } from "../session.mjs";
import { ConfigError, ensureDir, log, readJson, round, writeJson } from "../util.mjs";

const ROOT_CONFIDENT = 0.7;
/** A node that is not required (a later list row) is linked only above this score. */
const OPTIONAL_CONFIDENT = 0.7;
const SHOWN_AMBIGUOUS = 10;

const preview = (text, max = 40) => {
	const value = String(text ?? "").replace(/\s+/g, " ").trim();
	return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};
const cell = (text) => String(text ?? "").replace(/\|/g, "\\|");
const code = (text) => (text ? `\`${cell(text)}\`` : "");

/**
 * @param {any[]} nodes spec nodes that still need a mapping
 * @param {any[]} candidates page elements
 * @param {any} root frame root found on the page
 * @param {{ rootNode: any, rootAlready: boolean }} context
 */
const matchFrame = (nodes, candidates, root, { rootNode, rootAlready, allNodes = [], presentIds = new Set(), optionalIds = new Set() }) => {
	const matched = matchNodes({ nodes, candidates });
	// Optional nodes (later rows of a list) are linked only when the match is clear, and never reported as missing:
	// the page may show fewer rows than the design, or other data.
	const pairs = matched.pairs.filter((pair) => !optionalIds.has(pair.nodeId) || (pair.status === "confident" && pair.score >= OPTIONAL_CONFIDENT));
	const unmatched = matched.unmatched.filter((u) => !optionalIds.has(u.nodeId));
	const byId = new Map(nodes.map((n) => [n.id, n]));
	const rows = pairs.map((pair) => ({
		...pair,
		...(optionalIds.has(pair.nodeId) ? { reason: "repeated item, linked because it is on the page" } : {}),
		node: byId.get(pair.nodeId),
		candidate: candidates[pair.candidate],
		alternatives: pair.alternatives.map((alt) => ({ ...alt, candidate: candidates[alt.candidate] })),
	}));
	// Layout containers have nothing to match by; they are found around the elements that are linked now.
	const links = new Map(pairs.filter((pair) => pair.status === "confident").map((pair) => [pair.nodeId, pair.candidate]));
	candidates.forEach((candidate, index) => {
		if (candidate.kind === "mapped" && candidate.figmaId && candidate.figmaId !== rootNode.id) links.set(candidate.figmaId, index);
	});
	const containerNodes = new Map(allNodes.map((n) => [n.id, n]));
	for (const link of linkContainers({ nodes: allNodes.filter((n) => n.id !== rootNode.id && !(n.kind === "layout" && presentIds.has(n.id))), links, candidates })) {
		rows.push({
			nodeId: link.nodeId,
			node: containerNodes.get(link.nodeId),
			candidate: candidates[link.candidate],
			score: link.score,
			status: "confident",
			reason: "container, linked by the elements inside it",
			alternatives: [],
		});
	}
	// The root is chosen by size on the page, not by the assignment.
	if (!rootAlready) {
		const confident = root.score >= ROOT_CONFIDENT;
		rows.unshift({
			nodeId: rootNode.id,
			node: rootNode,
			candidate: { tag: root.tag, kind: "box", text: "", selector: root.selector, selectorKind: root.selectorKind },
			score: root.score,
			status: confident ? "confident" : "ambiguous",
			reason: confident ? "" : "root size does not match the frame well",
			alternatives: [],
		});
	}
	return { rows, unmatched: unmatched.map((u) => ({ ...u, node: byId.get(u.nodeId), closest: u.closest && { ...u.closest, candidate: candidates[u.closest.candidate] } })) };
};

const textNote = (node, candidate) => {
	const page = preview(candidate.text);
	if (node.kind !== "text") return page ? `"${page}"` : "";
	const design = preview(node.text?.characters);
	return diceSimilarity(design, candidate.text) >= 0.9 ? `"${page}"` : `"${page}" (design: "${design}")`;
};

const confidenceOf = (row) => round(row.score, 2).toFixed(2);

/** "nth-of-type" selectors break when siblings change; the column tells the agent which entries to replace first. */
const kindOf = (candidate) => candidate.selectorKind ?? "";

/** The proposal the agent reads: what was matched confidently, what needs a choice, what was not found. */
const renderProposal = ({ frameName, url, rows, unmatched, already, rootInfo, truncated, droppedEntries }) => {
	const confident = rows.filter((r) => r.status === "confident");
	const ambiguous = rows.filter((r) => r.status === "ambiguous");
	const lines = [
		`# Map proposal: ${frameName}`,
		"",
		`Checked URL: ${url}`,
		`Frame root: ${rootInfo}`,
		`Already mapped: ${already.byAttribute} by data-figma-id attribute, ${already.byMap} by map.json`,
		`Proposed: ${confident.length} confident, ${ambiguous.length} ambiguous, ${unmatched.length} unmatched`,
		"Layout nodes are not mapped: check rebuilds their boxes from the mapped children.",
		"Selector type, most stable first: id, testid, name, for, aria-label, role, placeholder, class, tag, nth-of-type (last resort: breaks when siblings change).",
	];
	if (truncated) lines.push("Note: the page has more than 2500 candidate elements; the rest were ignored.");
	if (droppedEntries.length) lines.push(`Removed from map.json (no longer resolve): ${droppedEntries.map((e) => `${e.id} → ${e.selector}`).join("; ")}`);
	const header = ["| Node | Name | Kind | Confidence | Selector | Selector type | Text |", "| --- | --- | --- | --- | --- | --- | --- |"];
	const row = (r) => `| ${cell(r.nodeId)} | ${cell(r.node.name)} | ${r.node.kind} | ${confidenceOf(r)} | ${code(r.candidate.selector)} | ${kindOf(r.candidate)} | ${cell(textNote(r.node, r.candidate))} |`;

	lines.push("", "## Confident", "");
	if (confident.length) lines.push(...header, ...confident.map(row));
	else lines.push("None.");

	lines.push("", "## Ambiguous", "");
	if (ambiguous.length) {
		lines.push(
			"Pick the right selector for each node and save it with `map <frame> --set <nodeId>=<selector>` (or add a data-figma-id in the source if no selector is stable enough).",
			"",
			"| Node | Name | Kind | Confidence | Why | Selector | Selector type | Text |",
			"| --- | --- | --- | --- | --- | --- | --- | --- |",
			...ambiguous.map((r) => `| ${cell(r.nodeId)} | ${cell(r.node.name)} | ${r.node.kind} | ${confidenceOf(r)} | ${cell(r.reason)} | ${code(r.candidate.selector)} | ${kindOf(r.candidate)} | ${cell(textNote(r.node, r.candidate))} |`),
		);
		for (const r of ambiguous) {
			if (!r.alternatives.length) continue;
			lines.push("", `Alternatives for ${r.nodeId} (${r.node.name}):`);
			for (const alt of r.alternatives) lines.push(`- ${code(alt.candidate.selector)} (${kindOf(alt.candidate)}) ${round(alt.score, 2).toFixed(2)} ${cell(textNote(r.node, alt.candidate))}`);
		}
	} else lines.push("None.");

	lines.push("", "## Unmatched", "");
	if (unmatched.length) {
		lines.push("| Node | Name | Kind | Box (x, y, w × h) | Design text | Closest element |", "| --- | --- | --- | --- | --- | --- |");
		for (const u of unmatched) {
			const b = u.node.box;
			const closest = u.closest ? `${code(u.closest.candidate.selector)} (${kindOf(u.closest.candidate)}) ${round(u.closest.score, 2).toFixed(2)}` : "none";
			lines.push(`| ${cell(u.nodeId)} | ${cell(u.node.name)} | ${u.node.kind} | ${round(b.x, 0)}, ${round(b.y, 0)}, ${round(b.width, 0)} × ${round(b.height, 0)} | ${cell(u.node.kind === "text" ? `"${preview(u.node.text?.characters)}"` : "")} | ${closest} |`);
		}
		lines.push("", "Unmatched usually means the element is not built or not visible in this state (open the modal with frame actions), or the text is very different. Build it, or map it with `map <frame> --set <nodeId>=<selector>`.");
	} else lines.push("None.");
	return `${lines.join("\n")}\n`;
};

/** @param {unknown} value a flag value: missing, one string or several (repeatable flags) */
const flagList = (value) => {
	if (value === undefined || value === false) return [];
	if (value === true) return [""];
	return Array.isArray(value) ? value.map(String) : [String(value)];
};

/**
 * Parses `--set <nodeId>=<selector>` and `--unset <nodeId>` values. The id ends at the first "=",
 * so selectors may contain "=" ([name="email"]).
 * @param {{ set?: unknown, unset?: unknown }} flags
 * @returns {{ set: { id: string, selector: string }[], unset: string[] }}
 */
export const parseMapEdits = (flags) => {
	const set = flagList(flags.set).map((value) => {
		const at = value.indexOf("=");
		const id = at > 0 ? value.slice(0, at).trim() : "";
		const selector = at > 0 ? value.slice(at + 1).trim() : "";
		if (!id || !selector) throw new ConfigError(`--set "${value}": use --set <nodeId>=<css selector>, e.g. --set 12:34='input[name="email"]'.`);
		return { id, selector };
	});
	const unset = flagList(flags.unset).map((value) => {
		const id = value.trim();
		if (!id) throw new ConfigError("--unset needs a node id: --unset <nodeId>.");
		return id;
	});
	const twice = set.map((e) => e.id).filter((id, i, all) => all.indexOf(id) !== i);
	if (twice.length) throw new ConfigError(`--set names ${[...new Set(twice)].join(", ")} more than once; give one selector per node id.`);
	const both = set.map((e) => e.id).filter((id) => unset.includes(id));
	if (both.length) throw new ConfigError(`${both.join(", ")} is both in --set and --unset; choose one.`);
	return { set, unset };
};

/**
 * Every --set id must be a node of spec.json; an --unset id may also be a leftover entry of map.json.
 * @param {{ set: { id: string }[], unset: string[] }} edits
 * @param {Set<string>} specIds
 * @param {Record<string, string>} existing current map.json nodes
 * @returns {string[]} messages, empty when every id is known
 */
export const unknownEditIds = (edits, specIds, existing) => [
	...edits.set.filter((e) => !specIds.has(e.id)).map((e) => `--set ${e.id}: no node with this id in spec.json`),
	...edits.unset.filter((id) => !specIds.has(id) && !Object.hasOwn(existing, id)).map((id) => `--unset ${id}: no node with this id in spec.json or map.json`),
];

/**
 * @typedef {{ id: string, action: "added" | "changed" | "unchanged" | "removed" | "absent", before: string | null, after: string | null }} MapChange
 */

/**
 * Applies --set/--unset to the map.json nodes; other entries stay as they are.
 * @param {Record<string, string>} existing
 * @param {{ set: { id: string, selector: string }[], unset: string[] }} edits
 * @returns {{ nodes: Record<string, string>, changes: MapChange[] }}
 */
export const mergeNodeMap = (existing, edits) => {
	const nodes = { ...existing };
	/** @type {MapChange[]} */
	const changes = [];
	for (const { id, selector } of edits.set) {
		const before = Object.hasOwn(nodes, id) ? nodes[id] : null;
		nodes[id] = selector;
		changes.push({ id, action: before === null ? "added" : before === selector ? "unchanged" : "changed", before, after: selector });
	}
	for (const id of edits.unset) {
		const before = Object.hasOwn(nodes, id) ? nodes[id] : null;
		delete nodes[id];
		changes.push({ id, action: before === null ? "absent" : "removed", before, after: null });
	}
	return { nodes, changes };
};

/** @param {MapChange} change */
export const describeChange = (change) => {
	if (change.action === "added") return `added ${change.id} → ${change.after}`;
	if (change.action === "changed") return `changed ${change.id}: ${change.before} → ${change.after}`;
	if (change.action === "unchanged") return `unchanged ${change.id} → ${change.after}`;
	if (change.action === "removed") return `removed ${change.id} (was ${change.before})`;
	return `${change.id} was not in map.json, nothing to remove`;
};

/**
 * Runs in the page: how many elements each selector matches, and what the single match is.
 * @param {{ entries: { id: string, selector: string }[] }} input
 */
const probeSelectorsInPage = ({ entries }) =>
	entries.map(({ id, selector }) => {
		let matches;
		try {
			matches = [...document.querySelectorAll(selector)];
		} catch {
			return { id, selector, count: -1 };
		}
		const el = matches[0];
		if (matches.length !== 1) return { id, selector, count: matches.length };
		const cs = getComputedStyle(el);
		const r = el.getBoundingClientRect();
		return {
			id,
			selector,
			count: 1,
			tag: el.localName,
			rendered: cs.display !== "none" && cs.visibility !== "hidden" && r.width + r.height > 0,
			width: Math.round(r.width),
			height: Math.round(r.height),
			text: (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60),
			// Another id on the element means the entry would never apply: check keeps the existing attribute.
			otherId: el.getAttribute("data-figma-id") !== id ? el.getAttribute("data-figma-id") : null,
			// The node already carries the attribute in the source: the attribute wins over map.json at check time.
			sourceHasId: Boolean(document.querySelector(`[data-figma-id="${id.replace(/["\\]/g, "\\$&")}"]`)),
		};
	});

/**
 * Problems that keep a --set entry out of map.json.
 * @param {{ id: string, selector: string, count: number, otherId?: string | null }} probe
 * @returns {string | null}
 */
export const probeProblem = (probe) => {
	if (probe.count === -1) return `${probe.id}: "${probe.selector}" is not a valid CSS selector`;
	if (probe.count === 0) return `${probe.id}: "${probe.selector}" matches no element`;
	if (probe.count > 1) return `${probe.id}: "${probe.selector}" matches ${probe.count} elements; it must match exactly one (add a parent, an attribute or a class)`;
	if (probe.otherId) return `${probe.id}: "${probe.selector}" matches the element of node ${probe.otherId} (data-figma-id="${probe.otherId}")`;
	return null;
};

/**
 * `map <frame> --set <id>=<selector> --unset <id>`: edits single map.json entries. --set opens the page like "map" and "check"
 * do and requires every selector to match exactly one element; on any problem nothing is written.
 * Exit 0 when map.json was written, 1 when a selector did not qualify.
 */
const editMap = async ({ config, dir, name, frame, spec, outDir, flags, edits }) => {
	const mapFile = path.join(outDir, "map.json");
	const rel = (file) => path.relative(dir, file);
	const existing = loadNodeMap(mapFile);
	const specIds = new Set(spec.nodes.map((n) => n.id));
	const unknown = unknownEditIds(edits, specIds, existing);
	if (unknown.length) throw new ConfigError(`map ${name}: nothing written.\n  ${unknown.join("\n  ")}\nNode ids are listed in ${rel(path.join(outDir, "spec.md"))}.`);
	const byId = new Map(spec.nodes.map((n) => [n.id, n]));

	if (edits.set.length) {
		const editedIds = new Set([...edits.set.map((e) => e.id), ...edits.unset]);
		const others = Object.fromEntries(Object.entries(existing).filter(([id]) => specIds.has(id) && !editedIds.has(id)));
		const url = typeof flags.url === "string" ? flags.url : new URL(frame.route ?? "/", config.baseUrl).toString();
		// The other map.json entries are applied first, so a selector that hits an already mapped element is caught.
		const session = await openFramePage(framePageOptions({ config, dir, frame, spec, flags, url, nodeMap: others }), { waitForRoot: false });
		let probes;
		try {
			session.assertSamePage();
			probes = await session.page.evaluate(probeSelectorsInPage, { entries: edits.set });
		} finally {
			await session.browser.close();
		}
		const problems = probes.map(probeProblem).filter(Boolean);
		if (problems.length) {
			log.out(`map ${name}: nothing written to ${rel(mapFile)}.`);
			for (const problem of problems) log.out(`  ${problem}`);
			log.out(`Checked on ${url} in the frame's state (actions, auth, routes). Fix the selectors and run the same command again.`);
			return 1;
		}
		for (const probe of probes) {
			const node = byId.get(probe.id);
			const b = node.box;
			log.out(
				`  ${probe.id} ${node.name}: ${probe.tag} ${probe.width} × ${probe.height}${probe.text ? ` "${preview(probe.text)}"` : ""}; ` +
					`design ${round(b.width, 0)} × ${round(b.height, 0)}${node.kind === "text" ? ` "${preview(node.text?.characters)}"` : ""}`,
			);
			if (!probe.rendered) log.out(`  WARNING: ${probe.id}: the element is not rendered in this state; check will report it as not rendered.`);
			if (probe.sourceHasId) log.out(`  NOTE: ${probe.id}: the source already carries data-figma-id="${probe.id}"; that attribute wins over map.json.`);
		}
	}

	const { nodes, changes } = mergeNodeMap(existing, edits);
	writeJson(mapFile, { version: 1, nodes });
	log.out(`map ${name}: wrote ${rel(mapFile)} (${Object.keys(nodes).length} entries).`);
	for (const change of changes) log.out(`  ${describeChange(change)}`);
	log.out("Next: pixel-perfect check (after this command has finished).");
	return 0;
};

/**
 * `pixel-perfect map <frame> [--write]`: proposes .pixel-perfect/<frame>/map.json ({ nodeId: cssSelector })
 * by matching Figma nodes to page elements (text, position, size, kind), so the source needs no data-figma-id.
 * Exit 0 when every required node is mapped confidently (or already was), 1 otherwise.
 */
const mapFrame = async (positionals, flags) => {
	const { config, dir } = loadConfig();
	const arg = frameArgument(config, positionals[0], "map <frame> [--write] | [--set <nodeId>=<selector>] [--unset <nodeId>]");
	const { name, frame } = resolveFrame(config, arg);
	const outDir = frameDir(dir, config, name);
	const specFile = path.join(outDir, "spec.json");
	if (!fs.existsSync(specFile)) throw new ConfigError(`No spec for "${name}". Run: pixel-perfect spec ${name}`);
	const spec = readJson(specFile);
	const edits = parseMapEdits(flags);
	if (edits.set.length || edits.unset.length) return editMap({ config, dir, name, frame, spec, outDir, flags, edits });
	const rootNode = spec.nodes[0];
	const url = typeof flags.url === "string" ? flags.url : new URL(frame.route ?? "/", config.baseUrl).toString();

	frameConditions(frame);
	const storageState = frame.auth ? requireAuthStateFile(dir, config, frame.auth) : undefined;
	const routes = frame.routes ? loadRoutes(dir, frame.routes) : [];
	const mapFile = path.join(outDir, "map.json");
	const knownIds = new Set(spec.nodes.map((n) => n.id));
	const existing = loadNodeMap(mapFile);
	const usable = Object.fromEntries(Object.entries(existing).filter(([id]) => knownIds.has(id)));

	// Same page setup as "check", including the entries that are already in map.json.
	const session = await openFramePage(
		{
			url,
			rootId: rootNode.id,
			viewport: frame.viewport ?? { width: Math.round(spec.frame.width), height: Math.round(spec.frame.height) },
			deviceScaleFactor: config.pixel.deviceScaleFactor,
			waitFor: frame.waitFor,
			rootSelector: typeof flags["root-selector"] === "string" ? flags["root-selector"] : frame.root,
			ignoreHTTPSErrors: config.ignoreHTTPSErrors,
			storageState,
			authState: frame.auth,
			actions: frame.actions,
			pseudo: frame.pseudo,
			colorScheme: frame.colorScheme,
			time: frame.time,
			routes,
			nodeMap: usable,
		},
		{ waitForRoot: false },
	);
	let found;
	try {
		session.assertSamePage();
		found = await session.page.evaluate(collectCandidatesInPage, {
			rootId: rootNode.id,
			frame: { width: spec.frame.width, height: spec.frame.height },
			skipMapped: true,
			structure: true,
		});
	} finally {
		await session.browser.close();
	}
	if (!found.rootFound) {
		throw new ConfigError(
			`Could not find the frame root on ${url}: no element is about ${Math.round(spec.frame.width)} px wide. ` +
				`Set "root": "<selector>" for this frame in .pixel-perfect/frames.json, or open the state first with "actions".`,
		);
	}

	const applied = session.mapping.applied;
	const droppedEntries = [
		...session.mapping.unresolved,
		...Object.keys(existing).filter((id) => !knownIds.has(id)).map((id) => ({ id, selector: existing[id] })),
	];
	const presentIds = new Set(found.existingIds);
	const already = {
		byMap: Object.keys(applied).length,
		byAttribute: [...presentIds].filter((id) => knownIds.has(id) && !(id in applied)).length,
	};

	const required = spec.nodes.filter((n) => n.required && n.kind !== "root");
	const todo = required.filter((n) => !presentIds.has(n.id));
	const rootAlready = presentIds.has(rootNode.id);
	// Later items of a list are not required, but a row that is on the page should be measured too.
	const optional = spec.nodes.filter((n) => !n.required && n.kind !== "layout" && n.kind !== "root" && !presentIds.has(n.id));
	const { rows, unmatched } = matchFrame([...todo, ...optional], found.candidates, found.root, {
		rootNode,
		rootAlready,
		allNodes: spec.nodes,
		presentIds,
		optionalIds: new Set(optional.map((n) => n.id)),
	});

	const confident = rows.filter((r) => r.status === "confident");
	const ambiguous = rows.filter((r) => r.status === "ambiguous");
	const rootInfo = rootAlready
		? `data-figma-id="${rootNode.id}" (already mapped)`
		: `${found.root.selector} (${found.root.tag}, ${Math.round(found.root.box.width)} × ${Math.round(found.root.box.height)}, chosen by size, score ${found.root.score})`;
	const proposalFile = path.join(ensureDir(outDir), "map-proposal.md");
	fs.writeFileSync(proposalFile, renderProposal({ frameName: name, url, rows, unmatched, already, rootInfo, truncated: found.truncated, droppedEntries }));

	let written = false;
	if (flags.write) {
		// Entries the agent or the user added stay unless they stopped resolving; only confident pairs are added.
		const droppedIds = new Set(droppedEntries.map((e) => e.id));
		const kept = Object.fromEntries(Object.entries(existing).filter(([id]) => !droppedIds.has(id)));
		const fresh = Object.fromEntries(confident.map((r) => [r.nodeId, r.candidate.selector]));
		writeJson(mapFile, { version: 1, nodes: { ...kept, ...fresh } });
		written = true;
	}

	const covered = new Set([...presentIds, ...confident.map((r) => r.nodeId)]);
	const missing = [rootNode, ...required].filter((n) => !covered.has(n.id));
	const rel = (file) => path.relative(dir, file);
	log.out(
		`map ${name}: ${confident.length} confident, ${ambiguous.length} ambiguous, ${unmatched.length} unmatched; ` +
			`already mapped ${already.byAttribute} by attribute, ${already.byMap} by map.json` +
			(droppedEntries.length ? `; ${droppedEntries.length} map.json entries no longer resolve` : ""),
	);
	for (const r of ambiguous.slice(0, SHOWN_AMBIGUOUS)) log.out(`  ambiguous ${r.nodeId} ${r.node.name}: ${r.reason}, best ${r.candidate.selector} (${confidenceOf(r)})`);
	if (ambiguous.length > SHOWN_AMBIGUOUS) log.out(`  …and ${ambiguous.length - SHOWN_AMBIGUOUS} more ambiguous in ${rel(proposalFile)}`);
	log.out(`Proposal: ${rel(proposalFile)}`);
	if (written) log.out(`Wrote ${rel(mapFile)} (${confident.length} new entries, confident pairs only).`);
	else if (confident.length) log.out(`Run again with --write to save the confident pairs to ${rel(mapFile)}.`);
	if (!missing.length) {
		log.out(written ? "Every required node is mapped. Next: pixel-perfect check." : "Every required node is confident.");
		return 0;
	}
	log.out(
		`${missing.length} required nodes are not confident. Link the ambiguous and unmatched ones with "map ${name} --set <nodeId>=<selector>" ` +
			"(repeatable; do not edit map.json through the shell), then run map again. An element that does not exist yet has to be built first; " +
			"in fix and audit mode never add data-figma-id to existing or shared code for this.",
	);
	return 1;
};

export const runMap = recordAuthStops(mapFrame);
