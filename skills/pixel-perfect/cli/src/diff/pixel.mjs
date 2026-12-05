import fs from "node:fs";
import path from "node:path";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import { ensureDir, round } from "../util.mjs";

/** @typedef {{ x: number, y: number, width: number, height: number }} Rect */

const readPng = (file) => PNG.sync.read(fs.readFileSync(file));
const writePng = (file, png) => fs.writeFileSync(file, PNG.sync.write(png));

// Composites transparent pixels onto an opaque background, in place. A Figma render with transparent
// corners or a transparent frame would otherwise differ from the opaque screenshot (and SSIM ignores alpha).
const flatten = (png, background) => {
	const d = png.data;
	for (let i = 0; i < d.length; i += 4) {
		const a = d[i + 3];
		if (a === 255) continue;
		const k = a / 255;
		for (let c = 0; c < 3; c++) d[i + c] = Math.round(d[i + c] * k + background[c] * (1 - k));
		d[i + 3] = 255;
	}
	return png;
};

// Pads with white or crops.
const fitTo = (src, width, height) => {
	const out = new PNG({ width, height });
	out.data.fill(255);
	const w = Math.min(width, src.width);
	const h = Math.min(height, src.height);
	for (let y = 0; y < h; y++) {
		src.data.copy(out.data, (y * width) * 4, (y * src.width) * 4, (y * src.width + w) * 4);
	}
	return out;
};

// Block SSIM on luminance in 8×8 windows, skipping mostly masked blocks. Good enough as a structural gate.
const ssim = (a, b, ignore) => {
	const { width, height } = a;
	const lum = (img, i) => 0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2];
	const C1 = (0.01 * 255) ** 2;
	const C2 = (0.03 * 255) ** 2;
	let total = 0;
	let count = 0;
	for (let by = 0; by + 8 <= height; by += 8) {
		for (let bx = 0; bx + 8 <= width; bx += 8) {
			let masked = 0;
			for (let y = by; y < by + 8; y++) for (let x = bx; x < bx + 8; x++) masked += ignore[y * width + x];
			if (masked > 32) continue;
			let sa = 0;
			let sb = 0;
			let saa = 0;
			let sbb = 0;
			let sab = 0;
			for (let y = by; y < by + 8; y++) {
				for (let x = bx; x < bx + 8; x++) {
					const i = (y * width + x) * 4;
					const va = lum(a, i);
					const vb = lum(b, i);
					sa += va;
					sb += vb;
					saa += va * va;
					sbb += vb * vb;
					sab += va * vb;
				}
			}
			const n = 64;
			const ma = sa / n;
			const mb = sb / n;
			const va = saa / n - ma * ma;
			const vb = sbb / n - mb * mb;
			const cov = sab / n - ma * mb;
			total += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
			count++;
		}
	}
	return count ? total / count : 1;
};

// Coarse grid plus connected components.
const clusterDiff = (diffMask, width, height, cell = 12, minPixels = 6) => {
	const cols = Math.ceil(width / cell);
	const rows = Math.ceil(height / cell);
	const counts = new Uint32Array(cols * rows);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			if (diffMask[y * width + x]) counts[Math.floor(y / cell) * cols + Math.floor(x / cell)]++;
		}
	}
	const seen = new Uint8Array(cols * rows);
	/** @type {(Rect & { pixels: number })[]} */
	const regions = [];
	for (let start = 0; start < counts.length; start++) {
		if (seen[start] || counts[start] < minPixels) continue;
		const stack = [start];
		seen[start] = 1;
		let minC = cols;
		let minR = rows;
		let maxC = 0;
		let maxR = 0;
		let pixels = 0;
		while (stack.length) {
			const idx = stack.pop();
			const c = idx % cols;
			const r = Math.floor(idx / cols);
			pixels += counts[idx];
			minC = Math.min(minC, c);
			maxC = Math.max(maxC, c);
			minR = Math.min(minR, r);
			maxR = Math.max(maxR, r);
			for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
				const nc = c + dc;
				const nr = r + dr;
				if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
				const ni = nr * cols + nc;
				if (!seen[ni] && counts[ni] >= minPixels) {
					seen[ni] = 1;
					stack.push(ni);
				}
			}
		}
		regions.push({
			x: minC * cell,
			y: minR * cell,
			width: Math.min(width, (maxC + 1) * cell) - minC * cell,
			height: Math.min(height, (maxR + 1) * cell) - minR * cell,
			pixels,
		});
	}
	return regions.sort((a, b) => b.pixels - a.pixels);
};

// Figma | implementation | diff. Panels stay under maxPanel px so the model sees them unscaled.
const writeCrop = (file, ref, act, diff, rect, maxPanel = 480) => {
	const pad = 16;
	const x0 = Math.max(0, rect.x - pad);
	const y0 = Math.max(0, rect.y - pad);
	const w = Math.min(ref.width - x0, rect.width + pad * 2);
	const h = Math.min(ref.height - y0, rect.height + pad * 2);
	const scale = Math.min(1, maxPanel / w, 900 / h);
	const pw = Math.max(1, Math.round(w * scale));
	const ph = Math.max(1, Math.round(h * scale));
	const gap = 8;
	const out = new PNG({ width: pw * 3 + gap * 2, height: ph });
	out.data.fill(255);
	[ref, act, diff].forEach((img, panel) => {
		for (let y = 0; y < ph; y++) {
			for (let x = 0; x < pw; x++) {
				const sx = x0 + Math.min(w - 1, Math.floor(x / scale));
				const sy = y0 + Math.min(h - 1, Math.floor(y / scale));
				const si = (sy * img.width + sx) * 4;
				const di = (y * out.width + panel * (pw + gap) + x) * 4;
				img.data.copy(out.data, di, si, si + 4);
			}
		}
	});
	writePng(file, out);
	return { scale: round(scale, 3), crop: { x: x0, y: y0, width: w, height: h } };
};

/**
 * @param {{
 *   referenceFile: string, actualFile: string, outDir: string, scale: number,
 *   ignoreRects: Rect[], threshold: number, maxRegions?: number, background?: number[] | null,
 * }} options background is the page color [r, g, b] that transparent pixels are flattened onto (white when unknown)
 */
export const pixelDiff = (options) => {
	const background = options.background?.length === 3 ? options.background : [255, 255, 255];
	const refRaw = flatten(readPng(options.referenceFile), background);
	const actRaw = flatten(readPng(options.actualFile), background);
	const width = refRaw.width;
	const height = refRaw.height;
	// Figma rounds fractional frame sizes up when rendering (1750.02 → 1751), so 1px is not a mismatch.
	const sizeMismatch = Math.abs(actRaw.width - width) > options.scale || Math.abs(actRaw.height - height) > options.scale;
	const ref = refRaw;
	const act = actRaw.width !== width || actRaw.height !== height ? fitTo(actRaw, width, height) : actRaw;

	const ignore = new Uint8Array(width * height);
	for (const r of options.ignoreRects) {
		const x0 = Math.max(0, Math.floor(r.x * options.scale));
		const y0 = Math.max(0, Math.floor(r.y * options.scale));
		const x1 = Math.min(width, Math.ceil((r.x + r.width) * options.scale));
		const y1 = Math.min(height, Math.ceil((r.y + r.height) * options.scale));
		for (let y = y0; y < y1; y++) ignore.fill(1, y * width + x0, y * width + x1);
	}
	let considered = 0;
	for (let i = 0; i < ignore.length; i++) if (!ignore[i]) considered++;

	const diff = new PNG({ width, height });
	const mismatched = pixelmatch(ref.data, act.data, diff.data, width, height, {
		threshold: options.threshold,
		includeAA: false,
		alpha: 0.15,
		ignoreMask: ignore,
	});
	const diffMask = new Uint8Array(width * height);
	for (let i = 0; i < width * height; i++) {
		const d = diff.data;
		// pixelmatch paints mismatches pure red (255,0,0); anti-aliased pixels are yellow and excluded.
		if (d[i * 4] === 255 && d[i * 4 + 1] === 0 && d[i * 4 + 2] === 0) diffMask[i] = 1;
	}
	ensureDir(options.outDir);
	const diffFile = path.join(options.outDir, "diff.png");
	writePng(diffFile, diff);

	const allRegions = clusterDiff(diffMask, width, height);
	const regions = allRegions.slice(0, options.maxRegions ?? 6);
	const cropsDir = ensureDir(path.join(options.outDir, "crops"));
	for (const f of fs.readdirSync(cropsDir)) fs.rmSync(path.join(cropsDir, f));
	const regionInfo = regions.map((r, i) => {
		const file = path.join(cropsDir, `region-${i + 1}.png`);
		const meta = writeCrop(file, ref, act, diff, r);
		return {
			index: i + 1,
			box: {
				x: round(r.x / options.scale),
				y: round(r.y / options.scale),
				width: round(r.width / options.scale),
				height: round(r.height / options.scale),
			},
			pixels: r.pixels,
			file,
			cropScale: meta.scale,
		};
	});

	return {
		width,
		height,
		sizeMismatch,
		actualSize: { width: actRaw.width, height: actRaw.height },
		mismatchedPixels: mismatched,
		mismatchPercent: considered ? round((mismatched / considered) * 100, 3) : 0,
		maskedPercent: round(((width * height - considered) / (width * height)) * 100, 1),
		ssim: round(ssim(ref, act, ignore), 4),
		diffFile,
		regionsTotal: allRegions.length,
		regions: regionInfo,
	};
};
