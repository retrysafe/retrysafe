/**
 * Turns a report draft into text that is fit to publish, or refuses.
 *
 * A draft may carry notes for its owner. They sit between an opening line `<!-- owner-notes -->`
 * and a closing line `<!-- /owner-notes -->`, and everything between those two lines, the lines
 * included, is removed. Every other HTML comment is removed too (the draft marks its numbers and
 * table rows with comments such as `27<!--c:serversTested-->`), so no comment can reach the page
 * as text.
 *
 * After that the text is checked. If it still looks like a draft, names an internal note, or
 * points at a file that is not public, the build stops with a plain message and writes nothing.
 */

const OWNER_NOTES = /<!--\s*owner-notes\s*-->[\s\S]*?<!--\s*\/owner-notes\s*-->/g;
const OWNER_NOTES_OPEN = /<!--\s*owner-notes\s*-->/;
const OWNER_NOTES_CLOSE = /<!--\s*\/owner-notes\s*-->/;
const COMMENT = /<!--[\s\S]*?-->/g;

/** Files that are not part of the public repository. A published article must not name them. */
const NOT_PUBLIC_FILES = [
  "report-v1-targets",
  "STATUS.md",
  "DECISIONS.md",
  "ROADMAP.md",
  "CLAUDE.md",
  "REVIEW.md",
  "REVIEW-M3.md",
  "RETRYSAFE_SPEC",
];

const REFUSALS = [
  { pattern: /\bDRAFT\b/, what: 'the word "DRAFT"' },
  { pattern: /for the owner/i, what: '"for the owner"' },
  { pattern: /owner ruling/i, what: '"owner ruling"' },
  { pattern: /docs\/private/, what: "a docs/private path" },
  { pattern: /<!--/, what: 'a left-over "<!--"' },
  { pattern: /\bREVIEW\b/, what: "a mention of the REVIEW file" },
  ...NOT_PUBLIC_FILES.map((name) => ({
    pattern: new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    what: `a file that is not public (${name})`,
  })),
];

export class ArticleRefused extends Error {
  /** @param {string[]} problems */
  constructor(problems) {
    super(`The article is not fit to publish:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ArticleRefused";
    this.problems = problems;
  }
}

/** Removes the owner notes and every HTML comment. Throws ArticleRefused on a broken notes pair. */
export function stripDraftMarkup(source) {
  const text = String(source).replace(/\r\n?/g, "\n");
  const withoutNotes = text.replace(OWNER_NOTES, "");
  if (OWNER_NOTES_OPEN.test(withoutNotes) || OWNER_NOTES_CLOSE.test(withoutNotes)) {
    throw new ArticleRefused([
      'the owner-notes markers do not pair up: every "<!-- owner-notes -->" needs a "<!-- /owner-notes -->" after it',
    ]);
  }
  return withoutNotes.replace(COMMENT, "");
}

/** The reasons the text is not fit to publish, each with its line number. Empty when it is fit. */
export function findProblems(text) {
  const problems = [];
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    for (const { pattern, what } of REFUSALS) {
      if (pattern.test(line)) problems.push(`line ${index + 1}: ${what}`);
    }
  });
  return problems;
}

/** Strips, then checks. Returns the clean Markdown or throws ArticleRefused. */
export function prepareArticle(source) {
  const clean = stripDraftMarkup(source);
  const problems = findProblems(clean);
  if (problems.length > 0) throw new ArticleRefused(problems);
  return clean;
}

/** A last check on the rendered page: comment text must never show, escaped or not. */
export function checkRendered(html) {
  if (/&lt;!--/.test(html) || /<!--/.test(html)) {
    throw new ArticleRefused(["the page shows a comment marker"]);
  }
}
