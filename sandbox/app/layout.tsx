import type { Metadata } from "next";
import type { FC, ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = { title: "pp sandbox" };

const FONTS_URL =
	"https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Space+Grotesk:wght@400;500;700&family=Golos+Text:wght@400;500;600;700;800&family=IBM+Plex+Mono:wght@400;500;600;700&display=block";

type RootLayoutProps = { children: ReactNode };

const RootLayout: FC<RootLayoutProps> = ({ children }) => (
	<html lang="en">
		<head>
			<link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
			<link rel="stylesheet" href={FONTS_URL} />
		</head>
		<body>{children}</body>
	</html>
);

export default RootLayout;
