# pixel-perfect

An agent skill with its own CLI that makes a coding agent (Claude Code, Kiro, Cursor and others that read `SKILL.md`) build a page from a Figma frame, or fix an existing page, and **prove** the result by measurement instead of by looking at a screenshot.

![pixel-perfect: a check finds three small mistakes, the agent fixes them, the check passes; a difference that edits do not reach ends in STOP](docs/demo.gif)

*One minute, real output of the CLI on its calibration page ([MP4](docs/demo.mp4)): three small mistakes, two rounds of fixes, PASS; then a difference that edits do not reach, and the check ends the loop itself.*

A screenshot reaches a model downscaled, so a 2px padding error, a wrong line-height or a slightly different gray is invisible to it. The CLI reads the frame through the Figma REST API, opens the real page in Chromium, measures every linked element and prints what differs:

```
FAIL · round 2/8 · 2 root causes (was 5) · 3 s
Frame pricing-1440 · http://localhost:3000/pricing · viewport 1440×1057
Since round 1: 3 fixed, 0 new, 2 unchanged.

Top root causes:
1. [layout] `3:17` Hero — padding-left: expected 24px, actual 16px (same value for 2 rounds)
   fix: Set padding-left: 24px (pl-6). Now set by: padding-left: 1rem ← .px-4 (layout.css).
2. [geometry] `3:24` Button/Start — position: expected x 80px, y 412px, actual x 96px, y 412px
   fix: Off by dx 16px, dy 0px … Not in the design, between this element and its mapped parent: div.wrap (padding-left 16px). Likely cause: padding-left 16px on div.wrap.
```

The agent fixes the root causes and runs the check again until it exits 0. When more edits will not help, the check says `STOP` and the agent hands the rest to a person.

## What it checks

| Group | Compared with Figma |
|---|---|
| Geometry | position and size of every linked element, relative to its parent, with what siblings and content already explain subtracted |
| Layout | padding, gap, wrap, grid gaps |
| Typography | family (and whether the font really loaded), weight, size, line-height, letter-spacing, case, decoration, alignment, wrapping, styled parts inside one text |
| Paint | background, gradients, image fit, opacity, strokes per side and alignment, radii, shadows, blur |
| Tokens | whether the project has a token for the value (Tailwind 3 config and presets, Tailwind 4 `@theme`, CSS variables); a near token on the page is reported as design drift, not as a defect |
| Pixels | pixelmatch diff and SSIM against the Figma render as a safety net, with text masked |

Defaults: 1px for position and size, 0.5px for spacing, exact font size, ΔE2000 1.5 for colors, at most 0.5% different pixels. Reasons are in [tolerances.md](skills/pixel-perfect/references/tolerances.md).

## How the loop ends

A loop that never ends is worse than a difference that is reported. `check` therefore decides itself when to stop:

| Exit | Status | Meaning |
|---|---|---|
| 0 | `PASS` | matches; `finish` removes the temporary ids |
| 1 | `FAIL` | root causes listed; fix and check again |
| 2 | | environment or config (dev server, route, session, token) |
| 3 | `STOP` | still failing and more edits are not expected to help: 8 rounds used, the same report for 3 rounds, the same report coming back for the third time, or the same code checked 3 times. The agent hands off; more rounds are the user's decision (`--more-rounds`) |
| 4 | `PASS_LOOSENED` | passes only with raised tolerances, masks, mocked responses or suspicious edits; a person decides |

A round is counted only when the source changed (git tree and diff, or file times outside git), so linking nodes or re-running a check costs nothing, and running `spec` again or committing between rounds does not reset the count.

## Install

Requirements: Node.js 20+, a running dev server of your project, a Figma personal access token (read-only scopes).

**Claude Code (plugin)**

```
/plugin marketplace add BuhayovA/pixel-perfect
/plugin install pixel-perfect@pixel-perfect-kit
```

**Any agent that reads skills** (Claude Code, Cursor, Codex, Kiro CLI, …)

```bash
npx skills add BuhayovA/pixel-perfect
```

**Into a project, with host files** (recommended for a team: the skill, its CLI and the config are committed with the repository)

```bash
git clone https://github.com/BuhayovA/pixel-perfect.git ~/pixel-perfect
cd your-project
node ~/pixel-perfect/skills/pixel-perfect/cli/bin/pp.mjs init --claude        # .claude/skills + Stop hook
node ~/pixel-perfect/skills/pixel-perfect/cli/bin/pp.mjs init --kiro          # .kiro/skills, steering, hook, agents
node ~/pixel-perfect/skills/pixel-perfect/cli/bin/pp.mjs init --dir .agents/skills   # any other skills folder
```

The skill folder carries its CLI (`skills/pixel-perfect/cli`). Nothing is added to your `package.json`; the CLI installs its three dependencies (Playwright, pixelmatch, pngjs) and Chromium into its own folder on first use.

Then, in the project:

1. Put `FIGMA_TOKEN=...` into `.env.local` (figma.com → Settings → Security → Personal access tokens). The agent never sees or asks for it.
2. Set `baseUrl` in `pp.config.json` (`init` creates it).
3. Run `doctor` and fix what it reports.

## Use

Give the agent a frame link and say what you want:

```
Build this page at /pricing: https://www.figma.com/design/<file>/<name>?node-id=3-2
```
```
Check /settings/password against https://www.figma.com/design/…?node-id=509-25 and fix what differs
```
```
Audit only, do not change code: does /checkout match https://www.figma.com/design/…?node-id=503-25
```

The agent runs, in this order:

| Command | What it does |
|---|---|
| `doctor` | token, dependencies, browser, config, dev server |
| `spec <figma-url> --name <frame> --route </path>` | downloads the frame: `spec.md` (per node: box, CSS, Tailwind classes with your tokens), `reference.png`, assets. `--mode fix` for an existing page, `--audit` for read-only |
| `scaffold <frame> --out <file.tsx>` | optional starting point: React + Tailwind that passes the check as is |
| `map <frame> --write` | existing pages: links Figma nodes to page elements by text, position and type, without touching the source (`map.json`) |
| `tokens <frame>` | which Figma values have a token in your project |
| `check <frame>` | measures and compares; the report above |
| `finish <frame>` | saves the links as selectors, removes the temporary `data-figma-id` attributes, checks again |
| `login --state <name>` | a person signs in once in a browser window; frames then use `"auth": "<name>"` |

Per frame you can set in `.pixel-perfect/frames.json`: `viewport`, `root` (a section or modal inside a bigger page), `actions` (clicks that open a modal or close a cookie bar), `pseudo` (forced hover/focus), `waitFor`, `colorScheme`, `time` (frozen clock), `locale`, `timezone`, `auth`, `expectStatus`.

## What the agent may not do

The skill and the CLI are built so that a pass cannot be bought:

- Raised tolerances, masks, mocked responses, another URL, a hand-made reference image and `--no-pixel` turn a pass into exit 4.
- `spec.json` and `reference.png` are hashed; an edited file is refused.
- Edits to `middleware`, `proxy`, API routes or a new page outside the frame's route are listed as suspicious.
- Sign-in is a human step: the agent never runs `login`, never reads saved sessions and never asks for cookies or tokens.
- Texts and translation files are never changed; differences are listed with their message key.
- Shared layout and design-system components are not edited to move a pixel: the report names the rule that sets the value (`Now set by`), and what is outside the task is handed off.

## Project rules

A team can add its own rules without forking the skill. A profile is a folder with any of:

```
my-profile/
  project.md        # rules the agent reads together with the skill (references/project.md)
  pp.config.json    # defaults for a new config (baseUrl, tokens, typography component)
  steering/*.md     # extra Kiro steering files
```

```bash
node <kit>/skills/pixel-perfect/cli/bin/pp.mjs init --profile ./my-profile
```

An update keeps `references/project.md`. Template: [project.example.md](skills/pixel-perfect/references/project.example.md).

## What is verified

Everything below runs from a checkout after `npm install` (and `npm install` in `sandbox/` for the calibration):

| Command | What it proves |
|---|---|
| `npm test` | unit tests: comparison engine, Figma normalizer and CSS hints, token matching, mapping, round history, hook, config |
| `npm run sandbox` | starts the calibration app (a Next.js page built from a Figma frame) on port 3100; the commands below need it |
| `npm run calibrate` | the reference page passes with zero findings, and every seeded defect in `sandbox/mutations.json` (a 2px padding, a wrong weight, a darker shade, a missing shadow, a stray margin, a cookie bar over the page, …) fails the check and is named with its node and property |
| `npm run calibrate:mapped` | the same defects on a page without any `data-figma-id`, linked by `map` first, like a fix of an existing page; the reference page must stay clean |
| `npm run calibrate:map` | how many nodes `map` links to the right element, also on a page whose sections moved |
| `npm run calibrate:loop` | a difference that no edit removes ends in `STOP` (exit 3) in round 3, the next check does not measure, `--more-rounds` continues |

The calibration measures the checker, not an agent: it shows that a defect is found and named, not that every model fixes it.

## Limits

- One frame is one viewport and one state. Responsive behaviour, hover and focus need their own frames (and `pseudo`).
- Chromium only. Other browsers draw text a little differently; the numeric checks carry over, the pixel gate does not.
- Figma and browsers place text differently inside its line box, and Figma's render anti-aliases differently. That is why text is masked in the pixel gate and judged by numbers.
- Real data instead of the design's sample text changes sizes; such findings are warnings, and their follow-ups are not counted as defects.
- Values the REST API does not expose (some variable modes, prototype states) are not checked.
- Canvas, video and WebGL content is compared by pixels only.

## Repository layout

```
skills/pixel-perfect/      the skill: SKILL.md, references/, cli/ (the CLI), assets/kiro/ (host files)
.claude-plugin/, hooks/    Claude Code plugin manifest and Stop hook
test/                      unit tests
sandbox/                   calibration app and seeded defects
evals/                     calibration runners
docs/                      the demo recording
```

## License

MIT. Third-party packages: [THIRD-PARTY-NOTICES.md](skills/pixel-perfect/THIRD-PARTY-NOTICES.md).
