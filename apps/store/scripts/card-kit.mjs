/**
 * The pieces the share images are drawn from: the font faces, the Retry|Safe mark, the card
 * statement and the card layout, and a function that turns small HTML pages into PNG files with
 * headless Chrome. build-images.mjs draws the public images with it (tab icon, site card). The
 * report card is drawn by the private site's own script, which reads the report numbers.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const assets = join(here, "..", "assets");
const fonts = pathToFileURL(join(assets, "fonts")).href;
const chrome = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export const faces = [
  ...[400, 500, 600, 700, 800].map((w) => [
    "Hanken Grotesk",
    w,
    `hanken-grotesk-latin-${w}-normal.woff2`,
  ]),
  ...[400, 500].map((w) => ["Martian Mono", w, `martian-mono-latin-${w}-normal.woff2`]),
]
  .map(
    ([family, weight, file]) =>
      `@font-face{font-family:"${family}";font-weight:${weight};src:url(${fonts}/${file}) format("woff2")}`,
  )
  .join("");

const logo = (size) =>
  `<span style="display:inline-flex;align-self:flex-start;border:${Math.round(size / 9)}px solid #111014;border-radius:${Math.round(size / 3)}px;overflow:hidden;font-size:${size}px;font-weight:800;line-height:1.3"><span style="background:#FFFFFF;color:#111014;padding:${Math.round(size / 7)}px ${Math.round(size / 2.2)}px">Retry</span><span style="background:#4B2BB3;color:#FFFFFF;padding:${Math.round(size / 7)}px ${Math.round(size / 2.2)}px">Safe</span></span>`;

const statement = `<div style="display:flex;flex-direction:column;gap:22px;width:100%;max-width:400px">
<div style="background:#FFFFFF;border-radius:12px;padding:20px 24px 10px;display:flex;flex-direction:column">
<span style="display:flex;justify-content:space-between;align-items:baseline;font-weight:800;font-size:20px;padding-bottom:12px;border-bottom:1px solid #E4E5E7"><span>Card activity</span><span style="font-family:'Martian Mono';font-weight:400;font-size:14px;color:#4A4656">•••• 4242</span></span>
<span style="display:flex;justify-content:space-between;padding:14px 0;font-size:19px;font-weight:700"><span>Order by your agent</span><span>$49.00</span></span>
<span style="position:relative;display:flex;justify-content:space-between;padding:14px 8px;font-size:19px;font-weight:700;background:#FBE4E9;color:#8E1A35;border-radius:4px"><span>Retry</span>
<span>$49.00</span><span style="position:absolute;left:0;right:0;top:50%;height:3px;background:#A8203F"></span></span>
<span style="display:flex;justify-content:space-between;padding:14px 0;font-size:19px;font-weight:700;border-top:1px solid #E4E5E7"><span>Cloud hosting</span>
<span>$12.00</span></span>
</div>
<span style="align-self:flex-end;display:inline-flex;align-items:center;gap:10px;background:#111014;color:#FFFFFF;border-radius:999px;padding:9px 18px 9px 10px;font-size:18px;font-weight:700"><span style="display:inline-flex;border:2px solid #FFFFFF;border-radius:5px;overflow:hidden;font-size:15px;line-height:1.3"><span style="background:#FFFFFF;color:#111014;padding:2px 6px">R</span><span style="background:#4B2BB3;color:#FFFFFF;padding:2px 6px">S</span></span>Repeat blocked</span>
</div>`;

export function card(headline, headlineSize, footer) {
  return `<!doctype html><meta charset="utf-8"><style>${faces}html,body{margin:0;width:1200px;height:630px;overflow:hidden}body{font-family:"Hanken Grotesk",sans-serif;color:#111014}</style>
<div style="width:1200px;height:630px;display:flex;background:#FFFFFF;border:2px solid #111014;box-sizing:border-box">
<div style="flex:0 0 720px;box-sizing:border-box;padding:56px;display:flex;flex-direction:column;justify-content:space-between">
${logo(30)}
<span style="font-size:${headlineSize}px;line-height:1.06;font-weight:800;letter-spacing:-0.025em">${headline}</span>
<span style="font-family:'Martian Mono';font-size:20px;color:#4A4656">${footer}</span>
</div>
<div style="flex:1;background:#4B2BB3;display:flex;align-items:center;justify-content:center;padding:40px">${statement}</div>
</div>`;
}

/** Draws each page ({ out, width, height, html, transparent? }) to its PNG file. */
export function renderPages(pages) {
  const work = mkdtempSync(join(tmpdir(), "retrysafe-images-"));
  for (const [i, page] of pages.entries()) {
    mkdirSync(dirname(page.out), { recursive: true });
    const file = join(work, `card-${i}.html`);
    writeFileSync(file, page.html);
    execFileSync(
      chrome,
      [
        "--headless=new",
        "--disable-gpu",
        "--hide-scrollbars",
        "--force-device-scale-factor=1",
        "--allow-file-access-from-files",
        `--window-size=${page.width},${page.height}`,
        ...(page.transparent ? ["--default-background-color=00000000"] : []),
        `--screenshot=${page.out}`,
        pathToFileURL(file).href,
      ],
      { stdio: "pipe" },
    );
    console.log("wrote", page.out);
  }
}
