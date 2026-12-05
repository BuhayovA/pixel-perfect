# Changelog

## 0.4.0

First public release. Compared with the internal 0.3.0:

**The loop ends by itself**
- `check` keeps a round history per frame and exits 3 (`STOP`) when more edits are not expected to help: the round budget is used up, the report is the same for 3 rounds, the same report comes back for the third time, or the same code was checked 3 times. After a stop it does not measure again; the user grants more rounds with `--more-rounds` (one grant per stop).
- Rounds are counted by a fingerprint of the source (git tree, diff and untracked files of the whole repository; file times outside git). Running `spec` again for the same design or committing between rounds no longer resets the count.
- The report shows progress (`Since round 2: 1 fixed, 0 new, 2 unchanged`) and marks findings whose page value did not change (`same value for 3 rounds`).
- The Stop hook reminds at most twice for an unchanged state, releases the agent after an environment failure, asks for `finish` after a pass, and has a Claude Code output format (`hook stop --claude`).

**Findings say where the value comes from**
- `Now set by: padding-left: 1rem ← .px-4 (layout.css)`: the CSS rule, style attribute or parent that sets a failing property now.
- `Not in the design, between this element and its mapped parent: div.wrap (padding-left 16px)` and `Likely cause`: unmapped wrappers and own margins that take the space.
- A failing pixel gate is a root cause of its own with the regions and what is known about each; floating page elements that the design does not have (cookie bar, chat bubble) are named.
- The size of a text box follows its typography findings instead of being a second root cause.
- "The frame root is not on the page" says what the page shows instead (title, first text, first console error).

**Existing pages (fix and audit)**
- `map` corrects for local displacement: on a page whose section is taller than the design, the nodes below it are still found (seeded test: 89.6% → 100% of required nodes, no wrong link).
- Layout containers without paint are linked by structure, so a wrong padding or gap of such a container is measured instead of showing up as an offset of its children.

**Fewer false results**
- Dev-server overlays (Next.js indicator and error overlay, Vite, webpack, query devtools) are hidden while measuring; they used to fail the pixel gate with zero root causes.
- The rendered text box is masked together with the Figma text box.
- Figma side: negative spacing, masks, text truncation and vertical alignment, shadows on frames without fill and on vectors, several fills, gradients, wrap gaps, strokes that are not part of the layout, repeated instances with their own content; token matching with exact font sizes, `calc()` values and equal-valued tokens.
- A message file with `?` or `*` in a text no longer crashes `check`.

**Safety and robustness**
- A boolean flag no longer swallows the frame name (`check --no-pixel pricing` worked on the first frame); the frame name is required when a project has several frames.
- Config values are type-checked: a tolerance like `"off"` used to switch the check off silently.
- `viewport`, `root`, `locale`, `timezone` and `expectStatus` are shown in the report; a viewport wider than the frame without `root` counts as loosened.
- A redirect to another origin or to another path prefix is detected; HTTP 5xx, a missing `waitFor` element and a hidden root give messages that name the cause.
- Only `FIGMA_TOKEN` and `PP_*` are read from `.env` files; saved sessions are created with owner-only permissions; the text of `fill` steps stays out of reports.
- State files are written atomically.

**Packaging**
- The skill folder carries its CLI (`skills/pixel-perfect/cli`), so one folder is a complete install for any agent that reads skills. Claude Code plugin manifest, Stop hook and marketplace file included.
- `init --claude`, `init --dir <skills folder>`, `init --profile <folder>` (a team's own rules, kept across updates).
