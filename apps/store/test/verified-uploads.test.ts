/**
 * Signed badge uploads. Only an upload signed by a GitHub Actions run in the server's own
 * repository sets a server's public badge. Everything here runs offline: a local RSA key pair
 * stands in for GitHub's signing key and a local key set stands in for GitHub's JWKS.
 */
import { describe, expect, it, vi } from "vitest";
import { createGithubJwksSource, GITHUB_OIDC_ISSUER } from "../src/oidc.ts";
import { reportWith, scenario, toolWith, validReport } from "./fixtures.ts";
import { harness, REPO } from "./helpers.ts";
import {
  brokenJwks,
  FORGER_KEY,
  GITHUB_KEY,
  makeKey,
  mintToken,
  NOW_SECONDS,
  staticJwks,
  TEST_AUDIENCE,
} from "./oidc-helpers.ts";

type Harness = ReturnType<typeof harness>;

interface Ingested {
  status: number;
  id: string;
  verified: boolean;
  reason: string | undefined;
}

async function ingested(res: Response): Promise<Ingested> {
  const body = (await res.json()) as {
    id: string;
    verified: boolean;
    unverified_reason?: string;
  };
  return {
    status: res.status,
    id: body.id,
    verified: body.verified,
    reason: body.unverified_reason,
  };
}

const SAFE = () => validReport(); // "Example Mail MCP", SAFE
const DUPES = () =>
  reportWith("Example Mail MCP", "DUPLICATES", [
    toolWith("DUPLICATES", [scenario("A", "PASS"), scenario("G", "FAIL", { duplicate: true })]),
  ]);

/** Post a report that names REPO, with a token minted by `mint`. */
async function postSigned(
  h: Harness,
  report: unknown,
  mint: Parameters<typeof mintToken>[1] = {},
  tokenRepository: string = REPO,
  reportRepository: string | null = REPO,
): Promise<Ingested> {
  const body =
    reportRepository === null
      ? report
      : { ...(report as Record<string, unknown>), repository: reportRepository };
  return ingested(await h.postWithToken(body, await mintToken(tokenRepository, mint)));
}

async function badgeText(h: Harness): Promise<string> {
  return (await h.get("/badge/example-mail-mcp.svg")).text();
}

describe("a valid token for the repository the report names", () => {
  it("sets the badge, the page and the repository binding", async () => {
    const h = harness();
    const out = await postSigned(h, DUPES());
    expect(out.status).toBe(201);
    expect(out.verified).toBe(true);
    expect(out.reason).toBeUndefined();
    expect(await badgeText(h)).toContain("duplicates on lost response");

    const page = await (await h.get("/report/example-mail-mcp")).text();
    expect(page).toContain("Verified.");
    expect(page).toContain("acme/example-mail-mcp");
    expect(page).toContain("Repeats an action when the reply is lost");
    expect(page).not.toContain("Unverified: anyone can upload");
    expect(page).toContain('href="https://github.com/acme/example-mail-mcp"');

    const server = h.db.raw.prepare("SELECT * FROM servers").get() as Record<string, string>;
    expect(server.repository).toBe("acme/example-mail-mcp");
    expect(server.latest_verified_report_id).toBe(out.id);

    const stored = (await (await h.get(`/v1/reports/${out.id}`)).json()) as Record<string, unknown>;
    expect(stored).toMatchObject({ verified: true, run_id: "9876543210" });
    expect(String(stored.workflow_ref)).toContain(".github/workflows/test.yml");
  });

  it("compares the repository without regard to case", async () => {
    const h = harness();
    const out = await postSigned(h, SAFE(), {}, "Acme/Example-Mail-MCP", "acme/example-mail-mcp");
    expect(out.verified).toBe(true);
    // The same repository in another spelling later is the same repository.
    const again = await postSigned(
      h,
      DUPES(),
      {},
      "ACME/EXAMPLE-MAIL-MCP",
      "acme/Example-Mail-Mcp",
    );
    expect(again.verified).toBe(true);
    expect(await badgeText(h)).toContain("duplicates on lost response");
  });

  it("keeps the raw token out of the database, the replies and the logs", async () => {
    const h = harness();
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    try {
      const token = await mintToken(REPO);
      const res = await h.postWithToken({ ...SAFE(), repository: REPO }, token);
      const replyText = await res.text();
      expect(res.status).toBe(201);
      const everything = JSON.stringify([
        replyText,
        h.db.raw.prepare("SELECT * FROM reports").all(),
        h.db.raw.prepare("SELECT * FROM servers").all(),
        h.db.raw.prepare("SELECT * FROM rate_limits").all(),
        await (await h.get("/report/example-mail-mcp")).text(),
      ]);
      const [header, payload, signature] = token.split(".");
      for (const part of [token, header, payload, signature]) {
        expect(everything).not.toContain(part);
      }
      const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
      expect(logged).not.toContain(payload ?? "x");
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});

describe("a token that does not verify leaves the upload unverified", () => {
  const baseline = async (): Promise<Harness> => {
    const h = harness();
    const first = await postSigned(h, SAFE());
    expect(first.verified).toBe(true);
    return h;
  };

  /** The upload is stored, says why it is unverified, and the badge stays on the earlier result. */
  async function expectUnverified(h: Harness, out: Ingested, reasonPart: string): Promise<void> {
    expect(out.status).toBe(201);
    expect(out.verified).toBe(false);
    expect(out.reason).toContain(reasonPart);
    expect(await badgeText(h)).toContain("safe on lost response");
    const row = h.db.raw
      .prepare("SELECT verified, verification_reason FROM reports WHERE id = ?")
      .get(out.id) as { verified: number; verification_reason: string };
    expect(row.verified).toBe(0);
    expect(row.verification_reason).toContain(reasonPart);
  }

  it("signed by a different key (a forged token)", async () => {
    const h = await baseline();
    // Same key id as GitHub's, so the lookup succeeds and only the signature is wrong.
    const out = await postSigned(h, DUPES(), { key: FORGER_KEY });
    await expectUnverified(h, out, "signature does not match");
  });

  it("naming a key id that GitHub does not publish", async () => {
    const h = await baseline();
    const stranger = await makeKey("not-a-github-key");
    const out = await postSigned(h, DUPES(), { key: stranger });
    await expectUnverified(h, out, "key GitHub does not publish");
  });

  it("with no key id at all", async () => {
    const h = await baseline();
    const out = await postSigned(h, DUPES(), { header: { kid: undefined } });
    await expectUnverified(h, out, "names no signing key");
  });

  it("for a different repository than the one the report names", async () => {
    const h = await baseline();
    const out = await postSigned(h, DUPES(), {}, "mallory/other-repo", REPO);
    await expectUnverified(h, out, "different repository than the one the report names");
  });

  it("when the report does not name its repository at all", async () => {
    const h = await baseline();
    const out = await postSigned(h, DUPES(), {}, REPO, null);
    await expectUnverified(h, out, "does not name its repository");
  });

  it("that has expired", async () => {
    const h = await baseline();
    const out = await postSigned(h, DUPES(), {
      claims: { iat: NOW_SECONDS - 7200, nbf: NOW_SECONDS - 7200, exp: NOW_SECONDS - 3600 },
    });
    await expectUnverified(h, out, "expired");
  });

  it("with no expiry", async () => {
    const h = await baseline();
    const out = await postSigned(h, DUPES(), { claims: { exp: undefined } });
    await expectUnverified(h, out, "no expiry");
  });

  it("that is not valid yet", async () => {
    const h = await baseline();
    const out = await postSigned(h, DUPES(), {
      claims: { nbf: NOW_SECONDS + 3600, iat: NOW_SECONDS + 3600, exp: NOW_SECONDS + 7200 },
    });
    await expectUnverified(h, out, "not valid yet");
  });

  it("from a different issuer", async () => {
    const h = await baseline();
    const out = await postSigned(h, DUPES(), { claims: { iss: "https://evil.example" } });
    await expectUnverified(h, out, "not issued by GitHub Actions");
    const lookalike = await postSigned(h, DUPES(), { claims: { iss: `${GITHUB_OIDC_ISSUER}/` } });
    await expectUnverified(h, lookalike, "not issued by GitHub Actions");
  });

  it("for a different audience", async () => {
    const h = await baseline();
    const out = await postSigned(h, DUPES(), { claims: { aud: "https://other-store.example" } });
    await expectUnverified(h, out, "different audience");
  });

  it("with the algorithm set to none", async () => {
    const h = await baseline();
    // The usual form of an unsigned token has an empty signature part.
    const bare = await postSigned(h, DUPES(), { signature: "none" });
    await expectUnverified(h, bare, "not a signed token");
    // And one that dresses up as signed: the algorithm is refused before any key is looked at.
    const dressed = await postSigned(h, DUPES(), { signature: "none-with-signature" });
    await expectUnverified(h, dressed, "not signed with RS256");
    // So is "alg": "none" in a different case.
    const cased = await postSigned(h, DUPES(), {
      signature: "none-with-signature",
      header: { alg: "None" },
    });
    await expectUnverified(h, cased, "not signed with RS256");
  });

  it("signed with HS256 using the public key as the secret", async () => {
    const h = await baseline();
    const out = await postSigned(h, DUPES(), { signature: "hs256" });
    await expectUnverified(h, out, "not signed with RS256");
  });

  it("that claims RS256 but is not a token at all", async () => {
    const h = await baseline();
    for (const junk of [
      "abc",
      "a.b",
      "a.b.c.d",
      "....",
      "eyJhbGciOiJSUzI1NiJ9.e30.",
      "%%%.%%%.%%%",
    ]) {
      const res = await h.postWithToken({ ...DUPES(), repository: REPO }, junk);
      const out = await ingested(res);
      await expectUnverified(h, out, "");
    }
  });

  it("sent as something other than a Bearer token", async () => {
    const h = await baseline();
    const token = await mintToken(REPO);
    const res = await h.call(
      new Request("https://store.test/v1/reports", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Basic ${token}` },
        body: JSON.stringify({ ...DUPES(), repository: REPO }),
      }),
    );
    await expectUnverified(h, await ingested(res), "not a Bearer");
  });

  it("when GitHub's keys cannot be fetched: stored, unverified", async () => {
    const h = await baseline();
    h.jwks.source = brokenJwks();
    const out = await postSigned(h, DUPES());
    await expectUnverified(h, out, "could not be fetched");
    expect(h.db.raw.prepare("SELECT COUNT(*) AS n FROM reports").get()).toEqual({ n: 2 });
  });

  it("allows a minute of clock skew, and no more", async () => {
    const h = harness();
    const ok = await postSigned(h, SAFE(), { claims: { exp: NOW_SECONDS - 30 } });
    expect(ok.verified).toBe(true);
    const late = await postSigned(h, DUPES(), { claims: { exp: NOW_SECONDS - 120 } });
    expect(late.verified).toBe(false);
    const early = await postSigned(h, DUPES(), {
      claims: { nbf: NOW_SECONDS + 30, iat: NOW_SECONDS + 30 },
    });
    expect(early.verified).toBe(true);
  });
});

describe("the audience", () => {
  it("defaults to the store's public base URL", async () => {
    const h = harness({ PUBLIC_BASE_URL: "https://retrysafe.com/" });
    const wrong = await postSigned(h, SAFE(), { claims: { aud: TEST_AUDIENCE } });
    expect(wrong.verified).toBe(false);
    const right = await postSigned(h, SAFE(), { claims: { aud: "https://retrysafe.com" } });
    expect(right.verified).toBe(true);
  });

  it("is set by OIDC_AUDIENCE when that is configured", async () => {
    const h = harness({
      PUBLIC_BASE_URL: "https://retrysafe.com",
      OIDC_AUDIENCE: "retrysafe-store",
    });
    expect(
      (await postSigned(h, SAFE(), { claims: { aud: "https://retrysafe.com" } })).verified,
    ).toBe(false);
    expect((await postSigned(h, SAFE(), { claims: { aud: "retrysafe-store" } })).verified).toBe(
      true,
    );
  });
});

describe("a server name is bound to the first verified repository", () => {
  it("refuses a second repository, and says why", async () => {
    const h = harness();
    const first = await postSigned(h, SAFE());
    expect(first.verified).toBe(true);

    // A different repository, with a perfectly good token of its own, names the same server.
    const second = await postSigned(
      h,
      DUPES(),
      {},
      "mallory/example-mail-mcp",
      "mallory/example-mail-mcp",
    );
    expect(second.status).toBe(201);
    expect(second.verified).toBe(false);
    expect(second.reason).toContain("already tied to a different repository");

    expect(await badgeText(h)).toContain("safe on lost response");
    const server = h.db.raw.prepare("SELECT * FROM servers").get() as Record<string, string>;
    expect(server.repository).toBe("acme/example-mail-mcp");
    expect(server.latest_verified_report_id).toBe(first.id);
    expect(server.latest_report_id).toBe(second.id);
    expect(server.repo_url).toBe("https://github.com/acme/example-mail-mcp");
    const page = await (await h.get("/report/example-mail-mcp")).text();
    expect(page).toContain("A newer upload is unverified");
    // The stored row for the refused upload is unverified and carries no workflow or run.
    const row = h.db.raw.prepare("SELECT * FROM reports WHERE id = ?").get(second.id) as Record<
      string,
      unknown
    >;
    expect(row).toMatchObject({ verified: 0, workflow_ref: null, run_id: null });
  });

  it("lets the bound repository keep updating the badge", async () => {
    const h = harness();
    await postSigned(h, SAFE());
    const later = await postSigned(h, DUPES());
    expect(later.verified).toBe(true);
    expect(await badgeText(h)).toContain("duplicates on lost response");
  });

  /**
   * Make another upload land at an exact point inside this one, as two jobs uploading at the same
   * moment do on D1, where each step of an upload is a separate round trip. `before-batch`: the
   * other upload is written after this upload's checks and before its writes. `before-settle`: the
   * other upload is written after this upload's writes and before it re-reads the binding.
   */
  function interleave(
    h: Harness,
    point: "before-batch" | "before-settle",
    other: () => Promise<unknown>,
  ): void {
    const real = h.env.DB;
    let fired = false;
    const fire = async () => {
      if (fired) return;
      fired = true;
      await other();
    };
    const wrap = (statement: ReturnType<typeof real.prepare>): ReturnType<typeof real.prepare> => ({
      bind: (...values) => wrap(statement.bind(...values)),
      first: async (...rest) => {
        await fire();
        return statement.first(...rest);
      },
      all: (...rest) => statement.all(...rest),
      run: (...rest) => statement.run(...rest),
    });
    h.env.DB = {
      prepare: (sql) => {
        const statement = real.prepare(sql);
        return point === "before-settle" && sql.includes("latest_verified_report_id AS latest")
          ? wrap(statement)
          : statement;
      },
      batch: async (statements) => {
        if (point === "before-batch") await fire();
        return real.batch(statements);
      },
    };
  }

  it("two jobs of the SAME repository uploading together for an unbound name are both verified", async () => {
    const h = harness();
    // The second job's upload is written between the first job's writes and its re-read.
    let second: Ingested | undefined;
    interleave(h, "before-settle", async () => {
      second = await postSigned(h, DUPES());
    });
    const first = await postSigned(h, SAFE());
    expect(second?.verified).toBe(true);
    expect(first.verified).toBe(true);
    expect(first.reason).toBeUndefined();
    const rows = h.db.raw.prepare("SELECT id, verified, verification_reason FROM reports").all();
    expect(rows).toHaveLength(2);
    for (const row of rows as Array<{ verified: number; verification_reason: string | null }>) {
      expect(row.verified).toBe(1);
      expect(row.verification_reason).toBeNull();
    }
    const server = h.db.raw.prepare("SELECT * FROM servers").get() as Record<string, string>;
    expect(server.repository).toBe("acme/example-mail-mcp");
    expect(server.latest_verified_report_id).toBe(second?.id);
  });

  it("the same repository written in another case is the same repository in that race", async () => {
    const h = harness();
    let second: Ingested | undefined;
    interleave(h, "before-settle", async () => {
      second = await postSigned(h, DUPES(), {}, "ACME/Example-Mail-MCP", "ACME/Example-Mail-MCP");
    });
    const first = await postSigned(h, SAFE());
    expect(second?.verified).toBe(true);
    expect(first.verified).toBe(true);
  });

  it("a job of a DIFFERENT repository that loses the race for an unbound name is still refused, and says why", async () => {
    const h = harness();
    // Mallory's upload is written between this upload's checks and its writes, so it binds first.
    let mallory: Ingested | undefined;
    interleave(h, "before-batch", async () => {
      mallory = await postSigned(
        h,
        DUPES(),
        {},
        "mallory/example-mail-mcp",
        "mallory/example-mail-mcp",
      );
    });
    const loser = await postSigned(h, SAFE());
    expect(mallory?.verified).toBe(true);
    expect(loser.verified).toBe(false);
    expect(loser.reason).toContain("already tied to a different repository");
    const row = h.db.raw.prepare("SELECT * FROM reports WHERE id = ?").get(loser.id) as Record<
      string,
      unknown
    >;
    expect(row).toMatchObject({ verified: 0, workflow_ref: null, run_id: null });
    const server = h.db.raw.prepare("SELECT repository FROM servers").get() as {
      repository: string;
    };
    expect(server.repository).toBe("mallory/example-mail-mcp");
  });

  it("binds on the first verified upload even when anonymous uploads came first", async () => {
    const h = harness();
    expect((await h.post(DUPES())).status).toBe(201);
    expect(await badgeText(h)).toContain("not verified");
    const out = await postSigned(h, SAFE());
    expect(out.verified).toBe(true);
    expect(await badgeText(h)).toContain("safe on lost response");
  });

  it("does not let a failed or anonymous upload bind the name", async () => {
    const h = harness();
    await postSigned(
      h,
      SAFE(),
      { key: FORGER_KEY },
      "mallory/example-mail-mcp",
      "mallory/example-mail-mcp",
    );
    await h.post(SAFE());
    const server = h.db.raw.prepare("SELECT repository FROM servers").get() as {
      repository: string | null;
    };
    expect(server.repository).toBeNull();
    // So the real repository can still claim it.
    expect((await postSigned(h, SAFE())).verified).toBe(true);
  });

  it("does not let an unverified upload change the name the page shows", async () => {
    const h = harness();
    await postSigned(h, SAFE());
    await h.post(
      reportWith("EXAMPLE   MAIL   MCP", "SAFE", [toolWith("SAFE", [scenario("A", "PASS")])]),
    );
    // "EXAMPLE   MAIL   MCP" makes the same page address but a different display name.
    const row = h.db.raw.prepare("SELECT display_name FROM servers").get() as {
      display_name: string;
    };
    expect(row.display_name).toBe("Example Mail MCP");
  });
});

describe("the repository field in a report", () => {
  it("is optional, and a report without it is still accepted", async () => {
    const h = harness();
    const res = await h.post(SAFE());
    expect(res.status).toBe(201);
    const stored = h.db.raw.prepare("SELECT repository FROM reports").get() as {
      repository: string | null;
    };
    expect(stored.repository).toBeNull();
  });

  it("must look like owner/name, and nothing else", async () => {
    const h = harness();
    for (const bad of ["acme", "acme/", "/x", "a/b/c", "acme/re po", "https://github.com/a/b", 5]) {
      const res = await h.post({ ...SAFE(), repository: bad });
      expect(res.status, String(bad)).toBe(422);
    }
    expect((await h.post({ ...SAFE(), repository: "acme/example-mail-mcp" })).status).toBe(201);
  });
});

describe("the GitHub key set", () => {
  const keySet = (keys: unknown[]) => JSON.stringify({ keys });
  const publicKey = async (kid: string) => {
    const key = await makeKey(kid);
    return { kty: "RSA", use: "sig", alg: "RS256", kid, n: key.jwk.n, e: key.jwk.e };
  };

  it("is fetched once and cached, with no network in these tests", async () => {
    const calls: string[] = [];
    const source = createGithubJwksSource(async (url) => {
      calls.push(url);
      return new Response(keySet([await publicKey("k1")]));
    });
    const t0 = Date.UTC(2026, 9, 12);
    await source.getKeys(t0, false);
    await source.getKeys(t0 + 10 * 60_000, false);
    expect(calls).toEqual(["https://token.actions.githubusercontent.com/.well-known/jwks"]);
    await source.getKeys(t0 + 2 * 3600_000, false);
    expect(calls).toHaveLength(2);
  });

  it("refetches for an unknown key id, but not more than once a minute", async () => {
    let calls = 0;
    const source = createGithubJwksSource(async () => {
      calls += 1;
      return new Response(keySet([await publicKey("k1")]));
    });
    const t0 = Date.UTC(2026, 9, 12);
    await source.getKeys(t0, false);
    await source.getKeys(t0 + 1000, true);
    expect(calls).toBe(1); // too soon after the first fetch
    await source.getKeys(t0 + 61_000, true);
    expect(calls).toBe(2);
  });

  it("keeps using an older copy for a while when GitHub cannot be reached", async () => {
    let fail = false;
    const source = createGithubJwksSource(async () => {
      if (fail) throw new Error("down");
      return new Response(keySet([await publicKey("k1")]));
    });
    const t0 = Date.UTC(2026, 9, 12);
    await source.getKeys(t0, false);
    fail = true;
    expect((await source.getKeys(t0 + 2 * 3600_000, false)).map((k) => k.kid)).toEqual(["k1"]);
    await expect(source.getKeys(t0 + 48 * 3600_000, false)).rejects.toThrow();
  });

  it("throws, and keeps nothing, for a reply that has no usable keys", async () => {
    const weak = { kty: "RSA", kid: "short", n: "AQAB", e: "AQAB" };
    const source = createGithubJwksSource(async () => new Response(keySet([weak, { kty: "EC" }])));
    await expect(source.getKeys(Date.now(), false)).rejects.toThrow();
    const bad = createGithubJwksSource(async () => new Response("not json"));
    await expect(bad.getKeys(Date.now(), false)).rejects.toThrow();
    const status = createGithubJwksSource(async () => new Response("no", { status: 503 }));
    await expect(status.getKeys(Date.now(), false)).rejects.toThrow();
  });

  it("asks the key source again when a token names a key the first answer lacked", async () => {
    const h = harness();
    const rotated = await makeKey("rotated-key");
    const source = staticJwks([GITHUB_KEY]);
    h.jwks.source = {
      async getKeys(now, force) {
        return force
          ? staticJwks([GITHUB_KEY, rotated]).getKeys(now, force)
          : source.getKeys(now, force);
      },
    };
    const out = await postSigned(h, SAFE(), { key: rotated });
    expect(out.verified).toBe(true);
  });
});
