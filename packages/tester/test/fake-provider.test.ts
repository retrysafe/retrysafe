import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { classifyProviderErrorCode, FakeProvider, PROVIDER_ERRORS } from "../src/index.ts";

function ticker(start = 1_000): () => number {
  let now = start;
  return () => {
    now += 10;
    return now;
  };
}

describe("FakeProvider idempotency: none", () => {
  it("treats every call as a new effect, even with the same key and arguments", async () => {
    const provider = new FakeProvider({ clock: ticker() });
    const a = await provider.execute("create_charge", { amount: 5 }, { idempotencyKey: "k" });
    const b = await provider.execute("create_charge", { amount: 5 }, { idempotencyKey: "k" });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.object.id).not.toBe(b.object.id);
    expect(a.replayed).toBe(false);
    expect(provider.count("create_charge")).toBe(2);
    expect(provider.effects().map((e) => e.idempotencyKey)).toEqual(["k", "k"]);
  });
});

describe("FakeProvider idempotency: keyed", () => {
  const keyed = (style: "stripe" | "resend") =>
    new FakeProvider({
      operations: { op: { idempotency: "keyed", errorStyle: style } },
      clock: ticker(),
    });

  it("replays the original result for the same key and arguments", async () => {
    const provider = keyed("stripe");
    const first = await provider.execute("op", { a: 1, b: 2 }, { idempotencyKey: "k1" });
    const second = await provider.execute("op", { b: 2, a: 1 }, { idempotencyKey: "k1" });
    expect(first).toMatchObject({ ok: true, replayed: false });
    expect(second).toMatchObject({ ok: true, replayed: true });
    if (!first.ok || !second.ok) throw new Error("expected success");
    expect(second.object).toEqual(first.object);
    expect(provider.count("op")).toBe(1);
  });

  it("makes a new effect when the key differs or is absent", async () => {
    const provider = keyed("stripe");
    await provider.execute("op", { a: 1 }, { idempotencyKey: "k1" });
    await provider.execute("op", { a: 1 }, { idempotencyKey: "k2" });
    await provider.execute("op", { a: 1 });
    await provider.execute("op", { a: 1 });
    expect(provider.count("op")).toBe(4);
  });

  it("returns a mismatch error for the same key with different arguments", async () => {
    const stripe = keyed("stripe");
    await stripe.execute("op", { amount: 1 }, { idempotencyKey: "k" });
    const bad = await stripe.execute("op", { amount: 2 }, { idempotencyKey: "k" });
    expect(bad).toMatchObject({ ok: false, error: PROVIDER_ERRORS.stripe.mismatch });
    expect(stripe.count()).toBe(1);

    const resend = keyed("resend");
    await resend.execute("op", { amount: 1 }, { idempotencyKey: "k" });
    const bad2 = await resend.execute("op", { amount: 2 }, { idempotencyKey: "k" });
    expect(bad2).toMatchObject({ ok: false, error: PROVIDER_ERRORS.resend.mismatch });
    expect(PROVIDER_ERRORS.resend.mismatch).toEqual({
      status: 409,
      code: "invalid_idempotent_request",
    });
  });

  it("returns an in-progress error while the first call is still in flight", async () => {
    for (const style of ["stripe", "resend"] as const) {
      const provider = keyed(style);
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = provider.execute(
        "op",
        { a: 1 },
        { idempotencyKey: "k", beforeCommit: () => gate },
      );
      const second = await provider.execute("op", { a: 1 }, { idempotencyKey: "k" });
      expect(second).toMatchObject({ ok: false, error: PROVIDER_ERRORS[style].inProgress });
      // Same key, different arguments while in flight is still a mismatch.
      const third = await provider.execute("op", { a: 2 }, { idempotencyKey: "k" });
      expect(third).toMatchObject({ ok: false, error: PROVIDER_ERRORS[style].mismatch });
      expect(provider.count()).toBe(0);
      release();
      await first;
      expect(provider.count()).toBe(1);
      // Once committed, the same key replays instead.
      expect(await provider.execute("op", { a: 1 }, { idempotencyKey: "k" })).toMatchObject({
        ok: true,
        replayed: true,
      });
    }
  });

  it("frees the key if the call fails before committing", async () => {
    const provider = keyed("stripe");
    await expect(
      provider.execute(
        "op",
        {},
        {
          idempotencyKey: "k",
          beforeCommit: () => {
            throw new Error("boom");
          },
        },
      ),
    ).rejects.toThrow("boom");
    expect(await provider.execute("op", {}, { idempotencyKey: "k" })).toMatchObject({
      ok: true,
      replayed: false,
    });
  });

  it("scopes keys per operation", async () => {
    const provider = new FakeProvider({ defaultOperation: { idempotency: "keyed" } });
    await provider.execute("a", { x: 1 }, { idempotencyKey: "k" });
    const other = await provider.execute("b", { x: 2 }, { idempotencyKey: "k" });
    expect(other).toMatchObject({ ok: true, replayed: false });
  });
});

describe("FakeProvider key lifetime", () => {
  const HOUR = 3_600_000;

  it("replays inside the lifetime and treats an expired key as brand new", async () => {
    let now = 0;
    const provider = new FakeProvider({
      defaultOperation: { idempotency: "keyed" },
      keyTtlMs: 24 * HOUR,
      clock: () => now,
    });
    const first = await provider.execute("op", { a: 1 }, { idempotencyKey: "k" });
    now = 24 * HOUR - 1;
    const inside = await provider.execute("op", { a: 1 }, { idempotencyKey: "k" });
    expect(inside).toMatchObject({ ok: true, replayed: true });
    expect(provider.count("op")).toBe(1);

    now = 24 * HOUR;
    const expired = await provider.execute("op", { a: 1 }, { idempotencyKey: "k" });
    expect(expired).toMatchObject({ ok: true, replayed: false });
    expect(provider.count("op")).toBe(2);
    if (first.ok && expired.ok) expect(expired.object.id).not.toBe(first.object.id);

    // An expired key may even be reused with different arguments, as on the real providers.
    now = 49 * HOUR;
    const changed = await provider.execute("op", { a: 2 }, { idempotencyKey: "k" });
    expect(changed).toMatchObject({ ok: true, replayed: false });
  });

  it("lets one operation override the global lifetime", async () => {
    let now = 0;
    const provider = new FakeProvider({
      operations: { short: { idempotency: "keyed", keyTtlMs: HOUR } },
      defaultOperation: { idempotency: "keyed" },
      keyTtlMs: 24 * HOUR,
      clock: () => now,
    });
    await provider.execute("short", {}, { idempotencyKey: "k" });
    await provider.execute("long", {}, { idempotencyKey: "k" });
    now = 2 * HOUR;
    expect(await provider.execute("short", {}, { idempotencyKey: "k" })).toMatchObject({
      replayed: false,
    });
    expect(await provider.execute("long", {}, { idempotencyKey: "k" })).toMatchObject({
      replayed: true,
    });
  });

  it("never expires keys by default", async () => {
    let now = 0;
    const provider = new FakeProvider({
      defaultOperation: { idempotency: "keyed" },
      clock: () => now,
    });
    await provider.execute("op", {}, { idempotencyKey: "k" });
    now = 10_000 * HOUR;
    expect(await provider.execute("op", {}, { idempotencyKey: "k" })).toMatchObject({
      replayed: true,
    });
  });
});

describe("FakeProvider reads and effects", () => {
  it("supports get by id and list with an inclusive created window", async () => {
    const provider = new FakeProvider({ clock: ticker(1_000) }); // commits at 1010, 1020, 1030
    const a = await provider.execute("op", { n: 1 });
    const b = await provider.execute("op", { n: 2 });
    const c = await provider.execute("op", { n: 3 });
    await provider.execute("other", { n: 4 });
    if (!a.ok || !b.ok || !c.ok) throw new Error("expected success");
    expect(provider.get(b.object.id)).toEqual(b.object);
    expect(provider.get("nope")).toBeUndefined();
    expect(provider.list("op")).toHaveLength(3);
    expect(provider.list("op", { createdAfter: 1_020 }).map((o) => o.id)).toEqual([
      b.object.id,
      c.object.id,
    ]);
    expect(provider.list("op", { createdBefore: 1_020 }).map((o) => o.id)).toEqual([
      a.object.id,
      b.object.id,
    ]);
    expect(
      provider.list("op", { createdAfter: 1_015, createdBefore: 1_025 }).map((o) => o.id),
    ).toEqual([b.object.id]);
  });

  it("records id, operation, args, key and commit time for every effect", async () => {
    const provider = new FakeProvider({ clock: ticker(Date.parse("2026-10-11T00:00:00.000Z")) });
    await provider.execute("op", { n: 1 }, { idempotencyKey: "k" });
    await provider.execute("op", { n: 2 });
    const [first, second] = provider.effects();
    expect(first).toMatchObject({
      operation: "op",
      args: { n: 1 },
      idempotencyKey: "k",
      committedAt: "2026-10-11T00:00:00.010Z",
    });
    expect(second?.idempotencyKey).toBeNull();
    expect(provider.effects({ idempotencyKey: "k" })).toHaveLength(1);
    expect(provider.effects({ operation: "nothing" })).toHaveLength(0);
    expect(provider.effects({ where: (e) => e.args.n === 2 })).toHaveLength(1);
    expect(first?.id).not.toBe(second?.id);
  });

  it("does not alias caller arguments", async () => {
    const provider = new FakeProvider();
    const args = { nested: { v: 1 } };
    await provider.execute("op", args);
    args.nested.v = 99;
    expect(provider.effects()[0]?.args).toEqual({ nested: { v: 1 } });
  });
});

describe("FakeProvider state file", () => {
  const stateFile = () => join(mkdtempSync(join(tmpdir(), "retrysafe-fake-")), "effects.jsonl");

  it("appends one JSON line per effect and reloads them in a new instance", async () => {
    const file = stateFile();
    const config = { stateFile: file, operations: { op: { idempotency: "keyed" as const } } };
    const writer = new FakeProvider(config);
    await writer.execute("op", { n: 1 }, { idempotencyKey: "k" });
    await writer.execute("op", { n: 2 });
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2);

    const reader = new FakeProvider(config);
    expect(reader.count("op")).toBe(2);
    // A restarted process still honours the key.
    expect(await reader.execute("op", { n: 1 }, { idempotencyKey: "k" })).toMatchObject({
      replayed: true,
    });
    expect(writer.count("op")).toBe(2);
    // Effects written by one instance show up in another without reconstruction.
    await reader.execute("op", { n: 3 });
    expect(writer.count("op")).toBe(3);
    expect(FakeProvider.readEffects(file)).toHaveLength(3);
  });

  it("ignores a torn trailing line and returns nothing for a missing file", async () => {
    const file = stateFile();
    expect(FakeProvider.readEffects(file)).toEqual([]);
    const provider = new FakeProvider({ stateFile: file });
    await provider.execute("op", {});
    writeFileSync(file, `${readFileSync(file, "utf8")}{"type":"effect","eff`);
    expect(FakeProvider.readEffects(file)).toHaveLength(1);
  });
});

describe("classifyProviderErrorCode", () => {
  it("recognises mismatch and in-progress codes from both providers", () => {
    expect(classifyProviderErrorCode("idempotency_error")).toBe("key_mismatch");
    expect(classifyProviderErrorCode("invalid_idempotent_request")).toBe("key_mismatch");
    expect(classifyProviderErrorCode("lock_timeout")).toBe("key_in_progress");
    expect(classifyProviderErrorCode("concurrent_idempotent_requests")).toBe("key_in_progress");
    expect(classifyProviderErrorCode("card_declined")).toBe("other");
  });
});
