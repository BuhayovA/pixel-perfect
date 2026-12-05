import type { ACME_TYPOGRAPHY_VARIANTS } from "./AcmeTypography.constants";
export type AcmeTypographyVariant = (typeof ACME_TYPOGRAPHY_VARIANTS)[number];
export interface AcmeTypographyProps {
    variant?: AcmeTypographyVariant;
    as?: "p" | "span" | "div";
    className?: string;
    children?: unknown;
}
