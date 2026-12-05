---
name: pixel-perfect
description: Builds UI from a Figma frame, or checks and fixes existing UI against it, by measuring the rendered page (DOM boxes, computed styles, pixel diff) with the bundled pixel-perfect CLI instead of judging screenshots. Use when a request contains a figma.com frame link (with node-id) and asks to build, port, check, audit or fix a page, section, modal or component against it; also in Russian («сверстай по фигме», «проверь по макету») with a link. Not for bug reports, tickets or screenshots without a Figma link.
license: MIT
compatibility: Needs Node.js 20+, a running dev server of the project and a Figma personal access token (FIGMA_TOKEN) that the user provides. Downloads Chromium once.
---

# Pixel Perfect

A screenshot reaches you downscaled, so 1–2 px errors are invisible to you. The CLI measures them: it reads the Figma frame through the REST API, measures the page in a browser and prints what differs, element by element, with the change to make.

**Done means `pixel-perfect check <frame>` exits 0 and `pixel-perfect finish <frame>` then succeeds.** Two other honest endings exist: a STOP (exit 3: hand off to the user), and the no-check path a user chose for a page behind a login (`finish <frame> --unverified`, reported as UNVERIFIED). Your own look at the page never counts as a check.

Checklist:
- [ ] `doctor`, fix every FIX line
- [ ] `spec <figma-url> --name <frame> --route </path>` (`--assets` in implement mode, `--mode fix` for an existing page, `--audit` for a read-only audit)
- [ ] read `.pixel-perfect/<frame>/spec.md`, the project's own rules (AGENTS.md, steering, and [references/project.md](references/project.md) when that file exists) and, when tokens are configured, `tokens <frame>` → `tokens-map.json`
- [ ] new page: build it, `data-figma-id` on every required node; existing page (fix, audit): `map <frame> --write`
- [ ] `check <frame>`, fix root causes top-down, check again until exit 0; stop when it says STOP
- [ ] `finish <frame>` (not in audit): saves the mapping, removes the frame's `data-figma-id` from the code, checks again

## Running commands

- `pixel-perfect` below is the CLI in this skill's folder: `node <folder of this SKILL.md>/cli/bin/pp.mjs`. A note at the top of this file gives the exact command when the skill was installed with `init`. Run it from the project folder (where `pp.config.json` is; no config yet: `pixel-perfect init`, then set `baseUrl`).
- One command per call, no `cd` or `&&`, and never two commands for the same frame at once: the CLI refuses the second one (exit 2 "already running"); wait, never delete the `.lock` file. Always name the frame.
- Give `spec`, `check`, `map` and `finish` a timeout of at least 180000 ms (the first run installs the CLI's dependencies and Chromium).
- Dev server down: start it as a background process that returns at once, or ask the user. Only the user puts `FIGMA_TOKEN` into `.env.local`; never ask for it in chat.
- The output is the report. Open `report.md` only for a detail the output cut off.

| Exit | Meaning | What you do |
|---|---|---|
| 0 | PASS | `finish`, then hand off |
| 1 | FAIL | fix the root causes in the order shown, check again |
| 2 | environment or config | read the message and fix that (dev server, route, session). The same message twice: hand it to the user; do not read the CLI source |
| 3 | STOP | stop editing and hand off (see "The check loop") |
| 4 | passes only with loosened limits or suspicious edits | not done: tell the user which, stop fixing |

## Modes

- **Implement** (build a screen from the frame) and **fix** (`spec … --mode fix`: make an existing page match) edit code.
- **Audit** (`spec … --audit`: "does it match?") never edits code and never uses `--assets` or `finish`: report the findings, root causes first, and ask whether to fix.

In an audit only what the CLI measured counts. Nodes it did not link go in a separate "not checked" list, never under "matches" from reading the code; a pixel region without a linked node is "differs, cause not measured". Coverage under half of the required nodes: fix selectors with `map`, or ask the user for a Figma link to the part they mean and set `root` and `viewport`.

## Build or fix

- **Implement:** `scaffold <frame> --out <file.tsx>` writes React + Tailwind with every id; it passes the check as is. Adapt it to the project without changing geometry: [project-adaptation.md](references/project-adaptation.md).
- **Fix and audit (existing page):** do not rewrite the page or add ids. `map <frame> --write` matches Figma nodes to page elements and saves the confident pairs in `.pixel-perfect/<frame>/map.json`. Exit 1: read `map-proposal.md` and link the rest one by one with `map <frame> --set <nodeId>=<css selector>` (it refuses a selector that does not match exactly one element; `--unset <nodeId>` removes one). Prefer a stable attribute the page already has (`name`, `aria-label`, `data-testid`) over `:nth-of-type`. Do not write `map.json` through the shell.
- Take values from `spec.md` (`css:` / `tw:` lines), not from a screenshot; use the exported assets. Lists: the id goes on the first item only, never add fake items.
- Section, modal or dropdown: set `viewport` (the real page size), `root` (selector of that part) and `actions` (clicks that open it) for the frame in `.pixel-perfect/frames.json`. Late data: `waitFor`; dates: `time`.
- One frame is one viewport: check each (`pricing-1440`, `pricing-375`), and the others again after shared changes.

## Tokens, typography, texts

`spec.md` `tw:` lines already use the project's exact tokens; `near:` and `component:` lines and `tokens-map.json` say the rest:
- **exact** token: use its class. Name the file that defines it (the `source`) when you propose it; never guess a class or variant you have not found there or in the project code.
- **near** (within 2px or ΔE 3, e.g. Figma 604px and a token of 606px): use the token. The check reports it as design drift, a warning; list it under "Design drift" in the hand-off.
- **none**: `tokens.arbitrary` "allow" (default) → the exact arbitrary value (`w-[604px]`); "forbid" → still the exact value, listed under "Missing tokens (ask UI/UX)". Never pick a token further away than "near": that is a visible difference.
- `component:` line (a text style mapped to the project's typography component): use that component and variant instead of separate font classes.
- "Design inconsistency" warnings (one Figma style with two values in a frame) are questions for the designer: report them, do not copy the odd value.
- Texts: translations are edited in the team's translation tool, not in code. Never change texts, translation keys or message files; list each difference as `key — page text → Figma text`.

## The check loop

Each root cause names the element, the Figma value, the page value and the fix. Read the fix line to its end; it often already says where the value comes from:
- `Now set by: padding-left: 1rem ← .px-4 (file.css)`: the rule (or style attribute, or parent) that sets the value now. Change that, not something next to it. A selector from a design-system package or a shared layout is not yours to edit: override on your own element, or hand it off.
- `Not in the design, between this element and its mapped parent: div.wrap (padding-left 16px)` and `Likely cause: …`: an extra wrapper or margin takes the space.
- `[pixel]`: pixels differ where no number does. The line lists the regions and what is known about each (a floating page element such as a cookie bar: close it with `actions`; an unlinked node; an image).

Rules of the loop:
- Fix root causes in the order shown, several per round when they are independent; findings that "follow from" another one disappear with it. Details per finding type: [reading-the-report](references/reading-the-report.md), [typography](references/typography.md), [figma-to-css](references/figma-to-css.md).
- The status line shows progress: `Since round 2: 1 fixed, 0 new, 2 unchanged`. A finding marked `same value for N rounds` after you edited for it means the edit did not reach the element: read its `Now set by` line and the element in `actual.json` before editing again.
- **STOP (exit 3)** means more edits are not expected to help: the rounds are used up (8), the report did not change for 3 rounds, the edits go in circles, or the same code was checked again and again. Stop editing and do not run `check` again. Hand off the remaining root causes with what you tried. The user decides: fix something outside your task, accept a deviation, narrow the frame, ask the designer, or grant more rounds. Only when they ask for more rounds, run `check <frame> --more-rounds` once.
- A `check` after changing only `map.json` or `frames.json` (same code) does not use a round.

Why stopping is right: a difference that survives several edits usually has its cause outside what you may change (a shared layout, a design-system component, real data, the design itself). Reporting it early costs the user a minute; another twenty rounds cost them the afternoon.

## What you may and may not change

Allowed: the page, components, styles and assets the user asked for (creating the requested page at its route is fine); `data-figma-id`; `map.json` through `map --write/--set/--unset`; these keys of the frame in `.pixel-perfect/frames.json`: `route`, `viewport`, `root`, `waitFor`, `auth`, `actions`, `pseudo`, `colorScheme`, `time`, `locale`, `timezone`, `expectStatus` ([project-adaptation.md](references/project-adaptation.md)).

Not allowed, because each of these makes the check pass without the page matching, or changes things outside the task. Only the user decides them, and the hand-off names them:
- the rest of `.pixel-perfect/` (`spec.json`, `reference.png`, `history.json`, `auth/`), `tolerances`, `pixel` settings, `tokens` policy, `masks`, `routes` (mocked responses), `accept`, and the flags `--no-pixel`, `--url`, `--root-selector`, `--reference`, `--more-rounds`;
- message files, translation keys and visible texts that come from them;
- auth, session, middleware, `proxy`, redirects or rewrites; check-only routes, API handlers, mock endpoints or copies of the page;
- shared design-system components or shared layout just to forward an id or move a pixel: use the nearest element you own, or ask;
- hiding a required element, hiding a page element in the app code so the screenshot matches, putting `reference.png` into the UI, removing `data-figma-id` before the final check.

## Pages behind a login

If `check` stops at a sign-in (no saved session, a redirect, HTTP 401/403): stop and ask the user to choose; never choose yourself:
1. **Sign in** in a window: `pixel-perfect login --state <name> --path </route>` in their own terminal.
2. **Paste a cookie** from their own signed-in browser when the window does not work: the same command with `--cookie`.
3. **No check:** build from `spec.md` (implement: `scaffold`), do not run `check`, end with `finish <frame> --unverified`. Not in audit: without the page there is nothing to compare, so report that it could not run.

After 1 or 2: set `"auth": "<name>"` on the frame and run `check`. Never run `login` yourself, never read `.pixel-perfect/auth/`, never ask for cookies in chat: a session is the user's credential.

## Finish

After the final `check` (exit 0), run `finish <frame>`. It saves a selector per node in `map.json`, removes this frame's `data-figma-id` from the changed files, waits for the dev server and checks again. Exit 0: done. Exit 1: some nodes no longer resolve; fix their selectors (`map <frame> --set …` or `map <frame> --write`), run `check` until exit 0, run `finish` again. Never put the ids back. Leftover `data-figma-id` / `figmaId` props it lists (your own plumbing): remove them by hand, then `check`. `--keep-ids` only if the user asks.

## Hand off

```
check <frame>: PASS (exit 0)   |   STOP in round N (<reason>), M root causes left   |   loosened: <which>
finish <frame>: exit 0, ids removed from N files, mapping in .pixel-perfect/<frame>/map.json
(no-check path: first line "UNVERIFIED: built from spec.md, not compared with the page (no session, your choice)")
Checked URL: <url> · Conditions: <viewport, root, auth, actions, …> · Masks: none (or which, approved by whom)
Coverage X/X required nodes · pixels Y% · SSIM Z · Warnings: <all, as printed>
Left for you (after a STOP): <root cause — what I tried — what the page still shows — who can decide>
Changed files: <git status> · Not covered: <hover, other viewports, …> · Overlay: .pixel-perfect/<frame>/overlay.html
Design drift (token used, Figma differs): <node, Figma value, token> · Missing tokens (ask UI/UX): <values>
Design inconsistencies (ask the designer): <…> · Content and translations: <key, page text, Figma text>
```

Delete files you created and did not use (scaffold copies, unused assets).

More: [troubleshooting](references/troubleshooting.md), [tolerances](references/tolerances.md).
