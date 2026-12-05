/** Fixture shaped like a shadcn/ui project on Tailwind 3. */
module.exports = {
	content: ["./app/**/*.{ts,tsx}"],
	theme: {
		extend: {
			colors: {
				border: "hsl(var(--border))",
				background: "hsl(var(--background))",
				foreground: "hsl(var(--foreground))",
				primary: {
					DEFAULT: "hsl(var(--primary))",
					foreground: "hsl(var(--primary-foreground))",
				},
				// Same value as Tailwind's blue-500: the project color must win the tie.
				brand: "rgb(var(--brand) / <alpha-value>)",
				accent: { DEFAULT: "#F59E0B", 600: "#D97706" },
				// Its variable is not declared in tokens.css, so the color is skipped.
				ghost: "hsl(var(--ghost))",
			},
			borderRadius: {
				lg: "var(--radius)",
				md: "calc(var(--radius) - 2px)",
			},
			spacing: {
				18: "4.5rem",
				gutter: "20px",
			},
			fontSize: {
				body: ["15px", { lineHeight: "22px" }],
				// Carries letterSpacing, so text-display would change more than the size.
				display: ["40px", { lineHeight: "48px", letterSpacing: "-0.02em" }],
			},
			fontFamily: {
				sans: ["Inter", "ui-sans-serif", "system-ui"],
				mono: ["JetBrains Mono", "ui-monospace"],
			},
		},
	},
	plugins: [],
};
