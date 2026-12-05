# Third-party software

The CLI in `cli/` installs these packages into `cli/node_modules` (exact versions in `cli/package-lock.json`):

| Package | Version | License | Source |
|---|---|---|---|
| playwright | 1.64.1 | Apache-2.0 | https://github.com/microsoft/playwright |
| pixelmatch | 8.0.0 | ISC | https://github.com/mapbox/pixelmatch |
| pngjs | 7.0.0 | MIT | https://github.com/pngjs/pngjs |

When a project uses Tailwind CSS 3, the CLI loads the project's own `tailwindcss`, `postcss` and `jiti` to read design tokens; it ships no copy of them.

The kit itself is MIT-licensed.
