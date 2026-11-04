/**
 * Server-side enforcement of the data privacy boundary.
 *
 * The CLI is supposed to strip raw arguments, raw tool responses, payloads and secrets before
 * upload. The store does not trust that. This scan runs on the raw parsed JSON, before schema
 * validation, and rejects anything that looks like a secret, a payload or a personal identifier.
 * Findings name the JSON path and the rule, never the offending value, so a rejected secret is
 * not echoed back or logged.
 */
import { LIMITS } from "./schema.ts";

export interface PrivacyFinding {
  path: string;
  rule: string;
}

// Field names that carry raw call data. Compared after lower-casing and dropping _ and -.
const FORBIDDEN_KEYS = new Set([
  "args",
  "arguments",
  "params",
  "parameters",
  "payload",
  "body",
  "requestbody",
  "responsebody",
  "request",
  "response",
  "rawrequest",
  "rawresponse",
  "input",
  "output",
  "toolinput",
  "toolresult",
  "toolresponse",
  "headers",
  "cookie",
  "cookies",
  "authorization",
  "auth",
  "apikey",
  "secret",
  "secrets",
  "password",
  "passwd",
  "token",
  "accesstoken",
  "refreshtoken",
  "credentials",
  "env",
  "environment",
  "email",
  "to",
  "from",
  "recipient",
  "customer",
  "card",
  "cardnumber",
  "ssn",
  "stdout",
  "stderr",
  "log",
  "logs",
  "prompt",
]);

interface ValuePattern {
  rule: string;
  test: RegExp;
}

const SECRET_PATTERNS: readonly ValuePattern[] = [
  { rule: "looks like a Stripe key", test: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{6,}/ },
  { rule: "looks like a Stripe key", test: /\bpk_(?:live|test)_[A-Za-z0-9]{6,}/ },
  { rule: "looks like a webhook secret", test: /\bwhsec_[A-Za-z0-9]{6,}/ },
  { rule: "looks like a Resend key", test: /\bre_[A-Za-z0-9_]{16,}/ },
  { rule: "looks like an AWS access key", test: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { rule: "looks like a GitHub token", test: /\bgh[pousr]_[A-Za-z0-9]{20,}/ },
  { rule: "looks like a GitHub token", test: /\bgithub_pat_[A-Za-z0-9_]{20,}/ },
  { rule: "looks like a Slack token", test: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { rule: "looks like an npm token", test: /\bnpm_[A-Za-z0-9]{30,}/ },
  { rule: "looks like a SendGrid key", test: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/ },
  {
    rule: "looks like a signed token (JWT)",
    test: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.?/,
  },
  { rule: "looks like a private key", test: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { rule: "looks like an Authorization header", test: /\bBearer\s+\S{8,}/i },
  { rule: "looks like an Authorization header", test: /\bBasic\s+[A-Za-z0-9+/=]{8,}/ },
  {
    rule: "looks like a credential assignment",
    test: /\b(?:api[_-]?key|secret|password|passwd|token|authorization)\s*[:=]\s*\S+/i,
  },
  { rule: "contains an email address", test: /[^\s@]+@[^\s@]+\.[A-Za-z]{2,}/ },
];

const SHA256_HEX = /^[a-f0-9]{64}$/;
// A single unbroken run that mixes letters and digits is how keys and tokens look.
const OPAQUE_RUN = /[A-Za-z0-9_+=-]{48,}/g;

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

function looksLikeCardNumber(value: string): boolean {
  const candidates = value.match(/\d(?:[ -]?\d){12,18}/g);
  if (!candidates) return false;
  return candidates.some((c) => luhn(c.replace(/[ -]/g, "")));
}

function hasOpaqueRun(value: string): boolean {
  const runs = value.match(OPAQUE_RUN);
  if (!runs) return false;
  return runs.some((run) => /[A-Za-z]/.test(run) && /\d/.test(run));
}

function normaliseKey(key: string): string {
  return key.toLowerCase().replace(/[_\-\s]/g, "");
}

export function scanValue(value: string): string | null {
  // A sha256 digest is an allowed hash, not a secret.
  if (SHA256_HEX.test(value)) return null;
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test.test(value)) return pattern.rule;
  }
  if (looksLikeCardNumber(value)) return "looks like a card number";
  if (hasOpaqueRun(value)) return "contains a long opaque token";
  const trimmed = value.trimStart();
  if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && trimmed.length > 2) {
    return "looks like a structured payload";
  }
  return null;
}

/** Walks any parsed JSON value. Returns up to 10 findings. Never returns the values themselves. */
export function scanForPrivateData(root: unknown): PrivacyFinding[] {
  const findings: PrivacyFinding[] = [];
  let nodes = 0;

  const visit = (value: unknown, path: string, depth: number): void => {
    if (findings.length >= 10) return;
    nodes++;
    if (nodes > 50_000) {
      findings.push({ path, rule: "is too large to inspect" });
      return;
    }
    if (depth > LIMITS.maxDepth) {
      findings.push({ path, rule: "is nested too deeply" });
      return;
    }
    if (typeof value === "string") {
      const rule = scanValue(value);
      if (rule) findings.push({ path, rule });
      return;
    }
    if (Array.isArray(value)) {
      for (const [i, item] of value.entries()) visit(item, `${path}[${i}]`, depth + 1);
      return;
    }
    if (typeof value === "object" && value !== null) {
      for (const [key, child] of Object.entries(value)) {
        const keyRule = scanValue(key);
        // A field name can itself be a secret, so it is never echoed in that case.
        const here = `${path}.${keyRule ? "<redacted>" : key.slice(0, 40)}`;
        if (FORBIDDEN_KEYS.has(normaliseKey(key))) {
          findings.push({ path: here, rule: "is a field that carries raw call data or secrets" });
          continue;
        }
        if (keyRule) findings.push({ path: here, rule: `field name ${keyRule}` });
        visit(child, here, depth + 1);
      }
    }
  };

  visit(root, "$", 0);
  return findings;
}
