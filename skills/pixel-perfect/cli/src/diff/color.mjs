/** @typedef {{ r: number, g: number, b: number, a: number }} Rgba */

const srgbToLinear = (c) => {
	const v = c / 255;
	return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};

/** sRGB (0-255) → CIE Lab (D65). */
export const toLab = ({ r, g, b }) => {
	const [lr, lg, lb] = [r, g, b].map(srgbToLinear);
	const x = (lr * 0.4124564 + lg * 0.3575761 + lb * 0.1804375) / 0.95047;
	const y = lr * 0.2126729 + lg * 0.7151522 + lb * 0.072175;
	const z = (lr * 0.0193339 + lg * 0.119192 + lb * 0.9503041) / 1.08883;
	const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
	const [fx, fy, fz] = [x, y, z].map(f);
	return { L: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
};

/** CIEDE2000 color difference. ~1 is the smallest difference most people can see. */
export const deltaE2000 = (c1, c2) => {
	const l1 = toLab(c1);
	const l2 = toLab(c2);
	const rad = Math.PI / 180;
	const C1 = Math.hypot(l1.a, l1.b);
	const C2 = Math.hypot(l2.a, l2.b);
	const Cm = (C1 + C2) / 2;
	const G = 0.5 * (1 - Math.sqrt(Cm ** 7 / (Cm ** 7 + 25 ** 7)));
	const a1 = l1.a * (1 + G);
	const a2 = l2.a * (1 + G);
	const C1p = Math.hypot(a1, l1.b);
	const C2p = Math.hypot(a2, l2.b);
	const h = (bb, aa) => {
		if (bb === 0 && aa === 0) return 0;
		const angle = Math.atan2(bb, aa) / rad;
		return angle >= 0 ? angle : angle + 360;
	};
	const h1 = h(l1.b, a1);
	const h2 = h(l2.b, a2);
	const dL = l2.L - l1.L;
	const dC = C2p - C1p;
	let dh = 0;
	if (C1p * C2p !== 0) {
		dh = h2 - h1;
		if (dh > 180) dh -= 360;
		else if (dh < -180) dh += 360;
	}
	const dH = 2 * Math.sqrt(C1p * C2p) * Math.sin((dh / 2) * rad);
	const Lm = (l1.L + l2.L) / 2;
	const Cmp = (C1p + C2p) / 2;
	let hm = h1 + h2;
	if (C1p * C2p !== 0) {
		if (Math.abs(h1 - h2) > 180) hm = h1 + h2 < 360 ? (h1 + h2 + 360) / 2 : (h1 + h2 - 360) / 2;
		else hm = (h1 + h2) / 2;
	}
	const T =
		1 -
		0.17 * Math.cos((hm - 30) * rad) +
		0.24 * Math.cos(2 * hm * rad) +
		0.32 * Math.cos((3 * hm + 6) * rad) -
		0.2 * Math.cos((4 * hm - 63) * rad);
	const dTheta = 30 * Math.exp(-(((hm - 275) / 25) ** 2));
	const Rc = 2 * Math.sqrt(Cmp ** 7 / (Cmp ** 7 + 25 ** 7));
	const Sl = 1 + (0.015 * (Lm - 50) ** 2) / Math.sqrt(20 + (Lm - 50) ** 2);
	const Sc = 1 + 0.045 * Cmp;
	const Sh = 1 + 0.015 * Cmp * T;
	const Rt = -Math.sin(2 * dTheta * rad) * Rc;
	return Math.sqrt((dL / Sl) ** 2 + (dC / Sc) ** 2 + (dH / Sh) ** 2 + Rt * (dC / Sc) * (dH / Sh));
};

/** Alpha-composite a list of colors bottom → top over transparent. */
export const composite = (colors) =>
	colors.reduce(
		(acc, c) => {
			const a = c.a + acc.a * (1 - c.a);
			if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
			const mix = (top, bottom) => Math.round((top * c.a + bottom * acc.a * (1 - c.a)) / a);
			return { r: mix(c.r, acc.r), g: mix(c.g, acc.g), b: mix(c.b, acc.b), a: Math.round(a * 1000) / 1000 };
		},
		{ r: 0, g: 0, b: 0, a: 0 },
	);

/** @param {Rgba} c */
export const toHex = (c) => {
	const hex = `#${[c.r, c.g, c.b].map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
	return c.a >= 0.999 ? hex : `${hex} @ ${Math.round(c.a * 100)}%`;
};

/** CSS named colors that show up in token files and computed styles. */
const NAMED_COLORS = {
	white: [255, 255, 255],
	black: [0, 0, 0],
	red: [255, 0, 0],
	green: [0, 128, 0],
	blue: [0, 0, 255],
	gray: [128, 128, 128],
	grey: [128, 128, 128],
	silver: [192, 192, 192],
	yellow: [255, 255, 0],
	orange: [255, 165, 0],
	purple: [128, 0, 128],
	navy: [0, 0, 128],
	teal: [0, 128, 128],
	maroon: [128, 0, 0],
	olive: [128, 128, 0],
	lime: [0, 255, 0],
	aqua: [0, 255, 255],
	cyan: [0, 255, 255],
	fuchsia: [255, 0, 255],
	magenta: [255, 0, 255],
};

/** "120deg", "0.5turn", "2rad", "100grad" or a bare number → degrees. */
const hueDegrees = (text) => {
	const value = Number.parseFloat(text);
	if (text.endsWith("turn")) return value * 360;
	if (text.endsWith("grad")) return value * 0.9;
	if (text.endsWith("rad")) return (value * 180) / Math.PI;
	return value;
};

/** Handles hex, named colors, rgb(), hsl(), oklch() and oklab(). Returns 0-255 channels plus alpha, or null. */
export const parseCssColor = (value) => {
	const v = value.trim().toLowerCase();
	if (v === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
	if (NAMED_COLORS[v]) return { r: NAMED_COLORS[v][0], g: NAMED_COLORS[v][1], b: NAMED_COLORS[v][2], a: 1 };
	const hex = v.match(/^#([0-9a-f]{3,8})$/);
	if (hex) {
		let h = hex[1];
		if (h.length <= 4) h = [...h].map((c) => c + c).join("");
		const n = (i) => Number.parseInt(h.slice(i, i + 2), 16);
		return { r: n(0), g: n(2), b: n(4), a: h.length === 8 ? Math.round((n(6) / 255) * 1000) / 1000 : 1 };
	}
	const fn = v.match(/^(rgba?|hsla?|oklch|oklab)\(([^)]+)\)$/);
	if (!fn) return null;
	const parts = fn[2].replace(/\//g, " ").replace(/,/g, " ").split(/\s+/).filter(Boolean);
	const pct = (s, scale) => (s.endsWith("%") ? (Number.parseFloat(s) / 100) * scale : Number.parseFloat(s));
	const alpha = parts[3] !== undefined ? pct(parts[3], 1) : 1;
	const clamp = (x) => Math.max(0, Math.min(255, Math.round(x)));
	if (parts.length < 3 || [parts[0], parts[1], parts[2], alpha].some((x) => Number.isNaN(typeof x === "number" ? x : Number.parseFloat(x)))) return null;
	if (fn[1].startsWith("rgb")) return { r: clamp(pct(parts[0], 255)), g: clamp(pct(parts[1], 255)), b: clamp(pct(parts[2], 255)), a: alpha };
	if (fn[1].startsWith("hsl")) {
		const h = (((hueDegrees(parts[0]) % 360) + 360) % 360) / 360;
		const s = pct(parts[1], 1);
		const l = pct(parts[2], 1);
		const f = (n) => {
			const k = (n + h * 12) % 12;
			return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
		};
		return { r: clamp(f(0) * 255), g: clamp(f(8) * 255), b: clamp(f(4) * 255), a: alpha };
	}
	// CSS Color 4: 100% chroma or a/b equals 0.4.
	let L = pct(parts[0], 1);
	let a;
	let b;
	if (fn[1] === "oklch") {
		const C = pct(parts[1], 0.4);
		const H = (hueDegrees(parts[2]) * Math.PI) / 180;
		a = C * Math.cos(H);
		b = C * Math.sin(H);
	} else {
		a = pct(parts[1], 0.4);
		b = pct(parts[2], 0.4);
	}
	if (L > 1) L /= 100;
	const l_ = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const m_ = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s_ = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
	const lin = [
		4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
		-1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
		-0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
	];
	const gamma = (x) => (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055);
	const [r, g, bl] = lin.map((x) => clamp(gamma(Math.max(0, Math.min(1, x))) * 255));
	return { r, g, b: bl, a: alpha };
};

const COLOR_IN_VALUE = /(?:rgba?|hsla?|oklch|oklab)\([^()]*\)|#[0-9a-fA-F]{3,8}\b/;

/** Arguments of a CSS function split at top-level commas: "a(b, c), d" → ["a(b, c)", "d"]. */
const splitArguments = (text) => {
	const parts = [];
	let depth = 0;
	let current = "";
	for (const ch of text) {
		if (ch === "(") depth++;
		if (ch === ")") depth--;
		if (ch === "," && depth === 0) {
			parts.push(current.trim());
			current = "";
		} else current += ch;
	}
	if (current.trim()) parts.push(current.trim());
	return parts;
};

/** Body of the first `name(...)` in a CSS value, parentheses balanced; null when there is none. */
const functionBody = (value, name, from = 0) => {
	const start = value.indexOf(`${name}(`, from);
	if (start < 0) return null;
	let depth = 0;
	for (let i = start + name.length; i < value.length; i++) {
		if (value[i] === "(") depth++;
		if (value[i] === ")" && --depth === 0) return { body: value.slice(start + name.length + 1, i), end: i + 1 };
	}
	return null;
};

/**
 * Shadows of a computed `filter` value: "drop-shadow(rgba(0, 0, 0, 0.25) 0px 4px 8px) blur(2px)".
 * Same shape as a box-shadow entry; a drop-shadow has no spread and no inset.
 * @param {string | undefined} filter
 * @returns {{ inset: false, x: number, y: number, blur: number, spread: 0, color: Rgba, fromFilter: true }[]}
 */
export const parseDropShadows = (filter) => {
	const out = [];
	if (!filter || filter === "none") return out;
	for (let found = functionBody(filter, "drop-shadow"); found; found = functionBody(filter, "drop-shadow", found.end)) {
		const colorText = found.body.match(COLOR_IN_VALUE)?.[0];
		const color = colorText ? parseCssColor(colorText) : null;
		const lengths = found.body.replace(colorText ?? "", "").trim().split(/\s+/).filter(Boolean).map((x) => Number.parseFloat(x));
		if (!color || lengths.length < 2 || lengths.some((x) => Number.isNaN(x))) continue;
		out.push({ inset: false, x: lengths[0], y: lengths[1], blur: lengths[2] ?? 0, spread: 0, color, fromFilter: true });
	}
	return out;
};

/**
 * Direction and end colors of the first linear-gradient() in a computed background-image.
 * Corner keywords ("to top right") depend on the box, as in CSS: the 50% line runs through the two other corners.
 * @param {string | undefined} value
 * @param {{ width: number, height: number }} box
 * @returns {{ angle: number, first: Rgba | null, last: Rgba | null } | null} CSS angle in degrees, 0 = to top
 */
export const parseLinearGradient = (value, box) => {
	const found = value ? functionBody(value, "linear-gradient") : null;
	if (!found) return null;
	const args = splitArguments(found.body);
	if (!args.length) return null;
	let angle = 180;
	let stops = args;
	const head = args[0].toLowerCase();
	const deg = (dx, dy) => (((Math.atan2(dx, -dy) * 180) / Math.PI) % 360 + 360) % 360;
	if (/^-?[\d.]+(deg|turn|rad|grad)$/.test(head)) {
		angle = ((hueDegrees(head) % 360) + 360) % 360;
		stops = args.slice(1);
	} else if (head.startsWith("to ")) {
		const words = new Set(head.slice(3).split(/\s+/));
		const x = words.has("right") ? 1 : words.has("left") ? -1 : 0;
		const y = words.has("bottom") ? 1 : words.has("top") ? -1 : 0;
		angle = x && y ? deg(x * box.height, y * box.width) : deg(x, y);
		stops = args.slice(1);
	}
	const colorOf = (stop) => {
		const text = stop?.match(COLOR_IN_VALUE)?.[0] ?? stop?.split(/\s+/)[0];
		return text ? parseCssColor(text) : null;
	};
	return { angle, first: colorOf(stops[0]), last: colorOf(stops[stops.length - 1]) };
};
