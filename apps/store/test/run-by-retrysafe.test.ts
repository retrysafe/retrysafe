/**
 * "Run by RetrySafe": results RetrySafe produced itself, uploaded with its own report key.
 * Covers the key check, the page and its banner, that no other upload can replace such a result
 * (its report, its display name, its source link), pinned pages by report id, the results list
 * and uploads that race.
 */
import { describe, expect, it } from "vitest";
import { contentReportId } from "../src/handler.ts";
import { duplicatesReport, reportWith, scenario, toolWith, validReport } from "./fixtures.ts";
import { BASE, harness, REPO, REPORT_KEY, T0 } from "./helpers.ts";

type Harness = ReturnType<typeof harness>;

interface Posted {
  status: number;
  id: string;
  body: Record<string, unknown>;
}

async function read(res: Response): Promise<Posted> {
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, id: String(body.id ?? ""), body };
}

const own = async (h: Harness, report: unknown): Promise<Posted> =>
  read(await h.postWithKey(report, REPORT_KEY));
const anon = async (h: Harness, report: unknown): Promise<Posted> => read(await h.post(report));

/** Same server name as validReport, a different result and a different name spelling. */
const hijack = () =>
  reportWith("Example Mail MCP", "DUPLICATES", [
    toolWith("DUPLICATES", [scenario("G", "FAIL", { duplicate: true })]),
  ]);
const renamed = () => ({ ...hijack(), server: { ...hijack().server, name: "example mail mcp" } });

async function page(h: Harness, path = "/report/example-mail-mcp"): Promise<string> {
  return (await h.get(path)).text();
}

/** A server row with the random parts (a signed or anonymous upload's id) swapped for names. */
function shape(h: Harness, ids: Record<string, string>) {
  const r = { ...row(h) };
  for (const [k, v] of Object.entries(r)) {
    const name = Object.entries(ids).find(([, id]) => id === v)?.[0];
    if (name) r[k] = `<${name}>`;
  }
  return r;
}

function row(h: Harness, slug = "example-mail-mcp") {
  return h.db.raw
    .prepare(
      "SELECT display_name, repo_url, latest_report_id, latest_verified_report_id, latest_retrysafe_report_id FROM servers WHERE slug = ?",
    )
    .get(slug) as Record<string, string | null>;
}

describe("the report key", () => {
  it("stores the upload as Run by RetrySafe, with an id made from its content", async () => {
    const h = harness();
    const out = await own(h, validReport());
    expect(out.status).toBe(201);
    expect(out.body.run_by_retrysafe).toBe(true);
    expect(out.body.verified).toBe(false);
    expect(out.id).toMatch(/^rpt_[a-f0-9]{24}$/);
    const stored = (
      h.db.raw.prepare("SELECT scenarios_json FROM reports WHERE id = ?").get(out.id) as {
        scenarios_json: string;
      }
    ).scenarios_json;
    expect(out.id).toBe(await contentReportId(JSON.parse(stored)));
    expect(row(h).latest_retrysafe_report_id).toBe(out.id);
    expect(out.body.report_url).toBe(`${BASE}/report/example-mail-mcp?r=${out.id}`);
    const json = (await (await h.get(`/v1/reports/${out.id}`)).json()) as Record<string, unknown>;
    expect(json.run_by_retrysafe).toBe(true);
    expect(json.unverified_reason).toBeUndefined();
  });

  it("stores the same result once when it is uploaded twice", async () => {
    const h = harness();
    const a = await own(h, validReport());
    h.clock.now += 60_000;
    const b = await own(h, validReport());
    expect(b.id).toBe(a.id);
    expect(b.body.created_at).toBe(a.body.created_at);
    const n = h.db.raw.prepare("SELECT COUNT(*) AS n FROM reports").get() as { n: number };
    expect(n.n).toBe(1);
  });

  it("refuses a wrong key and stores nothing", async () => {
    const h = harness();
    for (const key of ["wrong", `x${REPORT_KEY}`, REPORT_KEY.slice(0, -1), ""]) {
      const res = await h.postWithKey(validReport(), key);
      expect(res.status, key).toBe(401);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "report_key_refused",
      );
    }
    const n = h.db.raw.prepare("SELECT COUNT(*) AS n FROM reports").get() as { n: number };
    expect(n.n).toBe(0);
  });

  it("refuses every key when the Worker holds none", async () => {
    for (const secret of [undefined, ""]) {
      const h = harness({ RETRYSAFE_REPORT_KEY: secret as string });
      for (const key of ["", "anything", "undefined"]) {
        expect((await h.postWithKey(validReport(), key)).status).toBe(401);
      }
      const n = h.db.raw.prepare("SELECT COUNT(*) AS n FROM reports").get() as { n: number };
      expect(n.n).toBe(0);
    }
  });

  it("cannot be claimed by any public header, field or token", async () => {
    const h = harness();
    const attempts: Record<string, string>[] = [
      { "x-retrysafe": "true" },
      { "x-retrysafe-run-by": "retrysafe" },
      { "x-retrysafe-report": REPORT_KEY.replace("test", "other") },
      { authorization: `Bearer ${REPORT_KEY}` },
    ];
    for (const headers of attempts) {
      const res = await h.call(
        new Request(`${BASE}/v1/reports`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ ...validReport(), run_by_retrysafe: true, runByRetrySafe: true }),
        }),
      );
      const out = await read(res);
      // Either stored as an ordinary anonymous upload or refused as invalid: never Run by RetrySafe.
      expect(out.body.run_by_retrysafe).not.toBe(true);
    }
    const n = h.db.raw
      .prepare("SELECT COUNT(*) AS n FROM reports WHERE run_by_retrysafe = 1")
      .get() as { n: number };
    expect(n.n).toBe(0);
    expect(row(h)?.latest_retrysafe_report_id ?? null).toBeNull();
  });
});

describe("the page and its banner", () => {
  it("says Run by RetrySafe and has no red box and no badge", async () => {
    const h = harness();
    await own(h, validReport());
    const html = await page(h);
    expect(html).toContain("Run by RetrySafe.");
    expect(html).toContain("RetrySafe ran this test itself");
    expect(html).not.toContain('class="trust trust-no"');
    expect(html).not.toContain("anyone can upload a report under any name");
    expect(html).not.toContain("nothing proves who");
    expect(html).not.toContain("Add the badge to your README");
    expect(html).not.toContain("/badge/example-mail-mcp.svg");
    expect(html).not.toContain("Source repository");
  });

  it("keeps the red box for an anonymous upload", async () => {
    const h = harness();
    await anon(h, validReport());
    const html = await page(h);
    expect(html).toContain('class="trust trust-no"');
    expect(html).toContain("anyone can upload a report under any name");
    expect(html).not.toContain("Run by RetrySafe.");
  });

  it("does not move the badge", async () => {
    const h = harness();
    await own(h, validReport());
    const badge = await (await h.get("/badge/example-mail-mcp.svg")).text();
    expect(badge).toContain("not verified");
  });
});

describe("nothing else replaces a Run by RetrySafe result", () => {
  it("an anonymous upload changes neither the report nor the name", async () => {
    const h = harness();
    const mine = await own(h, validReport());
    const theirs = await anon(h, renamed());
    expect(theirs.status).toBe(201);
    const r = row(h);
    expect(r.latest_report_id).toBe(mine.id);
    expect(r.latest_retrysafe_report_id).toBe(mine.id);
    expect(r.display_name).toBe("Example Mail MCP");
    const html = await page(h);
    expect(html).toContain("Run by RetrySafe.");
    expect(html).toContain("Safe when the reply is lost");
    expect(html).not.toContain("example mail mcp");
    expect(html).not.toContain('class="trust trust-no"');
    // The other upload is stored and can still be read by its own id.
    expect((await h.get(`/v1/reports/${theirs.id}`)).status).toBe(200);
  });

  it("an upload signed by a GitHub run does not move RetrySafe's own run, pinned page or results row", async () => {
    const h = harness({ REPORT_PUBLISHED: "true" });
    const mine = await own(h, validReport());
    h.clock.now += 60_000;
    const signed = await read(await h.postVerified({ ...renamed() }, REPO, {}));
    expect(signed.body.verified).toBe(true);
    const r = row(h);
    expect(r.latest_report_id).toBe(mine.id);
    expect(r.latest_retrysafe_report_id).toBe(mine.id);
    const pinned = await page(h, `/report/example-mail-mcp?r=${mine.id}`);
    expect(pinned).toContain("Run by RetrySafe.");
    expect(pinned).not.toContain("acme/example-mail-mcp");
    expect(pinned).not.toContain("Source repository");
    const results = await (await h.get("/results")).text();
    expect(results).toContain(`href="/report/example-mail-mcp?r=${mine.id}"`);
    expect(results).toContain("Example Mail MCP");
    expect(results).not.toContain("example mail mcp");
  });

  it("an upload made before RetrySafe's own does not stop it", async () => {
    const h = harness();
    await anon(h, renamed());
    await h.postVerified({ ...hijack() }, REPO, {});
    h.clock.now += 60_000;
    const mine = await own(h, validReport({ generatedAt: new Date(h.clock.now).toISOString() }));
    const r = row(h);
    expect(r.latest_report_id).toBe(mine.id);
    expect(r.latest_retrysafe_report_id).toBe(mine.id);
    expect(await page(h)).toContain("Run by RetrySafe.");
  });

  it("a later upload with the key replaces it", async () => {
    const h = harness();
    await own(h, validReport());
    const next = await own(h, hijack());
    expect(row(h).latest_retrysafe_report_id).toBe(next.id);
    expect(await page(h)).toContain("Repeats");
  });

  it("many anonymous uploads in a row change nothing", async () => {
    const h = harness();
    const mine = await own(h, validReport());
    for (let i = 0; i < 5; i++) {
      await anon(h, i % 2 === 0 ? renamed() : duplicatesReport());
    }
    expect(row(h).latest_report_id).toBe(mine.id);
    expect(row(h).display_name).toBe("Example Mail MCP");
  });
});

describe("uploads that race", () => {
  it("an anonymous upload and RetrySafe's own, in either order, leave RetrySafe's result", async () => {
    for (const order of ["anon-first", "own-first"] as const) {
      const h = harness();
      const jobs =
        order === "anon-first"
          ? [anon(h, renamed()), own(h, validReport())]
          : [own(h, validReport()), anon(h, renamed())];
      const done = await Promise.all(jobs);
      const mine = done.find((d) => d.body.run_by_retrysafe === true);
      expect(mine, order).toBeDefined();
      const r = row(h);
      expect(r.latest_report_id, order).toBe(mine?.id);
      expect(r.latest_retrysafe_report_id, order).toBe(mine?.id);
      expect(r.display_name, order).toBe("Example Mail MCP");
      expect(await page(h), order).toContain("Run by RetrySafe.");
    }
  });

  it("a signed upload and RetrySafe's own, together, store the same result in every order", async () => {
    const stored: Record<string, Record<string, string | null>> = {};
    for (const order of ["signed-first", "own-first"] as const) {
      const h = harness();
      const signed = () => h.postVerified({ ...renamed() }, REPO, {}).then(read);
      const done = await Promise.all(
        order === "signed-first"
          ? [signed(), own(h, validReport())]
          : [own(h, validReport()), signed()],
      );
      const mine = done.find((d) => d.body.run_by_retrysafe === true);
      const r = row(h);
      expect(r.latest_report_id, order).toBe(mine?.id);
      expect(r.latest_retrysafe_report_id, order).toBe(mine?.id);
      expect(r.latest_verified_report_id, order).toBe(done.find((d) => d !== mine)?.id);
      stored[order] = shape(h, {
        own: mine?.id ?? "",
        signed: done.find((d) => d !== mine)?.id ?? "",
      });
    }
    // Same server row in both orders: the name and source link come from the signed run, whichever
    // landed first.
    expect(stored["signed-first"]).toEqual(stored["own-first"]);
    expect(stored["own-first"]?.display_name).toBe("example mail mcp");
    expect(stored["own-first"]?.repo_url).toBe(`https://github.com/${REPO}`);
  });

  it("a signed run and RetrySafe's own in sequence, in both orders, leave the same server row", async () => {
    const rows: Record<string, Record<string, string | null>> = {};
    for (const order of ["signed-first", "own-first"] as const) {
      const h = harness();
      const signed = () => h.postVerified({ ...renamed() }, REPO, {}).then(read);
      let mine: Posted;
      let theirs: Posted;
      if (order === "signed-first") {
        theirs = await signed();
        mine = await own(h, validReport());
      } else {
        mine = await own(h, validReport());
        theirs = await signed();
      }
      rows[order] = shape(h, { own: mine.id, signed: theirs.id });
    }
    expect(rows["signed-first"]).toEqual(rows["own-first"]);
  });

  it("a flood of anonymous uploads racing one upload with the key never wins", async () => {
    const h = harness({ RATE_LIMIT_MAX: "1000" });
    const jobs: Promise<Posted>[] = [];
    for (let i = 0; i < 10; i++) {
      jobs.push(anon(h, i % 2 === 0 ? renamed() : duplicatesReport()));
      if (i === 4) jobs.push(own(h, validReport()));
    }
    const done = await Promise.all(jobs);
    const mine = done.find((d) => d.body.run_by_retrysafe === true);
    expect(row(h).latest_report_id).toBe(mine?.id);
    expect(row(h).display_name).toBe("Example Mail MCP");
  });

  it("two uploads with the key at once leave exactly one latest result", async () => {
    const h = harness();
    const [a, b] = await Promise.all([own(h, validReport()), own(h, hijack())]);
    const latest = row(h).latest_retrysafe_report_id;
    expect([a.id, b.id]).toContain(latest);
    expect(row(h).latest_report_id).toBe(latest);
  });
});

describe("pages pinned by report id", () => {
  it("shows exactly that report, whatever came after", async () => {
    const h = harness();
    const first = await own(h, validReport());
    const second = await own(h, hijack());
    await anon(h, renamed());
    const pinned = await page(h, `/report/example-mail-mcp?r=${first.id}`);
    expect(pinned).toContain("Safe when the reply is lost");
    expect(pinned).toContain("Run by RetrySafe.");
    const later = await page(h, `/report/example-mail-mcp?r=${second.id}`);
    expect(later).toContain("Repeats");
    // Without a pin the page shows the latest.
    expect(await page(h)).toContain("Repeats");
  });

  it("is not found for another server's id, an unknown id or a malformed one", async () => {
    const h = harness();
    await own(h, validReport());
    const other = await own(h, duplicatesReport());
    for (const r of [other.id, "rpt_000000000000000000000000", "nope", "rpt_ABC", ""]) {
      const res = await h.get(`/report/example-mail-mcp?r=${r}`);
      expect(res.status, r).toBe(404);
    }
  });

  it("RD limit 2: a pinned link shows the upload it names", async () => {
    // A link that names a report id shows that exact report at the server's address, whoever sent
    // it. The box at the top says who ran it, and an anonymous upload is never "Run by RetrySafe".
    const h = harness();
    await own(h, validReport());
    const theirs = await anon(h, renamed());
    const html = await page(h, `/report/example-mail-mcp?r=${theirs.id}`);
    expect(html).toContain("example mail mcp");
    expect(html).toContain('class="trust trust-no"');
    expect(html).not.toContain("Run by RetrySafe.");
  });

  it("shows an anonymous report by its id with the red box", async () => {
    const h = harness();
    await own(h, validReport());
    const theirs = await anon(h, renamed());
    const html = await page(h, `/report/example-mail-mcp?r=${theirs.id}`);
    expect(html).toContain('class="trust trust-no"');
    expect(html).not.toContain("Run by RetrySafe.");
  });
});

describe("a server's own page: the run that ran later of RetrySafe's run and the signed run", () => {
  // Each report says when it ran (generatedAt). The page compares those, not the upload times.
  const iso = (ms: number) => new Date(ms).toISOString();
  // The signed run's token is minted for the harness clock's present moment.
  const signedRan = (h: Harness, ranMs: number) => {
    const nowSec = Math.floor(h.clock.now / 1000);
    return h
      .postVerified({ ...renamed(), generatedAt: iso(ranMs) }, REPO, {
        claims: { iat: nowSec, nbf: nowSec, exp: nowSec + 600 },
      })
      .then(read);
  };
  const mineRan = (h: Harness, ranMs: number) => own(h, validReport({ generatedAt: iso(ranMs) }));
  const MIN = 60_000;

  it("shows RetrySafe's run when it ran later, and links to the signed run", async () => {
    const h = harness();
    const signed = await signedRan(h, T0);
    h.clock.now += MIN;
    const mine = await mineRan(h, T0 + MIN);
    const html = await page(h);
    expect(html).toContain("Run by RetrySafe.");
    expect(html).toContain("Safe when the reply is lost");
    expect(html).toContain(`/report/example-mail-mcp?r=${signed.id}`);
    expect(html).toContain(
      "A run signed by the server&#39;s own GitHub repository is also on file",
    );
    expect(mine.id).not.toBe(signed.id);
  });

  it("shows the signed run when it ran later, and links to RetrySafe's run", async () => {
    const h = harness();
    const mine = await mineRan(h, T0);
    h.clock.now += MIN;
    await signedRan(h, T0 + MIN);
    const html = await page(h);
    expect(html).toContain("Verified.");
    expect(html).not.toContain("Run by RetrySafe.");
    expect(html).toContain(`/report/example-mail-mcp?r=${mine.id}`);
    expect(html).toContain("A run by RetrySafe is also on file");
  });

  it("goes by when each ran, not when each was uploaded, in both upload orders", async () => {
    // RetrySafe's run is the older one (ran at T0) but is uploaded last, an hour later.
    const signedFirst = harness();
    signedFirst.clock.now = T0 + 30 * MIN;
    const s1 = await signedRan(signedFirst, T0 + 30 * MIN);
    signedFirst.clock.now = T0 + 60 * MIN;
    const m1 = await mineRan(signedFirst, T0);
    const minesFirst = harness();
    minesFirst.clock.now = T0 + 30 * MIN;
    const m2 = await mineRan(minesFirst, T0);
    minesFirst.clock.now = T0 + 60 * MIN;
    const s2 = await signedRan(minesFirst, T0 + 30 * MIN);
    for (const [h, signed, mine] of [
      [signedFirst, s1, m1],
      [minesFirst, s2, m2],
    ] as const) {
      const html = await page(h);
      expect(html).toContain("Verified.");
      expect(html).not.toContain("Run by RetrySafe.");
      expect(html).toContain(`/report/example-mail-mcp?r=${mine.id}`);
      expect(html).not.toContain(`/report/example-mail-mcp?r=${signed.id}`);
    }
  });

  it("shows RetrySafe's run when it ran later, even though the signed run was uploaded last", async () => {
    // The signed run ran at T0 and is uploaded at T0 + 60 minutes; RetrySafe's ran at T0 + 30.
    for (const mineFirst of [true, false]) {
      const h = harness();
      h.clock.now = T0 + 30 * MIN;
      if (mineFirst) await mineRan(h, T0 + 30 * MIN);
      h.clock.now = T0 + 60 * MIN;
      const signed = await signedRan(h, T0);
      if (!mineFirst) {
        h.clock.now = T0 + 90 * MIN;
        await mineRan(h, T0 + 30 * MIN);
      }
      const html = await page(h);
      expect(html).toContain("Run by RetrySafe.");
      expect(html).toContain(`/report/example-mail-mcp?r=${signed.id}`);
    }
  });

  it("does not let a report claim a run time later than its upload", async () => {
    const h = harness();
    await signedRan(h, T0);
    h.clock.now += MIN;
    // Says it ran a day ahead; counts as run when it was uploaded, which is still later.
    await mineRan(h, T0 + 24 * 60 * MIN);
    expect(await page(h)).toContain("Run by RetrySafe.");
    const h2 = harness();
    await mineRan(h2, T0 + 24 * 60 * MIN);
    h2.clock.now += MIN;
    await signedRan(h2, T0 + MIN);
    expect(await page(h2)).toContain("Verified.");
  });

  it("falls back to the upload time when a report has no usable run time", async () => {
    for (const mineFirst of [true, false]) {
      const h = harness();
      const up = async (which: "mine" | "signed") => {
        const res = which === "mine" ? await mineRan(h, T0) : await signedRan(h, T0);
        h.db.raw
          .prepare(
            "UPDATE reports SET scenarios_json = json_remove(scenarios_json, '$.generated_at') WHERE id = ?",
          )
          .run(res.id);
      };
      await up(mineFirst ? "mine" : "signed");
      h.clock.now += MIN;
      await up(mineFirst ? "signed" : "mine");
      const html = await page(h);
      expect(html).toContain(mineFirst ? "Verified." : "Run by RetrySafe.");
    }
  });

  it("keeps the badge on the signed run, and the article and results on RetrySafe's runs", async () => {
    const h = harness({ REPORT_PUBLISHED: "true" });
    const mine = await own(h, validReport());
    h.clock.now += 60_000;
    await h.postVerified(
      reportWith("Example Mail MCP", "DUPLICATES", [
        toolWith("DUPLICATES", [scenario("G", "FAIL", { duplicate: true })]),
      ]),
      REPO,
      {},
    );
    // The page now leads with the signed run, the badge follows it, and /results is unchanged.
    expect(await page(h)).toContain("Verified.");
    // By value: the badge says what the signed run found (duplicates), not RetrySafe's run (safe).
    const signedOnly = harness();
    await signedOnly.postVerified(
      reportWith("Example Mail MCP", "DUPLICATES", [
        toolWith("DUPLICATES", [scenario("G", "FAIL", { duplicate: true })]),
      ]),
      REPO,
      {},
    );
    const mineOnly = harness();
    await own(mineOnly, validReport());
    const badge = await (await h.get("/badge/example-mail-mcp.svg")).text();
    expect(badge).toBe(await (await signedOnly.get("/badge/example-mail-mcp.svg")).text());
    expect(badge).not.toBe(await (await mineOnly.get("/badge/example-mail-mcp.svg")).text());
    expect(badge).not.toContain("not verified");
    const results = await (await h.get("/results")).text();
    expect(results).toContain(`href="/report/example-mail-mcp?r=${mine.id}"`);
    // The pinned link still shows RetrySafe's run.
    const pinned = await page(h, `/report/example-mail-mcp?r=${mine.id}`);
    expect(pinned).toContain("Run by RetrySafe.");
    expect(pinned).toContain("Safe when the reply is lost");
  });
});

describe("the results list", () => {
  it("lists only Run by RetrySafe results, each linked by id, and no one else's uploads", async () => {
    const h = harness({ REPORT_PUBLISHED: "true" });
    await anon(h, duplicatesReport());
    await h.postVerified(
      reportWith("Signed MCP", "SAFE", [toolWith("SAFE", [scenario("A", "PASS")])]),
    );
    const mine = await own(h, validReport());
    await anon(h, renamed());
    const html = await (await h.get("/results")).text();
    expect(html).toContain(`href="/report/example-mail-mcp?r=${mine.id}"`);
    expect(html).toContain("Run by RetrySafe");
    expect(html).not.toContain("Dupe MCP");
    expect(html).not.toContain("Signed MCP");
    expect(html).not.toContain("Unverified");
    expect(html).not.toContain("example mail mcp");
    expect(html.match(/<th scope="row">/g)?.length).toBe(1);
  });

  it("is empty until RetrySafe uploads, however many others have", async () => {
    const h = harness({ REPORT_PUBLISHED: "true" });
    for (let i = 0; i < 3; i++) await anon(h, duplicatesReport());
    expect(await (await h.get("/results")).text()).toContain(
      "No server results have been published yet.",
    );
  });

  it("is unchanged by later uploads of any kind", async () => {
    const h = harness({ REPORT_PUBLISHED: "true" });
    await own(h, validReport());
    const before = await (await h.get("/results")).text();
    await anon(h, renamed());
    await h.postVerified({ ...renamed() }, REPO, {});
    expect(await (await h.get("/results")).text()).toBe(before);
  });
});
