// A hung step once held a CI run for hours. Every job in every workflow has a time limit.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const DIR = fileURLToPath(new URL("../../.github/workflows/", import.meta.url));

describe("workflows", () => {
  for (const file of readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f))) {
    it(`every job in ${file} has timeout-minutes`, () => {
      const jobs = readFileSync(`${DIR}${file}`, "utf8").split(/^jobs:\n/m)[1] ?? "";
      // A job starts at two spaces of indent; its own settings sit at four.
      const blocks = jobs.split(/^(?= {2}[\w-]+:\s*$)/m).filter((b) => /^ {2}[\w-]+:/.test(b));
      expect(blocks.length).toBeGreaterThan(0);
      for (const block of blocks) expect(block).toMatch(/^ {4}timeout-minutes: \d+$/m);
    });
  }
});
