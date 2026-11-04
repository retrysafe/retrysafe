export function escapeHtml(value: unknown): string;
export function renderMarkdown(source: string): {
  /** The rendered HTML fragment. Every input character is escaped. */
  html: string;
  /** Text of the first level-1 heading, or "". */
  title: string;
  /** Plain text of the first paragraph, or "". */
  description: string;
};
