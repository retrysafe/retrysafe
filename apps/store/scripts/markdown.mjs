/**
 * A small, safe Markdown renderer for the report article. It has no dependencies.
 *
 * Supported: headings (# to ####), paragraphs, bullet and numbered lists, block quotes, fenced
 * code, horizontal rules, simple pipe tables (a header row, a --- row, then body rows), and inline code, **bold**, *italic* and [links](url).
 * Everything else is shown as plain text. Raw HTML is never passed through: every character of
 * the input is escaped. Links are kept only when the address starts with https://, http://,
 * mailto:, / or #. Any other address (javascript:, data:, and so on) is shown as plain text.
 * Images are not supported.
 */

export function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHref(url) {
  const trimmed = url.trim();
  if (/^(https?:\/\/|mailto:|\/(?!\/)|#)/i.test(trimmed)) return trimmed;
  return null;
}

const INLINE = /`([^`\n]+)`|\[([^\]\n]+)\]\(([^()\s]+)\)|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/;

function inline(text, allowLinks = true) {
  let out = "";
  let rest = text;
  while (rest.length > 0) {
    const match = INLINE.exec(rest);
    if (!match) {
      out += escapeHtml(rest);
      break;
    }
    out += escapeHtml(rest.slice(0, match.index));
    const [whole, code, linkText, linkUrl, strong, em] = match;
    if (code !== undefined) {
      out += `<code>${escapeHtml(code)}</code>`;
    } else if (linkText !== undefined && linkUrl !== undefined) {
      const href = allowLinks ? safeHref(linkUrl) : null;
      if (href === null) {
        // Not a link we keep: show what was written, as text.
        out += escapeHtml(whole);
      } else {
        out += `<a href="${escapeHtml(href)}" rel="noopener noreferrer">${inline(linkText, false)}</a>`;
      }
    } else if (strong !== undefined) {
      out += `<strong>${inline(strong, allowLinks)}</strong>`;
    } else if (em !== undefined) {
      out += `<em>${inline(em, allowLinks)}</em>`;
    }
    rest = rest.slice(match.index + whole.length);
  }
  return out;
}

const HEADING = /^(#{1,4})\s+(.*?)\s*#*\s*$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
const FENCE = /^```/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^>/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|(\s*:?-{3,}:?\s*\|)+\s*$/;

function tableCells(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function plainText(markdown) {
  return markdown.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*`]/g, "");
}

/** Renders Markdown text to an HTML fragment. Also returns the title (the first level-1 heading,
 * which is left out of the fragment) and the first paragraph as plain text. */
export function renderMarkdown(source) {
  const lines = String(source).replace(/\r\n?/g, "\n").split("\n");
  const html = [];
  let title = "";
  let description = "";
  let i = 0;

  const isBlockStart = (line) =>
    HEADING.test(line) ||
    BULLET.test(line) ||
    NUMBERED.test(line) ||
    FENCE.test(line) ||
    RULE.test(line) ||
    QUOTE.test(line) ||
    TABLE_ROW.test(line);

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      i += 1;
      continue;
    }
    if (FENCE.test(line)) {
      const code = [];
      i += 1;
      while (i < lines.length && !FENCE.test(lines[i] ?? "")) {
        code.push(lines[i] ?? "");
        i += 1;
      }
      i += 1; // the closing fence, or the end of the text
      html.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const level = (heading[1] ?? "#").length;
      const text = heading[2] ?? "";
      i += 1;
      if (level === 1 && title === "") {
        // The first level-1 heading is the article's title. The page prints it, so it is not repeated here.
        title = plainText(text);
        continue;
      }
      html.push(`<h${level}>${inline(text)}</h${level}>`);
      continue;
    }
    if (RULE.test(line)) {
      html.push("<hr>");
      i += 1;
      continue;
    }
    if (BULLET.test(line) || NUMBERED.test(line)) {
      const ordered = !BULLET.test(line);
      const pattern = ordered ? NUMBERED : BULLET;
      const items = [];
      while (i < lines.length) {
        const m = pattern.exec(lines[i] ?? "");
        if (!m) break;
        items.push(`<li>${inline(m[1] ?? "")}</li>`);
        i += 1;
      }
      const tag = ordered ? "ol" : "ul";
      html.push(`<${tag}>${items.join("")}</${tag}>`);
      continue;
    }
    if (TABLE_ROW.test(line) && TABLE_RULE.test(lines[i + 1] ?? "")) {
      const head = tableCells(line)
        .map((cell) => `<th>${inline(cell)}</th>`)
        .join("");
      i += 2;
      const body = [];
      while (i < lines.length && TABLE_ROW.test(lines[i] ?? "")) {
        const cells = tableCells(lines[i] ?? "")
          .map((cell) => `<td>${inline(cell)}</td>`)
          .join("");
        body.push(`<tr>${cells}</tr>`);
        i += 1;
      }
      html.push(
        `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body.join("")}</tbody></table></div>`,
      );
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted = [];
      while (i < lines.length && QUOTE.test(lines[i] ?? "")) {
        quoted.push((lines[i] ?? "").replace(/^>\s?/, ""));
        i += 1;
      }
      html.push(`<blockquote><p>${inline(quoted.join(" "))}</p></blockquote>`);
      continue;
    }
    const paragraph = [];
    while (i < lines.length && (lines[i] ?? "").trim() !== "" && !isBlockStart(lines[i] ?? "")) {
      paragraph.push((lines[i] ?? "").trim());
      i += 1;
    }
    const text = paragraph.join(" ");
    if (description === "") description = plainText(text);
    html.push(`<p>${inline(text)}</p>`);
  }
  return { html: html.join("\n"), title, description };
}
