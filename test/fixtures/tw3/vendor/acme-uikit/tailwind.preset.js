// CommonJS inside a "type": "module" package, like @acme/uikit: plain Node import() fails, Tailwind loads it through jiti.
const plugin = require("tailwindcss/plugin");

const space = {
	xxxs: "0.25rem",
	xxs: "0.5rem",
	xs: "0.75rem",
	s: "1rem",
	m: "1.5rem",
	l: "2rem",
	xl: "3rem",
	xxl: "5rem",
	xxxl: "7.5rem",
};

module.exports = {
	theme: {
		extend: {
			spacing: space,
			padding: space,
			borderRadius: {
				xxs: "0.125rem",
				xs: "0.25rem",
				s: "0.5rem",
				m: "0.75rem",
				l: "1rem",
				xl: "1.5rem",
				"2xl": "2rem",
			},
			maxWidth: {
				"modal-sm": "606px",
				"modal-lg": "814px",
			},
			colors: {
				"text-primary": "var(--text-primary)",
				"text-secondary": "var(--text-secondary)",
				"surface-primary": "var(--surface-primary)",
				"border-default": "var(--border-default)",
				gray: {
					500: "var(--color-gray-500)",
					900: "var(--color-gray-900)",
				},
			},
		},
	},
	plugins: [
		plugin(({ addVariant }) => {
			addVariant("hocus", ["&:hover", "&:focus-visible"]);
		}),
	],
};
