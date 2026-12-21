/**
 * Advice by whether the provider has repeat protection. No protection: keep the answer in the
 * server, never "send the key under another name". Protection: the key must arrive under the
 * name the provider documents.
 */
import { describe, expect, it } from "vitest";
import {
  CAUSE_PASSED,
  CAUSE_PASSED_NO_PROTECTION,
  repeatAdviceItems,
  summaryBlock,
} from "../src/render.ts";
import type { StoredReport } from "../src/schema.ts";

const make = (cause: string): StoredReport =>
  ({
    result: "DUPLICATES",
    tools: [{ name: "create_charge", verdict: "DUPLICATES", repeat_cause: cause }],
  }) as unknown as StoredReport;

function pages(report: StoredReport): string[] {
  return [
    summaryBlock(report),
    summaryBlock(report, { advice: "short" }),
    repeatAdviceItems(report),
  ].map(String);
}

describe("ADVICE-NOPROT-1 a key passed to a provider with no repeat protection", () => {
  it("says keep the answer in the server, never another name", () => {
    for (const html of pages(make(CAUSE_PASSED_NO_PROTECTION))) {
      expect(html).toContain("keep the answer in the server");
      expect(html).toContain("store the key with the result");
      expect(html).not.toContain("under the name the provider documents");
      expect(html).not.toContain("under that name");
    }
  });
});

describe("ADVICE-NOPROT-2 a key passed to a provider that has repeat protection", () => {
  it("says to send the key under the name the provider documents", () => {
    for (const html of pages(make(CAUSE_PASSED))) {
      expect(html).toMatch(/under (the|that) name/);
      expect(html).not.toContain("store the key with the result");
    }
  });
  it("an old report with no cause still renders advice", () => {
    const old = {
      result: "DUPLICATES",
      tools: [{ name: "t", verdict: "DUPLICATES" }],
    } as unknown as StoredReport;
    expect(repeatAdviceItems(old)).toContain("key");
  });
});
