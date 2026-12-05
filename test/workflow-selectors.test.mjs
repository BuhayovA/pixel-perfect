import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createRequire } from "node:module";

// Playwright is installed with the CLI (skills/pixel-perfect/cli/node_modules), not in the repository root.
const { chromium } = createRequire(new URL("../skills/pixel-perfect/cli/package.json", import.meta.url))("playwright");
import { SELECTOR_KINDS } from "../skills/pixel-perfect/cli/src/diff/match.mjs";
import { collectCandidatesInPage } from "../skills/pixel-perfect/cli/src/measure/collect.mjs";

/** A form page like the ones fix runs map: useId ids, Tailwind classes, labels, named inputs, repeated siblings. */
const PAGE = `<!doctype html><html><body style="margin:0">
<main style="width:600px;height:400px;background:#fff">
	<h1 class="text-2xl font-bold">Change password</h1>
	<form class="password-form flex flex-col gap-4">
		<label for="current-password" class="text-sm">Current password</label>
		<input id=":r1:" name="currentPassword" placeholder="Current" style="border:1px solid #000">
		<label for=":r2:" class="text-sm">New password</label>
		<input id=":r2:" name="newPassword" style="border:1px solid #000">
		<input data-testid="confirm" style="border:1px solid #000">
		<input placeholder="Code" style="border:1px solid #000">
		<button type="submit" aria-label="Save password" style="background:#00f;color:#fff">Save</button>
		<div role="alert" class="mt-2" style="background:#fee">Error text</div>
	</form>
	<ul class="flex gap-2">
		<li class="pill" style="background:#eee">One</li>
		<li class="pill" style="background:#eee">Two</li>
	</ul>
	<section class="card" style="background:#ddd"><p>Card body</p></section>
	<div id="promo" style="background:#ccc"><span>Promo</span></div>
	<div class="w-full"><div class="h-4" style="background:#aaa"></div></div>
</main></body></html>`;

describe("map proposal selectors", () => {
	let browser;
	let byText;
	let all;
	before(async () => {
		browser = await chromium.launch();
		const page = await browser.newPage({ viewport: { width: 600, height: 400 } });
		await page.setContent(PAGE);
		const found = await page.evaluate(collectCandidatesInPage, { rootId: "root", frame: { width: 600, height: 400 } });
		all = found.candidates;
		byText = (text) => all.find((c) => c.text === text);
		// Every proposed selector must match exactly its element on the page.
		const counts = await page.evaluate((selectors) => selectors.map((s) => document.querySelectorAll(s).length), all.map((c) => c.selector));
		assert.ok(counts.every((count) => count === 1), `non-unique selectors: ${all.filter((_, i) => counts[i] !== 1).map((c) => c.selector).join(", ")}`);
	});
	after(async () => {
		await browser?.close();
	});

	test("label[for] for a label with a stable target; a generated for value is skipped", () => {
		assert.deepEqual(pick(byText("Current password")), { selector: 'label[for="current-password"]', selectorKind: "for" });
		assert.notEqual(byText("New password").selectorKind, "for");
	});

	test("name for form fields whose id is a React useId", () => {
		const inputs = all.filter((c) => c.tag === "input");
		assert.deepEqual(inputs.slice(0, 2).map(pick), [
			{ selector: 'input[name="currentPassword"]', selectorKind: "name" },
			{ selector: 'input[name="newPassword"]', selectorKind: "name" },
		]);
		assert.deepEqual(pick(inputs[2]), { selector: '[data-testid="confirm"]', selectorKind: "testid" });
		assert.deepEqual(pick(inputs[3]), { selector: 'input[placeholder="Code"]', selectorKind: "placeholder" });
	});

	test("aria-label, role and #id", () => {
		assert.deepEqual(pick(byText("Save")), { selector: '[aria-label="Save password"]', selectorKind: "aria-label" });
		assert.deepEqual(pick(byText("Error text")), { selector: 'div[role="alert"]', selectorKind: "role" });
		assert.deepEqual(pick(all.find((c) => c.selector === "#promo")), { selector: "#promo", selectorKind: "id" });
	});

	test("a unique semantic class, then a class scope for children; Tailwind utilities are not used", () => {
		assert.deepEqual(pick(all.find((c) => c.tag === "section")), { selector: "section.card", selectorKind: "class" });
		assert.deepEqual(pick(byText("Card body")), { selector: "section.card p", selectorKind: "class" });
		// div#promo is a text candidate too (its only child is inline); the span inside is scoped by the id.
		assert.deepEqual(pick(all.find((c) => c.tag === "span")), { selector: "#promo span", selectorKind: "id" });
		assert.ok(all.every((c) => !/\.(text-|font-|flex|gap-|mt-|w-|h-)/.test(c.selector)), all.map((c) => c.selector).join("\n"));
	});

	test(":nth-of-type only when nothing stable tells siblings apart", () => {
		assert.deepEqual(pick(byText("Two")), { selector: "li:nth-of-type(2)", selectorKind: "nth-of-type" });
		assert.equal(byText("Change password").selector, "h1");
		assert.equal(byText("Change password").selectorKind, "tag");
	});

	test("every kind the page builds is one the matcher ranks", () => {
		for (const c of all) assert.ok(SELECTOR_KINDS.includes(c.selectorKind), `${c.selector}: ${c.selectorKind}`);
	});
});

const pick = (candidate) => ({ selector: candidate?.selector, selectorKind: candidate?.selectorKind });
