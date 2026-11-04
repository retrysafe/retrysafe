/**
 * The README badge (its texts are in the README): three states, hand-built SVG, no dependencies.
 * It has a title and an aria-label holding the exact badge text so screen readers get the
 * whole message, and its colours keep white text above a 4.5:1 contrast ratio.
 */

/** SAFE, DUPLICATES or UNTESTABLE. */
export type BadgeVerdict = "SAFE" | "DUPLICATES" | "UNTESTABLE";

/** The exact badge texts (they are quoted in the README). */
export const BADGE_TEXT: Readonly<Record<BadgeVerdict, string>> = {
  SAFE: "RetrySafe: safe on lost response",
  DUPLICATES: "RetrySafe: duplicates on lost response",
  UNTESTABLE: "RetrySafe: untested",
};

const LABEL = "RetrySafe";

const COLOURS: Readonly<Record<BadgeVerdict, string>> = {
  SAFE: "#1b6e2e",
  DUPLICATES: "#b3261e",
  UNTESTABLE: "#5f6368",
};

const LABEL_COLOUR = "#2b2b2b";
const CHAR_WIDTH = 6.6;
const PADDING = 10;
const HEIGHT = 20;

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function textWidth(text: string): number {
  return Math.round(text.length * CHAR_WIDTH + PADDING * 2);
}

/** The badge for a verdict, as a complete SVG document. */
export function renderBadge(verdict: BadgeVerdict): string {
  const full = BADGE_TEXT[verdict];
  const message = full.slice(`${LABEL}: `.length);
  const leftWidth = textWidth(LABEL);
  const rightWidth = textWidth(message);
  const width = leftWidth + rightWidth;
  const label = escapeXml(full);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${HEIGHT}" viewBox="0 0 ${width} ${HEIGHT}" role="img" aria-label="${label}">`,
    `<title>${label}</title>`,
    `<clipPath id="r"><rect width="${width}" height="${HEIGHT}" rx="3"/></clipPath>`,
    `<g clip-path="url(#r)">`,
    `<rect width="${leftWidth}" height="${HEIGHT}" fill="${LABEL_COLOUR}"/>`,
    `<rect x="${leftWidth}" width="${rightWidth}" height="${HEIGHT}" fill="${COLOURS[verdict]}"/>`,
    `</g>`,
    `<g fill="#fff" text-anchor="middle" font-family="Verdana,DejaVu Sans,Geneva,sans-serif" font-size="11">`,
    `<text x="${leftWidth / 2}" y="14">${escapeXml(LABEL)}</text>`,
    `<text x="${leftWidth + rightWidth / 2}" y="14">${escapeXml(message)}</text>`,
    `</g>`,
    `</svg>`,
    ``,
  ].join("\n");
}
