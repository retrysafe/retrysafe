export const SHARE_IMAGE: { src: string; alt: string; width: number; height: number };
export const FINDING_ANCHORS: { start: RegExp; take: number }[];
export function plainText(html: string): string;
export function sentencesOf(html: string): string[];
export function designArticle(
  html: string,
  options?: { slugs?: { name: string; slug: string }[] },
): { body: string; contents: { id: string; label: string }[] };
export function buildFeatures(
  html: string,
  counts: unknown,
  options?: { slugs?: { name: string; slug: string }[] },
): {
  figures: { value: string; of?: string; label: string }[];
  findings: string[];
  image: { src: string; alt: string; width: number; height: number };
  body: string;
  contents: { id: string; label: string }[];
};
