---
inclusion: always
---

# Figma design checks

When a request contains a figma.com frame link and asks to build, check or match a page or component against it (pixel-perfect, «проверь по макету», «сверстай по фигме»), load the `pixel-perfect` skill and follow it. Without a figma.com link (a bug report, a ticket, a screenshot) don't load it: it cannot measure anything without a frame. Don't compare screenshots by eye with the Playwright or Figma powers instead: screenshots reach you downscaled and hide 1–2px errors. The Figma power is still fine for assets and code hints while building.
