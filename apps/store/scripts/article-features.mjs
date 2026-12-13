/**
 * The extras around the report article: the headline figures, three key-finding call-outs, the
 * share image, and the designed body (a contents list, heading ids, each server's result as a
 * block with its verdict marker). They are built from the report's own counts
 * (scripts/report-v1/counts.mjs) and from sentences that are already in the article, so no number
 * is typed here and the article text is never changed. The code holds no numbers and no report text
 * of its own: only which counts to show and which words to look for.
 */

/** The share image the site serves once the report is published (apps/site/scripts/build-report-card.mjs). */
export const SHARE_IMAGE = {
  src: "/share/report.png",
  alt: "The RetrySafe report: a card statement with a repeated charge struck out and a Repeat blocked label.",
  width: 1200,
  height: 630,
};

/**
 * Words that pick each call-out out of the article. Each starts at the first sentence that matches
 * and takes `take` sentences in a row, so every call-out makes sense on its own and is quoted word
 * for word. Each start must match exactly one sentence.
 */
export const FINDING_ANCHORS = [
  { start: /^In the \d+ we tested, we tried \d+ actions\./, take: 2 },
  { start: /^Almost none of the repeats looked like a failure\./, take: 2 },
  { start: /Pass a key through\./, take: 2 },
];

/** The article's text, with tags removed and entities decoded, on one line. */
export function plainText(html) {
  return String(html)
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/** The sentences of the article: split where an end mark meets a capital letter or a number. */
export function sentencesOf(html) {
  return plainText(html).split(/(?<=[.?!])\s+(?=[A-Z0-9])/);
}

function need(counts, key) {
  const value = key.split(".").reduce((o, k) => (o === undefined || o === null ? o : o[k]), counts);
  if (typeof value !== "number") throw new Error(`The counts have no number at "${key}".`);
  return String(value);
}

const VERDICT_LABEL = {
  repeats: "Result: the action was repeated",
  safe: "Result: the action was not repeated",
  unclear: "Result: unclear",
  untested: "Result: could not be tested",
};

function verdictOf(result) {
  if (/^Repeats/i.test(result)) return "repeats";
  if (/^No repeated/i.test(result)) return "safe";
  if (/^Unclear/i.test(result)) return "unclear";
  return "untested";
}

/** An id for a heading: lower-case words joined by dashes, never repeated. */
function idFor(text, used) {
  const words = plainText(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
  const base = `s-${words}`;
  let id = base;
  for (let n = 2; used.has(id); n += 1) id = `${base}-${n}`;
  used.add(id);
  return id;
}

const attr = (v) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
const ROW = /<tr>((?:<td>.*?<\/td>)+)<\/tr>/g;
const CELL = /<td>(.*?)<\/td>/g;

/**
 * The article's designed body: headings get ids, each server's paragraph becomes a block that
 * carries its verdict (read from the appendix table) and links its name to its results page, and
 * the appendix rows carry the verdict too. Only markup is added or changed: the text of the result
 * is identical to the text of `html` (a test checks it). `options.slugs` lists the results pages
 * that exist as { name, slug }; without it, links go to the results index.
 *
 * Returns { body, contents }: the designed html and the list of second-level headings.
 */
export function designArticle(html, options = {}) {
  const slugs = options.slugs;
  const source = String(html);
  const rows = [...source.matchAll(ROW)].flatMap((m) => {
    const cells = [...(m[1] ?? "").matchAll(CELL)].map((c) => plainText(c[1] ?? ""));
    return cells.length >= 4 ? [{ server: cells[1] ?? "", result: cells[3] ?? "" }] : [];
  });
  const rowFor = (name) =>
    rows
      .filter((r) => r.server !== "" && name.startsWith(r.server))
      .sort((a, b) => b.server.length - a.server.length)[0];
  const hrefFor = (name, verdict) => {
    if (verdict === "untested") return null;
    if (slugs === undefined) return "/results";
    const hit = slugs
      .filter((s) => name.toLowerCase().startsWith(s.name.toLowerCase()))
      .sort((a, b) => b.name.length - a.name.length)[0];
    // With a report id the link is pinned to that report (the page answers /report/<slug>?r=<id>).
    return hit === undefined
      ? null
      : `/report/${hit.slug}${hit.reportId === undefined ? "" : `?r=${hit.reportId}`}`;
  };
  const used = new Set();
  const contents = [];
  let body = source.replace(/<(h[23])>(.*?)<\/\1>/g, (_, tag, inner) => {
    const id = idFor(inner, used);
    if (tag === "h2") contents.push({ id, label: plainText(inner) });
    return `<${tag} id="${id}">${inner}</${tag}>`;
  });
  body = body.replace(/<p><strong>([^<]+)<\/strong>(.*?)<\/p>/g, (whole, bold, rest) => {
    const name = plainText(bold);
    const row = rowFor(name);
    if (row === undefined) return whole;
    const verdict = verdictOf(row.result);
    const href = hrefFor(name, verdict);
    const label = href === null ? bold : `<a class="rp-srv-link" href="${attr(href)}">${bold}</a>`;
    return `<div class="rp-srv" data-verdict="${verdict}" role="group" aria-label="${VERDICT_LABEL[verdict]}"><p><strong>${label}</strong>${rest}</p></div>`;
  });
  body = body.replace(ROW, (whole, cellsHtml) => {
    const cells = [...cellsHtml.matchAll(CELL)];
    const server = cells[1];
    const result = cells[3];
    if (cells.length < 4 || server === undefined || result === undefined) return whole;
    const verdict = verdictOf(plainText(result[1] ?? ""));
    const href = hrefFor(plainText(server[1] ?? ""), verdict);
    const linked =
      href === null
        ? cellsHtml
        : cellsHtml.replace(server[0], `<td><a href="${attr(href)}">${server[1]}</a></td>`);
    return `<tr data-verdict="${verdict}">${linked}</tr>`;
  });
  return { body, contents };
}

/** The features for an article, from its rendered html and the counts. Throws if a sentence is not found. */
export function buildFeatures(html, counts, options = {}) {
  const figures = [
    {
      value: need(counts, "serversWithToolFailedScenarioB"),
      of: need(counts, "serversTested"),
      label: "tested servers repeated an action when the reply was lost",
    },
    {
      value: need(counts, "toolsFailedScenarioB.count"),
      of: need(counts, "toolsTested"),
      label: "actions we tried happened twice",
    },
    {
      value: need(counts, "serversTested"),
      of: need(counts, "serversListed"),
      label: "servers could be tested at all",
    },
    {
      value: need(counts, "serversUntestable"),
      label: "could not be tested, and the report says why for each",
    },
  ];
  const sentences = sentencesOf(html);
  const findings = FINDING_ANCHORS.map(({ start, take }) => {
    const first = sentences.flatMap((s, i) => (start.test(s) ? [i] : []));
    const at = first[0];
    if (first.length !== 1 || at === undefined) {
      throw new Error(`Expected one article sentence to match ${start}, found ${first.length}.`);
    }
    // A heading has no end mark, so it can sit in front of the sentence: the quote starts at the match.
    const run = sentences.slice(at, at + take);
    run[0] = (run[0] ?? "").slice((run[0] ?? "").search(start));
    return run.join(" ");
  });
  return { figures, findings, image: { ...SHARE_IMAGE }, ...designArticle(html, options) };
}
