/**
 * Playwright serializes this function into the page, so it cannot use imports or outer variables.
 * Colors and lengths come back as numbers so the Node side never parses CSS.
 * @param {{ rootId: string, textIds: string[] }} input
 */
export const collectInPage = ({ rootId, textIds }) => {
	const canvas = document.createElement("canvas");
	canvas.width = 1;
	canvas.height = 1;
	const ctx = canvas.getContext("2d", { willReadFrequently: true });

	const probe = document.createElement("span");
	probe.style.display = "none";
	document.body.appendChild(probe);
	const clamp = (x) => Math.max(0, Math.min(255, Math.round(x)));
	/** Chrome serializes computed colors as rgb()/rgba() or color(srgb ...). */
	const parseSerialized = (value) => {
		const rgb = value.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/);
		if (rgb) {
			const a = rgb[4] === undefined ? 1 : rgb[4].endsWith("%") ? Number.parseFloat(rgb[4]) / 100 : Number(rgb[4]);
			return { r: clamp(Number(rgb[1])), g: clamp(Number(rgb[2])), b: clamp(Number(rgb[3])), a: Math.round(a * 1000) / 1000 };
		}
		const srgb = value.match(/^color\(srgb\s+([-\d.e]+)\s+([-\d.e]+)\s+([-\d.e]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/);
		if (srgb) {
			const a = srgb[4] === undefined ? 1 : srgb[4].endsWith("%") ? Number.parseFloat(srgb[4]) / 100 : Number(srgb[4]);
			return { r: clamp(Number(srgb[1]) * 255), g: clamp(Number(srgb[2]) * 255), b: clamp(Number(srgb[3]) * 255), a: Math.round(a * 1000) / 1000 };
		}
		return null;
	};
	/** color-mix converts oklch, lab etc. to srgb. Canvas is the last resort and loses precision at low alpha. */
	const color = (value) => {
		if (!value || value === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
		const direct = parseSerialized(value);
		if (direct) return direct;
		probe.style.color = `color-mix(in srgb, ${value} 100%, transparent 0%)`;
		const mixed = parseSerialized(getComputedStyle(probe).color);
		if (mixed) return mixed;
		ctx.clearRect(0, 0, 1, 1);
		ctx.fillStyle = "#000";
		ctx.fillStyle = value;
		ctx.fillRect(0, 0, 1, 1);
		const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
		return { r, g, b, a: Math.round((a / 255) * 1000) / 1000 };
	};
	const num = (value) => {
		const n = Number.parseFloat(value);
		return Number.isFinite(n) ? n : 0;
	};
	/** Splits on top-level commas only. */
	const splitTop = (value) => {
		const parts = [];
		let depth = 0;
		let cur = "";
		for (const ch of value) {
			if (ch === "(") depth++;
			if (ch === ")") depth--;
			if (ch === "," && depth === 0) {
				parts.push(cur.trim());
				cur = "";
				continue;
			}
			cur += ch;
		}
		if (cur.trim()) parts.push(cur.trim());
		return parts;
	};
	/** "rgba(0,0,0,.1) 0px 1px 2px 0px inset" → structured shadow. */
	const shadows = (value) => {
		if (!value || value === "none") return [];
		// Tailwind v4 composes shadows from several variables that default to transparent 0 0 0 0; they render nothing.
		const invisible = (s) => s.color.a === 0 || (s.x === 0 && s.y === 0 && s.blur === 0 && s.spread === 0);
		return splitTop(value).map((part) => {
			const inset = /\binset\b/.test(part);
			const colorMatch = part.match(/(rgba?|hsla?|oklch|oklab|lab|lch|color|color-mix)\([^)]*(\([^)]*\)[^)]*)*\)|#[0-9a-fA-F]{3,8}/);
			const rest = part.replace(colorMatch ? colorMatch[0] : "", "").replace("inset", "");
			const lengths = rest.trim().split(/\s+/).filter(Boolean).map(num);
			return {
				inset,
				x: lengths[0] ?? 0,
				y: lengths[1] ?? 0,
				blur: lengths[2] ?? 0,
				spread: lengths[3] ?? 0,
				color: color(colorMatch ? colorMatch[0] : "currentcolor"),
			};
		}).filter((s) => !invisible(s));
	};

	const isRendered = (el) => {
		const cs = getComputedStyle(el);
		const r = el.getBoundingClientRect();
		return cs.display !== "none" && cs.visibility !== "hidden" && r.width + r.height > 0;
	};

	const rootCandidates = [...document.querySelectorAll(`[data-figma-id="${CSS.escape(rootId)}"]`)];
	const root = rootCandidates.find(isRendered) ?? rootCandidates[0];
	if (!root) return { rootFound: false, elements: {}, duplicates: [] };
	const origin = root.getBoundingClientRect();
	const textSet = new Set(textIds);

	/** Declared faces, read once. Weight is a number or a range ("100 900"). */
	const declaredFaces = [...document.fonts].map((face) => {
		const [min, max = min] = face.weight.split(/\s+/).map((w) => (w === "normal" ? 400 : w === "bold" ? 700 : Number(w)));
		return {
			family: face.family.replace(/^["']|["']$/g, "").toLowerCase(),
			min: Number.isFinite(min) ? min : 400,
			max: Number.isFinite(max) ? max : 400,
			loaded: face.status === "loaded",
		};
	});
	const GENERIC_FAMILIES = new Set(["serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui", "ui-serif", "ui-sans-serif", "ui-monospace", "ui-rounded", "emoji", "math", "fangsong", "-apple-system", "blinkmacsystemfont"]);
	/** A family without any declared face is a system font only if it renders differently from every generic fallback. */
	const isInstalledFont = (family) => {
		const sample = "mmmmmmmmmmlli";
		const widthOf = (font) => {
			ctx.font = `72px ${font}`;
			return ctx.measureText(sample).width;
		};
		return ["monospace", "serif", "sans-serif"].some((base) => widthOf(`"${family}", ${base}`) !== widthOf(base));
	};
	const fontLoadedCache = new Map();
	/** document.fonts.check() is true when no face matches, so it cannot tell a fallback from a loaded font. */
	const isFontLoaded = (family, weight) => {
		const key = `${family}|${weight}`;
		if (!fontLoadedCache.has(key)) {
			const name = family.toLowerCase();
			const faces = declaredFaces.filter((face) => face.family === name);
			const loaded = GENERIC_FAMILIES.has(name) || (faces.length ? faces.some((face) => face.loaded && face.min <= weight && weight <= face.max) : isInstalledFont(family));
			fontLoadedCache.set(key, loaded);
		}
		return fontLoadedCache.get(key);
	};
	/** "50%" or "50% 20%" are shares of the border box; one number per corner is enough, the smaller radius decides. */
	const cornerRadius = (value, width, height) => {
		if (!value.includes("%")) return num(value);
		const [horizontal, vertical = horizontal] = value.split(/\s+/).filter(Boolean);
		const lengthOf = (part, basis) => (part.endsWith("%") ? (num(part) * basis) / 100 : num(part));
		return Math.min(lengthOf(horizontal, width), lengthOf(vertical, height));
	};

	const describeElement = (el) => {
		const classes = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3) : [];
		return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${classes.map((c) => `.${c}`).join("")}`;
	};
	const SIDES = ["Top", "Right", "Bottom", "Left"];
	const MAX_WRAPPERS = 6;
	/**
	 * Elements between `el` and its nearest ancestor with a data-figma-id that take space or move their content:
	 * padding, margin, border, gap, max-width, position, transform. They are not in the design, so nothing else reports them.
	 */
	const wrappersAbove = (el) => {
		const found = [];
		for (let cur = el.parentElement; cur && cur !== document.documentElement && !cur.hasAttribute("data-figma-id") && found.length < MAX_WRAPPERS; cur = cur.parentElement) {
			const ws = getComputedStyle(cur);
			if (ws.display === "contents") continue;
			const facts = [];
			for (const prop of ["padding", "margin", "border"]) {
				for (const sideName of SIDES) {
					const value = num(ws[`${prop}${sideName}${prop === "border" ? "Width" : ""}`]);
					if (prop === "border" && ws[`border${sideName}Style`] === "none") continue;
					if (Math.abs(value) >= 0.5) facts.push({ property: `${prop}-${sideName.toLowerCase()}`, px: value });
				}
			}
			if (/flex|grid/.test(ws.display)) {
				if (num(ws.columnGap) >= 0.5) facts.push({ property: "column-gap", px: num(ws.columnGap) });
				if (num(ws.rowGap) >= 0.5) facts.push({ property: "row-gap", px: num(ws.rowGap) });
			}
			const notes = [];
			if (ws.maxWidth !== "none") notes.push(`max-width ${ws.maxWidth}`);
			if (ws.position !== "static") notes.push(`position ${ws.position}`);
			if (ws.transform !== "none") notes.push("transform");
			if (!facts.length && !notes.length) continue;
			found.push({ element: describeElement(cur), facts, notes });
		}
		return found;
	};

	// With duplicate ids the visible copy inside the root is measured (mobile and desktop variants of one element).
	const candidates = new Map();
	for (const el of document.querySelectorAll("[data-figma-id]")) {
		const id = el.getAttribute("data-figma-id");
		if (candidates.has(id)) candidates.get(id).push(el);
		else candidates.set(id, [el]);
	}

	/** @type {Record<string, any>} */
	const elements = {};
	const duplicates = [];
	for (const [id, copies] of candidates) {
		if (copies.length > 1) duplicates.push(id);
		const el = copies.length === 1 ? copies[0] : copies.find((copy) => root.contains(copy) && isRendered(copy)) ?? copies.find(isRendered) ?? copies[0];
		const cs = getComputedStyle(el);
		const r = el.getBoundingClientRect();
		const rendered = cs.display !== "none" && cs.visibility !== "hidden" && r.width + r.height > 0;
		const box = { x: r.left - origin.left, y: r.top - origin.top, width: r.width, height: r.height };

		// Text: the ink box of the text content can differ from the element box (block elements stretch).
		let textBox = null;
		let lineCount = 0;
		if (textSet.has(id)) {
			const range = document.createRange();
			range.selectNodeContents(el);
			const rr = range.getBoundingClientRect();
			if (rr.width > 0) textBox = { x: rr.left - origin.left, y: rr.top - origin.top, width: rr.width, height: rr.height };
			// Group client rects into visual lines; <br> and inline fragments produce extra rects on the same line.
			const lh = Number.parseFloat(getComputedStyle(el).lineHeight) || Number.parseFloat(getComputedStyle(el).fontSize) * 1.2;
			const tops = [...range.getClientRects()].filter((rect) => rect.width > 0).map((rect) => rect.top).sort((a, b) => a - b);
			for (let i = 0; i < tops.length; i++) if (i === 0 || tops[i] - tops[i - 1] > lh * 0.5) lineCount++;
		}
		// Style of every text node inside, so a bold or colored part of a sentence can be checked too.
		const runs = [];
		if (textSet.has(id)) {
			const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
			for (let t = walker.nextNode(); t; t = walker.nextNode()) {
				if (!t.data.trim() || !t.parentElement) continue;
				const ps = getComputedStyle(t.parentElement);
				runs.push({
					text: t.data,
					weight: Number(ps.fontWeight),
					size: num(ps.fontSize),
					family: ps.fontFamily.split(",")[0].trim().replace(/^["']|["']$/g, ""),
					italic: ps.fontStyle !== "normal",
					decoration: ps.textDecorationLine,
					color: color(ps.color),
				});
			}
		}
		const families = cs.fontFamily.split(",").map((f) => f.trim().replace(/^["']|["']$/g, ""));
		const fontLoaded = textSet.has(id) ? isFontLoaded(families[0], num(cs.fontWeight)) : true;
		const innerImage = el.tagName === "IMG" ? el : el.querySelector(":scope > img, :scope > picture > img");
		const side = (s) => ({
			width: cs[`border${s}Style`] === "none" ? 0 : num(cs[`border${s}Width`]),
			color: color(cs[`border${s}Color`]),
			style: cs[`border${s}Style`],
		});

		elements[id] = {
			tag: el.tagName.toLowerCase(),
			rendered,
			box,
			textBox,
			lineCount,
			runs,
			text: (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 200),
			font: {
				families,
				loaded: fontLoaded,
				weight: num(cs.fontWeight),
				style: cs.fontStyle,
				size: num(cs.fontSize),
				lineHeight: cs.lineHeight === "normal" ? null : num(cs.lineHeight),
				letterSpacing: cs.letterSpacing === "normal" ? 0 : num(cs.letterSpacing),
				transform: cs.textTransform,
				decoration: cs.textDecorationLine,
				align: cs.textAlign,
				whiteSpace: cs.whiteSpace,
				color: color(cs.color),
				textShadow: shadows(cs.textShadow),
				// How the element cuts overflowing text: "2" for line-clamp-2, "ellipsis" for truncate.
				lineClamp: cs.webkitLineClamp || "none",
				textOverflow: cs.textOverflow,
			},
			// List markers are not part of the text: a Figma list needs <li> elements that show them.
			list: textSet.has(id) ? { items: el.querySelectorAll("li").length + (el.tagName === "LI" ? 1 : 0), marker: getComputedStyle(el.querySelector("li") ?? el).listStyleType } : null,
			background: { color: color(cs.backgroundColor), image: cs.backgroundImage },
			border: { top: side("Top"), right: side("Right"), bottom: side("Bottom"), left: side("Left"), sizing: cs.boxSizing },
			outline: {
				width: cs.outlineStyle === "none" ? 0 : num(cs.outlineWidth),
				color: color(cs.outlineColor),
				offset: num(cs.outlineOffset),
			},
			radius: [
				cornerRadius(cs.borderTopLeftRadius, r.width, r.height),
				cornerRadius(cs.borderTopRightRadius, r.width, r.height),
				cornerRadius(cs.borderBottomRightRadius, r.width, r.height),
				cornerRadius(cs.borderBottomLeftRadius, r.width, r.height),
			],
			padding: {
				top: num(cs.paddingTop),
				right: num(cs.paddingRight),
				bottom: num(cs.paddingBottom),
				left: num(cs.paddingLeft),
			},
			margin: { top: num(cs.marginTop), right: num(cs.marginRight), bottom: num(cs.marginBottom), left: num(cs.marginLeft) },
			gap: { row: num(cs.rowGap), column: num(cs.columnGap) },
			// Unmapped elements around this one that take space; the report names them when a position or size is off.
			wrappers: el === root ? [] : wrappersAbove(el),
			position: cs.position,
			display: cs.display,
			flexDirection: cs.flexDirection,
			justify: cs.justifyContent,
			alignItems: cs.alignItems,
			opacity: num(cs.opacity),
			boxShadow: shadows(cs.boxShadow),
			filter: cs.filter,
			backdropFilter: cs.backdropFilter,
			// An image wrapper (Next/Image) crops through the <img> inside it.
			objectFit: innerImage && innerImage !== el ? getComputedStyle(innerImage).objectFit : cs.objectFit,
			innerImage: Boolean(innerImage) && innerImage !== el,
			// Next/Image and similar wrappers carry the id on a parent of the <img>.
			isImage: el.tagName === "IMG" || el.tagName === "PICTURE" || el.tagName === "VIDEO" || /url\(/.test(cs.backgroundImage) || !!el.querySelector(":scope > img, :scope > picture"),
			isSvg: el.tagName === "svg" || el.tagName === "SVG" || !!el.querySelector(":scope > svg, :scope > img"),
			imageComplete: innerImage ? innerImage.complete && innerImage.naturalWidth > 0 : true,
		};
	}
	probe.remove();
	return { rootFound: true, elements, duplicates: [...new Set(duplicates)], url: location.href };
};

/**
 * Page elements that float over the frame and are not part of the design: fixed, sticky or absolute boxes inside the
 * frame's area that carry no data-figma-id, contain none and sit in no mapped element (cookie bar, chat bubble, toast,
 * promo banner). They land in the screenshot, so the pixel diff differs where nothing in the code is wrong.
 * @param {{ rootId: string, max?: number }} input
 * @returns {{ element: string, position: string, box: { x: number, y: number, width: number, height: number } }[]}
 */
export const collectOverlaysInPage = ({ rootId, max = 8 }) => {
	const root = [...document.querySelectorAll("[data-figma-id]")].find((el) => el.getAttribute("data-figma-id") === rootId);
	if (!root) return [];
	const origin = root.getBoundingClientRect();
	const describe = (el) => {
		const classes = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3) : [];
		return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${classes.map((c) => `.${c}`).join("")}`;
	};
	const found = [];
	for (const el of document.body.querySelectorAll("*")) {
		if (found.length >= max) break;
		if (el === root || el.contains(root) || el.ownerSVGElement) continue;
		const cs = getComputedStyle(el);
		const floats = cs.position === "fixed" || cs.position === "sticky" || (cs.position === "absolute" && !root.contains(el));
		if (!floats || cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
		if (el.hasAttribute("data-figma-id") || el.querySelector("[data-figma-id]")) continue;
		const mappedParent = el.parentElement?.closest("[data-figma-id]");
		if (mappedParent && mappedParent !== root) continue;
		// A floating box inside another one already listed is the same overlay.
		if (found.some((f) => f.node.contains(el))) continue;
		const r = el.getBoundingClientRect();
		if (r.width * r.height < 100) continue;
		const overlaps = r.left < origin.right && origin.left < r.right && r.top < origin.bottom && origin.top < r.bottom;
		if (!overlaps) continue;
		const painted = cs.backgroundColor !== "rgba(0, 0, 0, 0)" || cs.backgroundImage !== "none" || el.textContent.trim() !== "" || el.querySelector("img, svg, canvas, video") !== null;
		if (!painted) continue;
		found.push({ node: el, element: describe(el), position: cs.position, box: { x: Math.round(r.left - origin.left), y: Math.round(r.top - origin.top), width: Math.round(r.width), height: Math.round(r.height) } });
	}
	return found.map(({ element, position, box }) => ({ element, position, box }));
};

/**
 * Puts data-figma-id on elements found by the frame's map.json selectors. Source attributes win:
 * an id that already exists on the page, or an element that already has an id, is left alone.
 * Runs in the page only; the project's source code is never touched.
 * @param {{ entries: [string, string][] }} input node id and CSS selector pairs
 * @returns {{ applied: Record<string, string>, unresolved: { id: string, selector: string, reason: string }[] }}
 */
export const applyMapInPage = ({ entries }) => {
	const isRendered = (el) => {
		const cs = getComputedStyle(el);
		const r = el.getBoundingClientRect();
		return cs.display !== "none" && cs.visibility !== "hidden" && r.width + r.height > 0;
	};
	const applied = {};
	const unresolved = [];
	for (const [id, selector] of entries) {
		if (document.querySelector(`[data-figma-id="${id.replace(/["\\]/g, "\\$&")}"]`)) continue;
		let matches;
		try {
			matches = [...document.querySelectorAll(selector)];
		} catch {
			unresolved.push({ id, selector, reason: "is not a valid CSS selector" });
			continue;
		}
		if (!matches.length) {
			unresolved.push({ id, selector, reason: "matched nothing" });
			continue;
		}
		const free = matches.filter((el) => !el.hasAttribute("data-figma-id"));
		if (!free.length) {
			unresolved.push({ id, selector, reason: "matched only elements that already have another data-figma-id" });
			continue;
		}
		// A hidden match is still used when nothing else matches, so the check reports "not rendered" instead of "missing".
		(free.find(isRendered) ?? free[0]).setAttribute("data-figma-id", id);
		applied[id] = selector;
	}
	return { applied, unresolved };
};

/**
 * Gathers the elements that can stand for a Figma node: visible text, images, svg icons and painted boxes
 * inside the frame root, with their box relative to the root, own text and a unique CSS selector.
 * The root is the element with data-figma-id={rootId}; without one, the element that best matches the frame size.
 * With textsOnly it only returns the texts of the text elements (the mapping sanity check of "check").
 * With selectorIds it returns a unique selector for the element that carries each of these data-figma-id values
 * inside the root ("finish": the selectors replace the attributes).
 * With structure it also returns unpainted containers (kind "group"), elements that already carry an id (kind "mapped",
 * no selector) and for every entry the index of its nearest listed ancestor ("parent", -1 for none).
 * @param {{ rootId: string, frame?: { width: number, height: number }, skipMapped?: boolean, textsOnly?: boolean, selectorIds?: string[], structure?: boolean }} input
 */
export const collectCandidatesInPage = ({ rootId, frame, skipMapped = false, textsOnly = false, selectorIds = undefined, structure = false }) => {
	const MAX_CANDIDATES = 2500;
	const MAX_TEXT = 200;
	const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "TITLE", "BR", "WBR", "SOURCE", "TRACK", "OPTION", "PICTURE", "DEFS"]);
	const clean = (s) => s.replace(/\s+/g, " ").trim();
	const quote = (s) => s.replace(/["\\]/g, "\\$&");
	const isRendered = (el) => {
		const cs = getComputedStyle(el);
		const r = el.getBoundingClientRect();
		return cs.display !== "none" && cs.visibility !== "hidden" && r.width + r.height > 0;
	};

	// React useId (":r1:", "«r1»", "_r_1_"), Radix/Headless UI/MUI ids, long numbers and hashes change between renders or builds.
	const GENERATED_ID = /[:«»]|^_r_|^(radix|headlessui|mui|react|rc|downshift)-|^__|\d{4,}|[0-9a-f]{8,}/i;
	// Utility classes (Tailwind and similar) are what a fix edits, and CSS-in-JS classes are hashes: neither makes a stable selector.
	const UNSTABLE_CLASS =
		/[:[\]/.!@()%#,]|^__|^(css|sc|jsx|emotion|styled|chakra|tw)-|[0-9a-f]{6,}|^-?(m[trblxyse]?|p[trblxyse]?|w|h|size|min-w|max-w|min-h|max-h|text|font|leading|tracking|bg|from|via|to|border|rounded|shadow|ring|outline|flex|grid|gap|space-[xy]|items|justify|content|self|place|order|col|row|basis|grow|shrink|top|left|right|bottom|inset|start|end|z|opacity|overflow|overscroll|cursor|pointer-events|select|transition|duration|ease|delay|animate|translate|scale|rotate|skew|transform|origin|fill|stroke|object|aspect|line-clamp|whitespace|break|decoration|underline-offset|divide|backdrop|blur|drop-shadow|list|indent|align|sr|tabular|appearance|resize|scroll|snap|touch|will-change|isolation|mix-blend|bg-blend|box|float|clear|columns|table|caption|accent|caret|group|peer)(-|$)|^(block|inline|inline-block|inline-flex|inline-grid|hidden|contents|absolute|relative|fixed|sticky|static|visible|invisible|collapse|container|truncate|uppercase|lowercase|capitalize|normal-case|italic|not-italic|underline|overline|line-through|no-underline|antialiased|subpixel-antialiased|filter|dark|light)$/;
	const TEST_ATTRIBUTES = ["data-testid", "data-test-id", "data-test", "data-cy", "data-qa"];
	const FORM_TAGS = new Set(["input", "select", "textarea", "button", "form", "fieldset", "output"]);
	const MAX_ATTRIBUTE_VALUE = 80;
	const MAX_CLASSES = 6;
	// Most stable first. A combined selector gets the weakest kind of its parts; a bare tag does not weaken it.
	const KIND_ORDER = ["id", "testid", "name", "for", "aria-label", "role", "placeholder", "class", "tag", "nth-of-type"];
	const weakestKind = (kinds) => {
		const real = kinds.filter((kind) => kind !== "tag");
		if (!real.length) return "tag";
		return real.reduce((a, b) => (KIND_ORDER.indexOf(b) > KIND_ORDER.indexOf(a) ? b : a));
	};
	const unique = (selector, el) => {
		try {
			const found = document.querySelectorAll(selector);
			return found.length === 1 && found[0] === el;
		} catch {
			return false;
		}
	};
	const attr = (name, value) => `[${name}="${quote(value)}"]`;
	const usable = (value) => Boolean(value) && value.length <= MAX_ATTRIBUTE_VALUE;
	/** Selectors built from the element's own attributes and classes, most stable first; uniqueness is not checked here. */
	const ownOptions = (el) => {
		const tag = el.localName;
		const options = [];
		const id = el.getAttribute("id");
		if (usable(id) && !GENERATED_ID.test(id)) options.push({ selector: `#${CSS.escape(id)}`, kind: "id" });
		for (const name of TEST_ATTRIBUTES) {
			const value = el.getAttribute(name);
			if (usable(value)) options.push({ selector: attr(name, value), kind: "testid" });
		}
		const name = el.getAttribute("name");
		if (usable(name) && FORM_TAGS.has(tag)) options.push({ selector: `${tag}${attr("name", name)}`, kind: "name" });
		const target = tag === "label" ? el.getAttribute("for") : null;
		if (usable(target) && !GENERATED_ID.test(target)) options.push({ selector: `label${attr("for", target)}`, kind: "for" });
		const label = el.getAttribute("aria-label");
		const role = el.getAttribute("role");
		if (usable(label)) {
			options.push({ selector: attr("aria-label", label), kind: "aria-label" });
			options.push({ selector: `${tag}${attr("aria-label", label)}`, kind: "aria-label" });
			if (usable(role)) options.push({ selector: `${attr("role", role)}${attr("aria-label", label)}`, kind: "role" });
		}
		const placeholder = el.getAttribute("placeholder");
		if (usable(placeholder)) options.push({ selector: `${tag}${attr("placeholder", placeholder)}`, kind: "placeholder" });
		if (usable(role)) options.push({ selector: `${tag}${attr("role", role)}`, kind: "role" });
		const classes = [...el.classList].filter((c) => !UNSTABLE_CLASS.test(c)).slice(0, MAX_CLASSES).map((c) => `.${CSS.escape(c)}`);
		for (const c of classes) options.push({ selector: `${tag}${c}`, kind: "class" });
		for (let i = 0; i < classes.length; i++) {
			for (let j = i + 1; j < classes.length; j++) options.push({ selector: `${tag}${classes[i]}${classes[j]}`, kind: "class" });
		}
		return options;
	};
	const anchorMemo = new Map();
	/** The most stable own selector that is unique on the page, or null. */
	const anchorOf = (el) => {
		if (!anchorMemo.has(el)) anchorMemo.set(el, ownOptions(el).find((option) => unique(option.selector, el)) ?? null);
		return anchorMemo.get(el);
	};
	const segmentOf = (el) => {
		const tag = el.localName;
		const same = el.parentElement ? [...el.parentElement.children].filter((c) => c.localName === tag) : [];
		return same.length > 1 ? { selector: `${tag}:nth-of-type(${same.indexOf(el) + 1})`, kind: "nth-of-type" } : { selector: tag, kind: "tag" };
	};
	/**
	 * A selector unique on the page, as stable as possible: the element's own id, test id, name, label for, aria-label,
	 * role, placeholder or classes; then one of these under the nearest uniquely anchored ancestor; then a tag path
	 * with :nth-of-type (it breaks when siblings are added, so it is the last resort).
	 * @returns {{ selector: string, kind: string } | null}
	 */
	const selectorFor = (el) => {
		const own = anchorOf(el);
		if (own) return own;
		const locals = [...ownOptions(el), { selector: el.localName, kind: "tag" }];
		for (let cur = el.parentElement; cur && cur !== document.documentElement; cur = cur.parentElement) {
			const anchor = anchorOf(cur);
			if (!anchor) continue;
			for (const local of locals) {
				const selector = `${anchor.selector} ${local.selector}`;
				if (unique(selector, el)) return { selector, kind: weakestKind([anchor.kind, local.kind]) };
			}
			// An outer anchor only widens the scope, so it cannot make the element unique where the nearest one failed.
			break;
		}
		const parts = [];
		for (let cur = el; cur && cur !== document.documentElement; cur = cur.parentElement) {
			parts.unshift(anchorOf(cur) ?? segmentOf(cur));
			const selector = parts.map((part) => part.selector).join(" > ");
			if (unique(selector, el)) return { selector, kind: weakestKind(parts.map((part) => part.kind)) };
		}
		return null;
	};

	const attributeRoots = [...document.querySelectorAll(`[data-figma-id="${quote(rootId)}"]`)];
	let root = attributeRoots.find(isRendered) ?? attributeRoots[0] ?? null;
	let rootHow = "attribute";
	let rootScore = 1;
	if (!root && frame && !textsOnly) {
		// Width decides, height counts less: the page is often taller or shorter than the design while it is being fixed.
		const sizeScore = (el) => {
			const r = el.getBoundingClientRect();
			return 1 - Math.min(1, Math.abs(r.width - frame.width) / frame.width) - 0.3 * Math.min(1, Math.abs(r.height - frame.height) / frame.height);
		};
		let best = null;
		for (const el of document.body.querySelectorAll("*")) {
			if (SKIP_TAGS.has(el.tagName) || el.ownerSVGElement || !isRendered(el)) continue;
			const score = sizeScore(el);
			// The first element wins ties, which is the outermost one.
			if (!best || score > best.score + 0.02) best = { el, score };
		}
		const bodyScore = sizeScore(document.body);
		if (!best || bodyScore > best.score + 0.02) best = { el: document.body, score: bodyScore };
		if (best.score >= 0.5) {
			root = best.el;
			rootHow = "size";
			rootScore = Math.round(best.score * 1000) / 1000;
		}
	}
	if (!root) return { rootFound: false, candidates: [], texts: [], existingIds: [] };
	const origin = root.getBoundingClientRect();

	if (selectorIds) {
		const selectors = {};
		const unresolved = [];
		for (const id of selectorIds) {
			const copies = [...document.querySelectorAll(`[data-figma-id="${quote(id)}"]`)];
			// Same pick as collectInPage, so the selector points at the element "check" measures.
			const el = copies.length === 1 ? copies[0] : (copies.find((copy) => root.contains(copy) && isRendered(copy)) ?? copies.find(isRendered) ?? copies[0]);
			if (!el || !root.contains(el)) continue;
			const found = selectorFor(el);
			if (found) selectors[id] = found.selector;
			else unresolved.push(id);
		}
		return { rootFound: true, selectors, unresolved };
	}

	const displayCache = new Map();
	const displayOf = (el) => {
		if (!displayCache.has(el)) displayCache.set(el, getComputedStyle(el).display);
		return displayCache.get(el);
	};
	const inlineMemo = new Map();
	/** True when everything inside is inline, so the element's whole text is one run of text (a paragraph with a bold word). */
	const isInlineOnly = (el) => {
		if (!inlineMemo.has(el)) inlineMemo.set(el, [...el.children].every((c) => /^(inline|contents)/.test(displayOf(c)) && isInlineOnly(c)));
		return inlineMemo.get(el);
	};
	const ownTextOf = (el) => {
		let text = "";
		for (const node of el.childNodes) if (node.nodeType === Node.TEXT_NODE) text += ` ${node.data}`;
		return clean(text);
	};
	const textOf = (el) => {
		const own = ownTextOf(el);
		if (el.children.length && isInlineOnly(el)) return clean(el.textContent ?? "").slice(0, MAX_TEXT);
		return own.slice(0, MAX_TEXT);
	};

	const texts = new Set();
	const candidates = [];
	// With "structure": every candidate knows its nearest ancestor in the list, unpainted containers are listed as
	// "group" and elements that already carry an id as "mapped", so layout containers can be found by what they hold.
	const indexOfElement = new Map();
	const parentIndex = (el) => {
		for (let cur = el.parentElement; cur && cur !== root; cur = cur.parentElement) if (indexOfElement.has(cur)) return indexOfElement.get(cur);
		return -1;
	};
	const existingIds = [...new Set([...document.querySelectorAll("[data-figma-id]")].map((el) => el.getAttribute("data-figma-id")))];
	let truncated = false;
	for (const el of root.querySelectorAll("*")) {
		if (SKIP_TAGS.has(el.tagName) || el.ownerSVGElement) continue;
		const text = textOf(el);
		if (textsOnly) {
			if (text && isRendered(el)) texts.add(text);
			continue;
		}
		if (skipMapped && el.hasAttribute("data-figma-id") && !structure) continue;
		const cs = getComputedStyle(el);
		if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
		const r = el.getBoundingClientRect();
		if (r.width < 1 || r.height < 1 || (r.width < 2 && r.height < 2)) continue;
		if (skipMapped && el.hasAttribute("data-figma-id")) {
			// Not a candidate for a node, only a fixed point of the tree.
			if (candidates.length < MAX_CANDIDATES) {
				const parent = parentIndex(el);
				indexOfElement.set(el, candidates.length);
				candidates.push({ tag: el.localName, kind: "mapped", figmaId: el.getAttribute("data-figma-id"), paint: false, box: { x: r.left - origin.left, y: r.top - origin.top, width: r.width, height: r.height }, text: "", selector: null, selectorKind: null, parent });
			}
			continue;
		}
		const hasBorder = ["Top", "Right", "Bottom", "Left"].some((s) => cs[`border${s}Style`] !== "none" && Number.parseFloat(cs[`border${s}Width`]) > 0);
		const transparentBackground = cs.backgroundColor === "rgba(0, 0, 0, 0)" || cs.backgroundColor === "transparent" || /\/\s*0(\.0+)?\s*\)$/.test(cs.backgroundColor);
		const hasBackgroundImage = cs.backgroundImage !== "none";
		const paint = !transparentBackground || hasBackgroundImage || hasBorder || cs.boxShadow !== "none";

		let kind = null;
		if (text) kind = "text";
		else if (el.localName === "img" && /\.svg(\?|#|$)/i.test(el.getAttribute("src") ?? "")) kind = "asset";
		else if (["img", "video", "canvas", "object", "embed", "iframe"].includes(el.localName)) kind = "image";
		else if (el.localName === "svg") kind = "asset";
		else if (/url\(/.test(cs.backgroundImage)) kind = "image";
		else if (paint) kind = "box";
		// An unpainted element with children can only stand for a layout container.
		if (!kind && structure && el.children.length) kind = "group";
		if (!kind) continue;
		if (candidates.length >= MAX_CANDIDATES) {
			truncated = true;
			break;
		}
		const found = selectorFor(el);
		if (!found) continue;
		const parent = structure ? parentIndex(el) : undefined;
		if (structure) indexOfElement.set(el, candidates.length);
		candidates.push({
			tag: el.localName,
			kind,
			paint,
			box: { x: r.left - origin.left, y: r.top - origin.top, width: r.width, height: r.height },
			text,
			selector: found.selector,
			selectorKind: found.kind,
			...(structure ? { parent, flex: /flex|grid/.test(cs.display) } : {}),
		});
	}

	if (textsOnly) return { rootFound: true, candidates: [], texts: [...texts].slice(0, 1500), existingIds };
	const rootSelector = rootHow === "attribute" ? { selector: `[data-figma-id="${quote(rootId)}"]`, kind: "data-figma-id" } : selectorFor(root);
	return {
		rootFound: true,
		root: {
			selector: rootSelector?.selector ?? null,
			selectorKind: rootSelector?.kind ?? null,
			how: rootHow,
			score: rootScore,
			tag: root.localName,
			box: { x: origin.left + scrollX, y: origin.top + scrollY, width: origin.width, height: origin.height },
		},
		candidates,
		truncated,
		existingIds,
	};
};
