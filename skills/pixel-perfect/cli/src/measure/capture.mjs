import fs from "node:fs";
import { authChoices, frameConditions, loadRoutes, requireAuthStateFile } from "../config.mjs";
import { AuthError, ConfigError, isSamePagePath } from "../util.mjs";
import { launchChromium } from "./browser.mjs";
import { applyMapInPage, collectCandidatesInPage, collectInPage, collectOverlaysInPage } from "./collect.mjs";
import { INHERITED_PROPERTIES, collectProvenanceInPage } from "./provenance.mjs";

/**
 * Overlays that dev servers and dev tools draw on top of the page: the Next.js indicator and error overlay, Vite and
 * webpack error overlays, the TanStack Query, Vercel, Astro and Nuxt toolbars. They are not part of the page, sit in
 * a fixed corner and would end up in the screenshot ("1 Issue" badge = a pixel failure nothing in the code explains).
 */
export const DEV_OVERLAY_SELECTORS = [
	"nextjs-portal",
	"#__next-build-watcher",
	"#__next-prerender-indicator",
	"vite-error-overlay",
	"#webpack-dev-server-client-overlay",
	".tsqd-parent-container",
	".ReactQueryDevtools",
	"vercel-live-feedback",
	"astro-dev-toolbar",
	"#nuxt-devtools-container",
	"nuxt-devtools-frame",
	"svelte-inspector",
];

/**
 * CSS injected before measuring: removes motion and the caret so captures are repeatable, hides the dev overlays
 * above and hides scrollbars. A design has no scrollbars; headless Chromium hides them, but a browser that draws
 * classic ones (headed runs) would measure the page narrower by their width.
 */
export const STABILIZE_CSS = `
${DEV_OVERLAY_SELECTORS.join(", ")} { display: none !important; }`
	+ `
*, *::before, *::after {
	animation-duration: 0s !important; animation-delay: 0s !important;
	transition-duration: 0s !important; transition-delay: 0s !important;
	caret-color: transparent !important; scroll-behavior: auto !important;
}
* { scrollbar-width: none !important; scrollbar-gutter: auto !important; }
::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }`;

/** @param {import("playwright").Page} page */
export const applyStabilizeCss = (page) => page.addStyleTag({ content: STABILIZE_CSS });

/**
 * Runs in the page, before STABILIZE_CSS: the project's own scrollbar rules on <html> ("scrollbar-gutter: stable" reserves
 * a scrollbar's width even without overflow) and the viewport width they leave. The report prints them on the Size lines.
 * @returns {{ gutter: string, scrollbarWidth: string, unstabilizedWidth: number }}
 */
export const readScrollbarStyle = () => {
	const cs = getComputedStyle(document.documentElement);
	// The <html> box, not clientWidth: a reserved gutter without overflow can leave clientWidth at the full viewport.
	return { gutter: cs.scrollbarGutter || "auto", scrollbarWidth: cs.scrollbarWidth || "auto", unstabilizedWidth: Math.round(document.documentElement.getBoundingClientRect().width) };
};

const ROOT_CHAIN_DEPTH = 8;

/**
 * Runs in the page. The frame root and its ancestors up to <html>, with what can make the root narrower or shorter
 * than the frame: horizontal padding, margin, border, max-width, zoom, transform, overflow and inline styles, and the
 * viewport's scrollbar.
 * The report prints it on a size mismatch.
 * @param {{ selector: string, depth: number }} options
 */
export const collectRootLayout = ({ selector, depth }) => {
	const describe = (el) => {
		const classes = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 4) : [];
		return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${classes.map((c) => `.${c}`).join("")}`;
	};
	const chain = [];
	for (let el = document.querySelector(selector); el && chain.length < depth; el = el.parentElement) {
		const cs = getComputedStyle(el);
		const box = el.getBoundingClientRect();
		chain.push({
			element: describe(el),
			x: Math.round(box.left),
			width: Math.round(box.width),
			height: Math.round(box.height),
			padding: `${cs.paddingLeft} ${cs.paddingRight}`,
			margin: `${cs.marginLeft} ${cs.marginRight}`,
			border: `${cs.borderLeftWidth} ${cs.borderRightWidth}`,
			maxWidth: cs.maxWidth,
			zoom: cs.zoom,
			transform: cs.transform,
			overflow: `${cs.overflowX} ${cs.overflowY}`,
			// Scroll-lock and layout scripts set sizes inline (style="width: …; padding-right: …").
			style: (el.getAttribute("style") ?? "").slice(0, 120),
		});
	}
	const { clientWidth } = document.documentElement;
	return { viewport: { width: clientWidth, height: window.innerHeight, window: window.innerWidth, scrollbar: window.innerWidth - clientWidth }, chain };
};

const STEP_TIMEOUT_MS = 10_000;
const MAX_WAIT_MS = 5_000;
const PSEUDO_STATES = ["hover", "focus", "active", "focus-visible", "focus-within"];

const firstLine = (error) => String(error?.message ?? error).split("\n")[0];

/**
 * Validates the frame's "actions" list before any browser starts. Each step has exactly one key.
 * @param {unknown} actions
 * @returns {{ index: number, type: string, selector: string | null, arg: string | number | null }[]}
 */
export const parseActions = (actions) => {
	if (actions === undefined) return [];
	if (!Array.isArray(actions)) throw new ConfigError('Frame "actions" must be an array like [{"click": "<selector>"}].');
	return actions.map((raw, index) => {
		const reject = (why) => new ConfigError(`actions[${index}] ${JSON.stringify(raw)}: ${why}`);
		const keys = raw && typeof raw === "object" && !Array.isArray(raw) ? Object.keys(raw) : [];
		if (keys.length !== 1) throw reject('use exactly one key: "click", "hover", "fill", "press", "waitFor" or "wait".');
		const type = keys[0];
		const value = raw[type];
		const isText = (v) => typeof v === "string" && v.length > 0;
		if (type === "click" || type === "hover" || type === "waitFor") {
			if (!isText(value)) throw reject(`"${type}" needs a CSS selector string.`);
			return { index, type, selector: value, arg: null };
		}
		if (type === "fill" || type === "press") {
			if (!Array.isArray(value) || value.length !== 2 || !isText(value[0]) || typeof value[1] !== "string") {
				throw reject(`"${type}" needs [selector, ${type === "fill" ? "text" : "key"}].`);
			}
			if (type === "press" && !value[1]) throw reject('"press" needs a key name like "Enter".');
			return { index, type, selector: value[0], arg: value[1] };
		}
		if (type === "wait") {
			if (typeof value !== "number" || !(value >= 0) || value > MAX_WAIT_MS) throw reject(`"wait" needs milliseconds between 0 and ${MAX_WAIT_MS}. Prefer "waitFor" with a selector.`);
			return { index, type, selector: null, arg: value };
		}
		throw reject(`unknown step "${type}". Allowed: click, hover, fill, press, waitFor, wait.`);
	});
};

/**
 * Validates the frame's "pseudo" map: selector -> forced states.
 * @param {unknown} pseudo
 * @returns {{ selector: string, states: string[] }[]}
 */
export const parsePseudo = (pseudo) => {
	if (pseudo === undefined) return [];
	if (!pseudo || typeof pseudo !== "object" || Array.isArray(pseudo)) throw new ConfigError('Frame "pseudo" must be an object like {"<selector>": ["hover"]}.');
	return Object.entries(pseudo).map(([selector, states]) => {
		if (!Array.isArray(states) || !states.length || states.some((state) => !PSEUDO_STATES.includes(state))) {
			throw new ConfigError(`pseudo "${selector}": states must be a non-empty array of ${PSEUDO_STATES.join(", ")}.`);
		}
		return { selector, states };
	});
};

/**
 * Validates the content of a frame's map.json: { "version": 1, "nodes": { "<figmaNodeId>": "<css selector>" } }.
 * @param {unknown} raw parsed JSON
 * @param {string} [label] file name for messages
 * @returns {Record<string, string>} node id -> selector
 */
export const parseNodeMap = (raw, label = "map.json") => {
	const shape = `${label} must look like {"version": 1, "nodes": {"<figmaNodeId>": "<css selector>"}}.`;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError(shape);
	if (raw.version !== undefined && raw.version !== 1) throw new ConfigError(`${label}: unsupported version ${JSON.stringify(raw.version)}. ${shape}`);
	if (raw.nodes === undefined) return {};
	if (!raw.nodes || typeof raw.nodes !== "object" || Array.isArray(raw.nodes)) throw new ConfigError(shape);
	for (const [id, selector] of Object.entries(raw.nodes)) {
		if (typeof selector !== "string" || !selector.trim()) throw new ConfigError(`${label}: node "${id}" needs a CSS selector string.`);
	}
	return { ...raw.nodes };
};

/** Reads .pixel-perfect/<frame>/map.json; a missing file is an empty map. */
export const loadNodeMap = (file) => {
	if (!fs.existsSync(file)) return {};
	let raw;
	try {
		raw = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (error) {
		throw new ConfigError(`${file} is not valid JSON: ${firstLine(error)}. Fix it or delete it and run "pixel-perfect map <frame> --write".`);
	}
	return parseNodeMap(raw, "map.json");
};

/** The message when the page lands somewhere else than the requested route (usually a login page). */
export const redirectMessage = ({ url, landed, authState }) => {
	const common = "Do not change auth, middleware or routes to get around it.";
	if (authState) {
		return `Session "${authState}" expired or lacks access: ${url} redirected to ${landed}. ${authChoices(authState)} ${common}`;
	}
	return `${url} redirected to ${landed}. If that is a login page, the page needs a signed-in session (after choice 1 or 2 add "auth": "default" to the frame in .pixel-perfect/frames.json). ${authChoices("default")} ${common}`;
};

// The text of a "fill" step is not printed: it may be an account name or a code, and messages end up in reports.
const describeStep = (step) => `${step.type}${step.selector ? ` "${step.selector}"` : ""}${step.type === "press" ? ` (${JSON.stringify(step.arg)})` : ""}${step.type === "fill" ? " (text not shown)" : ""}${step.type === "wait" ? ` ${step.arg} ms` : ""}`;

/** Runs the steps in order; the first failure names the step so the agent fixes the config, not the page. */
const runActions = async (page, steps) => {
	for (const step of steps) {
		try {
			if (step.type === "click") await page.click(step.selector, { timeout: STEP_TIMEOUT_MS });
			else if (step.type === "hover") await page.hover(step.selector, { timeout: STEP_TIMEOUT_MS });
			else if (step.type === "fill") await page.fill(step.selector, step.arg, { timeout: STEP_TIMEOUT_MS });
			else if (step.type === "press") await page.press(step.selector, step.arg, { timeout: STEP_TIMEOUT_MS });
			else if (step.type === "waitFor") await page.waitForSelector(step.selector, { timeout: STEP_TIMEOUT_MS });
			else await page.waitForTimeout(step.arg);
		} catch (error) {
			throw new ConfigError(`actions[${step.index}] ${describeStep(step)} failed: ${firstLine(error)}. Check the selector against ${page.url()} and the order of the steps.`);
		}
	}
};

/** Forces :hover, :focus and so on through DevTools, so no mouse or focus is needed while measuring. */
const forcePseudoStates = async (context, page, entries) => {
	const cdp = await context.newCDPSession(page);
	await cdp.send("DOM.enable");
	await cdp.send("CSS.enable");
	const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
	for (const { selector, states } of entries) {
		let nodeIds;
		try {
			({ nodeIds } = await cdp.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector }));
		} catch (error) {
			throw new ConfigError(`pseudo "${selector}": ${firstLine(error)}`);
		}
		if (!nodeIds.length) throw new ConfigError(`pseudo "${selector}" matched no element after the actions ran. Check the selector.`);
		for (const nodeId of nodeIds) await cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: states });
	}
};

/** Echoes the request origin: a mocked cross-origin API answer is blocked by the browser without CORS headers. */
const corsHeaders = (request) => {
	const origin = request.headers().origin;
	return origin ? { "access-control-allow-origin": origin, "access-control-allow-credentials": "true", vary: "Origin" } : {};
};

/**
 * Mocks answers to requests the BROWSER makes (fetch, XHR, images). Server-side fetches of Next.js server
 * components run in the Node process, so this does not affect them.
 * @param {import("playwright").Page} page
 * @param {{ url: string, method?: string, status?: number, json?: unknown, body?: string, headers?: Record<string, string> }[]} routes
 */
const mockRoutes = async (page, routes) => {
	for (const entry of routes) {
		await page.route(entry.url, (route) => {
			const request = route.request();
			if (request.method() === "OPTIONS" && request.headers()["access-control-request-method"]) {
				return route.fulfill({
					status: 204,
					headers: {
						...corsHeaders(request),
						"access-control-allow-methods": "*",
						"access-control-allow-headers": request.headers()["access-control-request-headers"] ?? "*",
					},
				});
			}
			if (entry.method && entry.method.toUpperCase() !== request.method()) return route.fallback();
			return route.fulfill({
				status: entry.status ?? 200,
				headers: { ...corsHeaders(request), ...entry.headers },
				...(entry.json !== undefined ? { json: entry.json } : { body: entry.body ?? "" }),
			});
		});
	}
};

/**
 * @typedef {{
 *   url: string, rootId: string, viewport: { width: number, height: number },
 *   deviceScaleFactor: number, waitFor?: string, rootSelector?: string,
 *   ignoreHTTPSErrors?: boolean,
 *   storageState?: string, authState?: string, actions?: unknown[], pseudo?: Record<string, string[]>,
 *   colorScheme?: "light" | "dark", time?: string, routes?: Parameters<typeof mockRoutes>[1],
 *   locale?: string, timezone?: string, expectStatus?: number,
 *   nodeMap?: Record<string, string>,
 * }} PageOptions
 */

/**
 * Opens the page exactly as "check" measures it: fixed viewport, locale and color scheme, auth, mocked
 * requests, load waits, actions, forced states, the frame root and the map.json ids. Shared by "check" and "map".
 * The caller closes `browser`.
 * @param {PageOptions} options
 * @param {{ waitForRoot?: boolean }} [behavior] waitForRoot: false when the root may not carry an id yet ("map")
 */
export const openFramePage = async (options, { waitForRoot = true } = {}) => {
	// Config mistakes are reported before a browser starts.
	const steps = parseActions(options.actions);
	const pseudoEntries = parsePseudo(options.pseudo);
	const browser = await launchChromium({ args: ["--font-render-hinting=none", "--disable-lcd-text"] });
	try {
		const context = await browser.newContext({
			viewport: options.viewport,
			deviceScaleFactor: options.deviceScaleFactor,
			reducedMotion: "reduce",
			colorScheme: options.colorScheme ?? "light",
			...(options.storageState ? { storageState: options.storageState } : {}),
			locale: options.locale ?? "en-US",
			...(options.timezone ? { timezoneId: options.timezone } : {}),
			ignoreHTTPSErrors: Boolean(options.ignoreHTTPSErrors),
			// A strict CSP would block the stabilising stylesheet and the page would keep animating.
			bypassCSP: true,
		});
		const page = await context.newPage();
		// Must be set before navigation so the app's first render already sees the fixed date.
		if (options.time) await page.clock.setFixedTime(new Date(options.time));
		if (options.routes?.length) await mockRoutes(page, options.routes);
		/** @type {string[]} */
		const consoleErrors = [];
		page.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(msg.text().slice(0, 300));
		});
		let response;
		try {
			response = await page.goto(options.url, { waitUntil: "domcontentloaded", timeout: 60_000 });
		} catch (error) {
			throw new ConfigError(`Could not open ${options.url}: ${error.message.split("\n")[0]}. Is the dev server running?`);
		}
		// Checked again after the waits: a client router can redirect (e.g. to /login) after hydration.
		const assertSamePage = () => {
			const landed = new URL(page.url());
			const requested = new URL(options.url);
			// Another origin is another site (an identity provider's sign-in page), whatever its path is.
			if (landed.origin !== requested.origin) {
				throw new AuthError(redirectMessage({ url: options.url, landed: landed.origin + landed.pathname, authState: options.authState }));
			}
			if (!isSamePagePath(requested.pathname, landed.pathname)) {
				throw new AuthError(redirectMessage({ url: options.url, landed: `${landed.pathname}${landed.search}`, authState: options.authState }));
			}
		};
		assertSamePage();
		const status = response?.status() ?? 200;
		// A design of an error page (404, 500) is checked with "expectStatus" on the frame.
		if (options.expectStatus && status !== options.expectStatus) {
			throw new ConfigError(`${options.url} answered HTTP ${status}, the frame expects ${options.expectStatus} ("expectStatus" in .pixel-perfect/frames.json).`);
		}
		if (status >= 400 && status !== options.expectStatus) {
			if (status === 401 || status === 403) {
				throw new AuthError(
					options.authState
						? `Session "${options.authState}" expired or lacks access: ${options.url} answered HTTP ${status}. ${authChoices(options.authState)}`
						: `${options.url} answered HTTP ${status}: the page needs a signed-in session. ${authChoices("default")}`,
				);
			}
			if (status >= 500) {
				// The dev server renders the error into the page; its first line usually names the file and the mistake.
				const body = await response.text().catch(() => "");
				const text = body.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
				throw new ConfigError(
					`${options.url} answered HTTP ${status}: the page fails on the server${text ? ` ("${text}")` : ""}. Usually an error in code that was just edited: read the dev server output, fix it, then check again. The route itself is fine.`,
				);
			}
			throw new ConfigError(
				`${options.url} answered HTTP ${status}. Check the frame's "route" in .pixel-perfect/frames.json; a page that was just created may need a moment to compile (check once more). A frame that designs an error page needs "expectStatus": ${status}.`,
			);
		}
		// A stuck third-party script or image can hold back "load", and analytics or polling keep the
		// network busy forever, so both are best effort with a cap.
		await page.waitForLoadState("load", { timeout: 15_000 }).catch(() => {});
		await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
		const scrollbarStyle = await page.evaluate(readScrollbarStyle);
		await applyStabilizeCss(page);
		if (options.waitFor) {
			await page.waitForSelector(options.waitFor, { timeout: 15_000 }).catch((error) => {
				throw new ConfigError(`waitFor "${options.waitFor}" did not appear within 15 s on ${page.url()} (${firstLine(error)}). Check the selector in .pixel-perfect/frames.json, or whether the page shows this state at all (data, session).`);
			});
		}
		if (steps.length) {
			await runActions(page, steps);
			// The pointer leaves the element it clicked, so a hover style that the design does not show is gone.
			// A last "hover" step is meant to stay.
			if (steps.at(-1).type !== "hover") await page.mouse.move(0, 0).catch(() => {});
			// A click often starts a request (modal content, tab data); the cap keeps polling pages from hanging.
			await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
			await applyStabilizeCss(page);
		}
		// After the actions: the target may only exist once a modal or menu is open.
		if (pseudoEntries.length) await forcePseudoStates(context, page, pseudoEntries);
		// rootSelector lets graders capture pages that have no data-figma-id (pixel gate only).
		const rootSelector = options.rootSelector ?? `[data-figma-id="${options.rootId}"]`;
		if (options.rootSelector) {
			await page.evaluate(
				({ sel, id }) => {
					const el = document.querySelector(sel);
					if (el && !el.hasAttribute("data-figma-id")) el.setAttribute("data-figma-id", id);
				},
				{ sel: options.rootSelector, id: options.rootId },
			);
		}
		// After the actions and the root marker, before measuring: map.json ids go into the live DOM only.
		const mapping = await page.evaluate(applyMapInPage, { entries: Object.entries(options.nodeMap ?? {}) });
		if (waitForRoot) await page.waitForSelector(rootSelector, { timeout: 15_000 }).catch(() => {});
		await page.evaluate(async () => {
			const ready = Promise.all([
				document.fonts.ready,
				...[...document.images].filter((img) => !img.complete).map((img) => new Promise((resolve) => {
					img.addEventListener("load", resolve, { once: true });
					img.addEventListener("error", resolve, { once: true });
				})),
			]);
			// A lazy image that never loads must not block the check; the pixel diff will show it.
			await Promise.race([ready, new Promise((resolve) => setTimeout(resolve, 10_000))]);
		});
		return { browser, page, consoleErrors, assertSamePage, mapping, scrollbarStyle };
	} catch (error) {
		await browser.close();
		throw error;
	}
};

/**
 * PageOptions of a frame, built the way "check" builds them, for commands that open the page themselves ("finish").
 * Validates the frame's conditions and the saved session before any browser starts.
 * @param {{ config: any, dir: string, frame: any, spec: any, flags: Record<string, string | boolean>, url: string, nodeMap?: Record<string, string> }} input
 * @returns {PageOptions}
 */
export const framePageOptions = ({ config, dir, frame, spec, flags, url, nodeMap = {} }) => {
	frameConditions(frame);
	return {
		url,
		rootId: spec.nodes[0].id,
		viewport: frame.viewport ?? { width: Math.round(spec.frame.width), height: Math.round(spec.frame.height) },
		deviceScaleFactor: config.pixel.deviceScaleFactor,
		waitFor: frame.waitFor,
		rootSelector: typeof flags["root-selector"] === "string" ? flags["root-selector"] : frame.root,
		ignoreHTTPSErrors: config.ignoreHTTPSErrors,
		storageState: frame.auth ? requireAuthStateFile(dir, config, frame.auth) : undefined,
		authState: frame.auth,
		actions: frame.actions,
		pseudo: frame.pseudo,
		colorScheme: frame.colorScheme,
		time: frame.time,
		locale: frame.locale,
		timezone: frame.timezone,
		expectStatus: frame.expectStatus,
		routes: frame.routes ? loadRoutes(dir, frame.routes) : [],
		nodeMap,
	};
};

/**
 * @param {PageOptions & {
 *   textIds: string[], masks: string[], screenshotFile: string,
 *   inspect?: (measured: any) => { id: string, properties: string[] }[],
 * }} options inspect: called with the measurements while the page is open; returns the elements and CSS properties
 *   whose source (rule, inline style, inherited from) goes into the result as `provenance`
 */
export const capture = async (options) => {
	const { browser, page, consoleErrors, assertSamePage, mapping, scrollbarStyle } = await openFramePage(options);
	try {
		assertSamePage();
		const measured = await page.evaluate(collectInPage, { rootId: options.rootId, textIds: options.textIds });
		if (!measured.rootFound) {
			// What the page shows instead, so an error page or a sign-in form is not mistaken for a missing attribute.
			const shown = await page
				.evaluate(() => ({ title: document.title.slice(0, 80), text: (document.body?.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 160) }))
				.catch(() => ({ title: "", text: "" }));
			return { ...measured, screenshot: null, consoleErrors, mapping, landedUrl: page.url(), shown };
		}
		// Texts of every text element on the page (mapped or not): the mapping sanity check compares them with the design.
		const { texts } = await page.evaluate(collectCandidatesInPage, { rootId: options.rootId, textsOnly: true });
		// Masks are collected as boxes so the pixel diff can ignore them in both images.
		const maskBoxes = await page.evaluate(
			({ selectors, rootSelector }) => {
				const origin = document.querySelector(rootSelector).getBoundingClientRect();
				return selectors.flatMap((sel) =>
					[...document.querySelectorAll(sel)].map((el) => {
						const r = el.getBoundingClientRect();
						return { x: r.left - origin.left, y: r.top - origin.top, width: r.width, height: r.height };
					}),
				);
			},
			{ selectors: options.masks, rootSelector: `[data-figma-id="${options.rootId}"]` },
		);
		// The caller compares while the page is still open and asks which CSS rules set the failing properties.
		let provenance = {};
		const targets = options.inspect ? options.inspect(measured) : [];
		if (targets.length) {
			// Best effort: a page that blocks it (unreadable style sheets, an error in the page) still gets its report.
			provenance = await page.evaluate(collectProvenanceInPage, { targets, inherited: INHERITED_PROPERTIES }).catch(() => ({}));
		}
		// Floating page elements that are not in the design (cookie bar, chat bubble); the report names them.
		const overlays = await page.evaluate(collectOverlaysInPage, { rootId: options.rootId });
		const layout = await page.evaluate(collectRootLayout, { selector: `[data-figma-id="${options.rootId}"]`, depth: ROOT_CHAIN_DEPTH });
		// gutter and scrollbarWidth are the page's own values, read before STABILIZE_CSS overrides them.
		const rootLayout = { ...layout, viewport: { ...layout.viewport, ...scrollbarStyle } };
		const buffer = await page
			.locator(`[data-figma-id="${options.rootId}"]`)
			.first()
			.screenshot({ animations: "disabled", caret: "hide", scale: "device", timeout: 20_000 })
			.catch((error) => {
				throw new ConfigError(`Could not take a screenshot of the frame root (${firstLine(error)}). The root element is hidden or has no size at this viewport: check the frame's "root", "viewport" and "actions" in .pixel-perfect/frames.json.`);
			});
		fs.writeFileSync(options.screenshotFile, buffer);
		// Transparent pixels of the Figma render are flattened onto this color before the diff.
		const pageBackground = await page.evaluate((selector) => {
			for (let el = document.querySelector(selector); el; el = el.parentElement) {
				const parts = getComputedStyle(el).backgroundColor.match(/^rgba?\((.+)\)$/)?.[1].split(/[\s,/]+/).map(parseFloat);
				if (parts && parts.length >= 3 && (parts[3] ?? 1) > 0) return parts.slice(0, 3);
			}
			return null;
		}, `[data-figma-id="${options.rootId}"]`);
		return { ...measured, screenshot: options.screenshotFile, maskBoxes, pageBackground, rootLayout, overlays, provenance, consoleErrors, mapping, texts };
	} finally {
		await browser.close();
	}
};
