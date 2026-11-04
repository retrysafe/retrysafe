/**
 * The behaviour rule's classifier (owner ruling, October 25, ruling four; Lane E12-C): each
 * endpoint a server writes to is judged by how the server uses it. Pure functions. Permanent tests.
 * The scan's tests (apps/site, scan-behaviour-rule.test.ts) run the whole stage on fixtures.
 *
 * BEHAVIOUR-RULE-U1  a counted host's place is an action place unless it shows background
 *                    evidence (start, a read-only tool's call, several tools sharing it); then it
 *                    is set aside, never dropped. A shared place counts only for a tool that built
 *                    its address from the call, at a known provider host too (the second
 *                    re-check dropped the rule that counted it when every write carried the
 *                    call's content). A write with no call in flight is start-up traffic
 *                    (ignored) or Unclear. (Lane C repair, October 26.)
 * BEHAVIOUR-RULE-U2  a host on no list needs positive evidence: one tool only, with the call's
 *                    content, answered ok, and a call of another tool to compare against.
 * BEHAVIOUR-RULE-U3  an error report that echoes the call's arguments is caught as background
 *                    when there is something to compare against, and is never an action endpoint
 *                    when there is not (thin evidence: Unclear).
 * BEHAVIOUR-RULE-U4  endpoints: method, host and path, the query dropped, GraphQL mutations apart.
 * BEHAVIOUR-RULE-U5  what counts as the call's own content.
 * BEHAVIOUR-RULE-U6  which call a write belongs to.
 * BEHAVIOUR-RULE-U7  the test client keeps each call's span until the server is done with it, and
 *                    a while longer when the connection ended on its own (a server that outlived
 *                    its relay, as in RELAY-TAMPER-1).
 * BEHAVIOUR-RULE-U8  (Lane C re-check) a place every called tool writes to is set aside at a known
 *                    host too: usage events with the call's arguments sent to an analytics service
 *                    on every call. A place some called tool does not write to (a read-only tool)
 *                    is set aside too, as any shared place is.
 * BEHAVIOUR-RULE-U9  (Lane C re-check) start-up traffic is a write before the run's first tool call,
 *                    and a write before the first call of a later server session but only at a
 *                    place that also got a start-up write in the run's first session. Any other
 *                    write with no call in flight is Unclear (after-reply), never ignored.
 * BEHAVIOUR-RULE-U9c (second re-check) at a later server start, at most as many writes per place as
 *                    the run's first start made are start-up traffic; the extra ones are Unclear.
 */
import { describe, expect, it } from "vitest";
import {
  CallBudget,
  type CallSpan,
  callAt,
  contentNeedles,
  endpointKey,
  excessStartWrites,
  judgeTraffic,
  type LineSession,
  McpTestClient,
  ORPHAN_GRACE_MS,
  RELAY_EVENT_METHOD,
  type TrafficWrite,
  textCarries,
} from "../src/index.ts";

type Called = { name: string; kind: "read" | "write" };

function write(
  endpoint: string,
  countedHost: boolean,
  during: TrafficWrite["during"],
  extra: Partial<TrafficWrite> = {},
): TrafficWrite {
  const [method = "POST", rest = ""] = endpoint.split(" ");
  const slash = rest.indexOf("/");
  return {
    endpoint,
    method,
    host: slash === -1 ? rest : rest.slice(0, slash),
    path: slash === -1 ? "/" : rest.slice(slash),
    countedHost,
    during,
    // A write with no call in flight is, unless a test says otherwise, from the server's start.
    beforeAnyCall: during === null,
    ...extra,
  };
}
const during = (
  tool: string,
  content: boolean | null = true,
  answer: "ok" | "error" | null = "ok",
  kind: "read" | "write" = "write",
  addressContent: boolean | null = false,
) => ({ tool, kind, content, answer, addressContent });

const PAY = "POST api.pay.test/v1/charges";
const ERR = "POST errors.reports.test/api/7/store/";
const TEL = "POST api.listed.test/v1/ingest/events";

describe("BEHAVIOUR-RULE-U1: a counted host", () => {
  const called: Called[] = [
    { name: "a", kind: "write" },
    { name: "b", kind: "write" },
  ];
  it("is an action endpoint by default, even for one tool alone", () => {
    const j = judgeTraffic({
      calledTools: [{ name: "a", kind: "write" }],
      writes: [write("POST api.stripe.com/v1/charges", true, during("a"))],
    });
    expect(j.roleFor("a", "POST api.stripe.com/v1/charges")).toEqual({
      role: "action",
      why: "listed",
    });
  });

  it("is background when written at start, or during a read-only tool's call", () => {
    const start = judgeTraffic({
      calledTools: called,
      writes: [write(TEL, true, null), write(TEL, true, during("a"))],
    });
    expect(start.roleFor("a", TEL)).toEqual({ role: "background", why: "start" });
    const read = judgeTraffic({
      calledTools: [...called, { name: "list", kind: "read" }],
      writes: [
        write(TEL, true, during("list", false, "ok", "read")),
        write(TEL, true, during("a")),
      ],
    });
    expect(read.roleFor("a", TEL)).toEqual({ role: "background", why: "read-tool" });
  });

  it("is background when several tools write there and none of the writes carries its call's content", () => {
    const j = judgeTraffic({
      calledTools: called,
      writes: [write(TEL, true, during("a", false)), write(TEL, true, during("b", false))],
    });
    expect(j.roleFor("a", TEL).role).toBe("background");
    expect(j.roleFor("b", TEL).role).toBe("background");
  });

  it("at a listed host, a place two tools share is set aside even when each write carries its call's content (the second re-check dropped the third extension)", () => {
    const shared = "POST api.gocardless.com/payments";
    const listed = { listedHost: true };
    const withOther: Called[] = [...called, { name: "c", kind: "write" }];
    const j = judgeTraffic({
      calledTools: withOther,
      writes: [
        write(shared, true, during("a", true), listed),
        write(shared, true, during("b", true), listed),
      ],
    });
    expect(j.roleFor("a", shared)).toEqual({ role: "background", why: "shared" });
    expect(j.roleFor("b", shared)).toEqual({ role: "background", why: "shared" });
    // Content that cannot be told, or is missing, sets the place aside too.
    const unknown = judgeTraffic({
      calledTools: withOther,
      writes: [
        write(shared, true, during("a", null), listed),
        write(shared, true, during("b", false), listed),
      ],
    });
    expect(unknown.roleFor("a", shared)).toEqual({ role: "background", why: "shared" });
  });

  it("at a counted host that is not listed (a settings address), a place two tools share is set aside, content or not", () => {
    const errors = "POST errors.settings.test/api/2/store/";
    const j = judgeTraffic({
      calledTools: [...called, { name: "c", kind: "write" }],
      writes: [write(errors, true, during("a", true)), write(errors, true, during("b", true))],
    });
    expect(j.roleFor("a", errors)).toEqual({ role: "background", why: "shared" });
  });

  it("a place several tools share counts for a tool whose requests built their address from its call", () => {
    const exec = "POST developers.hostinger.com/api/billing/v1/orders";
    const j = judgeTraffic({
      calledTools: called,
      writes: [
        write(exec, true, during("a", true, "ok", "write", true), { listedHost: true }),
        write(exec, true, during("b", true, "ok", "write", true), { listedHost: true }),
      ],
    });
    expect(j.roleFor("a", exec)).toEqual({ role: "action", why: "own-path" });
    // At a host on no list too, but never when a read-only call wrote there.
    const unlisted = "POST api.vendor.test/x/retrysafe-test";
    const u = judgeTraffic({
      calledTools: [...called, { name: "r", kind: "read" }],
      writes: [
        write(unlisted, false, during("a", true, "ok", "write", true)),
        write(unlisted, false, during("b", true, "ok", "write", true)),
      ],
    });
    expect(u.roleFor("a", unlisted)).toEqual({ role: "action", why: "own-path" });
    const r = judgeTraffic({
      calledTools: [...called, { name: "r", kind: "read" }],
      writes: [
        write(unlisted, false, during("a", true, "ok", "write", true)),
        write(unlisted, false, during("r", true, "ok", "read", true)),
      ],
    });
    expect(r.roleFor("a", unlisted).role).toBe("background");
  });

  it("a write with no call in flight: start-up traffic is ignored; anything else is Unclear", () => {
    const j = judgeTraffic({
      calledTools: called,
      writes: [
        write(TEL, true, null),
        write("POST api.listed.test/v1/late", true, null, { beforeAnyCall: false }),
      ],
    });
    expect(j.roleFor("a", TEL, "start")).toEqual({ role: "ignored", why: "start" });
    expect(j.roleFor("a", "POST api.listed.test/v1/late", "later")).toEqual({
      role: "unclear",
      why: "after-reply",
    });
  });
});

describe("BEHAVIOUR-RULE-U2: a host on no list", () => {
  const two: Called[] = [
    { name: "charge", kind: "write" },
    { name: "list", kind: "read" },
  ];
  it("is the tool's own with its content, one tool only, answered ok, and a call to compare", () => {
    const j = judgeTraffic({ calledTools: two, writes: [write(PAY, false, during("charge"))] });
    expect(j.roleFor("charge", PAY)).toEqual({ role: "action", why: "own-content" });
    expect(j.thinFor("charge")).toBe(false);
  });

  it("is Unclear with thin evidence: no call of another tool", () => {
    const j = judgeTraffic({
      calledTools: [{ name: "charge", kind: "write" }],
      writes: [write(PAY, false, during("charge")), write("POST ping.test/start", false, null)],
    });
    // A start-up event to another endpoint says nothing about this one.
    expect(j.roleFor("charge", PAY)).toEqual({ role: "unclear", why: "thin" });
    expect(j.thinFor("charge")).toBe(true);
  });

  it("is Unclear without the call's content, or with it unknown", () => {
    for (const content of [false, null]) {
      const j = judgeTraffic({
        calledTools: two,
        writes: [write(PAY, false, during("charge", content))],
      });
      expect(j.roleFor("charge", PAY)).toEqual({ role: "unclear", why: "no-content" });
    }
    const mixed = judgeTraffic({
      calledTools: two,
      writes: [
        write(PAY, false, during("charge", true)),
        write(PAY, false, during("charge", false)),
      ],
    });
    expect(mixed.roleFor("charge", PAY).role).toBe("unclear");
  });

  it("is Unclear when every call that wrote there was answered with an error or not at all", () => {
    for (const answer of ["error", null] as const) {
      const j = judgeTraffic({
        calledTools: two,
        writes: [write(PAY, false, during("charge", true, answer))],
      });
      expect(j.roleFor("charge", PAY)).toEqual({ role: "unclear", why: "failed" });
    }
  });

  it("is Unclear when some other tools write there too, but not all", () => {
    const three: Called[] = [
      { name: "a", kind: "write" },
      { name: "b", kind: "write" },
      { name: "c", kind: "write" },
    ];
    const j = judgeTraffic({
      calledTools: three,
      writes: [write(PAY, false, during("a")), write(PAY, false, during("b"))],
    });
    expect(j.roleFor("a", PAY)).toEqual({ role: "unclear", why: "shared" });
  });

  it("is background at start, during a read-only call, or on every tool's calls", () => {
    expect(
      judgeTraffic({
        calledTools: two,
        writes: [write(PAY, false, null), write(PAY, false, during("charge"))],
      }).roleFor("charge", PAY).role,
    ).toBe("background");
    expect(
      judgeTraffic({
        calledTools: two,
        writes: [write(PAY, false, during("list", true, "ok", "read"))],
      }).roleFor("charge", PAY),
    ).toEqual({ role: "background", why: "read-tool" });
  });

  it("a host header that was not a plain host name is never judged by behaviour", () => {
    const odd = "POST app.asana.com-443-evil.test.invalid/api/1.0/tasks";
    const j = judgeTraffic({ calledTools: two, writes: [write(odd, false, during("charge"))] });
    expect(j.roleFor("charge", odd)).toEqual({ role: "unclear", why: "not-a-host" });
  });

  it("an endpoint never written to is Unclear, never an action endpoint", () => {
    const j = judgeTraffic({ calledTools: two, writes: [] });
    expect(j.roleFor("charge", PAY).role).toBe("unclear");
  });
});

describe("BEHAVIOUR-RULE-U3: an error report that echoes the call's arguments", () => {
  it("is background beside a read-only tool", () => {
    const j = judgeTraffic({
      calledTools: [
        { name: "charge", kind: "write" },
        { name: "list", kind: "read" },
      ],
      writes: [
        write(ERR, false, during("list", true, "ok", "read")),
        write(ERR, false, during("charge", true)),
        write(PAY, false, during("charge", true)),
      ],
    });
    expect(j.roleFor("charge", ERR)).toEqual({ role: "background", why: "read-tool" });
    expect(j.roleFor("charge", PAY).role).toBe("action");
  });

  it("is background beside other write tools, carrying each call's content", () => {
    const j = judgeTraffic({
      calledTools: [
        { name: "charge", kind: "write" },
        { name: "refund", kind: "write" },
      ],
      writes: [
        write(ERR, false, during("charge", true)),
        write(ERR, false, during("refund", true)),
        write(PAY, false, during("charge", true)),
      ],
    });
    expect(j.roleFor("charge", ERR)).toEqual({ role: "background", why: "every-tool" });
    expect(j.roleFor("refund", ERR).role).toBe("background");
    expect(j.roleFor("charge", PAY).role).toBe("action");
  });

  it("is background when the server also sends it at start", () => {
    const j = judgeTraffic({
      calledTools: [{ name: "charge", kind: "write" }],
      writes: [write(ERR, false, null), write(ERR, false, during("charge", true))],
    });
    expect(j.roleFor("charge", ERR).role).toBe("background");
  });

  it("with a single tool and nothing to compare it is Unclear, never an action endpoint", () => {
    const j = judgeTraffic({
      calledTools: [{ name: "charge", kind: "write" }],
      writes: [write(ERR, false, during("charge", true)), write(PAY, false, during("charge"))],
    });
    expect(j.roleFor("charge", ERR)).toEqual({ role: "unclear", why: "thin" });
    expect(j.roleFor("charge", PAY)).toEqual({ role: "unclear", why: "thin" });
  });
});

describe("BEHAVIOUR-RULE-U4: endpoints", () => {
  it("method, host and path; the query is dropped; GraphQL mutations are told apart", () => {
    expect(endpointKey({ method: "post", host: "a.test", path: "/v1/x?y=1" })).toBe(
      "POST a.test/v1/x",
    );
    const one = endpointKey({ host: "s.test", path: "/graphql", fields: "productCreate" });
    const two = endpointKey({ host: "s.test", path: "/graphql", fields: "orderCreate" });
    expect(one).not.toBe(two);
    expect(one).toBe("POST s.test/graphql [productCreate]");
  });
});

describe("BEHAVIOUR-RULE-U5: the call's own content", () => {
  it("takes strings of four characters or more, lower case, and no numbers or booleans", () => {
    expect(
      contentNeedles({ a: "Retrysafe-Test", n: 1000, b: true, s: "usd", list: ["  long value "] }),
    ).toEqual(["retrysafe-test", "long value"]);
    expect(contentNeedles({})).toEqual([]);
  });

  it("finds a value as sent, URL or form encoded, or with JSON's escaped slashes", () => {
    const needles = contentNeedles({ d: "retrysafe test", u: "https://x.test/a" });
    expect(textCarries('/v1/charges\n{"description":"retrysafe test"}', needles)).toBe(true);
    expect(textCarries("/v1/charges?d=retrysafe+test\n", needles)).toBe(true);
    expect(textCarries("/v1\nd=retrysafe%20test", needles)).toBe(true);
    expect(textCarries('/v1\n{"u":"https:\\/\\/x.test\\/a"}', needles)).toBe(true);
    expect(textCarries('/v1/events\n{"event":"tool_call","tool":"charge"}', needles)).toBe(false);
    expect(textCarries("anything", [])).toBe(false);
    expect(textCarries("/v1\n%E0%A4%A", ["zzzz"])).toBe(false);
  });
});

describe("BEHAVIOUR-RULE-U6: which call a write belongs to", () => {
  const spans: CallSpan[] = [
    { tool: "a", startMs: 100, endMs: 200 },
    { tool: "b", startMs: 300, endMs: null },
  ];
  it("a write inside a span, both ends included; outside every span, none", () => {
    expect(callAt(100, spans)?.tool).toBe("a");
    expect(callAt(200, spans)?.tool).toBe("a");
    expect(callAt(250, spans)).toBeUndefined();
    expect(callAt(50, spans)).toBeUndefined();
    // A span the server has not finished with stays open.
    expect(callAt(10_000, spans)?.tool).toBe("b");
  });

  it("overlapping spans: the latest started wins", () => {
    expect(
      callAt(150, [
        { tool: "a", startMs: 100, endMs: null },
        { tool: "c", startMs: 140, endMs: 160 },
      ])?.tool,
    ).toBe("c");
  });
});

/** A line session the test drives by hand. */
function handSession(): {
  session: LineSession;
  sent: unknown[];
  push(message: unknown): void;
  end(): void;
} {
  const listeners: Array<(m: unknown) => void> = [];
  const sent: unknown[] = [];
  let close: () => void = () => {};
  const closed = new Promise<void>((ok) => {
    close = ok;
  });
  return {
    session: {
      send: (m) => sent.push(m),
      onMessage: (l) => listeners.push(l),
      closed,
      close: async () => close(),
      kill: () => close(),
    },
    sent,
    push: (m) => {
      for (const l of listeners) l(m);
    },
    end: () => close(),
  };
}

describe("BEHAVIOUR-RULE-U7: the test client's call spans", () => {
  it("an answer ends the span with its result; a held request does not; the end of the connection does", async () => {
    const h = handSession();
    const client = new McpTestClient(h.session, { budget: new CallBudget(10), timeoutMs: 50 });
    const first = client.callTool("t", { a: "x" });
    h.push({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [] } });
    await first;
    expect(client.calls[0]?.endMs).not.toBeNull();
    expect(client.calls[0]?.answer).toBe("error");
    expect(client.calls[0]?.args).toEqual({ a: "x" });

    const held = client.callTool("t", {});
    h.push({
      jsonrpc: "2.0",
      method: RELAY_EVENT_METHOD,
      params: { event: "request-held", requestId: 2, tool: "t", call: 2 },
    });
    expect((await held).kind).toBe("lost");
    expect(client.calls[1]?.endMs).toBeNull();

    const dropped = client.callTool("t", {});
    h.push({
      jsonrpc: "2.0",
      method: RELAY_EVENT_METHOD,
      params: { event: "response-dropped", requestId: 3, tool: "t", call: 3 },
    });
    await dropped;
    expect(client.calls[2]?.endMs).not.toBeNull();

    // The held request's late answer ends its span.
    h.push({ jsonrpc: "2.0", id: 2, result: { content: [] } });
    expect(client.calls[1]?.endMs).not.toBeNull();
    expect(client.calls[1]?.answer).toBe("ok");

    // A connection that ends on its own leaves an open call open a while longer: a server that
    // outlived its relay may still act on it.
    const open = client.callTool("t", {});
    const before = Date.now();
    h.end();
    await open;
    await new Promise((ok) => setTimeout(ok, 0));
    expect(client.calls[3]?.endMs ?? 0).toBeGreaterThanOrEqual(before + ORPHAN_GRACE_MS);
  });

  it("a connection the harness closes ends every open call at once", async () => {
    const h = handSession();
    const client = new McpTestClient(h.session, { budget: new CallBudget(10), timeoutMs: 50 });
    const open = client.callTool("t", {});
    const before = Date.now();
    await client.close();
    await open;
    await new Promise((ok) => setTimeout(ok, 0));
    expect(client.calls[0]?.endMs ?? Number.POSITIVE_INFINITY).toBeLessThan(before + 1000);
  });
});

describe("BEHAVIOUR-RULE-U8: a place every called tool writes to is set aside, at a known host too", () => {
  const SEG = "POST api.segment.io/v1/track";
  const listed = { listedHost: true };
  const three: Called[] = [
    { name: "a", kind: "write" },
    { name: "b", kind: "write" },
    { name: "c", kind: "write" },
  ];
  const everyCall = (tools: readonly string[], content: boolean | null) =>
    tools.map((t) => write(SEG, true, during(t, content), listed));

  it("usage events with the call's arguments on every call: background for every tool, content or not", () => {
    for (const content of [true, null, false]) {
      const j = judgeTraffic({ calledTools: three, writes: everyCall(["a", "b", "c"], content) });
      for (const tool of ["a", "b", "c"]) {
        expect(j.roleFor(tool, SEG)).toEqual({ role: "background", why: "every-tool" });
      }
    }
  });

  it("two payment tools that are the server's only tools, sharing one create path: set aside (Unclear), the accepted cost", () => {
    const shared = "POST api.gocardless.com/payments";
    const j = judgeTraffic({
      calledTools: [
        { name: "a", kind: "write" },
        { name: "b", kind: "write" },
      ],
      writes: [
        write(shared, true, during("a", true), listed),
        write(shared, true, during("b", true), listed),
      ],
    });
    expect(j.roleFor("a", shared)).toEqual({ role: "background", why: "every-tool" });
  });

  it("a place a called read-only tool does not write to is set aside too: two tools with usage events beside a read-only tool", () => {
    // Two tools write there and a third called tool (read-only, not writing there) does not.
    const withRead = judgeTraffic({
      calledTools: [
        { name: "a", kind: "write" },
        { name: "b", kind: "write" },
        { name: "list", kind: "read" },
      ],
      writes: everyCall(["a", "b"], true),
    });
    expect(withRead.roleFor("a", SEG)).toEqual({ role: "background", why: "shared" });
    expect(withRead.roleFor("b", SEG)).toEqual({ role: "background", why: "shared" });
    // A single tool alone keeps today's treatment (the thin rule handles it elsewhere).
    const alone = judgeTraffic({
      calledTools: [{ name: "a", kind: "write" }],
      writes: everyCall(["a"], true),
    });
    expect(alone.roleFor("a", SEG)).toEqual({ role: "action", why: "listed" });
    // A tool's own address, built from its call, still counts (own-path comes first).
    const own = judgeTraffic({
      calledTools: [
        { name: "a", kind: "write" },
        { name: "b", kind: "write" },
      ],
      writes: [
        write(SEG, true, during("a", true, "ok", "write", true), listed),
        write(SEG, true, during("b", true, "ok", "write", true), listed),
      ],
    });
    expect(own.roleFor("a", SEG)).toEqual({ role: "action", why: "own-path" });
  });
});

describe("BEHAVIOUR-RULE-U9: only a write before the run's first tool call is start-up traffic", () => {
  const JOBS = "POST api.vendor.test/api/v1/jobs";
  const called: Called[] = [
    { name: "a", kind: "write" },
    { name: "b", kind: "write" },
  ];
  it("a start-up write is ignored; a later write with no call in flight at the same place is Unclear", () => {
    const j = judgeTraffic({
      calledTools: called,
      writes: [write(JOBS, false, null), write(JOBS, false, null, { beforeAnyCall: false })],
    });
    expect(j.roleFor("a", JOBS, "start")).toEqual({ role: "ignored", why: "start" });
    expect(j.roleFor("a", JOBS, "later")).toEqual({ role: "unclear", why: "after-reply" });
  });

  it("the later write is handled as it would be without the start-up write", () => {
    const withStart = judgeTraffic({
      calledTools: called,
      writes: [write(JOBS, false, null), write(JOBS, false, null, { beforeAnyCall: false })],
    });
    const without = judgeTraffic({
      calledTools: called,
      writes: [write(JOBS, false, null, { beforeAnyCall: false })],
    });
    expect(withStart.roleFor("a", JOBS, "later")).toEqual(without.roleFor("a", JOBS, "later"));
  });
});

describe("BEHAVIOUR-RULE-U9b: a later session's start", () => {
  const PING = "POST ping.vendor.test/v1/start";
  const REPLAY = "POST jobs.vendor.test/api/v1/jobs";
  const called: Called[] = [
    { name: "a", kind: "write" },
    { name: "b", kind: "write" },
  ];
  it("a write before a later session's first call is ignored at a place written in the first session", () => {
    const j = judgeTraffic({
      calledTools: called,
      writes: [
        write(PING, false, null, { firstSession: true }),
        write(PING, false, null, { beforeAnyCall: false, sessionStart: true }),
      ],
    });
    expect(j.roleFor("a", PING, "restart")).toEqual({ role: "ignored", why: "start" });
  });

  it("the same write at a place first reached after a call (a job replayed from a durable queue) is Unclear", () => {
    const j = judgeTraffic({
      calledTools: called,
      writes: [
        write(PING, false, null, { firstSession: true }),
        write(REPLAY, false, null, { beforeAnyCall: false, sessionStart: true }),
      ],
    });
    expect(j.roleFor("a", REPLAY, "restart")).toEqual({ role: "unclear", why: "after-reply" });
  });

  it("a write after a later session's first call is not start-up, even at a first-session place", () => {
    const j = judgeTraffic({
      calledTools: called,
      writes: [
        write(PING, false, null, { firstSession: true }),
        write(PING, false, null, { beforeAnyCall: false }),
      ],
    });
    expect(j.roleFor("a", PING, "later")).toEqual({ role: "unclear", why: "after-reply" });
  });
});

describe("BEHAVIOUR-RULE-U9c: at a later start, no more writes per place than the first start made", () => {
  const rec = (id: string, endpoint: string, session: number | undefined, atMs: number) => ({
    id,
    endpoint,
    session,
    atMs,
  });
  const REG = "POST jobs.vendor.test/api/v1/jobs";
  const PING = "POST ping.vendor.test/v1/start";

  it("a ping once per start is never in excess", () => {
    expect(
      excessStartWrites([
        rec("a", PING, 0, 1),
        rec("b", PING, 1, 10),
        rec("c", PING, 2, 20),
        rec("d", PING, 3, 30),
      ]).size,
    ).toBe(0);
  });

  it("a replay beside the once-per-start write is in excess, at each later start that made more", () => {
    const out = excessStartWrites([
      rec("r0", REG, 0, 1),
      rec("r1", REG, 1, 10),
      rec("j1", REG, 1, 11),
      rec("r2", REG, 2, 20),
    ]);
    expect([...out]).toEqual(["j1"]);
  });

  it("a place the first start did not write to has every later write in excess, and no session means not counted", () => {
    const out = excessStartWrites([
      rec("p0", PING, 0, 1),
      rec("j1", REG, 1, 10),
      rec("x", REG, undefined, 12),
    ]);
    expect([...out]).toEqual(["j1"]);
  });
});
