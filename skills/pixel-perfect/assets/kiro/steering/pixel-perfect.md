---
inclusion: fileMatch
fileMatchPattern: ["**/*.tsx", "**/*.jsx", "**/*.vue", "**/*.css", "**/*.scss"]
---

# Pixel-perfect rules for UI code

These rules apply whenever UI built from a Figma frame is edited. The full workflow is the `pixel-perfect` skill.

- A screen built from a Figma frame is done only when `pixel-perfect check <frame>` exits 0 and `pixel-perfect finish <frame>` then succeeds. Screenshots reach you downscaled and hide 1–2px errors.
- `check` exit 3 (STOP) ends the loop: the rounds are used up or the report stopped changing. Stop editing, hand off the remaining root causes and wait for the user; more rounds (`--more-rounds`) are their decision.
- `data-figma-id` is temporary: add one to each new element that implements a required node in `.pixel-perfect/<frame>/spec.md`, and keep it until the final check; `finish` saves the mapping and removes the frame's ids.
- Never edit `.pixel-perfect/` (except `frames.json` keys; `map.json` only through `map --write`, `--set`, `--unset`), tolerances, masks or other limits to make a check pass.
- Never change auth, middleware or routes, or add preview pages or mock endpoints, to make a page checkable. A page behind a login: the user chooses `login`, `login --cookie` or no check (`finish <frame> --unverified`, reported as UNVERIFIED).
- Tokens: use the exact token from `tokens-map.json`/`spec.md`; a "near" token (≤ 2px) is used and reported as design drift; with no token use the exact value (arbitrary class when `tokens.arbitrary` is "allow"). Cite the file that defines every class or variant you propose.
- Never run two pixel-perfect commands for the same frame in parallel, and always name the frame.
