/**
 * The committed placeholder for the report article. It is neutral on purpose: no real server or
 * vendor names and no real numbers. The real article is built from a Markdown file at deploy
 * time by scripts/build-article.mjs into src/generated/ (gitignored), so its text never reaches
 * this repository.
 */
import type { ReportArticle } from "./pages.ts";

export const PLACEHOLDER_ARTICLE: ReportArticle = {
  title: "Example report",
  description: "Example report. This is placeholder text.",
  html: [
    "<p>Example report. This is placeholder text.</p>",
    "<h2>Example section</h2>",
    "<p>The real article is not part of this build. Nothing on this page describes a real server, vendor or result.</p>",
    "<ul><li>Example point one.</li><li>Example point two.</li></ul>",
  ].join("\n"),
};
