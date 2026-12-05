import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createRequire } from "node:module";

// Playwright is installed with the CLI (skills/pixel-perfect/cli/node_modules), not in the repository root.
const { chromium } = createRequire(new URL("../skills/pixel-perfect/cli/package.json", import.meta.url))("playwright");
import { applyStabilizeCss, collectRootLayout, readScrollbarStyle } from "../skills/pixel-perfect/cli/src/measure/capture.mjs";

/**
 * The rules of a real project this was found on: tailwind addBase sets html { scrollbar-gutter: stable },
 * globals set html { scrollbar-width: thin }. An earlier audit measured the root 1270 px wide in a 1280 px viewport.
 */
const PAGE = `<!doctype html><html><head><style>
	html { scrollbar-gutter: stable; scrollbar-width: thin; overflow-y: scroll; }
	body { margin: 0; }
</style></head><body>
	<div data-figma-id="root" style="width: 100%; height: 2000px; background: #eee"><div style="width: 1280px; max-width: 100%; height: 40px"></div></div>
</body></html>`;

const VIEWPORT = { width: 1280, height: 800 };
const ROOT = '[data-figma-id="root"]';

/** Opens PAGE, reads the page's scrollbar rules and the root width, then applies the stabilize CSS of capture.mjs. */
const measure = async (launchOptions) => {
	const browser = await chromium.launch(launchOptions);
	try {
		const page = await browser.newPage({ viewport: VIEWPORT });
		await page.setContent(PAGE);
		const style = await page.evaluate(readScrollbarStyle);
		const rootWidth = () => page.evaluate((selector) => document.querySelector(selector).getBoundingClientRect().width, ROOT);
		const before = await rootWidth();
		await applyStabilizeCss(page);
		const after = await rootWidth();
		const layout = await page.evaluate(collectRootLayout, { selector: ROOT, depth: 3 });
		return { style, before, after, layout };
	} finally {
		await browser.close();
	}
};

describe("scrollbar gutter on <html>", () => {
	test("default Playwright headless: gutter is reported as stable; the root is 1280 even WITHOUT the override (headless hides scrollbars, so it does not reproduce 1270)", async () => {
		const { style, before, after, layout } = await measure({});
		assert.equal(style.gutter, "stable");
		assert.equal(style.scrollbarWidth, "thin");
		assert.equal(before, 1280, "evidence: Playwright's --hide-scrollbars makes the gutter 0 px wide");
		assert.equal(after, 1280);
		assert.equal(layout.chain[0].width, 1280);
		assert.equal(layout.viewport.width, 1280);
	});

	test("classic scrollbars (as in a headed browser with visible scrollbars): the gutter narrows the root, the stabilize CSS restores 1280", async (t) => {
		const { style, before, after, layout } = await measure({
			ignoreDefaultArgs: ["--hide-scrollbars"],
			args: ["--disable-features=OverlayScrollbar"],
		});
		assert.equal(style.gutter, "stable");
		assert.equal(style.unstabilizedWidth, before, "the reported width before the override is the width the root got");
		if (before === 1280) t.diagnostic("this platform draws overlay scrollbars even with OverlayScrollbar disabled: the gap is not reproduced here");
		else assert.ok(before < 1280 && before >= 1264, `a thin classic scrollbar gutter is 11-16 px, got ${1280 - before}`);
		assert.equal(after, 1280);
		assert.equal(layout.chain[0].width, 1280);
	});
});
