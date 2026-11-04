import { describe, expect, it } from "vitest";
import { createWorker, NO_SALT_WARNING } from "../src/worker.ts";
import { BASE, harness } from "./helpers.ts";

describe("the Worker with no salt", () => {
  it("logs one warning, on the first request only, and says the per-address limit is off", async () => {
    const h = harness({ IP_HASH_SALT: undefined as unknown as string });
    const warnings: string[] = [];
    const worker = createWorker((m) => warnings.push(m));
    for (let i = 0; i < 3; i++) {
      const res = await worker.fetch(new Request(`${BASE}/badge/nobody.svg`), h.env);
      expect(res.status).toBe(200);
    }
    expect(warnings).toEqual([NO_SALT_WARNING]);
    expect(NO_SALT_WARNING).toContain("IP_HASH_SALT");
    expect(NO_SALT_WARNING).toContain("rate limit is OFF");
  });

  it("treats an empty salt the same way", async () => {
    const h = harness({ IP_HASH_SALT: "" });
    const warnings: string[] = [];
    const worker = createWorker((m) => warnings.push(m));
    await worker.fetch(new Request(`${BASE}/badge/nobody.svg`), h.env);
    expect(warnings).toHaveLength(1);
  });

  it("logs nothing when a salt is set", async () => {
    const h = harness();
    const warnings: string[] = [];
    const worker = createWorker((m) => warnings.push(m));
    await worker.fetch(new Request(`${BASE}/badge/nobody.svg`), h.env);
    expect(warnings).toEqual([]);
  });
});
