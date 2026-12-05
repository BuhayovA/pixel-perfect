# Project rules (template)

Copy this file to `project.md` next to it (or put it into a profile folder and install with `init --profile <folder>`), then replace the examples with your team's rules. The skill reads `project.md` together with `SKILL.md`; an update of the skill keeps it. Keep it short: only what an agent would get wrong without being told.

## Where things are

- The app is in `<folder>/`; `pp.config.json` is there and commands run from there.
- The dev server address is `baseUrl` in `pp.config.json`; a developer's own address goes into `PP_BASE_URL` in `.env.local`.

## Styling

- Which classes or tokens to use first (a Tailwind preset, CSS variables, a theme object) and where they are defined.
- Whether arbitrary values are allowed (`tokens.arbitrary` in `pp.config.json`) and who adds a missing token.
- Files or folders that must not be restyled as a side effect.

## Components

- The typography component and how a Figma text style maps to it (`typography` in `pp.config.json`).
- Shared or design-system components that are not edited for a design fix, and what to do instead (props, a class on your own element, hand-off to their owners).

## Texts

- Where texts come from (translation keys) and that they are reported, not edited.

## Pages behind a sign-in

- Which account states exist and the names of their saved sessions (`login --state <name>` is run by a person).

## Hand-off

- The language of the hand-off and who decides what (layout owner, design-system owners, designer).
