# Figma → CSS mapping

`spec.md` already applies these rules in its `css:` and `tw:` lines. Read this when you adapt the scaffold, write CSS by hand, or a finding says a box is the wrong size.

## Contents
- Auto-layout (flex)
- Sizing: hug, fill, fixed, min/max
- Grid auto-layout
- Absolute children and frames without auto-layout
- Strokes
- Fills and gradients
- Corner radius
- Effects
- Images and icons
- Masks
- Rotation
- Opacity and clipping

## Auto-layout (flex)

| Figma | CSS | Tailwind |
|---|---|---|
| Horizontal auto-layout | `display:flex; flex-direction:row` | `flex flex-row` |
| Vertical auto-layout | `display:flex; flex-direction:column` | `flex flex-col` |
| Spacing between items N | `gap:Npx` | `gap-[Npx]` |
| Spacing "Auto" (space between) | `justify-content:space-between` (no gap) | `justify-between` |
| Negative spacing −N (overlapping items, an avatar stack) | `margin-left:-Npx` on every child after the first (`margin-top` in a column); CSS `gap` cannot be negative | `[&>*+*]:ml-[-Npx]` |
| "First on top" stacking | `isolation:isolate` on the container, `position:relative; z-index:-i` on child i | `isolate`, `relative z-[-i]` |
| Padding T R B L | `padding:T R B L` | `pt-[T] pr-[R] pb-[B] pl-[L]` |
| Align (main axis) start/center/end | `justify-content:flex-start/center/flex-end` | `justify-start/center/end` |
| Align (cross axis) start/center/end/baseline | `align-items:…` | `items-start/center/end/baseline` |
| Wrap | `flex-wrap:wrap; column-gap: <spacing>; row-gap: <spacing between lines>` (one `gap` when both are equal) | `flex-wrap gap-x-[N] gap-y-[M]` |
| Wrap with "Auto" spacing between lines | `align-content:space-between` | `content-between` |

Spacing belongs to the container (`gap`, `padding`), not to child margins. Margins make the geometry depend on siblings and produce position findings that are hard to trace.

## Sizing: hug, fill, fixed, min/max

| Figma sizing | In a flex parent, along the parent's direction | Across the parent's direction |
|---|---|---|
| **Hug** | `width: fit-content` (default for flex items) | default |
| **Fill** | `flex: G 1 0; min-width: 0` where G is `layoutGrow` (usually 1) | `align-self: stretch` |
| **Fixed** | `width: Npx; flex-shrink: 0` | `height: Npx` |

- Figma stores proportional fill as `layoutGrow` (for example 946.6 and 717.4 for two filling siblings). Two `flex-1` siblings would split the space 50/50 and be wrong. The `tw:` line gives `flex-[946.6_1_0]`.
- `min-width:0` on fill children stops long text from pushing the box wider than Figma.
- Figma min/max width/height map one to one to `min-width`, `max-width`, `min-height`, `max-height`. A section with `min-height: 840px` keeps that height even when its content is shorter.
- Text with **auto width** never wraps in Figma: use `white-space: nowrap`. Text with **fixed width / auto height** wraps inside its width.

## Grid auto-layout

Figma's grid auto-layout (`layoutMode: GRID`) maps to CSS grid:

```css
display: grid;
grid-template-columns: 278px 278px 278px 0px;  /* gridColumnsSizing, verbatim */
grid-template-rows: 239.62px;
column-gap: 32px; row-gap: 32px;
```

Children get `grid-column: <col+1> / span <n>; grid-row: <row+1> / span <n>`, and `justify-self` / `align-self` from their grid alignment. A child that fills its cell stretches (the default).

## Absolute children and frames without auto-layout

- A child with "Absolute position" inside an auto-layout frame: parent `position: relative`, child `position: absolute; left: X; top: Y`. The `css:` line gives X and Y measured from inside the parent's border, because that is where CSS counts from.
- A child pinned to the right or bottom edge (Figma constraints) gets `right:` / `bottom:` instead, so it keeps that distance when the parent grows.
- Children of a frame or group without auto-layout are placed by coordinates the same way. Give that parent its exact width and height.
- Prefer real flex/grid when the design is clearly a row or column but was drawn without auto-layout; check that the numbers still pass.

## Strokes

| Figma stroke align | CSS | Size effect |
|---|---|---|
| **Inside** | `border: Wpx solid C; box-sizing: border-box` | none (border is inside the box) |
| **Outside** | `outline: Wpx solid C` or `box-shadow: 0 0 0 Wpx C` | none in Figma, so it must be none in CSS |
| **Center** | `box-shadow: inset 0 0 0 W/2 C, 0 0 0 W/2 C` | none |

- Never use `border` for an outside stroke: it adds 2×W to the element size and shifts every sibling.
- Per-side inside strokes (only the bottom, for example) map to `border-bottom`. A per-side **outside** or **center** stroke has no outline equivalent: it is one hard shadow per side, `box-shadow: 0 Wpx 0 0 C` for a bottom edge.
- A center stroke and the layer's shadows go into **one** `box-shadow` declaration (stroke rings first); a second declaration would replace the first.
- Dashed strokes: `border-style: dashed` (`border-dashed`). The checker compares the style.
- A stroke on **text** outlines the glyphs: `-webkit-text-stroke`, with `paint-order: stroke fill` and twice the width for an outside stroke.
- **Stroke and padding.** By default Figma keeps a stroke out of the layout ("Strokes: Excluded"): children start `padding` away from the outer edge and the stroke is drawn over that space. A CSS border takes space, so the `css:` line gives `padding = Figma padding − border width` (a 2px border and Figma padding 16 → `padding: 14px`). With "Strokes: Included" Figma works like CSS and the padding stays as it is. The checker expects the same: content must start where Figma has it. A spec made by an older kit does not know the setting and accepts both readings.

## Fills and gradients

- Several solid fills on one layer are one color on screen: the `css:` line gives the composite (white under 5% black → `#F2F2F2`), which is what the checker compares.
- Linear gradient: `linear-gradient(<angle>deg, <stops>)`. The angle and the stop positions come from the Figma handles and are already converted to what CSS needs; the checker compares the direction (±5°, the reversed form with reversed stops also passes).
- Radial gradient: `radial-gradient(ellipse RXpx RYpx at Xpx Ypx, …)`. Angular gradient: `conic-gradient(from <angle>deg at Xpx Ypx, …)`; check the start angle against the reference. A diamond gradient has no CSS equivalent; the line gives a radial approximation and says so.
- Gradient text: `background-image` with `background-clip: text` and `color: transparent`.
- A spec made by an older kit has no angle: its line says "check angle in Figma" and has no class. Run `spec --force` once to get it.

## Corner radius

- Uniform radius → `border-radius: Npx`. Per-corner radii → four values in the order top-left, top-right, bottom-right, bottom-left.
- A radius ≥ half of the smaller side is a pill: use `border-radius: 9999px` (`rounded-full`).

## Effects

| Figma | CSS |
|---|---|
| Drop shadow X Y Blur Spread Color | `box-shadow: Xpx Ypx Blurpx Spreadpx color` (same numbers) |
| Inner shadow | `box-shadow: inset …` |
| Several shadows | comma-separated list in one `box-shadow` |
| Layer blur B | `filter: blur(B/2 px)` |
| Background blur B | `backdrop-filter: blur(B/2 px)` |
| Drop shadow on text | `text-shadow` |
| Drop shadow on a group or a frame without fill and stroke | `filter: drop-shadow(Xpx Ypx Blurpx color)`: the shadow follows what is inside; `box-shadow` would draw a rectangle |
| Shadow or blur on an icon / illustration (asset) | nothing: it is inside the exported file |

Tailwind v4 shadow utilities compose several variables; the checker ignores the transparent ones. Use the exact `shadow-[…]` value from `tw:`.

## Images and icons

- Icons and vector illustrations are **assets**: use the exported SVG from `pixel-perfect spec --assets` as `<img>` (or inline `<svg>`) sized exactly to the node box. Do not redraw them with CSS or another icon set, and put no background, border or shadow on the element: fill, stroke and effects are in the file.
- A small icon (up to 96px) drawn with circles or rectangles next to vector paths is one asset. Shapes alone (a status dot, a square) stay CSS boxes.
- When `assets.json` has `fileWidth` / `fileHeight` for an SVG, a stroke or effect reaches outside the node box: give the `<img>` that size and center it on the box. Forced into the box it would shrink.
- A straight horizontal or vertical **line** is not an asset: it is a box as thick as the stroke with the stroke's color (a dashed line: a dashed `border-top` / `border-left`). Arrows and diagonal lines stay assets.
- An image fill with scale mode **Fill** → `<img>` with `object-fit: cover`. **Fit** → `object-fit: contain`. **Crop** → `object-fit: cover` and check the crop visually. **Tile** → a repeating `background-image`.
- A frame with a background, border or shadow that contains an icon is a box with an icon inside: style the box with CSS, put the SVG inside it.

## Masks

A Figma mask cuts every layer above it in the same group. In the spec the mask is a wrapper (not required, no fill of its own) with `overflow: hidden` and the mask's corner radius, and the masked layers are its children, placed by `left` / `top`. Build exactly that: a clipping `<div>` with the masked image inside. The mask's own fill is never painted. A vector mask (any shape) needs `clip-path` or `mask-image`; `overflow` only clips to its box.

## Rotation

A rotated layer's box in the spec is the box around the rotated shape, which is what the browser also reports. The `css:` line gives the layer's own width and height and `transform: rotate(…)`; Figma counts counter-clockwise and CSS clockwise, so check the direction against the reference once. Near 45° the own size cannot be derived without `spec --assets`; the line says so.

## Opacity and clipping

- Layer opacity → `opacity` on that exact element (not on a parent, which would also fade siblings).
- Fill opacity (the alpha in a color) → `rgba()` in the color; it does not fade children.
- "Clip content" → `overflow: hidden`.
