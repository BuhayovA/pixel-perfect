# Tolerances and why they have these values

These are the defaults in `pp.config.json`. They were calibrated on golden implementations of four frames (one synthetic, three real) with 0 false failures and 32 of 32 seeded defects caught. Do not change them to make a check pass; the report lists any loosened value.

| Limit | Default | Why |
|---|---|---|
| position | ±1px | Browsers round fractional Figma coordinates (410.67px columns). |
| size | ±1px | Same rounding. |
| text width | max(2px, 2%) | Figma's font build and the web font differ slightly in glyph widths. |
| padding, gap | ±0.5px | Correct values are exact numbers. |
| radius | ±0.5px | Exact values. |
| border width | ±0.25px | Exact values. |
| font size, weight | exact | Any difference is visible. |
| line-height | ±0.5px | Exact px values; rounding only. |
| letter-spacing | ±0.1px | % → px conversion rounding. |
| color | ΔE2000 ≤ 1.5 | Below the difference most people notice; RGB distance misjudges perceived difference. |
| alpha | ±0.02 | 8-bit rounding of transparent colors. |
| shadow offsets/blur/spread | ±0.5px | Exact values. |
| opacity | ±0.02 | Rounding. |
| pixel color threshold | 0.05 (pixelmatch 8, OKLab) | Flags color changes from about ΔE 5 in unmapped areas (icons, images); mapped elements are checked numerically at ΔE 1.5. |
| pixel mismatch | ≤ 0.5% of the unmasked area | Leaves room for SVG anti-aliasing and sub-pixel borders; real defects measured 0.1–30%. |
| SSIM | ≥ 0.98 | Structural similarity on unmasked blocks. |
| text masked in pixel gate | yes | Text anti-aliasing differs between Figma and Chrome; text is checked numerically. |
| screenshot size | ±1px | Figma rounds fractional frame heights up when rendering. |
| text in a fixed-height box, first line | ±2px | Vertical alignment; font metrics move the line by a pixel. |
| gradient direction | ±5° | The angle comes from Figma's handles; corner keywords depend on the box. |

## Tokens and tolerances

A project token counts as having "exactly" the Figma value only when the page would still pass with it: the limit is 0.5px, or the tolerance of that property when it is smaller (font size: exact; border width: 0.25px; letter-spacing: 0.05px). So a `tw:` line never names a class that the check then rejects. Values further away but within `tokens.nearPx` are `near:` (design drift).

Tokens in `rem` are converted with the root font size: `"tokens": { "remPx": 10 }` in `pp.config.json`, else the `font-size` that the token stylesheets set on `html` / `:root`, else 16.
