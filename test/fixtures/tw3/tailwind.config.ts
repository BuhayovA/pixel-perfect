import type { Config } from "tailwindcss";
import plugin from "tailwindcss/plugin";

// The preset is CommonJS inside a "type": "module" package, as in the real project.
const preset = require("@acme/uikit/tailwind.preset");

const config: Config = {
	content: ["./app/**/*.{ts,tsx}"],
	presets: [preset],
	theme: {
		extend: {
			spacing: {
				"container-s": "24.875rem",
				"container-m": "37.875rem",
				"container-l": "47.25rem",
			},
			maxWidth: {
				"container-s": "24.875rem",
			},
			fontSize: {
				"2xs": ["0.625rem", { lineHeight: "0.875rem", letterSpacing: "0.1px" }],
			},
			borderWidth: {
				m: "1.5px",
			},
		},
	},
	plugins: [
		plugin(({ addBase, addUtilities, addComponents }) => {
			addBase({ ":root": { "--header-h-auth": "72px" } });
			addUtilities({
				".max-w-content": { maxWidth: "47.25rem" },
				".text-spacing": { lineHeight: "22px", letterSpacing: "0.14px" },
				".h-header-auth": { height: "var(--header-h-auth)" },
			});
			addComponents({
				".card-shell": { padding: "1.5rem", borderRadius: "0.75rem" },
			});
		}),
	],
};

export default config;
