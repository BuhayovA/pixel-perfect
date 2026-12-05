# Typography: Figma text in the browser

Read this when the report has a `typography` finding or a text box has the wrong size.

## Contents
- Line height
- Letter spacing and the trailing-spacing trap
- Fonts: family, weight, loading
- Wrapping and line count
- Truncation, vertical alignment, paragraphs and lists
- Text case and decoration
- What the checker tolerates

## Line height

- Always set `line-height` in px, the value from `spec.md`. Figma "Auto" is a computed number too; `spec.md` gives it.
- `line-height: normal` is never correct: it depends on the font file's metrics and differs from Figma. The checker reports it as a failure.
- Figma and CSS both split the extra leading half above and half below the glyphs, so an exact line-height gives the same text box height in both.
- Percent line-height in Figma (e.g. 120%) is relative to the font size: 64px × 1.2 = 76.8px. `spec.md` already converts it.

## Letter spacing and the trailing-spacing trap

- Figma letter spacing in % → CSS `em`: −2% becomes `-0.02em`; in px it is size × percent (64px × −2% = −1.28px). `spec.md` gives px.
- **CSS adds letter-spacing after the last character; Figma does not.** An auto-width label with 2.66px spacing is 2.66px wider in the browser, so a hugging button or badge around it is wider too and everything after it shifts.
- Fix: cancel the trailing space with a negative right margin equal to the spacing on the text element: `margin-right: -2.66px` (`mr-[-2.66px]`). For negative spacing the margin is positive. The `tw:` line already includes it for auto-width text.
- The checker measures the text without the trailing space, so only the parent's size reveals a missing margin.

## Fonts: family, weight, loading

- Use the exact family from `spec.md`. Loader-renamed families (`__Golos_Text_5b1c2e` from `next/font`) are recognised as the same family.
- With `next/font` the family lives behind a CSS variable (`--font-sans: var(--font-geist-sans)`). The `tw:` line then names the utility (`font-sans`) by the variable's name; `font-['Geist']` would not load the font.
- Load every weight the design uses. If 600 is missing, the browser fakes it from 400 or 700 and the checker reports `font-loading` (fallback rendered).
- Variable fonts: check that the weight axis range covers every weight used.
- Figma's copy of a font can be a different version than Google Fonts or the project's file. Glyph widths may differ by about 1–2%; the checker tolerates that (see below). Larger differences mean a different font or weight.

## Wrapping and line count

- Auto-width text in Figma (`textAutoResize: WIDTH_AND_HEIGHT`) only breaks at explicit line breaks: `white-space: nowrap`, and render each `\n` as `<br />`.
- Fixed-width text wraps. If the browser wraps into a different number of lines than Figma, the box height is wrong: check font family, size, letter spacing and the container width (often a parent missing `min-width: 0` or a wrong padding).
- The report says "renders on N line(s), Figma has M" when this happens.

## Truncation, vertical alignment, paragraphs and lists

- **Truncate text** in Figma cuts the text with an ellipsis: after `maxLines`, or after the lines that fit a fixed-height box. One line → `truncate` (`overflow: hidden; text-overflow: ellipsis; white-space: nowrap`); more → `line-clamp-N`. Without it the text runs on and the report says "wrapping: … not cut".
- A text box with **fixed height** can be taller than its text. Figma then places the text by its vertical alignment. For center and bottom the `css:` line gives the `padding-top` that puts the first line where Figma has it (with `box-sizing: border-box`). The checker measures where the first line starts (±2px), because the element box is the same either way and the pixel gate masks text.
- **Paragraph spacing** is space between paragraphs, not a line: render each paragraph as its own block element with that `margin-top`, not as `<br>`.
- **Lists**: Figma draws bullets and numbers itself; they are not in the text. Render `<ul>` / `<ol>` with one `<li>` per line and visible markers. A list without `<li>` is a warning.
- A line break inside a paragraph (Shift+Enter in Figma) and a paragraph break are both a `<br>` (or separate blocks) in the DOM.

## Text case and decoration

- Figma text case Upper/Lower/Title → `text-transform: uppercase/lowercase/capitalize`. If the source text is already upper case, either way passes.
- Small caps → `font-variant-caps: small-caps` (`all-small-caps` for "forced").
- Underline/strikethrough → `text-decoration-line`. Figma draws underlines slightly differently; the pixel gate masks text, so only the property is checked.

## What the checker tolerates

- Text width: max(2px, 2% of the width), because of font version and rasterisation differences.
- Line height: ±0.5px. Letter spacing: ±0.1px. Font size and weight: exact.
- A token is called exact only inside these limits: 13.5px is not `text-sm` (14px); it is `near:` and stays a design-drift question.
- `text-sm` with another line-height than the token's is still the size token: the `tw:` line keeps `text-sm leading-[22px]`, and the leading class wins.
- Text color: ΔE2000 ≤ 1.5 (below what people notice).
- In the pixel gate, text areas are masked by default because anti-aliasing differs between Figma and Chrome; text is verified numerically instead.
