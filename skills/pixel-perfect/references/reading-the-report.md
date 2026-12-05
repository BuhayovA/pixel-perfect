# Reading report.md and fixing each finding

The `check` output is the report: a status line (`FAIL · round 3/8 · 4 root causes (was 6) · …`), the frame with its URL and viewport, coverage and pixel numbers, the progress since the last round, then the root causes. `report.md` has the same content plus crops; open it only for a detail the output cut off.

Each root cause has this shape:

```
3. [layout] `3:24` Button/Start free trial — padding-left: expected 24px, actual 16px (same value for 2 rounds)
   fix: Set padding-left: 24px (pl-6). Full container rule: … Now set by: padding-left: 1rem ← .px-4 (layout.css).
```

`[check]`, node id (search for `data-figma-id="3:24"` in the code; after `finish`, the id is a selector in `.pixel-perfect/<frame>/map.json`), node name, property, Figma value, page value, then the fix line. Read the fix line to its end: its last sentences say where the page value comes from.

## Contents
- What the end of a fix line tells you
- How root causes are chosen
- Status line, exit codes, STOP
- coverage, render, mapping
- geometry: position and size
- layout: padding and gap
- typography
- paint, stroke, radius, shadow
- content
- drift, design, accepted, translations
- Pixel gate and page overlays
- When a finding does not move

## What the end of a fix line tells you

| Text | Meaning | What to do |
|---|---|---|
| `Now set by: padding-left: 1rem ← .px-4 (layout.css)` | The declaration that wins the cascade for this property on this element, with its selector and style sheet | Change that class or rule. With Tailwind the selector is the class name: find it on the element in the source |
| `← the element's style attribute` | An inline style (or a script) sets the value | Change the `style` prop, or the code that sets it |
| `← .btn (uikit.css)` with a selector from a package or shared file | A design-system or shared rule sets it | Use the component's props or a class on your own element. Do not edit the shared rule; if nothing you own changes the value, hand it off |
| `…, inherited from div.card` | Nothing on the element sets it; the value comes from that parent | Set the property on the element itself |
| `Declared on this element: width: 176px ← .w-44; …` (size and position findings) | The explicit sizes and margins on the element | The one that contradicts the expected sizing is the cause |
| `Not in the design, between this element and its mapped parent: div.wrap (padding-left 16px)` | A wrapper that Figma does not have takes space | Remove its padding/margin, or remove the wrapper |
| `Likely cause: padding-left 16px on div.wrap (equals the unexplained difference)` | One of the values above equals the difference exactly | Start there |

No such text: no style sheet declares the property for this element (browser default, or a value computed by layout). Then read the element in `actual.json`.

## How root causes are chosen

- The checker subtracts everything already explained: a child that is 2px wider makes its hugging parent 2px wider and shifts the next sibling, so only the child is reported.
- Positions are compared relative to the parent, after removing shifts caused by siblings' sizes.
- If a container's padding or gap is wrong, its children's offsets are listed as follow-ups of that container.
- So: fix root causes in order and re-run. Do not fix follow-ups (`…and N follow from them`) directly.

## Status line, exit codes, STOP

| First word | Exit | What to do |
|---|---|---|
| `PASS` | 0 | `finish`, then hand off. |
| `FAIL` | 1 | Fix the root causes, check again. |
| `STOP (…)` | 3 | Still failing, and more edits are not expected to help. Stop editing, do not run `check` again, hand off. |
| `PASS_LOOSENED` | 4 | Not done. The report lists what is loosened or suspicious (masks, mocked routes, changed tolerances, middleware/proxy/api edits). Tell the user; do not keep fixing. |

Why a check stops:

| Status line | Reason |
|---|---|
| `STOP (no round left)` | The frame's rounds are used up (8 by default) and the last one still fails. |
| `STOP (no progress)` | The report is the same for 3 rounds in a row although the code changed each time: the edits do not reach what is measured. |
| `STOP (going in circles)` | The same report came up for the third time with other reports in between: fixing A breaks B and back. |
| `STOP (same code checked again)` | The same code was checked 3 times with the same result. An edit was not saved, went into another file, or the dev server did not rebuild. |

After a STOP `check` does not measure again; it prints the stop once more. More rounds are the user's decision: when they ask for it, run `check <frame> --more-rounds` once (4 more rounds; one grant per stop).

Other lines of the header:
- `Frame <name> · <url> · viewport W×H · root "<selector>"`: what was measured. Copy the URL and conditions into the hand-off.
- `Since round 2: 1 fixed, 0 new, 2 unchanged`: compared with the last counted round. "new" findings after your edit are usually your edit's side effects.
- `(same value for N rounds)` on a root cause: its page value did not change for N rounds. If you edited for it, the edit did not reach the element: read `Now set by`.
- `round 3/8 (same code as round 3: not counted)`: the code did not change since the last check (only `map.json` or `frames.json`), so no round was used.

## coverage, render, mapping

| Finding | Meaning | Fix |
|---|---|---|
| `coverage data-figma-id missing` | No element carries this required node id | Existing page: `pixel-perfect map <frame> --write` (no source edit). New page: add the attribute to the element that renders it; build the element if it is missing |
| root `not found on the page` | The frame root id is missing or the route is wrong | Put the root id on the outermost element; check `route` in `.pixel-perfect/frames.json` |
| `render visibility` | Element exists but is hidden at this viewport | Check responsive classes (`hidden md:block`) and conditions |
| `mapping` (warn) | Unknown id, or the same id on several elements | Fix the typo; for repeated items keep the id on the first one only. Never add fake items so the list matches the design |
| `mapping` (warn) `map entry <id> → <selector> matched nothing` | An entry of `.pixel-perfect/<frame>/map.json` does not resolve (markup changed, state not open) | Fix the selector in `map.json`, or run `map <frame> --write` |
| `mapping` (warn) `mapping looks wrong: <id> is on '<a>', '<b>' matches the design text` | A text node sits on an element with different text while another element has the design text | Point the `map.json` entry (or the source attribute) at the right element |

The header line `Mapping: N by data-figma-id attribute, M by map.json, K unresolved map entries` (also in `report.json` as `mapping`) shows where the ids come from. Source attributes win over `map.json`.

## geometry: position and size

- **position**: the element is off relative to its parent. Look, in this order, at: the parent's padding and gap (the hint lists the Figma values), a margin on this element or an earlier sibling, the parent's `justify-content` / `align-items`, an absolute child whose parent lacks `position: relative`.
- **size**: the box is wrong beyond what its content explains. Compare the element's sizing with the hint: Fixed → explicit `width`/`height`; Hug → no explicit size, only padding + content; Fill → `flex: G 1 0` + `min-width: 0` or `align-self: stretch`. An outside stroke drawn as `border` adds 2×stroke width.
- Text size findings usually come from typography: fix the typography findings for the same node first.

## layout: padding and gap

Reported as **fail** when a child is actually misplaced, as **info** otherwise (for example when spacing is built with margins but the geometry is right). Set the value from the finding on the container.

- `row-gap` / `column-gap`: a wrapping row or a grid has one gap per axis; set `gap-x-*` and `gap-y-*` separately.
- A negative gap in Figma (overlapping avatars) is not a CSS gap: the hint gives the negative margin to put on every item after the first.
- When Figma's stroke is not part of the layout, the padding in the hint is already reduced by the border width: use it as given.

## typography

| Property | Fix |
|---|---|
| font-family | Use the Figma family; make sure the font is loaded |
| font-loading | The weight is declared but not loaded: add it to the font import |
| font-weight, font-size | Exact value from the finding |
| line-height | Exact px value; never `normal` |
| letter-spacing | px value from the finding (= Figma % ÷ 100 em) |
| wrapping | Auto-width text wraps: `white-space: nowrap`, or the container is too narrow. With `truncate` / `N lines` in the expected value: the design cuts the text, add `truncate` or `line-clamp-N` |
| vertical-align | The text sits at another height inside a fixed-height box than in Figma (centered or bottom-aligned there): use the padding or flex alignment from the hint |
| list (warn) | Figma marks the text as a bullet or numbered list; render it as `<ul>`/`<ol>` or draw the markers yourself |
| text-transform, text-decoration, text-align | Value from the finding |
| color | Hex/rgba from the finding; prefer the matching token |

Details: [typography.md](typography.md).

## paint, stroke, radius, shadow

- **background-color**: the value is the composite of all Figma fills. "expected none" (warn): Figma has no fill; remove the background unless intentional.
- **background-image gradient**: use the gradient from `spec.md` (`bg-[linear-gradient(…)]`). `gradient-angle`: the direction differs by more than 5°.
- **image / object-fit**: use the exported image; Figma Fill = `cover`, Fit = `contain`.
- **stroke**: per-side border width and color; the hint says whether Figma's stroke is inside (border) or outside (outline / ring shadow). `border-style`: a dashed stroke drawn solid, or the other way round.
- **border-radius**: exact px; pills use 9999px.
- **box-shadow / text-shadow**: the finding gives the full value to copy; "expected none" means remove an extra shadow.
- **backdrop-filter / filter**: blur value is half of Figma's blur radius.
- **opacity**: set it on this element, not on a parent.

## content

`content text` (warn): the text differs from Figma. Real data is fine. Placeholder copy in the design means copy the Figma text.

## drift, design, accepted, translations

- **drift** (warning): Figma has a value with no exact token, the page uses the nearest token (Figma 604px, `w-container-m` 606px). Keep the token; list it under "Design drift" in the hand-off. It is not a root cause and does not fail the check while `tokens.driftAsWarn` is true.
- **Missing tokens**: values with no token at all. With `tokens.arbitrary: "allow"` write the exact arbitrary value; with `"forbid"` still write the exact value and list it for UI/UX.
- **design** (warning): the same Figma text style has different values in this frame (one Label `#292F35`, another `#000000`). The page follows the majority; ask the designer instead of copying the odd value.
- **accepted** (info): the user accepted this deviation in `frames.json` (`accept`). The result is `PASS_LOOSENED`, and the hand-off names it.
- **content** with a translation key: the page text comes from that message key. A different Figma text is a copy question for the owner of the translations; the size difference of that text node follows from it.
- Size lines may show `html: scrollbar-gutter stable, scrollbar-width thin; without the override the page is 1269px wide`: the project reserves space for a classic scrollbar. The CLI hides it while measuring, so the check uses the full viewport; a real browser with classic scrollbars shows the page that much narrower.
- Follow-ups of drift, design, content and accepted findings are lowered with them (warn or info), so they never count as root causes. An accepted deviation does not loosen the pixel gate: if it changes the frame's height, the check still reports SIZE MISMATCH; tell the user.
- Status line "round N/8 (same code as round N: not counted)": the code did not change since the last check (only `map.json`/`frames.json`), so no round was used.
- Containers marked "inferred from children" in fix and audit mode: map the container with `map <frame> --set <id>=<selector>`, never with `data-figma-id`.

## Pixel gate and page overlays

- Fails when mismatched pixels exceed the limit (default 0.5% of the unmasked area), SSIM is below the minimum, or the screenshot size differs from the frame. Text is masked (the Figma box and the rendered text), so text is judged by numbers only.
- A failing gate is the root cause `[pixel] … Pixel gate`. With numeric findings it comes last and they usually explain it: fix them first. Without numeric findings its fix line lists the regions and what is known about each:
  - `page element div.cookie-bar floats over the frame and is not in the design`: something fixed or sticky is in the screenshot. Close it before measuring with `actions` (a click on its close button). Never hide it in the app code; a mask is the user's decision. The same elements appear as `[render] overlay …` warnings.
  - `design node Icon (3:57) is not linked to an element`: link it (`map <frame> --set`) or build it.
  - `image or icon 3:26`: use the exported asset at the node's exact size.
  - `no design node here, the page draws something the design does not have`: remove it from this state, or ask.
  - Only anti-aliasing on edges in the crops and nothing else: do not edit code for it; hand it off.
- "SIZE MISMATCH" means the page root renders wider, narrower, taller or shorter than the frame. The "Size:" lines list the viewport (and a scrollbar, if one takes width), the root and its parents with padding, margin, border, max-width, zoom, transform, overflow and inline styles: the first one that takes the missing width is the cause (for example `body: padding-x 0px 10px`). If that line is a parent outside the frame (body, a layout, a shared wrapper), it is not yours to change: tell the user; they can fix the layout or set `root` and `viewport` for the frame.
- Dev-server overlays (the Next.js indicator, Vite and webpack error overlays, query devtools) are hidden while measuring.
- "[coverage] N required nodes have no element on the page" is one root cause however many nodes it lists; the status line says how many. Its fix depends on the mode: implement adds `data-figma-id` to the code being built, fix and audit link nodes through `map.json` and never add ids. The full list with Figma path and box is under "Unmapped nodes" in report.md.
- "[coverage] … the frame root is not on the page": nothing was measured. The fix line says what the page shows instead (title, first text, first console error): an error page, a sign-in form and a wrong route each need their own fix before any id.

## When a finding does not move

1. Read the end of its fix line: `Now set by` names the rule that sets the value now. If your edit is not that rule, it did not win the cascade (a more specific class, an `!important`, a later rule).
2. No `Now set by`: open `.pixel-perfect/<frame>/actual.json`, find the node id and read the element: its `tag`, `margin`, `padding`, `wrappers` (unmapped elements around it), `font`, and `provenance` for the declared values.
3. Check the element really is the one with the `data-figma-id` or the `map.json` selector, not a wrapper around it (`mapping` warnings say so).
4. The value comes from shared layout, a design-system component, real data or the design itself: that is not a code defect of your task. Report it; do not spend rounds on it. The check stops by itself after 3 unchanged rounds.
