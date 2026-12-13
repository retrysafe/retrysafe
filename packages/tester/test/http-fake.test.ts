import { mkdtempSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GENERIC_PROFILE,
  graphqlRootFields,
  HttpFakeObserver,
  type HttpFakeProfile,
  HttpFakeProvider,
  isGraphqlMutation,
  parseHttpFakeState,
  RESEND_PROFILE,
  SHOPIFY_PROFILE,
  STRIPE_PROFILE,
  withPathRules,
} from "../src/index.ts";

const open: HttpFakeProvider[] = [];

async function start(profile: HttpFakeProfile = GENERIC_PROFILE, stateFile?: string) {
  const fake = new HttpFakeProvider({ profile, ...(stateFile === undefined ? {} : { stateFile }) });
  open.push(fake);
  const url = await fake.listen();
  return { fake, url };
}

afterEach(async () => {
  await Promise.all(open.splice(0).map((f) => f.close()));
});

function post(url: string, path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/** A POST whose Host header is `host` (fetch will not let a caller set it). */
function postAs(url: string, path: string, host: string): Promise<void> {
  const target = new URL(url);
  return new Promise((ok, fail) => {
    const req = httpRequest(
      { host: target.hostname, port: Number(target.port), method: "POST", path, headers: { host } },
      (res) => {
        res.on("data", () => {});
        res.on("end", () => ok());
      },
    );
    req.on("error", fail);
    req.end("{}");
  });
}

describe("HttpFakeProvider recording", () => {
  it("counts each POST, PUT, PATCH and DELETE as one effect and returns an id", async () => {
    const { fake, url } = await start();
    const created = await post(url, "/v1/things", { name: "a" });
    expect(created.status).toBe(201);
    const body = (await created.json()) as { id: string; name: string };
    expect(body.id).toMatch(/^obj_/);
    expect(body.name).toBe("a");
    await fetch(`${url}/v1/things/1`, { method: "PUT", body: "{}" });
    await fetch(`${url}/v1/things/1`, { method: "PATCH", body: "{}" });
    await fetch(`${url}/v1/things/1`, { method: "DELETE" });
    expect(fake.effects().map((e) => e.method)).toEqual(["POST", "PUT", "PATCH", "DELETE"]);
  });

  it("does not count reads, searches or token exchanges", async () => {
    const { fake, url } = await start();
    const list = await fetch(`${url}/v1/things`);
    expect(await list.json()).toMatchObject({ object: "list", data: [] });
    const one = await fetch(`${url}/v1/things/thing_123`);
    expect(await one.json()).toMatchObject({ id: "thing_123" });
    await post(url, "/v1/search", { q: "x" });
    await post(url, "/oauth2/token", {});
    expect(fake.effects()).toEqual([]);
  });

  it("counts a GraphQL mutation but not a GraphQL query", async () => {
    const { fake, url } = await start();
    await post(url, "/graphql", { query: "query { shop { name } }" });
    expect(fake.effects()).toHaveLength(0);
    await post(url, "/graphql", { query: "mutation M { productCreate(input: {}) { id } }" });
    expect(fake.effects()).toHaveLength(1);
  });

  it("does not mistake a SQL body with a query field for GraphQL", async () => {
    const { fake, url } = await start();
    await post(url, "/v1/projects/p/database/migrations", { query: "create table t (id int)" });
    expect(fake.effects()).toHaveLength(1);
  });

  it("recognises mutations in a GraphQL document and ignores strings and comments", () => {
    expect(isGraphqlMutation("mutation { a }")).toBe(true);
    expect(isGraphqlMutation("# mutation\nquery { a }")).toBe(false);
    expect(isGraphqlMutation('query { a(x: "mutation") }')).toBe(false);
  });

  it("records the key it was sent but does not act on it for a generic provider", async () => {
    const { fake, url } = await start();
    await post(url, "/v1/things", { a: 1 }, { "idempotency-key": "k1" });
    await post(url, "/v1/things", { a: 1 }, { "idempotency-key": "k1" });
    expect(fake.effects()).toHaveLength(2);
    expect(fake.effects().map((e) => e.idempotencyKey)).toEqual(["k1", "k1"]);
  });

  it("writes effects to the state file without request bodies", async () => {
    const dir = mkdtempSync(join(tmpdir(), "http-fake-"));
    const file = join(dir, "state.jsonl");
    const { url } = await start(GENERIC_PROFILE, file);
    await post(url, "/v1/things", { secret: "do-not-store-me" });
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain("do-not-store-me");
    expect(parseHttpFakeState(text).effects).toHaveLength(1);
  });

  it("answers its own control path", async () => {
    const { url } = await start();
    const reply = await fetch(`${url}/__retrysafe/health`);
    expect(await reply.json()).toMatchObject({ ok: true });
  });
});

describe("GraphQL answers", () => {
  it("finds the top-level fields of an operation, ignoring aliases, arguments and nesting", () => {
    expect(
      graphqlRootFields(
        'mutation M($i: In!) { a: productCreate(input: {title: "x { y }"}) { product { id } } orderCancel(id: 1) { job { id } } }',
      ),
    ).toEqual(["productCreate", "orderCancel"]);
    expect(graphqlRootFields("{ shop { name } }")).toEqual(["shop"]);
  });

  it("answers a mutation with data for each root field", async () => {
    const { fake, url } = await start(SHOPIFY_PROFILE);
    const reply = await post(url, "/admin/api/2026-01/graphql.json", {
      query: "mutation { productCreate(input: {}) { product { id } userErrors { message } } }",
    });
    const body = (await reply.json()) as { data: { productCreate: { product: { id: string } } } };
    expect(body.data.productCreate.product.id).toMatch(/^gid:\/\/shopify\/Product\//);
    expect(fake.effects()).toHaveLength(1);
  });
});

describe("withPathRules", () => {
  it("counts a POST to a listed path as a mutation even if it looks like a query", async () => {
    const profile = withPathRules(GENERIC_PROFILE, { mutationPaths: [/\/database\/query$/] });
    const { fake, url } = await start(profile);
    await post(url, "/v1/projects/p1/database/query", { query: "insert" });
    await post(url, "/v1/other/query", {});
    expect(fake.effects().map((e) => e.path)).toEqual(["/v1/projects/p1/database/query"]);
  });

  it("treats a listed POST path as a read", async () => {
    const profile = withPathRules(GENERIC_PROFILE, { readPaths: [/\/lookup$/] });
    const { fake, url } = await start(profile);
    await post(url, "/v1/lookup", {});
    expect(fake.effects()).toEqual([]);
  });
});

describe("HttpFakeProvider idempotency (Stripe, spec 4.3)", () => {
  it("replays the original answer for the same key and body, as one effect", async () => {
    const { fake, url } = await start(STRIPE_PROFILE);
    const first = await post(url, "/v1/refunds", { charge: "ch_1" }, { "idempotency-key": "k" });
    const second = await post(url, "/v1/refunds", { charge: "ch_1" }, { "idempotency-key": "k" });
    expect(first.status).toBe(201);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(((await second.json()) as { id: string }).id).toBe(
      ((await first.json()) as { id: string }).id,
    );
    expect(fake.effects()).toHaveLength(1);
    expect(fake.replays()).toHaveLength(1);
  });

  it("answers 400 idempotency_error for the same key with a different body", async () => {
    const { fake, url } = await start(STRIPE_PROFILE);
    await post(url, "/v1/refunds", { charge: "ch_1" }, { "idempotency-key": "k" });
    const other = await post(url, "/v1/refunds", { charge: "ch_2" }, { "idempotency-key": "k" });
    expect(other.status).toBe(400);
    expect(await other.json()).toMatchObject({ error: { type: "idempotency_error" } });
    expect(fake.effects()).toHaveLength(1);
  });

  it("answers 409 to a second request with the same key while the first is running", async () => {
    const { fake, url } = await start(STRIPE_PROFILE);
    const [a, b] = await Promise.all([
      post(url, "/v1/refunds", { charge: "ch_1" }, { "idempotency-key": "k" }),
      post(url, "/v1/refunds", { charge: "ch_1" }, { "idempotency-key": "k" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(fake.effects()).toHaveLength(1);
  });

  it("treats two different keys as two effects", async () => {
    const { fake, url } = await start(STRIPE_PROFILE);
    await post(url, "/v1/refunds", { charge: "ch_1" }, { "idempotency-key": "k1" });
    await post(url, "/v1/refunds", { charge: "ch_1" }, { "idempotency-key": "k2" });
    expect(fake.effects()).toHaveLength(2);
  });

  it("makes a second effect when the server sends no key", async () => {
    const { fake, url } = await start(STRIPE_PROFILE);
    await post(url, "/v1/refunds", { charge: "ch_1" });
    await post(url, "/v1/refunds", { charge: "ch_1" });
    expect(fake.effects()).toHaveLength(2);
  });
});

describe("HttpFakeProvider idempotency (Resend, spec 4.3)", () => {
  it("honours the key on POST /emails and answers 409 on a different payload", async () => {
    const { fake, url } = await start(RESEND_PROFILE);
    await post(url, "/emails", { to: "a" }, { "idempotency-key": "k" });
    const same = await post(url, "/emails", { to: "a" }, { "idempotency-key": "k" });
    expect(same.status).toBe(201);
    const other = await post(url, "/emails", { to: "b" }, { "idempotency-key": "k" });
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ name: "invalid_idempotent_request" });
    expect(fake.effects()).toHaveLength(1);
  });

  it("ignores the key on other endpoints", async () => {
    const { fake, url } = await start(RESEND_PROFILE);
    await post(url, "/contacts", { email: "a" }, { "idempotency-key": "k" });
    await post(url, "/contacts", { email: "a" }, { "idempotency-key": "k" });
    expect(fake.effects()).toHaveLength(2);
  });

  it("E48-STANDIN-1 honours the key on the inbox endpoints Resend documents it for, and marks a replay", async () => {
    const paths = [
      "/inboxes/in_1/drafts",
      "/inboxes/in_1/drafts/dr_1/send",
      "/inboxes/in_1/threads/th_1/emails/em_1/reply",
      "/inboxes/in_1/threads/th_1/emails/em_1/forward",
      "/emails/batch",
    ];
    for (const path of paths) {
      const { fake, url } = await start(RESEND_PROFILE);
      await post(url, path, { text: "a" }, { "idempotency-key": "k" });
      const again = await post(url, path, { text: "a" }, { "idempotency-key": "k" });
      expect(again.headers.get("idempotent-replayed"), path).toBe("true");
      expect(fake.effects(), path).toHaveLength(1);
      // Without a key, a repeat is a second effect.
      await post(url, path, { text: "a" });
      await post(url, path, { text: "a" });
      expect(fake.effects(), path).toHaveLength(3);
    }
  });

  it("E48-STANDIN-2 one key may be used once per endpoint: create a draft, then send it, with the same key", async () => {
    const { fake, url } = await start(RESEND_PROFILE);
    const created = await post(
      url,
      "/inboxes/in_1/drafts",
      { text: "a" },
      { "idempotency-key": "k" },
    );
    expect(created.status).toBeLessThan(300);
    const sent = await post(url, "/inboxes/in_1/drafts/dr_1/send", {}, { "idempotency-key": "k" });
    expect(sent.status).toBeLessThan(300);
    // The whole pair repeated: both replayed, nothing new.
    await post(url, "/inboxes/in_1/drafts", { text: "a" }, { "idempotency-key": "k" });
    await post(url, "/inboxes/in_1/drafts/dr_1/send", {}, { "idempotency-key": "k" });
    expect(fake.effects()).toHaveLength(2);
    expect(fake.replays()).toHaveLength(2);
  });

  it("E48-STANDIN-3 the key stays ignored where Resend documents none (segments, topics, templates)", async () => {
    for (const path of ["/segments", "/topics", "/templates", "/broadcasts", "/api-keys"]) {
      const { fake, url } = await start(RESEND_PROFILE);
      await post(url, path, { name: "a" }, { "idempotency-key": "k" });
      await post(url, path, { name: "a" }, { "idempotency-key": "k" });
      expect(fake.effects(), path).toHaveLength(2);
    }
  });
});

describe("HttpFakeObserver", () => {
  it("attributes effects to the tool that was asked about before they happened", async () => {
    const { fake, url } = await start();
    await post(url, "/before", {});
    const observer = new HttpFakeObserver(() => fake.effects());
    expect(await observer.effects("tool_a")).toEqual([]);
    await post(url, "/a", {});
    expect(await observer.effects("tool_a")).toHaveLength(1);
    expect(await observer.effects("tool_b")).toEqual([]);
    await post(url, "/b", {});
    expect(await observer.effects("tool_b")).toHaveLength(1);
    expect((await observer.effects("tool_b"))[0]?.operation).toBe("tool_b");
  });

  it("can drop effects that are not the tool's own", async () => {
    const { fake, url } = await start();
    const observer = new HttpFakeObserver(
      () => fake.effects(),
      (e) => e.path !== "/login",
    );
    await observer.effects("t");
    await post(url, "/login", {});
    await post(url, "/thing", {});
    expect(await observer.effects("t")).toHaveLength(1);
  });

  it("keeps the address each effect was sent to, and sets aside effects at addresses it is told not to count", async () => {
    const { fake, url } = await start();
    const observer = new HttpFakeObserver(
      () => fake.effects(),
      () => true,
      (e) => e.host === "api.example.test",
    );
    await observer.effects("t");
    await postAs(url, "/orders", "api.example.test");
    await postAs(url, "/envelope", "errors.example.test");
    await postAs(url, "/envelope", "errors.example.test");
    const counted = await observer.effects("t");
    expect(counted).toHaveLength(1);
    expect(counted[0]).toMatchObject({ host: "api.example.test", method: "POST", path: "/orders" });
    const outside = (await observer.outside("t")) ?? [];
    expect(outside).toHaveLength(2);
    expect(outside.map((e) => e.host)).toEqual(["errors.example.test", "errors.example.test"]);
  });
});
