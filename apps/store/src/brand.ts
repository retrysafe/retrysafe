/**
 * The RetrySafe look, built once: the palette, the fonts, the page frame (head, header, footer)
 * and the parts every page shares (buttons, fields, tables, chips, code blocks). The results store
 * and the retrysafe.com site both build their pages from this file, so the two halves match.
 *
 * Light only. Fonts are served from this site's own domain (see assets.ts); nothing is loaded
 * from anywhere else. No scripts, no cookies.
 */
import { escapeHtml } from "./escape.ts";

export const GITHUB_REPO = "https://github.com/retrysafe/retrysafe";
/** The limits page is served by the site at /limits, built from docs/limits.md. */
export const LIMITS_PAGE = "/limits";
export const CONTACT_ADDRESS = "hello@retrysafe.com";
/** The line at the foot of every page. The full company name stays on the Terms and Contact pages. */
export const LEGAL_LINE = "© 2026 RetrySafe";
export const DEFAULT_BASE_URL = "https://retrysafe.com";

/** The palette, as written in the owner's brand rulings. Every other colour on a page is one of these. */
export const COLOURS = {
  violet: "#4B2BB3",
  violetDark: "#36208A",
  violetMist: "#EFEBFB",
  seafoam: "#CFEDE3",
  seafoamInk: "#0F2F28",
  cobalt: "#2D4DA6",
  nightBlue: "#0D1B45",
  roseRed: "#A8203F",
  ink: "#111014",
  stone: "#E4E5E7",
  deepGrey: "#B4B7BD",
  white: "#FFFFFF",
  body: "#24212C",
  muted: "#4A4656",
  // Tints used inside the approved mockups.
  mistInk: "#1E1340",
  mistText: "#2B1E5C",
  mistLabel: "#3A2A7A",
  seafoamText: "#12493D",
  paleBlue: "#E6EAF5",
  blueInk: "#24439A",
  roseMist: "#FBE4E9",
  roseInk: "#8E1A35",
  lilac: "#C9BDF2",
  lilacMist: "#E2DBFA",
  silver: "#D8D6DE",
  rule: "#C9CACE",
} as const;

// ------------------------------------------------------------------------------------- fonts

/** The font files served from /fonts/. Latin subsets of two SIL Open Font License fonts. */
export const FONT_FILES: readonly { family: string; weight: number; file: string }[] = [
  ...[400, 500, 600, 700, 800].map((weight) => ({
    family: "Hanken Grotesk",
    weight,
    file: `hanken-grotesk-latin-${weight}-normal.woff2`,
  })),
  ...[400, 500].map((weight) => ({
    family: "Martian Mono",
    weight,
    file: `martian-mono-latin-${weight}-normal.woff2`,
  })),
];

const LATIN_RANGE =
  "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD";

export const FONT_FACE_CSS = FONT_FILES.map(
  (f) =>
    `@font-face{font-family:"${f.family}";font-style:normal;font-weight:${f.weight};font-display:swap;src:url(/fonts/${f.file}) format("woff2");unicode-range:${LATIN_RANGE}}`,
).join("\n");

const SANS = `"Hanken Grotesk",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif`;
const MONO = `"Martian Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace`;

// -------------------------------------------------------------------------------------- style

/** Everything the shared frame and the shared parts need. Page-specific rules are added by each page. */
export const BRAND_STYLE = `${FONT_FACE_CSS}
:root{--violet:#4B2BB3;--violet-dark:#36208A;--mist:#EFEBFB;--seafoam:#CFEDE3;--seafoam-ink:#0F2F28;--cobalt:#2D4DA6;--night:#0D1B45;--red:#A8203F;--ink:#111014;--stone:#E4E5E7;--grey:#B4B7BD;--text:#24212C;--mist-ink:#1E1340;--mist-text:#2B1E5C;--mist-label:#3A2A7A;--white:#FFFFFF;--lilac:#C9BDF2;--violet-text:#E2DBFA;--silver:#D8D6DE;--seafoam-text:#12493D;--pale-blue:#E6EAF5;--blue-ink:#24439A;--red-mist:#FBE4E9;--red-ink:#8E1A35;--sans:${SANS};--mono:${MONO};--bg:#FFFFFF;--fg:#111014;--muted:#4A4656;--line:#C9CACE;--card:#E4E5E7;--field:#FFFFFF;--pass:#12493D;--fail:#A8203F;--na:#4A4656;--link:#4B2BB3;--btn-bg:#4B2BB3;--btn-fg:#FFFFFF;--note:#FBE4E9;--note-fg:#8E1A35}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:18px/1.6 var(--sans)}
body.dense{font-size:16px}
.x{max-width:1240px;margin:0 auto;padding-left:24px;padding-right:24px}
a{color:var(--link)}
a:hover{color:var(--violet-dark)}
a:focus-visible,button:focus-visible,summary:focus-visible,[tabindex]:focus-visible{outline:3px solid var(--violet);outline-offset:2px}
.on-dark a:focus-visible,.on-dark button:focus-visible{outline-color:#FFFFFF}
h1,h2,h3,h4{color:var(--ink);font-weight:800;letter-spacing:-.02em;margin:0}
h1{font-size:clamp(36px,8vw,60px);line-height:1.05;letter-spacing:-.025em}
h2{font-size:clamp(26px,5vw,36px);line-height:1.15}
h3{font-size:22px;line-height:1.25;letter-spacing:-.01em}
p{margin:0 0 1em}
ul,ol{padding-left:22px}
li{margin:4px 0}
hr{border:0;border-top:1px solid var(--ink);margin:2rem 0}
blockquote{margin:1rem 0;padding:.1rem 1rem;border-left:4px solid var(--violet);color:var(--muted)}
code{font-family:var(--mono);font-size:.88em;background:var(--stone);color:var(--ink);padding:2px 6px;border-radius:4px;overflow-wrap:anywhere}
pre{font-family:var(--mono);font-size:15px;line-height:1.55;background:var(--stone);color:var(--ink);padding:14px 16px;border-radius:4px;overflow-x:auto;margin:12px 0 20px}
pre code{background:none;padding:0;font-size:inherit;overflow-wrap:normal}
.eyebrow{font-family:var(--mono);font-size:14px;line-height:1.5;color:var(--muted);margin:0 0 10px}
.eyebrow a{color:var(--muted)}
.lead{font-size:21px;line-height:1.55;color:var(--text);margin:0 0 24px}
.small,.hint{color:var(--muted);font-size:15px}
.hint{margin:6px 0 0}
.links{list-style:none;padding:0}
.links li{margin:10px 0}
.visually-hidden{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
main.page > dl{display:grid;grid-template-columns:max-content 1fr;gap:6px 24px;margin:0 0 20px}
main.page > dl dt{color:var(--muted);font-size:15px}
main.page > dl dd{margin:0}
.skip{position:absolute;left:-999px;top:0}
.skip:focus{left:16px;top:16px;background:#FFFFFF;color:var(--ink);padding:10px 14px;border:2px solid var(--ink);border-radius:4px;z-index:10}
.stage{background:var(--ink);color:#FFFFFF;margin:0;padding:8px 24px;font-size:15px;text-align:center}
.site-header{border-bottom:1px solid var(--ink)}
.site-header .x{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px 16px;padding-top:14px;padding-bottom:14px}
.logo{display:inline-flex;border:2px solid var(--ink);border-radius:6px;overflow:hidden;font-size:20px;font-weight:800;text-decoration:none;line-height:1.3}
.logo span{padding:3px 9px}
.logo span:first-child{background:#FFFFFF;color:var(--ink)}
.logo span:last-child{background:var(--violet);color:#FFFFFF}
.logo:hover span:first-child{color:var(--ink)}
.main-nav{display:flex;flex-wrap:wrap;align-items:center;gap:0 28px;font-weight:600;font-size:17px}
.main-nav a{color:var(--ink);text-decoration:none;min-height:44px;display:inline-flex;align-items:center}
.main-nav a[aria-current=page]{text-decoration:underline;text-underline-offset:6px;text-decoration-thickness:2px}
.main-nav a.cta,.main-nav a.cta:hover{background:var(--violet);color:#FFFFFF;padding:0 16px;border-radius:4px;text-decoration:none}
.main-nav a.cta:hover{background:var(--violet-dark)}
.nav-menu{margin:0;border:0;border-radius:0;padding:0;background:none}
.nav-menu[open]{padding:0}
.nav-menu>summary{display:none;list-style:none;cursor:pointer;min-height:44px;align-items:center;padding:0 4px;margin:0;border:0;border-radius:0;background:none;font-weight:700;font-size:17px;color:var(--ink)}
.nav-menu>summary::after{content:"▾";margin-left:6px;font-size:14px}
.nav-menu[open]>summary::after{content:"▴"}
.nav-menu>summary::-webkit-details-marker{display:none}
.nav-menu::details-content{content-visibility:visible}
@supports not selector(::details-content){.nav-menu>summary{display:inline-flex}}
@media (max-width:700px){
.site-header{position:relative}
.site-header .x{flex-wrap:nowrap;padding-top:8px;padding-bottom:8px}
.nav-menu>summary{display:inline-flex}
.nav-menu .main-nav{display:none;position:absolute;left:0;right:0;top:100%;z-index:5;background:#FFFFFF;border-bottom:1px solid var(--ink);flex-direction:column;align-items:stretch;gap:0;padding:8px 16px 16px}
.nav-menu[open] .main-nav{display:flex}
.nav-menu .main-nav a.cta{justify-content:center;margin-top:8px}
}
.site-footer{border-top:1px solid var(--ink);margin-top:48px}
.site-footer .x{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px 16px;padding-top:20px;padding-bottom:20px;font-size:15px;color:var(--text)}
.site-footer nav{display:flex;flex-wrap:wrap;gap:0 20px}
.site-footer a{color:var(--text);min-height:44px;display:inline-flex;align-items:center}
.site-footer a:hover{color:var(--violet-dark)}
main.flush + .site-footer{margin-top:0}
main.page{max-width:1240px;margin:0 auto;padding:48px 24px 24px}
main.page > *{max-width:760px}
main.page > .full,main.page > .table-wrap,main.page > .tier-grid,main.page > .grid{max-width:none}
main.page > h1{margin-bottom:14px}
main.page > h2{margin-top:44px;margin-bottom:12px}
main.page > h3{margin-top:28px;margin-bottom:8px}
.btn,button,input[type=submit]{display:inline-flex;align-items:center;justify-content:center;font:inherit;font-size:18px;font-weight:700;line-height:1.2;color:#FFFFFF;background:var(--violet);border:2px solid var(--violet);border-radius:4px;padding:11px 22px;min-height:48px;margin-top:16px;cursor:pointer;text-decoration:none;box-sizing:border-box}
.btn:hover,button:hover{background:var(--violet-dark);border-color:var(--violet-dark);color:#FFFFFF}
.btn.secondary,button.secondary{background:#FFFFFF;color:var(--ink);border-color:var(--ink)}
.btn.secondary:hover,button.secondary:hover{background:var(--stone);color:var(--ink);border-color:var(--ink)}
.btn.seafoam{background:var(--seafoam-ink);border-color:var(--seafoam-ink)}
.btn.night{background:var(--night);border-color:var(--night)}
.btn.red{background:var(--red);border-color:var(--red)}
.btn.seafoam:hover,.btn.night:hover,.btn.red:hover{filter:brightness(1.25)}
.btn.no-gap{margin-top:0}
form{margin:16px 0}
label{display:block;font-weight:700;margin:16px 0 6px}
label.choice{display:flex;align-items:center;gap:10px;font-weight:500;margin:6px 0;min-height:44px}
input[type=radio],input[type=checkbox]{width:22px;height:22px;accent-color:var(--violet);flex:none;margin:0}
input[type=text],input[type=email],input[type=url],input[type=search],input[type=password],input[type=number],textarea,select{display:block;width:100%;font:inherit;font-size:18px;color:var(--ink);background:var(--field);border:1px solid var(--ink);border-radius:4px;padding:10px 14px;min-height:48px}
textarea{min-height:120px}
input:focus-visible,textarea:focus-visible,select:focus-visible{outline:3px solid var(--violet);outline-offset:2px}
fieldset{border:1px solid var(--ink);border-radius:4px;padding:4px 16px 14px;margin:16px 0}
legend{font-weight:800;padding:0 6px}
details{margin:16px 0;border:1px solid var(--ink);border-radius:4px;padding:0 16px}
details[open]{padding-bottom:14px}
summary{font-weight:700;cursor:pointer;min-height:48px;display:flex;align-items:center}
.card{border:1px solid var(--ink);background:#FFFFFF;padding:8px 24px 20px;margin:16px 0}
.card h3{margin-top:14px;margin-bottom:6px}
.price{font-size:44px;line-height:1;font-weight:800;color:var(--ink);margin:0 0 12px}
.notice,.draft{border:2px solid var(--red);background:var(--note);color:var(--note-fg);border-radius:4px;padding:8px 16px;margin:0 0 24px}
.notice p:last-child,.draft p:last-child{margin-bottom:0}
.table-wrap{overflow-x:auto;border:1px solid var(--ink);margin:12px 0 20px}
table{border-collapse:collapse;width:100%;font-size:17px;display:block;overflow-x:auto;max-width:100%}
.table-wrap table{display:table;min-width:30rem}
caption{text-align:left}
th,td{text-align:left;vertical-align:top;padding:12px 16px;border-top:1px solid var(--line);overflow-wrap:break-word}
thead th{background:var(--stone);font-weight:800;border-top:0}
tbody tr:first-child th,tbody tr:first-child td{border-top:0}
tbody th{font-weight:700}
caption.cap,caption.cap-visible{text-align:left;padding:12px 16px;color:var(--muted);font-size:15px;caption-side:top}
body.dense main.page > *{max-width:none}
body.dense h1{font-size:clamp(30px,5vw,40px)}
body.dense h2{font-size:clamp(22px,3vw,28px);margin-top:32px}
body.dense table{font-size:15px}
body.dense th,body.dense td{padding:8px 12px}
.chip{display:inline-flex;align-items:center;padding:3px 11px;border-radius:4px;font-weight:700;font-size:15px;line-height:1.5;white-space:nowrap}
.chip.red{background:var(--red);color:#FFFFFF}
.chip.safe{background:var(--seafoam);color:var(--seafoam-ink)}
.chip.unclear,.chip.blue{background:var(--pale-blue);color:var(--blue-ink)}
.chip.stone{background:var(--stone);color:var(--ink)}
.nw,main.page > dl dd code{white-space:nowrap}
.table-wrap.fit table{min-width:0}
.st-text{display:block;margin-top:6px;font-size:16px;color:var(--text)}
.settle{display:flex;flex-wrap:wrap;gap:10px;margin:0}
.settle button{margin-top:0;min-height:44px;padding:8px 16px;font-size:16px}
.pass{color:var(--pass)}.fail{color:var(--fail)}.na{color:var(--na)}
.res{font-weight:700}
.snippet{font-family:var(--mono);font-size:14px;background:var(--ink);color:#FFFFFF;padding:16px;border-radius:4px;white-space:pre-wrap;overflow-wrap:anywhere;display:block;margin:0}
.snippet code{background:none;color:inherit;padding:0;font-size:inherit}
@media (max-width:560px){
body{font-size:17px}
.table-wrap.stack table,.table-wrap.stack tbody{display:block}
.table-wrap.stack caption{display:block}
.table-wrap.stack thead{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
.table-wrap.stack tr{display:flex;flex-wrap:wrap;gap:4px 16px;padding:14px 16px;border-top:1px solid var(--line)}
.table-wrap.stack tbody tr:first-child{border-top:0}
.table-wrap.stack td{display:block;padding:0;border:0}
.table-wrap.stack td:last-child{flex-basis:100%}
.table-wrap.stack tbody th{flex-basis:100%;padding:0;border:0}
.site-footer nav{display:grid;grid-template-columns:repeat(3,auto);justify-content:start;gap:0 24px}
.x{padding-left:16px;padding-right:16px}
main.page{padding:32px 16px 16px}
.lead{font-size:19px}
.card{padding:8px 16px 16px}
.main-nav{gap:0 18px;font-size:16px}
.site-footer .x{flex-direction:column}
}
`;

// -------------------------------------------------------------------------------- the frame

export interface ShellOptions {
  title: string;
  description?: string;
  /** A safe HTML fragment for the main element. Escape every value with escapeHtml. */
  body: string;
  /** The page's own path, so the navigation can mark it. */
  path: string;
  /** True once the report is published: the header then links to it. */
  reportPublished: boolean;
  noindex?: boolean;
  /** The full canonical address of a public page; emits a canonical link. */
  canonical?: string;
  /** Full-width page: the page itself lays out its sections. Default: a padded column. */
  flush?: boolean;
  /** The id of the main element, which the skip link points to. Default "main". */
  mainId?: string;
  skipLabel?: string;
  /** Page-specific rules, added after the shared style. */
  extraStyle?: string;
  /** The site origin, for the share-image tags. Default https://retrysafe.com. */
  baseUrl?: string | undefined;
  /** Which share image to name in og:image. Default "site". */
  share?: "site" | "report" | undefined;
  /** Public accounts shown as small text links in the footer (the site app passes publicAccounts). */
  footerAccounts?: readonly { name: string; url: string }[] | undefined;
  /** A note above the header, e.g. the preview banner. Escaped text. */
  banner?: string;
  /** Smaller type for the owner's dense pages. */
  dense?: boolean;
  /** A private page answered for a signed-in person: the header says "Your account". */
  signedIn?: boolean;
  /** With `signedIn`: the person is the owner, so the header also links to the dashboard. */
  owner?: boolean;
  /**
   * A bare frame: the logo and a sign-in link in the header, only the legal line in the footer.
   * The site's pre-launch page uses it, so it carries no product links.
   */
  minimal?: boolean;
}

/** The mark: Retry and Safe in one pill. */
export function logoPill(): string {
  return `<a class="logo" href="/" aria-label="RetrySafe home"><span>Retry</span><span>Safe</span></a>`;
}

const FOOTER_LINKS: readonly { href: string; label: string }[] = [
  { href: "/terms", label: "Terms" },
  { href: "/privacy", label: "Privacy" },
  { href: "/refunds", label: "Refunds" },
  { href: LIMITS_PAGE, label: "Limits" },
  { href: "/news", label: "News" },
  { href: "/contact", label: "Contact" },
];

/**
 * The header's session links. Signed out: "Sign in". Signed in: "Your account", and for the owner
 * an "Owner" link to the dashboard. The site's router puts these into any page answered for a
 * signed-in person (apps/site/src/session-header.ts), so every page knows the session.
 */
export function sessionLinks(path: string, signedIn: boolean, owner: boolean): string {
  const link = (href: string, label: string) =>
    `<a href="${href}"${path === href ? ' aria-current="page"' : ""}>${escapeHtml(label)}</a>`;
  if (!signedIn) return link("/sign-in", "Sign in");
  return owner
    ? `${link("/account", "Your account")}\n${link("/owner", "Owner")}`
    : link("/account", "Your account");
}

/**
 * The header. `signedIn` is true only on private per-request pages that were answered for a
 * signed-in person: the "Sign in" link then reads "Your account" and goes to /account. Public pages
 * are cached for everyone, so they never pass it and always say "Sign in".
 */
export function renderHeader(
  path: string,
  reportPublished: boolean,
  signedIn = false,
  owner = false,
): string {
  const link = (href: string, label: string) =>
    `<a href="${href}"${path === href ? ' aria-current="page"' : ""}>${escapeHtml(label)}</a>`;
  return `<header class="site-header">
<div class="x">
${logoPill()}
<details class="nav-menu">
<summary>Menu</summary>
<nav class="main-nav" aria-label="Main">
${link("/pricing", "Pricing")}
${link("/docs", "Docs")}
${reportPublished ? `${link("/report-v1", "Report")}\n` : ""}${sessionLinks(path, signedIn, owner)}
<a class="cta" href="/scan">Scan my server</a>
</nav>
</details>
</div>
</header>`;
}

/** The bare header: the logo and a sign-in link (for the owner). */
export function renderMinimalHeader(): string {
  return `<header class="site-header">
<div class="x">
${logoPill()}
<nav class="main-nav" aria-label="Main"><a href="/sign-in">Sign in</a></nav>
</div>
</header>`;
}

/** The bare footer: the legal line only. */
export function renderMinimalFooter(): string {
  return `<footer class="site-footer">
<div class="x">
<span>${escapeHtml(LEGAL_LINE)}</span>
</div>
</footer>`;
}

export function renderFooter(accounts: readonly { name: string; url: string }[] = []): string {
  const links = FOOTER_LINKS.map(
    (l) => `<a href="${escapeHtml(l.href)}">${escapeHtml(l.label)}</a>`,
  );
  const elsewhere =
    accounts.length === 0
      ? ""
      : `\n<nav aria-label="RetrySafe elsewhere">${accounts
          .map((a) => `<a href="${escapeHtml(a.url)}" rel="noopener">${escapeHtml(a.name)}</a>`)
          .join("")}</nav>`;
  return `<footer class="site-footer">
<div class="x">
<span>${escapeHtml(LEGAL_LINE)}</span>
<nav aria-label="Footer">${links.join("")}</nav>${elsewhere}
</div>
</footer>`;
}

/** The whole page: head (with the share and icon tags), header, main, footer. */
export function renderShell(o: ShellOptions): string {
  const base = (o.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const image = `${base}/share/${o.share ?? "site"}.png`;
  const mainId = o.mainId ?? "main";
  const description =
    o.description === undefined
      ? ""
      : `<meta name="description" content="${escapeHtml(o.description)}">`;
  const social =
    `<meta property="og:site_name" content="RetrySafe">` +
    `<meta property="og:type" content="website">` +
    `<meta property="og:title" content="${escapeHtml(o.title)}">` +
    (o.description === undefined
      ? ""
      : `<meta property="og:description" content="${escapeHtml(o.description)}">`) +
    `<meta property="og:image" content="${escapeHtml(image)}">` +
    `<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">` +
    `<meta name="twitter:card" content="summary_large_image">` +
    `<meta name="twitter:image" content="${escapeHtml(image)}">`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(o.title)}</title>
${description}
${o.noindex === true ? `<meta name="robots" content="noindex, nofollow">` : ""}
${o.canonical === undefined ? "" : `<link rel="canonical" href="${escapeHtml(o.canonical)}">`}
${social}
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/favicon.png" type="image/png" sizes="32x32">
<link rel="icon" href="/favicon-16.png" type="image/png" sizes="16x16">
<link rel="preload" href="/fonts/hanken-grotesk-latin-400-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/fonts/hanken-grotesk-latin-800-normal.woff2" as="font" type="font/woff2" crossorigin>
<style>${BRAND_STYLE}${o.extraStyle ?? ""}</style>
</head>
<body${o.dense === true ? ' class="dense"' : ""}>
<a class="skip" href="#${escapeHtml(mainId)}">${escapeHtml(o.skipLabel ?? "Skip to content")}</a>
${o.banner === undefined ? "" : `<p class="stage" role="note">${escapeHtml(o.banner)}</p>`}
${o.minimal === true ? renderMinimalHeader() : renderHeader(o.path, o.reportPublished, o.signedIn === true, o.owner === true)}
<main id="${escapeHtml(mainId)}" class="${o.flush === true ? "flush" : "page"}">
${o.body}
</main>
${o.minimal === true ? renderMinimalFooter() : renderFooter(o.footerAccounts)}
</body>
</html>`;
}
