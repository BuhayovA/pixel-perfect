/**
 * Where a computed value comes from: for a failing finding the report names the CSS rule (or inline style, or the
 * parent an inherited value comes from) that sets the property now. An agent that knows "padding-left: 16px is set
 * by .px-4" changes that class; one that knows "by .uikit-button in a package stylesheet" overrides or hands off
 * instead of editing the wrong place round after round.
 */

/** Properties that inherit, so the rule may sit on an ancestor. */
const INHERITED = ["color", "font-family", "font-size", "font-style", "font-weight", "letter-spacing", "line-height", "text-align", "text-transform"];
const SIZE_PROPERTIES = ["width", "height", "min-width", "max-width", "min-height", "max-height", "flex-basis", "flex-grow", "flex-shrink", "align-self", "aspect-ratio"];
const MARGIN_PROPERTIES = ["margin-top", "margin-right", "margin-bottom", "margin-left"];
const MAX_TARGETS = 12;

/**
 * CSS properties that decide a finding, null when the finding is not about one property of its own element.
 * @param {{ check: string, property: string }} v
 * @param {{ layout?: { mode?: string } | null } | undefined} node
 * @returns {string[] | null}
 */
export const cssPropertiesOf = (v, node) => {
	const p = v.property;
	if (v.check === "geometry") return p === "size" ? SIZE_PROPERTIES : p === "position" ? MARGIN_PROPERTIES : null;
	if (v.check === "layout") {
		if (p === "gap") return [node?.layout?.mode === "HORIZONTAL" ? "column-gap" : "row-gap"];
		return [p];
	}
	if (v.check === "typography" || v.check === "drift" || v.check === "design") {
		if (p === "text-decoration") return ["text-decoration-line"];
		if (p === "wrapping") return ["white-space", "width", "max-width"];
		if (/^(font-family|font-weight|font-size|font-style|line-height|letter-spacing|color|text-transform|text-align)$/.test(p)) return [p];
		if (/^(padding-|border-.*radius|column-gap|row-gap|gap$|background-color)/.test(p)) return p === "gap" ? ["column-gap", "row-gap"] : [p === "border-radius" ? "border-top-left-radius" : p];
		return null;
	}
	if (v.check === "radius") return [p === "border-radius" ? "border-top-left-radius" : p];
	if (v.check === "paint") return p === "background-color" || p === "opacity" ? [p] : p === "background-image" ? ["background-image"] : p === "object-fit" ? ["object-fit"] : null;
	if (v.check === "stroke") {
		const side = /(top|right|bottom|left)/.exec(p)?.[1] ?? "top";
		return [`border-${side}-width`, `border-${side}-color`, "outline-width", "box-shadow"];
	}
	if (v.check === "shadow") return [p];
	return null;
};

/**
 * Elements and properties to look up: the first root causes that are about a CSS property.
 * @param {{ nodeId: string, check: string, property: string, severity: string, consequenceOf?: string | null }[]} violations
 * @param {Map<string, any>} byId spec nodes by id
 * @returns {{ id: string, properties: string[] }[]}
 */
export const provenanceTargets = (violations, byId) => {
	/** @type {Map<string, Set<string>>} */
	const wanted = new Map();
	for (const v of violations) {
		if (v.severity !== "fail" || v.consequenceOf || v.check === "coverage" || v.check === "pixel") continue;
		const properties = cssPropertiesOf(v, byId.get(v.nodeId));
		if (!properties) continue;
		if (!wanted.has(v.nodeId)) {
			if (wanted.size >= MAX_TARGETS) continue;
			wanted.set(v.nodeId, new Set());
		}
		for (const property of properties) wanted.get(v.nodeId).add(property);
	}
	return [...wanted].map(([id, properties]) => ({ id, properties: [...properties] }));
};

/**
 * " Now set by: .px-4 { padding-left: 1rem } (globals.css)." for the properties of one finding; "" when nothing is known.
 * @param {{ check: string, property: string }} v
 * @param {any} node
 * @param {Record<string, { value: string, selector: string, sheet: string, from?: string }> | undefined} found per property
 */
export const provenanceNote = (v, node, found) => {
	if (!found) return "";
	const properties = cssPropertiesOf(v, node) ?? [];
	const parts = [];
	for (const property of properties) {
		const source = found[property];
		if (!source) continue;
		// For sizes and margins only a declaration that does something is worth a line (not a reset to 0 or auto).
		if (v.check === "geometry" && /^(0(px|%)?|auto|none|normal|initial)$/.test(source.value)) continue;
		const where = source.selector === "style attribute" ? "the element's style attribute" : `${source.selector}${source.sheet ? ` (${source.sheet})` : ""}`;
		parts.push(`${property}: ${source.value} ← ${where}${source.from ? `, inherited from ${source.from}` : ""}`);
	}
	if (!parts.length) return "";
	const label = v.check === "geometry" ? "Declared on this element" : "Now set by";
	return ` ${label}: ${parts.join("; ")}.`;
};

/**
 * Runs in the page (serialized by Playwright: no imports, no outer variables).
 * For each element and property: the declaration that wins the cascade, as far as style sheets tell it.
 * @param {{ targets: { id: string, properties: string[] }[], inherited: string[] }} input
 * @returns {Record<string, Record<string, { value: string, selector: string, sheet: string, from?: string }>>}
 */
export const collectProvenanceInPage = ({ targets, inherited }) => {
	const describe = (el) => {
		const classes = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3) : [];
		return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${classes.map((c) => `.${c}`).join("")}`;
	};
	const splitTop = (text) => {
		const parts = [];
		let depth = 0;
		let cur = "";
		for (const ch of text) {
			if (ch === "(" || ch === "[") depth++;
			if (ch === ")" || ch === "]") depth--;
			if (ch === "," && depth === 0) {
				parts.push(cur.trim());
				cur = "";
			} else cur += ch;
		}
		if (cur.trim()) parts.push(cur.trim());
		return parts;
	};
	/** Rough specificity: ids, then classes/attributes/pseudo-classes, then tags; :where() counts nothing. */
	const specificity = (selector) => {
		let text = selector;
		for (let before = ""; before !== text; ) {
			before = text;
			text = text.replace(/:where\([^()]*\)/g, "");
		}
		text = text.replace(/\[[^\]]*\]/g, "[a]").replace(/::[\w-]+/g, " el");
		const ids = (text.match(/#[\w-]+/g) ?? []).length;
		// A class is a dot followed by name characters or escaped characters (.md\:flex, .w-1\.5, .px-\[16px\]); ".a.b" is two.
		const classes = (text.match(/\.(?:\\.|[\w-])+|\[a\]|:(?!is\(|not\(|has\()[\w-]+/g) ?? []).length;
		const tags = (text.match(/(^|[\s>+~(,])[a-zA-Z][\w-]*/g) ?? []).length;
		return ids * 10000 + classes * 100 + tags;
	};
	const sheetName = (sheet) => {
		for (let cur = sheet; cur; cur = cur.parentStyleSheet) {
			if (cur.href) return decodeURIComponent(cur.href.split("?")[0].split("/").slice(-1)[0]).slice(0, 60);
			if (cur.ownerRule?.href) return decodeURIComponent(String(cur.ownerRule.href).split("?")[0].split("/").slice(-1)[0]).slice(0, 60);
			const owner = cur.ownerNode;
			const label = owner?.getAttribute?.("data-vite-dev-id") ?? owner?.getAttribute?.("data-n-href") ?? owner?.getAttribute?.("data-href") ?? owner?.id;
			if (label) return String(label).split("?")[0].split("/").slice(-1)[0].slice(0, 60);
		}
		return "<style>";
	};

	/** Every style rule with the conditions around it resolved; layers in order of first appearance. */
	const layerOrder = [];
	const noteLayer = (name) => {
		if (name && !layerOrder.includes(name)) layerOrder.push(name);
	};
	const rules = [];
	const walk = (list, sheet, layer) => {
		for (const rule of list) {
			const kind = rule.constructor?.name ?? "";
			if (kind === "CSSStyleRule") {
				rules.push({ rule, sheet, layer, order: rules.length });
				continue;
			}
			if (kind === "CSSLayerStatementRule") {
				for (const name of rule.nameList ?? []) noteLayer(layer ? `${layer}.${name}` : name);
				continue;
			}
			let inner;
			try {
				inner = rule.cssRules ?? rule.styleSheet?.cssRules;
			} catch {
				inner = null;
			}
			if (!inner) continue;
			if (kind === "CSSMediaRule" && !matchMedia(rule.conditionText ?? rule.media?.mediaText ?? "all").matches) continue;
			if (kind === "CSSSupportsRule" && !CSS.supports(rule.conditionText)) continue;
			if (kind === "CSSImportRule") {
				if (rule.media?.mediaText && !matchMedia(rule.media.mediaText).matches) continue;
				const name = rule.layerName != null ? (layer ? `${layer}.${rule.layerName}` : rule.layerName || `(anonymous ${rules.length})`) : layer;
				noteLayer(name);
				walk(inner, rule.styleSheet ?? sheet, name);
				continue;
			}
			if (kind === "CSSLayerBlockRule") {
				const name = layer ? `${layer}.${rule.name}` : rule.name || `(anonymous ${rules.length})`;
				noteLayer(name);
				walk(inner, sheet, name);
				continue;
			}
			if (kind === "CSSKeyframesRule" || kind === "CSSFontFaceRule" || kind === "CSSPageRule") continue;
			walk(inner, sheet, layer);
		}
	};
	for (const sheet of document.styleSheets) {
		let list;
		try {
			list = sheet.cssRules;
		} catch {
			// A cross-origin style sheet cannot be read.
			continue;
		}
		walk(list, sheet, null);
	}
	const layerRank = (layer) => (layer === null ? Number.MAX_SAFE_INTEGER : layerOrder.indexOf(layer));

	const matchCache = new Map();
	/** The parts of a rule's selector list that match the element, with their highest specificity. */
	const matchOf = (entry, el) => {
		let perRule = matchCache.get(el);
		if (!perRule) matchCache.set(el, (perRule = new Map()));
		if (perRule.has(entry)) return perRule.get(entry);
		let result = null;
		try {
			if (el.matches(entry.rule.selectorText)) {
				const parts = splitTop(entry.rule.selectorText).filter((part) => {
					try {
						return el.matches(part);
					} catch {
						return false;
					}
				});
				const best = parts.sort((a, b) => specificity(b) - specificity(a))[0] ?? entry.rule.selectorText;
				result = { selector: best, specificity: specificity(best) };
			}
		} catch {
			result = null;
		}
		perRule.set(entry, result);
		return result;
	};
	/**
	 * The logical twin of a physical property (padding-left -> padding-inline-start). Tailwind 4 writes px-4 as
	 * padding-inline, which a style rule only reports under the logical name. Horizontal writing is assumed.
	 */
	const logicalName = (property, rtl) => {
		const side = { top: "block-start", bottom: "block-end", left: rtl ? "inline-end" : "inline-start", right: rtl ? "inline-start" : "inline-end" };
		const box = /^(padding|margin)-(top|right|bottom|left)$/.exec(property);
		if (box) return `${box[1]}-${side[box[2]]}`;
		const border = /^border-(top|right|bottom|left)-(width|color|style)$/.exec(property);
		if (border) return `border-${side[border[1]]}-${border[2]}`;
		const size = /^(min-|max-)?(width|height)$/.exec(property);
		if (size) return `${size[1] ?? ""}${size[2] === "width" ? "inline" : "block"}-size`;
		return null;
	};
	/** The winning declaration of `property` on `el` itself (not inherited), or null. */
	const declaredOn = (el, property) => {
		const logical = logicalName(property, getComputedStyle(el).direction === "rtl");
		const read = (style) => {
			const name = style.getPropertyValue(property) ? property : logical && style.getPropertyValue(logical) ? logical : null;
			return name ? { value: style.getPropertyValue(name), important: style.getPropertyPriority(name) === "important" } : null;
		};
		const inlineDeclared = el.style ? read(el.style) : null;
		const inline = inlineDeclared?.value;
		const inlineImportant = Boolean(inlineDeclared?.important);
		let best = null;
		for (const entry of rules) {
			const declared = read(entry.rule.style);
			if (!declared) continue;
			const value = declared.value;
			const match = matchOf(entry, el);
			if (!match) continue;
			const important = declared.important;
			const candidate = { value, important, layer: layerRank(entry.layer), specificity: match.specificity, order: entry.order, selector: match.selector, sheet: sheetName(entry.sheet) };
			// Important declarations win; for them an earlier layer beats a later one, for normal ones the later layer wins.
			const beats = (a, b) => {
				if (a.important !== b.important) return a.important;
				if (a.layer !== b.layer) return a.important ? a.layer < b.layer : a.layer > b.layer;
				if (a.specificity !== b.specificity) return a.specificity > b.specificity;
				return a.order > b.order;
			};
			if (!best || beats(candidate, best)) best = candidate;
		}
		if (inline && (inlineImportant || !best?.important)) return { value: inline.trim().slice(0, 80), selector: "style attribute", sheet: "" };
		return best ? { value: best.value.trim().slice(0, 80), selector: best.selector.slice(0, 120), sheet: best.sheet } : null;
	};

	const root = document.documentElement;
	const result = {};
	for (const { id, properties } of targets) {
		const copies = [...document.querySelectorAll("[data-figma-id]")].filter((el) => el.getAttribute("data-figma-id") === id);
		const el = copies.find((copy) => copy.getClientRects().length > 0) ?? copies[0];
		if (!el) continue;
		const found = {};
		for (const property of properties) {
			const own = declaredOn(el, property);
			if (own) {
				found[property] = own;
				continue;
			}
			if (!inherited.includes(property)) continue;
			for (let parent = el.parentElement; parent && parent !== root.parentNode; parent = parent.parentElement) {
				const from = declaredOn(parent, property);
				if (from) {
					found[property] = { ...from, from: describe(parent) };
					break;
				}
			}
		}
		if (Object.keys(found).length) result[id] = found;
	}
	return result;
};

export const INHERITED_PROPERTIES = INHERITED;
