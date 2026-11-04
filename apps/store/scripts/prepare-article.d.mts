export class ArticleRefused extends Error {
  problems: string[];
  constructor(problems: string[]);
}
/** Removes the owner notes and every HTML comment. */
export function stripDraftMarkup(source: string): string;
/** The reasons the text is not fit to publish. Empty when it is fit. */
export function findProblems(text: string): string[];
/** Strips, then checks. Returns clean Markdown or throws ArticleRefused. */
export function prepareArticle(source: string): string;
/** Throws ArticleRefused if the rendered page shows a comment marker. */
export function checkRendered(html: string): void;
