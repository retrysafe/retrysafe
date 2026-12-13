#!/usr/bin/env node
/**
 * Draws the public PNG images from small HTML cards with headless Chrome: the 32 and 16 px tab icons and
 * the 1200 by 630 site share image. Run it when the design changes, then run build-assets.mjs to
 * pack the new files into the Worker.
 *
 *   CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
 *     node apps/store/scripts/build-images.mjs
 *
 * Writes assets/favicon.png, assets/favicon-16.png and assets/share/site.png. The report share image is not drawn here
 * and is not part of the public store: it carries the unpublished report's numbers, so the
 * private site draws and serves it (apps/site/scripts/build-report-card.mjs).
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assets, card, renderPages } from "./card-kit.mjs";

const iconHtml = (size, file) =>
  `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;width:${size}px;height:${size}px;overflow:hidden;background:transparent}img{display:block;width:${size}px;height:${size}px}</style><img src="${pathToFileURL(file).href}">`;
// The 32 px icon is drawn from the served favicon.svg. The 16 px icon has its own pixel-tuned
// drawing (icon-src/favicon-16.svg), so the letters stay crisp at tab size; it is not a shrunk copy.
const faviconHtml = iconHtml(32, join(assets, "favicon.svg"));
const favicon16Html = iconHtml(16, join(assets, "..", "icon-src", "favicon-16.svg"));

renderPages([
  {
    out: join(assets, "share", "site.png"),
    width: 1200,
    height: 630,
    html: card("Your agent retried. Did it charge the card twice?", 64, "retrysafe.com"),
  },
  { out: join(assets, "favicon.png"), width: 32, height: 32, html: faviconHtml, transparent: true },
  {
    out: join(assets, "favicon-16.png"),
    width: 16,
    height: 16,
    html: favicon16Html,
    transparent: true,
  },
]);
