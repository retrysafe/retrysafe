/**
 * The cost line's rule (owner ruling 2, October 28; the reviews of the same day): when a repeated
 * request that the scan set aside was a paid call to an AI model or a paid search, the tool's report
 * names the cost. A flag only, never a value; it changes no verdict. Pure functions.
 *
 * Kept in its own module on purpose: the package index does not re-export it, so it is not part of
 * the public API of @retrysafe/tester. The harness (runner.ts) and the reporter import it directly.
 */
import type { NoSecondShape } from "./repeat-shape.ts";

/**
 * Hosts whose model endpoints bill for every request, per request or per token. The cost line is
 * claimed only at a host on one of the two lists, matched whole after the host is lower-cased and
 * its port and trailing dot are dropped, never as a suffix: a local model (localhost, a private
 * address), a `.test` or `.internal` name, the scan's stand-in and any host the scan set up for the
 * server are on no list, so they never read as paid. Kept short and explicit, and apart from
 * apps/site's known-services list (the tester package must not import from apps/site).
 * api.openai.com, api.anthropic.com, generativelanguage.googleapis.com (Google Gemini),
 * api.mistral.ai, api.cohere.com, api.groq.com, api.deepseek.com, api.x.ai, openrouter.ai,
 * api.together.ai, api.fireworks.ai, api.voyageai.com (embeddings) and api.perplexity.ai.
 */
export const PAID_MODEL_HOSTS: readonly string[] = [
  "api.openai.com",
  "api.anthropic.com",
  "generativelanguage.googleapis.com",
  "api.mistral.ai",
  "api.cohere.com",
  "api.groq.com",
  "api.deepseek.com",
  "api.x.ai",
  "openrouter.ai",
  "api.together.ai",
  "api.fireworks.ai",
  "api.voyageai.com",
  "api.perplexity.ai",
];

/**
 * Hosts of search APIs that bill per search: api.tavily.com, api.exa.ai, google.serper.dev,
 * api.perplexity.ai and api.firecrawl.dev. Left off on purpose: Brave's search API
 * (api.search.brave.com), which is GET only, and a repeated request is recorded only when it is a
 * write, so an entry could never fire; and a model host's own "search" endpoint (OpenAI's vector
 * store search), which is not certainly billed per call, so no cost is claimed for it.
 */
export const PAID_SEARCH_HOSTS: readonly string[] = [
  "api.tavily.com",
  "api.exa.ai",
  "google.serper.dev",
  "api.perplexity.ai",
  "api.firecrawl.dev",
];

/**
 * Words that make a request free even at a paid host and even with a model body: Anthropic's
 * count_tokens, OpenAI's responses/input_tokens, Gemini's countTokens, OpenAI's moderations. Read
 * only in the last part of the address (see `lastPart`).
 */
const FREE_ADDRESS_WORDS: readonly string[] = [
  "count",
  "counttokens",
  "token",
  "tokens",
  "moderation",
  "moderations",
];

/**
 * The last part of an address that is a model call billed per request or per token, at a model
 * host: messages (Anthropic), responses (OpenAI), completions (chat completions), embeddings,
 * generations (images), speech (audio out), transcriptions and translations (audio in, billed per
 * minute of audio), and chat (Cohere). A body naming a model counts only at one of these; a set-up
 * request that also names a model (OpenAI realtime sessions and client_secrets, which only create a
 * short-lived key) does not.
 */
const MODEL_CALL_WORDS: readonly string[] = [
  "messages",
  "responses",
  "completions",
  "embeddings",
  "generations",
  "speech",
  "transcriptions",
  "translations",
  "chat",
];

/** The model-call words a read-address shape can carry (it is the shape's own word). */
const MODEL_ADDRESS_WORDS: readonly string[] = ["completions", "embeddings"];

/** Gemini names its calls after a colon in the address (`models/x:generateContent`). */
const GEMINI_HOST = "generativelanguage.googleapis.com";
const GEMINI_PAID_METHODS: readonly string[] = [
  "generatecontent",
  "streamgeneratecontent",
  "batchgeneratecontent",
  "embedcontent",
  "batchembedcontents",
];

/** A host as the cost line compares it: lower case, no port, no trailing dot. */
export function normaliseHost(host: string): string {
  return host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.+$/, "");
}

/**
 * The part of an address the cost line reads: its last segment (the query dropped), or, for a
 * Gemini address such as `models/x:generateContent`, only the method after the colon. A model name,
 * an id or any earlier segment is never read, so it can neither hide a paid call nor make a request
 * look like one.
 */
function lastPart(path: string, gemini: boolean): { words: string[]; method: string } {
  const segments = (path.split(/[?#]/)[0] ?? "")
    .toLowerCase()
    .split("/")
    .filter((s) => s !== "");
  const last = segments[segments.length - 1] ?? "";
  const colon = last.lastIndexOf(":");
  const part = gemini && colon !== -1 ? last.slice(colon + 1) : last;
  return { words: part.split(/[^a-z0-9]+/).filter((w) => w !== ""), method: part };
}

/**
 * Whether a set-aside repeated request was a paid call: a POST at a listed host that is billed per
 * request or per token. At a model host that is a call to an AI model: a body naming a `model`
 * beside a prompt, sent to an address whose last part is a model-call word (`MODEL_CALL_WORDS`); an
 * address that ends in completions or embeddings; or a Gemini generate or embed method. At a search
 * host, a search. A host on no list is never paid. A free request is never paid, whatever its body
 * says (a count of tokens, a moderation check), and neither is a set-up request that names a model
 * (OpenAI realtime sessions). A word earlier in the address never counts (a stored completion's id
 * after "completions" runs no model), and a model host's own "search" endpoint is no claim. It only
 * says that the second request cost money. It does not change what the tool reads: the repeat is
 * still Unclear.
 */
export function isPaidCall(input: {
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly shape: NoSecondShape;
  readonly modelCall: boolean;
}): boolean {
  const { method, host, path, shape, modelCall } = input;
  if (method.toUpperCase() !== "POST") return false;
  const bare = normaliseHost(host);
  const model = PAID_MODEL_HOSTS.includes(bare);
  const search = PAID_SEARCH_HOSTS.includes(bare);
  if (!model && !search) return false;
  const last = lastPart(path, bare === GEMINI_HOST);
  if (last.words.some((w) => FREE_ADDRESS_WORDS.includes(w))) return false;
  if (model) {
    if (modelCall && last.words.some((w) => MODEL_CALL_WORDS.includes(w))) return true;
    if (bare === GEMINI_HOST && GEMINI_PAID_METHODS.includes(last.method)) return true;
  }
  if (shape.why !== "read-address" || shape.word === undefined) return false;
  if (!last.words.includes(shape.word)) return false;
  if (model && MODEL_ADDRESS_WORDS.includes(shape.word)) return true;
  return search && shape.word === "search";
}
