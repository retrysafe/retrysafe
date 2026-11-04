// The article build turns a report draft into the page. It must drop the owner's notes and every
// number marker, and refuse a file that is still a draft or points at a file that is not public.
//
// The first group uses a small made-up Markdown file. The last test runs the build on the real
// draft in the repository (skipped when that file is not there, as in the public export).
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { renderMarkdown } from "../scripts/markdown.mjs";
import {
  ArticleRefused,
  checkRendered,
  findProblems,
  prepareArticle,
  stripDraftMarkup,
} from "../scripts/prepare-article.mjs";

const STORE_DIR = fileURLToPath(new URL("..", import.meta.url));
const BUILD = join(STORE_DIR, "scripts", "build-article.mjs");
const REAL_DRAFT = join(STORE_DIR, "..", "..", "docs", "report-v1-draft.md");

const scratch = mkdtempSync(join(tmpdir(), "retrysafe-article-build-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const SYNTHETIC = [
  "# We tried 12<!--c:listed--> toy servers. 7<!--c:tested--> could be tested.",
  "",
  "<!-- owner-notes -->",
  "> DRAFT for the owner. Delete this box.",
  ">",
  "> A short note for whoever writes the draft.",
  "<!-- /owner-notes -->",
  "",
  "Seven<!--c:tested--> toys were tried. See [the results](/results).",
  "",
  "| # | Server | Result |",
  "|---|---|---|",
  "| 1 <!--row:toy-a--> | Toy A | Repeats the action (1<!--c:a.repeated--> of 2<!--c:a.tested--> tools) |",
  "| 2 <!--row:toy-b--> | Toy B | No repeated action |",
  "",
  "The end.",
  "",
].join("\n");

function build(markdown: string, name: string) {
  const source = join(scratch, `${name}.md`);
  const out = join(scratch, `${name}-out`);
  writeFileSync(source, markdown);
  const run = spawnSync(process.execPath, [BUILD, source, "--out", out], { encoding: "utf8" });
  return { run, out, article: () => readFileSync(join(out, "report-article.ts"), "utf8") };
}

describe("the article build: drafts and markers", () => {
  it("removes the owner notes and every marker, and keeps the numbers", () => {
    const clean = prepareArticle(SYNTHETIC);
    expect(clean).not.toContain("<!--");
    expect(clean).not.toMatch(/DRAFT|owner/);
    expect(clean).toContain("# We tried 12 toy servers. 7 could be tested.");
    expect(clean).toContain("Seven toys were tried.");
    expect(clean).toContain("| 1  | Toy A | Repeats the action (1 of 2 tools) |");
  });

  it("writes a page with plain numbers in the title and nothing of the notes or markers", () => {
    const { run, article } = build(SYNTHETIC, "good");
    expect(run.status).toBe(0);
    const text = article();
    expect(text).toContain('"title": "We tried 12 toy servers. 7 could be tested."');
    expect(text).not.toMatch(/&lt;!--|<!--|c:tested|row:toy/);
    expect(text).not.toMatch(/DRAFT|owner|notice period/);
    // The table survives as a table.
    expect(text).toContain("<table>");
    expect(text).toContain("<td>Toy A</td>");
  });

  it("takes the notes out whatever the spacing of the marker lines or the line endings", () => {
    const crlf =
      "# T\r\n\r\n<!--owner-notes-->\r\nsecret\r\n<!--   /owner-notes   -->\r\n\r\nBody.\r\n";
    const clean = prepareArticle(crlf);
    expect(clean).not.toContain("secret");
    expect(clean).toContain("Body.");
  });

  it("removes ordinary comments, including ones that span lines", () => {
    const clean = stripDraftMarkup("# T\n\nA <!-- a\nb --> B 3<!--c:x--> C\n");
    expect(clean).toBe("# T\n\nA  B 3 C\n");
  });

  it("refuses notes that are opened and never closed, or closed and never opened", () => {
    for (const text of [
      "# T\n\n<!-- owner-notes -->\nstuff\n\nBody.\n",
      "# T\n\nstuff\n<!-- /owner-notes -->\n\nBody.\n",
      "# T\n\n<!-- /owner-notes -->\n<!-- owner-notes -->\n\nBody.\n",
    ]) {
      expect(() => prepareArticle(text)).toThrow(ArticleRefused);
    }
  });

  it("refuses a comment that is never closed", () => {
    const { run, out } = build("# T\n\nBody <!-- never closed\n", "open-comment");
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('left-over "<!--"');
    expect(existsSync(join(out, "report-article.ts"))).toBe(false);
  });
});

describe("the article build: what it refuses", () => {
  const refused: Array<[string, string]> = [
    ["the word DRAFT", "# T\n\nThis is a DRAFT of the report.\n"],
    ["for the owner", "# T\n\nNotes for the owner are here.\n"],
    ["an owner ruling", "# T\n\nAs an owner ruling says, we go.\n"],
    ["a docs/private path", "# T\n\nSee docs/private/notes for more.\n"],
    ["a private file by link", "# T\n\nSee [the targets](docs/report-v1-targets.md).\n"],
    ["a private file in text", "# T\n\nThe plan is in ROADMAP.md.\n"],
    ["STATUS.md", "# T\n\nRead STATUS.md.\n"],
    ["DECISIONS.md", "# T\n\nRead [it](DECISIONS.md).\n"],
    ["CLAUDE.md", "# T\n\nRead CLAUDE.md.\n"],
    ["the review file", "# T\n\nSee REVIEW.md and REVIEW-M3.md.\n"],
    ["a bare REVIEW", "# T\n\nSee REVIEW.\n"],
  ];

  for (const [name, text] of refused) {
    it(`exits 1 with a plain message and writes nothing: ${name}`, () => {
      const slug = name.replace(/\W+/g, "-");
      const { run, out } = build(text, `refuse-${slug}`);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("not fit to publish");
      expect(run.stderr).toContain("Nothing was written.");
      expect(existsSync(join(out, "report-article.ts"))).toBe(false);
      expect(existsSync(join(out, "worker.ts"))).toBe(false);
    });
  }

  it("names the line of each problem", () => {
    const problems = findProblems("fine\nSee STATUS.md\nfine\nDRAFT\n");
    expect(problems).toEqual([
      "line 2: a file that is not public (STATUS.md)",
      'line 4: the word "DRAFT"',
    ]);
  });

  it("does not refuse ordinary lower-case words such as draft and review", () => {
    expect(
      findProblems("We draft a note and review the results. The owner of a server may reply."),
    ).toEqual([]);
  });

  it("refuses a rendered page that shows a comment marker, escaped or not", () => {
    expect(() => checkRendered("<p>27&lt;!--c:x--&gt;</p>")).toThrow(ArticleRefused);
    expect(() => checkRendered("<p>27<!--c:x--></p>")).toThrow(ArticleRefused);
    expect(() => checkRendered("<p>27</p>")).not.toThrow();
  });

  it("renders a table without letting a cell carry raw HTML", () => {
    const { html } = renderMarkdown("| A | B |\n|---|---|\n| <b>x</b> | [l](/results) |\n");
    expect(html).toContain("<th>A</th>");
    expect(html).toContain("<td>&lt;b&gt;x&lt;/b&gt;</td>");
    expect(html).toContain('<a href="/results" rel="noopener noreferrer">l</a>');
    expect(html).not.toContain("<b>");
  });
});

describe("the article build on the real draft", () => {
  it.skipIf(!existsSync(REAL_DRAFT))(
    "builds clean: no owner notes, no markers, no private links, plain numbers in the title",
    () => {
      const draft = readFileSync(REAL_DRAFT, "utf8");
      // The draft does carry the notes and markers the build is there to remove.
      expect(draft).toContain("<!-- owner-notes -->");
      expect(draft).toMatch(/<!--c:/);

      const { run, article } = build(draft, "real");
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      const text = article();
      const title = /"title": "([^"]*)"/.exec(text)?.[1] ?? "";
      expect(title).toMatch(
        /^We tried to fault-test \d+ state-changing MCP servers\. \d+ could be tested, and \d+ of those repeated an action when the reply was lost\.$/,
      );
      expect(text).not.toMatch(/<!--|&lt;!--|c:servers|c:tools|row:/);
      expect(text).not.toMatch(
        /DRAFT|for the owner|owner ruling|nobody has been told|notice period/i,
      );
      expect(text).not.toMatch(
        /docs\/private|report-v1-targets|STATUS\.md|DECISIONS\.md|ROADMAP\.md|CLAUDE\.md|REVIEW/,
      );
      expect(text).not.toMatch(/da80ba0|abdbfa1/);
      expect(text).toContain("<table>");
    },
  );
});
