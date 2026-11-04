/**
 * The README badge: the RetrySafe mark (R and S) and one symbol that says the state. The visible
 * badge carries no words; the exact words live in aria-label and the <title>, and the README quotes
 * them. The R and S are drawn as paths, not font text, because GitHub loads no fonts.
 */
import { escapeHtml } from "./escape.ts";
import type { Verdict } from "./schema.ts";

export type BadgeState = "safe" | "duplicates" | "untested" | "unverified";

/** Exact badge texts (they are quoted in the README). */
export const BADGE_TEXT: Record<BadgeState, string> = {
  safe: "RetrySafe: safe on lost response",
  duplicates: "RetrySafe: duplicates on lost response",
  untested: "RetrySafe: untested",
  // No upload signed by the server's own GitHub Actions run has been received yet.
  unverified: "RetrySafe: not verified",
};

const INK = "#111014";
const VIOLET = "#4B2BB3";

/** The symbol cell of each state: its fill and the colour of the symbol drawn on it. */
export const BADGE_CELL: Record<BadgeState, { fill: string; symbol: string }> = {
  safe: { fill: "#CFEDE3", symbol: "#0F2F28" },
  duplicates: { fill: "#A8203F", symbol: "#FFFFFF" },
  untested: { fill: "#E6EAF5", symbol: "#24439A" },
  unverified: { fill: "#E4E5E7", symbol: INK },
};

/** The symbols, drawn in a 16 by 16 box: a tick, a cross, a question mark and three dots. */
const SYMBOL: Record<BadgeState, (colour: string) => string> = {
  safe: (c) =>
    `<path d="M3 8.5l3.2 3.2L13 4.5" fill="none" stroke="${c}" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>`,
  duplicates: (c) =>
    `<path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="${c}" stroke-width="2.8" stroke-linecap="round"/>`,
  untested: (c) =>
    `<path d="M5.5 6a2.5 2.5 0 1 1 3.4 2.3c-.6.3-.9.8-.9 1.4v.3" fill="none" stroke="${c}" stroke-width="2.4" stroke-linecap="round"/><circle cx="8" cy="12.6" r="1.3" fill="${c}"/>`,
  unverified: (c) =>
    `<circle cx="3.2" cy="8" r="1.6" fill="${c}"/><circle cx="8" cy="8" r="1.6" fill="${c}"/><circle cx="12.8" cy="8" r="1.6" fill="${c}"/>`,
};

/** The letters, as outlines of Hanken Grotesk ExtraBold (1000 units to the em, y pointing down). */
export const GLYPH_R =
  "M206 0L63 0L63-697L301-697Q387-697 439.5-672Q492-647 516.5-601Q541-555 541-493Q541-394 485-341Q458-316 420-301L604 0L438 0L274-282L206-282L206 0M206-569L206-410L286-410Q315-410 340.5-416Q366-422 381.5-439.5Q397-457 397-491Q397-526 381.5-542.5Q366-559 340.5-564Q315-569 286-569";
export const GLYPH_S =
  "M299 14Q185 14 112.5-45Q40-104 24-202L164-237Q175-175 212-144Q249-113 304-113Q332-113 355-122.5Q378-132 391-150Q404-168 404-193Q404-216 390.5-233.5Q377-251 348-266Q319-281 274-298Q206-325 161-355.5Q116-386 94.5-426Q73-466 73-519Q73-576 101-620Q129-664 179.5-689Q230-714 297-714Q369-714 424-681Q479-648 513-582L399-513Q379-549 352-568Q325-587 292-587Q271-587 254-579Q237-571 226.5-556Q216-541 216-522Q216-502 228-485.5Q240-469 269.5-453Q299-437 348-418Q414-394 457.5-364.5Q501-335 523.5-296Q546-257 546-202Q546-139 515-90Q484-41 428.5-13.5Q373 14 299 14";

export function verdictToBadgeState(verdict: Verdict | null | undefined): BadgeState {
  if (verdict === "SAFE") return "safe";
  if (verdict === "DUPLICATES") return "duplicates";
  return "untested";
}

/** Width and height in pixels. The badge is 20 high, like the other README badges. */
export const BADGE_SIZE = { width: 56, height: 20 } as const;

/**
 * The badge as an SVG image. `inline: true` is for putting it straight into a page: no <title> (the
 * page has its own), and the clip path id is private to the state.
 */
export function renderBadge(state: BadgeState, options: { inline?: boolean } = {}): string {
  const label = escapeHtml(BADGE_TEXT[state]);
  const { width: w, height: h } = BADGE_SIZE;
  const cell = BADGE_CELL[state];
  // Letter size: the capital R is 9.9 px tall, centred in the 17 px inside the border.
  const s = 0.0142;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${label}">`,
    options.inline === true ? "" : `<title>${label}</title>`,
    `<defs><clipPath id="rs-${state}"><rect x=".75" y=".75" width="${w - 1.5}" height="${h - 1.5}" rx="3.25"/></clipPath></defs>`,
    `<g clip-path="url(#rs-${state})">`,
    `<rect width="17.5" height="${h}" fill="#FFFFFF"/>`,
    `<rect x="17.5" width="16" height="${h}" fill="${VIOLET}"/>`,
    `<rect x="33.5" width="${w - 33.5}" height="${h}" fill="${cell.fill}"/>`,
    `<rect x="33.5" width="1.5" height="${h}" fill="${INK}"/>`,
    `</g>`,
    `<path d="${GLYPH_R}" fill="${INK}" transform="translate(4.76 14.95) scale(${s})"/>`,
    `<path d="${GLYPH_S}" fill="#FFFFFF" transform="translate(21.45 14.97) scale(${s})"/>`,
    `<g transform="translate(38.75 4) scale(.75)">${SYMBOL[state](cell.symbol)}</g>`,
    `<rect x=".75" y=".75" width="${w - 1.5}" height="${h - 1.5}" rx="3.25" fill="none" stroke="${INK}" stroke-width="1.5"/>`,
    `</svg>`,
  ].join("");
}
