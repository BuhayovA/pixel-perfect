import fs from "node:fs";
import path from "node:path";
import { frameDir, loadConfig, resolveFrame } from "../config.mjs";
import { cssHints, rgbaToCss } from "../figma/css-hints.mjs";
import { findComponentHint, findTypographyHint, parseComponentMap } from "../figma/spec-md.mjs";
import { loadTokenMatcher, nodeMatchContext } from "../figma/token-match.mjs";
import { buildTokenIndex, tokenizeClasses } from "../figma/tokenize.mjs";
import { loadTypographyMap } from "../figma/typography-map.mjs";
import { readCssTokens, resolveRemPx, resolveTokenFiles } from "./tokens.mjs";
import { ConfigError, ensureDir, log, readJson, slugify } from "../util.mjs";

/** @typedef {import("../figma/normalize.mjs").SpecNode} SpecNode */

// A closing comment marker inside a name would end the JSX comment early.
const safe = (text) => text.replace(/\*\//g, "");

const toComponentName = (name) =>
	`${name
		.replace(/[^A-Za-z0-9]+/g, " ")
		.trim()
		.split(" ")
		.map((w) => w.charAt(0).toUpperCase() + w.slice(1))
		.join("") || "Figma"}Frame`;

/** String literals keep {, } and < in Figma text from breaking JSX. */
const textJsx = (characters) =>
	characters
		.split("\n")
		.map((line) => `{${JSON.stringify(line)}}`)
		.join("<br />");

/** Classes for a part of the text that Figma styles differently from the rest of the layer. */
const runClasses = (run, base) => {
	const classes = [];
	if (run.weight !== undefined && run.weight !== base.weight) classes.push(`font-[${run.weight}]`);
	if (run.size !== undefined && run.size !== base.size) classes.push(`text-[${run.size}px]`);
	if (run.family !== undefined && run.family !== base.family) classes.push(`font-['${run.family.replace(/\s+/g, "_")}']`);
	if (run.italic !== undefined && run.italic !== /italic/i.test(base.style)) classes.push(run.italic ? "italic" : "not-italic");
	if (run.decoration !== undefined && run.decoration !== base.decoration) {
		classes.push(run.decoration === "UNDERLINE" ? "underline" : run.decoration === "STRIKETHROUGH" ? "line-through" : "no-underline");
	}
	if (run.color && JSON.stringify(run.color) !== JSON.stringify(base.color)) classes.push(`text-[${rgbaToCss(run.color).replace(/\s+/g, "_")}]`);
	return classes;
};

const textWithRuns = (text) => {
	if (!text.runs?.length) return textJsx(text.characters);
	let out = "";
	let pos = 0;
	for (const run of [...text.runs].sort((a, b) => a.start - b.start)) {
		if (run.start > pos) out += textJsx(text.characters.slice(pos, run.start));
		const part = textJsx(text.characters.slice(run.start, run.end));
		const classes = runClasses(run, text);
		out += classes.length ? `<span className="${classes.join(" ")}">${part}</span>` : part;
		pos = run.end;
	}
	if (pos < text.characters.length) out += textJsx(text.characters.slice(pos));
	return out;
};

/** Font family, weight, size, line-height and letter-spacing classes: the typography component sets them. */
const TYPOGRAPHY_CLASS = /^(font-\[|font-(thin|extralight|light|normal|medium|semibold|bold|extrabold|black)$|text-\[-?[\d.]+px\]$|leading-\[|tracking-\[)/;
const WEIGHT_CLASS = /^font-(thin|extralight|light|normal|medium|semibold|bold|extrabold|black)$|^font-\[\d+\]$/;

/**
 * Auto-layout becomes flex, other parents get relative/absolute children.
 * @param {SpecNode[]} nodes
 * @param {Record<string, string>} assetSrc
 * @param {(classes: string[], node: SpecNode) => string[]} tokenize exact token classes for raw values (identity keeps them)
 * @param {ReturnType<typeof parseComponentMap>} components project components by Figma name (comment only, markup stays)
 * @param {import("../figma/typography-map.mjs").TypographyMap | null} typography text styles rendered with the typography component
 */
const buildJsx = (nodes, assetSrc, tokenize, components, typography) => {
	const byId = new Map(nodes.map((n) => [n.id, n]));
	/** @type {Map<string, SpecNode[]>} */
	const children = new Map();
	for (const n of nodes) {
		if (!n.parentId) continue;
		if (!children.has(n.parentId)) children.set(n.parentId, []);
		children.get(n.parentId)?.push(n);
	}

	/** @param {SpecNode} node @param {number} depth */
	const render = (node, depth) => {
		const pad = "\t".repeat(depth);
		const parent = node.parentId ? byId.get(node.parentId) : undefined;
		const kids = children.get(node.id) ?? [];
		const textStyle = findTypographyHint(node, typography);
		// The variant sets font, size, line-height and letter-spacing; a weight the variant may lack stays.
		const hinted = cssHints(node, parent).tailwind.filter((c) => !textStyle || !TYPOGRAPHY_CLASS.test(c) || (textStyle.weightSuffix && WEIGHT_CLASS.test(c)));
		const classes = tokenize(hinted, node);

		// Figma places children of a non-auto-layout parent absolutely. The hint already carries absolute/left/top
		// (minus the parent's border); the fallback is for hints filtered down to nothing.
		if (parent && !parent.layout) {
			if (!classes.includes("absolute")) classes.push("absolute", `left-[${node.box.x - parent.box.x}px]`, `top-[${node.box.y - parent.box.y}px]`);
			if (!classes.some((c) => c.startsWith("w-["))) classes.push(`w-[${node.box.width}px]`);
			if (!classes.some((c) => c.startsWith("h-[")) && node.kind !== "text") classes.push(`h-[${node.box.height}px]`);
		}
		// An absolutely placed element already is the containing block of its children; "relative" after "absolute"
		// would win in Tailwind's stylesheet and put the element back into the flow.
		const positioned = classes.includes("absolute");
		if (node.layout && kids.some((k) => k.sizing.absolute) && !positioned) classes.push("relative");
		if (!node.layout && kids.length) {
			if (!positioned) classes.push("relative");
			if (!classes.some((c) => c.startsWith("w-["))) classes.push(`w-[${node.box.width}px]`);
			if (!classes.some((c) => c.startsWith("h-[") || c.startsWith("min-h-["))) classes.push(`h-[${node.box.height}px]`);
		}
		const attrs = `data-figma-id="${node.id}" className="${[...new Set(classes)].join(" ")}"`;
		// A JSX comment is only valid as a child, so the root element gets none.
		const component = parent ? findComponentHint(node, components) : null;
		// Only a comment: swapping markup could move the box, so the agent does that and re-checks.
		const componentComment = component
			? `${pad}{/* Figma component "${safe(component.figmaName)}": project component <${safe(component.name)}> from "${safe(component.import)}" */}\n`
			: "";
		const comment = parent ? `${pad}{/* ${safe(node.name)} */}\n${componentComment}` : "";

		if (node.kind === "text" && node.text && textStyle && typography) {
			const styleComment = `${pad}{/* Figma style "${safe(textStyle.styleName)}" → ${safe(typography.component)} ${safe(typography.prop)}="${safe(textStyle.variant)}" */}\n`;
			return `${comment}${styleComment}${pad}<${typography.component} ${typography.prop}="${textStyle.variant}" ${attrs}>${textWithRuns(node.text)}</${typography.component}>`;
		}
		if (node.kind === "text" && node.text) {
			return `${comment}${pad}<p ${attrs}>${textWithRuns(node.text)}</p>`;
		}
		const src = assetSrc[node.id];
		const isLeafAsset = (node.kind === "asset" || node.kind === "image") && src && !kids.length;
		if (isLeafAsset || (node.kind === "asset" && src)) {
			// An <img> has no layout of its own: keep placement classes, force the exact Figma box, drop padding/flex.
			const placement = classes.filter((c) => /^(absolute|relative|left-|top-|right-|bottom-|z-\[|rotate-\[|col-|row-|self-|justify-self-|shrink-0|flex-1|flex-\[|min-w-0|min-h-0|opacity-|rounded)/.test(c));
			const fill = node.fills.find((f) => f.type === "image");
			const fit = node.kind === "image" ? (fill && fill.type === "image" && fill.scaleMode === "FIT" ? "object-contain" : "object-cover") : "";
			const imgClasses = [...new Set([...placement, `w-[${node.box.width}px]`, `h-[${node.box.height}px]`, "block", fit].filter(Boolean))];
			return `${comment}${pad}<img data-figma-id="${node.id}" src="${src}" alt="" width={${node.box.width}} height={${node.box.height}} className="${imgClasses.join(" ")}" />`;
		}
		// An image with children is exported as its original fill (spec --assets), so the children below are drawn once.
		const imageFill = node.fills.find((f) => f.type === "image");
		const backgroundSize = imageFill?.scaleMode === "FIT" ? "contain" : "cover";
		const style = node.kind === "image" && src ? ` style={{ backgroundImage: "url(${src})", backgroundSize: "${backgroundSize}", backgroundPosition: "center", backgroundRepeat: "no-repeat" }}` : "";
		if (!kids.length) return `${comment}${pad}<div ${attrs}${style} />`;
		return `${comment}${pad}<div ${attrs}${style}>\n${kids.map((k) => render(k, depth + 1)).join("\n")}\n${pad}</div>`;
	};
	return render(nodes[0], 2);
};

/** A starting point only: the agent swaps raw values for tokens and markup for project components. */
export const runScaffold = async (positionals, flags) => {
	const { config, file, dir } = loadConfig();
	const arg = positionals[0];
	if (!arg) throw new ConfigError("Usage: pixel-perfect scaffold <frame> [--out <file.tsx>] [--component <Name>]");
	const { name } = resolveFrame(config, arg);
	const outDir = frameDir(dir, config, name);
	const specFile = path.join(outDir, "spec.json");
	if (!fs.existsSync(specFile)) throw new ConfigError(`No spec for "${name}". Run: pixel-perfect spec ${name} --assets`);
	const spec = readJson(specFile);

	const manifestFile = path.join(outDir, "assets.json");
	/** @type {Record<string, string>} */
	const assetSrc = {};
	if (fs.existsSync(manifestFile)) {
		for (const a of readJson(manifestFile)) {
			if (!a.file) continue;
			const publicRel = a.file.split(path.sep).join("/").replace(/^public\//, "/");
			assetSrc[a.id] = publicRel.startsWith("/") ? publicRel : `/${publicRel}`;
		}
	}
	const component = typeof flags.component === "string" ? flags.component : toComponentName(name);
	// Project tokens replace raw values only when they are exact, so the scaffold still passes the check.
	// Tailwind 3 uses the class index of the project's own Tailwind; Tailwind 4 reads @theme from tokens.css.
	const { files: tokenFiles } = resolveTokenFiles(config.tokens.css, dir);
	const colorScheme = config.frames[name]?.colorScheme;
	const matcher = flags.raw ? null : await loadTokenMatcher({ config, configFile: file, dir, colorScheme });
	const tailwind3 = matcher?.kind === "tailwind3" ? matcher : null;
	const tailwind4 = tokenFiles.some((f) => /@theme\b|@import\s+["']tailwindcss["']/.test(fs.readFileSync(f, "utf8")));
	const tokenIndex = flags.raw || tailwind3 || !tailwind4 ? null : buildTokenIndex(readCssTokens(tokenFiles, { colorScheme, remPx: resolveRemPx(config.tokens, tokenFiles).remPx }));
	/** @type {(classes: string[], node: SpecNode) => string[]} */
	const tokenize = tailwind3
		? (classes, node) => tailwind3.tokenize(classes, nodeMatchContext(node))
		: tokenIndex
			? (classes) => tokenizeClasses(classes, tokenIndex)
			: (classes) => [...classes];
	const typography = flags.raw ? null : (matcher?.typography ?? (config.typography ? loadTypographyMap({ typography: config.typography, dir, outDir: config.outDir }) : null));
	const typographyNodes = typography ? spec.nodes.filter((n) => findTypographyHint(n, typography)) : [];
	const typographyImport =
		typography && typographyNodes.length
			? config.typography?.from && !/\.(d\.)?[mc]?tsx?$/.test(config.typography.from)
				? `import { ${typography.component} } from "${config.typography.from}";\n`
				: `// ${typography.component}: import it from the project's UI kit (typography.from in pp.config.json is not a package name).\n`
			: "";
	const components = parseComponentMap(readJson(file).components);
	const componentHints = spec.nodes.filter((n) => n.parentId && findComponentHint(n, components));
	const missingAssets = spec.nodes.filter((n) => (n.kind === "asset" || n.kind === "image") && !assetSrc[n.id]);
	const code = `// Generated by "pixel-perfect scaffold ${name}" from Figma file version ${spec.frame.fileVersion}.
// Exact Figma values as Tailwind arbitrary classes. data-figma-id is temporary: "pixel-perfect finish" removes it; swap raw values for project tokens
// and markup for project components, then run "pixel-perfect check ${name}" until it passes.
import type { FC } from "react";
${typographyImport}
export const ${component}: FC = () => (
${buildJsx(spec.nodes, assetSrc, tokenize, components, typography)}
);
`;
	const outFile = typeof flags.out === "string" ? path.resolve(flags.out) : path.join(outDir, `${slugify(name)}.scaffold.tsx`);
	ensureDir(path.dirname(outFile));
	fs.writeFileSync(outFile, code);
	log.out(
		[
			`Scaffold written: ${path.relative(dir, outFile)} (component ${component}, ${spec.nodes.length} elements).`,
			tailwind3
				? `Tokens: class index of ${tailwind3.summary.tailwindConfig} (${tailwind3.summary.classes} classes${tailwind3.summary.fallback ? ", resolveConfig fallback" : ""}); exact matches use project classes (max-w-modal-sm, p-m, text-text-primary).`
				: "",
			tailwind3?.summary.skippedColors.length ? `Theme colors skipped (CSS variable not in tokens.css): ${tailwind3.summary.skippedColors.slice(0, 10).join(", ")}` : "",
			typographyNodes.length && typography
				? `${typographyNodes.length} text node(s) use <${typography.component} ${typography.prop}="...">; check that it passes className and data-figma-id to the element it renders.`
				: "",
			componentHints.length ? `${componentHints.length} node(s) have a project component hint (comment above the element); swap markup only if the box stays exact.` : "",
			missingAssets.length ? `No exported file for ${missingAssets.length} asset/image nodes; run "pixel-perfect spec ${name} --assets --force".` : "",
			`Next: render <${component} /> on ${config.frames[name]?.route ?? "its route"}, adapt it to project components, run pixel-perfect check ${name}.`,
		]
			.filter(Boolean)
			.join("\n"),
	);
	return 0;
};
