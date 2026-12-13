#!/usr/bin/env node
/**
 * Draws the logo for emails: the site's own `.logo` element (the CSS in src/brand.ts, set in the
 * real Hanken Grotesk 800 from assets/fonts), at device scale 2. The logo ends at its black edge:
 * no pad, and the corners outside the rounded border are transparent (owner ruling, 29 November).
 * Run it when the logo or the font changes, then run build-assets.mjs.
 *
 *   node apps/store/scripts/build-email-logo.mjs
 *
 * Writes assets/email/logo.png. An email shows it at half its pixel size (width and height are in
 * CSS pixels, see src/email/html.ts in the site app, LOGO_WIDTH and LOGO_HEIGHT).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "assets", "email", "logo.png");
const font = readFileSync(
  join(here, "..", "assets", "fonts", "hanken-grotesk-latin-800-normal.woff2"),
);

/** Space around the logo's border, in CSS pixels: none, the logo ends at its black edge. */
const PAD = 0;

// The rules below are copied from `.logo` in src/brand.ts (a test compares them there).
const html = `<!doctype html><meta charset="utf-8"><style>
@font-face{font-family:"Hanken Grotesk";font-weight:800;src:url(data:font/woff2;base64,${font.toString("base64")}) format("woff2")}
:root{--ink:#111014;--violet:#4B2BB3}
html,body{margin:0;background:transparent}
body{font:18px/1.6 "Hanken Grotesk",sans-serif}
#pad{display:inline-block;padding:${PAD}px;background:transparent;line-height:0}
.logo{display:inline-flex;border:2px solid var(--ink);border-radius:6px;overflow:hidden;font-size:20px;font-weight:800;text-decoration:none;line-height:1.3}
.logo span{padding:3px 9px}
.logo span:first-child{background:#FFFFFF;color:var(--ink)}
.logo span:last-child{background:var(--violet);color:#FFFFFF}
</style><div id="pad"><a class="logo"><span>Retry</span><span>Safe</span></a></div>`;

const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    deviceScaleFactor: 2,
    viewport: { width: 400, height: 200 },
  });
  await page.setContent(html);
  await page.evaluate(() => document.fonts.ready);
  const el = page.locator("#pad");
  const box = await el.boundingBox();
  const png = await el.screenshot({ omitBackground: true });
  writeFileSync(out, png);
  console.log(`Wrote ${out}: ${Math.round(box.width)} by ${Math.round(box.height)} CSS px`);
} finally {
  await browser.close();
}
