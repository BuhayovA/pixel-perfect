# Adapting the scaffold to the project

The scaffold passes the check. It already uses project tokens where a value matches exactly (Tailwind 4: colors within ΔE 0.5, spacing steps of `--spacing`, `--radius-*`, `--font-*` from `@theme`; Tailwind 3: the same kinds of classes from `tailwind.config.*` when `tokens.tailwindConfig` is set); everything else is an arbitrary value, and all markup is plain `div`s. Production code should use the project's tokens and components. The rule: **adapt, then re-check; geometry must not change.**

## Contents
- Before you start
- Tokens
- Tailwind 3 projects
- Typography and translations
- Project components
- Non-Tailwind projects (CSS modules, MUI, styled-components)
- Frame keys
- Sections, modals, lists, dynamic data
- Keep these from the scaffold
- Clean up

## Before you start

1. Read the project's own conventions (AGENTS.md, steering files, a frontend conventions doc, existing components next to the target page). They decide naming, folders and component style.
2. Run `pixel-perfect tokens <frame>` if `tokens.css` or `tokens.tailwindConfig` is configured, and open `.pixel-perfect/<frame>/tokens-map.json`.

## Tokens

`tokens-map.json` (written by `tokens <frame>`) gives every Figma value a status and the classes that carry it:

- `kind: "exact"`: a token has the same value (lengths within 0.5px, colors ΔE < 0.5). Use the first class. `source` says where it is defined (`preset`, `config`, `plugin`, `tailwind`), so you can cite it.
- `kind: "near"`: the closest token differs by at most `tokens.nearPx` (2px) or `tokens.nearDeltaE` (ΔE 3), e.g. Figma 604px and `w-container-m` = 606px. Use the token: `check` reports the difference as design drift (a warning) when `tokens.driftAsWarn` is true. List it in the hand-off.
- `kind: "none"`: no token is close. `tokens.arbitrary: "allow"` (default) → arbitrary value (`w-[604px]`); `"forbid"` → still the exact value, listed under `missingTokens` and in the hand-off as "ask UI/UX for a token".
- `drift` and `missingTokens` collect these for the hand-off.
- Typography: with `typography` configured, text styles map to the project component (`"Body text/Screen"` → `<AcmeTypography variant="body-screen">`). Use the component; a style that maps to nothing is listed.
- Never pick a token further away than "near": a 4px difference is a real visual difference.

## Tailwind 3 projects

Token classes in Tailwind 3 come from `tailwind.config.*` (with its presets and plugins), so the CLI loads the project's own Tailwind.

1. Set `tokens.tailwindConfig` in `pp.config.json` (path relative to that file) and point `tokens.css` at the CSS variables the theme uses. A package specifier works:
   ```json
   "tokens": { "css": ["@acme/uikit/index.css", "app/globals.scss"], "tailwindConfig": "tailwind.config.ts" }
   ```
   `.ts` configs and CommonJS presets load through the project's `jiti` (a Tailwind 3 dependency) or `tsx`. SCSS `//` comments are ignored; `.dark` / `[data-theme=dark]` values are used for frames with `"colorScheme": "dark"`.
2. The class list comes from Tailwind itself: preset, `theme.extend`, `addUtilities` and `addComponents` classes (`max-w-content`, `text-spacing`) are all included. If the internals are not available the CLI falls back to the resolved theme and says so.
3. A theme color whose CSS variable is not in `tokens.css` is skipped and named in the output (`doctor` warns too): add the file that declares it.
4. `scaffold` replaces exact matches only; `spec.md` puts exact tokens into the `tw:` line and shows `near:` (drift) per node.
5. Rem values assume a 16px root font size.

## Typography and translations

```json
"typography": { "component": "AcmeTypography", "prop": "variant", "from": "@acme/uikit" },
"i18n": { "files": ["messages/**/*.json"] }
```

- `typography.from`: a package (its `dist/types` are searched for the component's variant union) or a `.d.ts` path; `typography.overrides`: a JSON file `{ "<Figma style>": "<variant>" }` for names the rules cannot derive.
- `i18n.files`: message files (read only). Content warnings then name the translation key to update; the agent never edits texts, keys or message files, it lists them for the user.

## Project components

Map Figma components to project components once, in `pp.config.json`:

```json
"components": { "Button": { "import": "@/components/ui/button", "name": "Button" } }
```

The key is the Figma component or component-set name (case-insensitive). `spec.md` then prints `use <Button> from "@/components/ui/button"` under every matching instance, and `scaffold` puts a JSX comment with the same hint above that element. Markup is not replaced, so the geometry stays exact. Swapping the element for the component is your job, with the rules below.

Swap a scaffold block for a project component (Button, Input, Badge, Card) when:
- the component exists and matches the role, and
- it can render the same box: same padding, height, radius, font, colors (via props, variants or a `className`).

Then:
1. Pass `data-figma-id` through to the component's outer DOM element. Check the component spreads `...props` onto it. If it does not and it is a shared design-system component, do not edit it: put the id on the nearest element you own (a wrapper inside your page) or ask the user. The ids are temporary: `finish` removes the attributes at the call sites, so never add a custom prop (`figmaId`) to a component just to carry one.
2. Run `pixel-perfect check`. If geometry changed, adjust with the component's variant/size props or a `className` override, or keep the scaffold markup for that element and say why in the hand-off.
3. Inner nodes of the component (e.g. the button label) also need their ids when they are required. Map the closest inner element you own; if there is none, ask the user.

## Non-Tailwind projects (CSS modules, MUI, styled-components)

- Use the `css:` lines from `spec.md` instead of `tw:`; they are plain CSS declarations.
- **MUI**: put the values in `sx` or the theme, and watch component defaults: `Button` adds padding, min-width 64px, letter-spacing and uppercase; `Typography` adds margins with `gutterBottom`/`paragraph`; `Box` is neutral. Override defaults explicitly; the checker will show any default that leaks.
- **CSS modules / styled-components**: one class per element, values from `css:`. Keep `box-sizing: border-box` where the spec uses borders.
- Global resets matter: without a reset, `body` margin, `p`/`h1` margins and `img` inline gaps shift everything. The check shows them as position findings on the root's children.

## Frame keys

Set in `.pixel-perfect/frames.json` (git-ignored; `spec` creates the entry `<name>` with `figma` and `route`). You may set every key down to `expectStatus`; `routes` and `masks` need the user's OK. An older `frames` block in `pp.config.json` still works; `frames.json` wins key by key.

| Key | What it does |
|---|---|
| `route` | Path of the page on the dev server (the real page). |
| `viewport` | `{"width": 1440, "height": 900}`: browser size when it differs from the frame size. |
| `root` | CSS selector of the part of the page the frame describes (a section or modal). |
| `waitFor` | Selector that must be visible before measuring (late-loading data). |
| `auth` | Name of a saved login state (`pixel-perfect login --state <name>` or with `--cookie`, run by a person). |
| `actions` | Steps before measuring: `[{"click": sel}, {"hover": sel}, {"waitFor": sel}, {"fill": [sel, text]}, {"press": [sel, key]}, {"wait": ms}]`. |
| `pseudo` | Forced states: `{"<sel>": ["hover", "focus"]}`. |
| `colorScheme` | `"light"` or `"dark"`. |
| `time` | ISO date that freezes the page clock, e.g. `"2026-06-15T10:00:00Z"`. |
| `locale`, `timezone` | Browser locale (`"de-DE"`, default `en-US`) and time zone (`"Europe/Berlin"`) for pages that format numbers and dates. |
| `expectStatus` | HTTP status the page is meant to answer, for a frame that designs an error page (`404`). |
| `routes` | JSON file of mocked browser API responses. Loosens the check: the user's decision. |
| `masks` | Selectors hidden from the pixel gate. Loosens the check: the user's decision. |
| `accept` | `[{"node": "<id>", "property": "width", "reason": "…"}]`: deviations the team accepted; reported as info and as loosened. The user's decision. |

## Sections, modals, lists, dynamic data

- **Section or modal:** check renders the page at the frame size unless told otherwise, so a 560px modal would get the mobile layout and `h-screen` would equal the frame height. Set `viewport` to the real page size, `root` to the selector of the section or the modal, and `actions` to open it. Check each state as its own frame.
- **Lists:** if the design shows six items and the real data has three, the id goes on the first item only. Do not add fake items.
- **Dynamic data:** `waitFor` for what loads late, `time` for dates. Differences in the text itself are warnings; copy placeholder text from the design only where the page has no real data.

## Keep these from the scaffold

- every `data-figma-id` until the final check (`finish` removes them and keeps the mapping in `map.json`),
- explicit `line-height` and `letter-spacing` (with the trailing-spacing margin on auto-width text),
- `min-width: 0` on fill children, `flex-shrink: 0` on fixed children,
- exact asset files and sizes,
- `white-space: nowrap` on auto-width text.

## Clean up

Run `pixel-perfect finish <frame>` after the final check; it removes the ids and re-checks. Before the hand-off delete what you created and did not use: scaffold copies, exported assets that no code references (`public/figma/<frame>/`), duplicate icons. Prefer the project's own icons and components over exported ones when they render the same box. `--assets` belongs to implement mode only.
