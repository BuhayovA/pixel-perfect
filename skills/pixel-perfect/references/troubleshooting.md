# Troubleshooting

## Contents
- Exit code 2 messages
- Exit code 3 (STOP)
- Exit code 4
- Figma API limits
- Mapping without attributes (`map`)
- Finish (`finish`)
- Dynamic content, states, login
- Responsive frames
- No Figma file, only an image (weak fallback)
- Figma MCP vs pixel-perfect

## Exit code 2 messages

| Message starts with | Fix |
|---|---|
| `FIGMA_TOKEN is not set` | The user creates a read-only personal access token (figma.com/settings → Security) and puts `FIGMA_TOKEN=...` in `.env.local` in the project root. Never ask for the token in chat. |
| `Figma REST 403` | The token's account cannot open the file, or a scope is missing. |
| `Figma URL must point to a frame` | Use "Copy link to selection" on the frame so the URL has `node-id`. |
| `Could not open … Is the dev server running?` | Start the dev server (a background process that returns at once, never a normal shell call) or ask the user to start it. Check `baseUrl` in `pp.config.json` (and `route` in `.pixel-perfect/frames.json`); a personal address belongs in `PP_BASE_URL` in `.env.local`. |
| `redirected to …` (a login page), `No saved session` | Ask the user to choose: see "Login" below. Never change auth, middleware or routes. |
| `session expired` | The saved session no longer works. Ask the user to run `pixel-perfect login --state <name>` (or with `--cookie`) again. |
| `answered HTTP 404` | Wrong `route` in `.pixel-perfect/frames.json`, or a page that was just created is still compiling (check once more). A frame that designs an error page: `"expectStatus": 404`. |
| `answered HTTP 5xx: the page fails on the server` | An error in code that was just edited; the message quotes the first text of the error page. Fix the code, then check again. The route is fine. |
| `waitFor "<selector>" did not appear` | The selector in the frame's `waitFor` is wrong, or the page does not reach that state (data, session). |
| `Could not take a screenshot of the frame root` | The root element is hidden or has no size: check `root`, `viewport` and `actions` of the frame. |
| `needs a frame name` / `This project has N frames` | Name the frame: `check <frame>`. |
| `"tolerances.x" … must be a number`, `Unknown "pixel.x"` | A typo in `pp.config.json`. These settings are the user's: tell them, do not edit them. |
| `STOP · "<frame>" was stopped in round N and is not measured again` (exit 3) | The loop ended. Hand off; `--more-rounds` only when the user asks. |
| `Playwright is not installed`, `npm ci failed` | Run any pixel-perfect command again: the CLI installs its own dependencies into its folder (`npm ci`). Still failing (no network, a proxy): hand the message to the user. |
| `Command timed out` in the agent's shell | The first run downloads Chromium (about 1 minute); run the same command again with a timeout of at least 180000 ms. If every command times out, even `echo`, while its output already ends with the shell prompt, the user's shell setup hides command completion from the IDE (ble.sh, Powerlevel10k, Oh My Posh); tell the user, the fix is in the kit README. |
| `Could not download Chromium automatically` | Network or proxy blocks the download; the message has the exact command to run once the network works. |
| `No spec for "<frame>"` | Run `pixel-perfect spec` first. |

## Exit code 3 (STOP)

The check still fails and has decided that more edits will not help: the rounds are used up, the report did not change for 3 rounds, the same report came back for the third time, or the same code was checked 3 times. The output names the reason and the remaining root causes.

- Stop editing. Do not run `check` again: it would not measure, it prints the stop again.
- Hand off the remaining root causes, each with what you tried and what the page still shows. Say which ones are outside your task (shared layout, a design-system component, real data, the design itself).
- The user chooses: fix that part themselves, accept a deviation (`accept` in `frames.json`), narrow the frame (`root`, `viewport`), ask the designer, or grant more rounds. For more rounds they ask you, and you run `check <frame> --more-rounds` once.
- "same code checked again": your edit did not reach the page. Is the file saved, is it the file this route renders, did the dev server rebuild? After a real change the check runs again by itself.

## Exit code 4

The check passes only because of something that weakens it, or the diff contains edits that look like a workaround. It is not done. The report lists the reasons; typical ones:

- loosened limits: `tolerances` or `pixel` values above the defaults, a mask, mocked `routes`, `--reference`, `--url` other than `baseUrl` + route, `--root-selector`, an image-only frame, or the pixel gate not run;
- suspicious edits: `middleware.*`, `proxy.*`, `app/api/**`, or a new page outside the frame's route.

For suspicious edits, revert them and build the page at its real route instead. For loosened limits, tell the user which ones apply and let them decide; do not keep fixing, and do not remove the setting yourself.

## Figma API limits

- Node data (`pixel-perfect spec`) is cheap. Image renders (reference PNG, SVG export) have a separate, much smaller quota on free/Starter plans.
- When the render quota is used up, `pixel-perfect spec` still writes the spec, builds SVGs from vector geometry and downloads image fills as originals. It warns; check those assets once in the crops.
- Reference PNG missing → export the frame in Figma (Export → PNG, 1x) and pass `--reference frame.png`, or run `pixel-perfect check --no-pixel` (numeric checks only; the report marks it as loosened).
- When the API quota is used up and the same frame was downloaded before, `spec` reuses that spec and warns. A new frame cannot be built that way.
- Offline or locked file: a person saves the REST response of `/v1/files/<key>/nodes?ids=<id>&geometry=paths` and you run `pixel-perfect spec <url> --from-json saved.json` (`--assets` in implement mode). This is manual; nothing falls back to it by itself.

## Mapping without attributes (`map`)

`pixel-perfect map <frame> [--write]` opens the page like `check` and proposes `.pixel-perfect/<frame>/map.json`. It writes `map-proposal.md` (Confident, Ambiguous, Unmatched) every time and `map.json` only with `--write`, and only with confident pairs. Exit 0: every required node is mapped; exit 1: some are not.

| Symptom | Fix |
|---|---|
| `Could not find the frame root` | No element is about as wide as the frame. Set `root` (selector) on the frame, open the state first with `actions`, or check `viewport`. |
| Nodes under Ambiguous | Two page elements fit almost equally (copies, nested wrappers). Choose in `map-proposal.md` (alternatives are listed) and write the selector into `map.json`. |
| Nodes under Unmatched | The element is missing, hidden in this state, or its text differs a lot. Build it, open the state with `actions`, or write the selector by hand. A text and its button can share one element: one element carries one id, so wrap the text in its own element or add `data-figma-id`. |
| `map entry <id> → <selector> matched nothing` (warning) | The markup changed. Run `map <frame> --write`: entries that no longer resolve are dropped and re-proposed. |
| `mapping looks wrong: <id> is on '<a>', '<b>' matches the design text` (warning) | A text node is mapped (by `map.json` or by a source attribute) to an element with other text. Fix that entry in `map.json`, or delete it and run `map` again. |
| `matched only elements that already have another data-figma-id` | Two entries point to one element, or a source id sits there. Fix one of them. |

Only `map.json` and `frames.json` may be edited by hand in `.pixel-perfect/`. Layout nodes (containers without paint) are not mapped; `check` rebuilds their boxes from the mapped children.

## Finish (`finish`)

`pixel-perfect finish <frame> [--keep-ids]` runs after the final check. It writes a selector per `data-figma-id` into `map.json`, removes this frame's attributes from the changed source files (all source files for ids not found there), waits up to 20 s for the dev server, re-checks and marks the frame finished. It never restores attributes.

| Symptom | Fix |
|---|---|
| `not started, … run check first` | The last check is not PASS, or older than the spec of this session. Run `check` until exit 0, then `finish`. |
| `N attributes are still on the page` | The dev server did not apply the edit (hot reload off, production build), or a component adds `data-figma-id` itself (the output lists the lines). Restart the dev server or remove the plumbing by hand, then run `finish` again. |
| `the check does not hold without the attributes` | Some nodes no longer resolve through `map.json`. Fix the listed selectors (or `map <frame> --write`), run `check` until exit 0, then `finish` again. Do not put the attributes back. |
| `N ids have no unique selector and stay in the code` | Wrap the element in something with an `id` or `data-testid`, or leave the attribute and say so in the hand-off. |

## Dynamic content, states, login

- Real data differs from the design (names, counts, dates): content differences are warnings, and styled parts of such text are matched around the changing part. Set `waitFor` on the frame for content that loads late, and `time` (an ISO date) to freeze the clock so dates match the design. If real data changes element sizes, tell the user which nodes are affected. A mask (`"masks": ["<css selector>"]`) or mocked `routes` is the user's decision, not yours, and loosens the check.
- Animations and transitions are disabled during the check. Open, hover and focus states: use `actions` (clicks that open a modal, tab or dropdown) and `pseudo` (`{"<selector>": ["hover", "focus"]}`) on the frame, with a Figma frame for that state.
- **Login:** `check` stops with "redirected to ..." when the page sends a signed-out browser elsewhere. Do not edit auth, middleware or routes and do not build a preview copy of the page. Ask the user to run `pixel-perfect login --state <name> --path </route>` in their own terminal: a visible browser opens, they sign in, press Enter, and the session is saved in `.pixel-perfect/auth/<name>.json` (git-ignored). You then add `"auth": "<name>"` to the frame. If signing in does not work in that window, the user runs the same command with `--cookie` and pastes the Cookie header of their own signed-in browser (hidden input; saved only if the page opens without a redirect). If they cannot or do not want to sign in, they may choose no check: build from `spec.md` and end with `finish <frame> --unverified`. Never run `login` yourself, never ask for cookies in chat, never read or copy `.pixel-perfect/auth/`.
- **Account states:** one saved session per test account or state (`verified`, `new-account`, `ib-partner`); each frame names the one it needs in `auth`.

## Responsive frames

- One Figma frame = one viewport. The viewport is the frame size unless `viewport` is set on the frame in `.pixel-perfect/frames.json`.
- Name frames by breakpoint (`pricing-1440`, `pricing-375`) and re-run all of them after shared changes.

## No Figma file, only an image (weak fallback)

Use it only when the user has no Figma frame and accepts a weaker check. Ask them first.

```bash
pixel-perfect spec --image design.png --name <frame> --route </path>
```

- Only the pixel gate runs, so `check` ends with exit 4 (loosened) at best: no numbers were compared with a design.
- Put `data-figma-id="root"` on the outermost element. The report gives mismatch regions and crops, not exact values; measure spacing from the crops, keep edits small, re-check after each.
- Say in the hand-off that the result is pixel evidence only and a Figma frame would give exact values.

## Figma MCP vs pixel-perfect

- The Figma MCP (`get_design_context`) gives a code suggestion and assets; it is useful for structure and component mapping when available. Its quota is small on some plans, and its output uses absolute positioning that must be rewritten.
- `pixel-perfect spec` gives the same values deterministically through the REST API and is what `pixel-perfect check` compares against. When the two disagree, `pixel-perfect` wins.
