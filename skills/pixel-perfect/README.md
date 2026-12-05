# pixel-perfect skill and CLI

Agents read `SKILL.md`; this file is for people who review what was installed.

## What is in this folder

| Path | What it is |
|---|---|
| `SKILL.md` | The instructions an agent follows (the version stamp is at its end when installed with `init`). |
| `references/` | Details the agent opens when needed: reading the report, Figma to CSS, typography, tolerances, project adaptation, troubleshooting. `references/project.md`, when present, holds your team's own rules and survives updates. |
| `cli/` | The command line tool the skill runs (`cli/bin/pp.mjs`). Plain Node.js, no build step. |
| `assets/kiro/` | Templates of the Kiro files (`init --kiro` copies them): steering, the Stop hook, two custom agents. |

## What the CLI does

It gets a frame from the Figma REST API, opens the real page in Playwright Chromium, measures every linked element (boxes, computed styles, text runs) and compares the numbers with Figma, plus a pixel diff (pixelmatch) and SSIM. The agent is done only when the check passes, or when the check itself says STOP and the rest is handed to a person.

Nothing is added to the app's `package.json` and nothing runs in the app at runtime. The CLI installs its own dependencies into `cli/node_modules` on first use and downloads Chromium once.

## What it reads and writes

- Reads: the Figma file (with the `FIGMA_TOKEN` a developer puts into `.env.local`), the page on the dev server, the project's Tailwind config and CSS variables (for token names), message files listed in `i18n.files` (read only).
- Writes: `pp.config.json` and `.pixel-perfect/` (git-ignored: specs, reports, screenshots, mappings, saved sign-ins). `finish` removes the temporary `data-figma-id` attributes from the source files the task changed.
- Network: `api.figma.com` and Figma's image hosts, the dev server, npm and the Playwright download host on first use. Nothing else; no telemetry.
- Secrets: the Figma token is read from the environment and sent only to Figma. Saved sign-ins (`.pixel-perfect/auth/`) are created by a person with `login`, stored with owner-only permissions, and never printed.

## How it was made

The code was written with Claude Code (an AI coding agent) and is tested by unit tests and by a calibration set of seeded defects (see the repository). The design follows public documentation and research; no code was copied from them.

- Skill format and agent guidance: Anthropic Agent Skills best practices https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices, the Agent Skills specification https://agentskills.io/specification, "Building effective agents" https://www.anthropic.com/engineering/building-effective-agents, "Writing tools for agents" https://www.anthropic.com/engineering/writing-tools-for-agents
- Evaluation method: "Demystifying evals for AI agents" https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents
- Hosts: Claude Code hooks https://code.claude.com/docs/en/hooks and plugins https://code.claude.com/docs/en/plugins-reference; Kiro skills https://kiro.dev/docs/skills/, steering https://kiro.dev/docs/steering/, hooks https://kiro.dev/docs/hooks/
- Browser and sessions: Playwright auth https://playwright.dev/docs/auth, clock https://playwright.dev/docs/clock
- Image comparison: pixelmatch https://github.com/mapbox/pixelmatch, Chromatic thresholds https://www.chromatic.com/docs/threshold
- Research: Design2Code (metrics, block matching) https://arxiv.org/html/2403.03163, Figma2Code https://arxiv.org/abs/2604.13648
- Figma: node fields https://developers.figma.com/docs/rest-api/file-node-types/, rate limits https://developers.figma.com/docs/rest-api/rate-limits/
- Tailwind: theme https://tailwindcss.com/docs/theme

License: MIT. Third-party packages: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
