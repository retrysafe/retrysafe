/**
 * No false repeats and the evidence body shape (Lane C2, October 26), as pure functions. The test
 * stage runs the same rule on fixtures in apps/site/test/scan-no-false-repeat.test.ts.
 *
 * NOFALSE-U1  the address shapes: a read word, a delete, an ending word; the words that always
 *             mean a second effect (refund, send, create...) never get one; Slack's
 *             chat.postMessage gets none.
 * NOFALSE-U2  a value the scan put into the path (or an id, a number, the word "retrysafe") never
 *             gives a shape.
 * NOFALSE-U3  the same-again shape: the same digests only; a changed body is no shape; bodies that
 *             cannot be compared read "not-compared"; an update that adds to a list is no shape.
 * NOFALSE-U4  GraphQL: an ending mutation field is a shape, a refund or create field is not, an
 *             update field with the same body is same-again, a GraphQL address whose operation was
 *             not read is "graphql-unread".
 * NOFALSE-U5  the stand-in: a batch of queries and a document whose named operation is a query
 *             are reads; a batch with a mutation, and a named mutation, are writes.
 * EVIDENCE-U1 body shapes keep field names only: JSON (with parent.child), form, GraphQL; a name
 *             that equals or holds a value of the call, or looks like an id, an email address or a
 *             number, is left out; at most 30 names of at most 40 characters.
 *
 * The review of October 27 (Must fix 1):
 * NOFALSE-U6  SQL: a query address reads unless its body is SQL that writes; the scan's own SQL
 *             is never a sign.
 * NOFALSE-U7  JSON-RPC: read-shaped methods (eth_call, getBalance, list..., estimate...) read;
 *             write-shaped ones (eth_sendRawTransaction) are a write sign; the scan's own method
 *             is neither.
 * NOFALSE-U8  the write and read signs, and the judgement: no sign reads "no-write-signal", a read
 *             verb reads "read-tool", signs both ways read "conflict", one write sign counts; a
 *             value the scan put into the address never counts.
 * EVIDENCE-U2 (Limit) a field name that is itself data still gets through: recipients.alice.
 * NOFALSE-U9  signs come from the verb position only; plain verbs (place, buy, sell, submit) sign.
 * NOFALSE-U10 noun-like verbs (order, block, comment, charge...) need a second sign; SQL that reads
 *             is a read sign; eth_createAccessList, estimateGas, simulate* read.
 * NOFALSE-U14 (Lane C2b) a POST to a collection address (a plural noun as the last segment) is a
 *             request sign, independent of the name's verb; never alone, never against a read sign,
 *             never for PUT, PATCH or DELETE, never for the scan's values, ids or numbers, read or
 *             background nouns, JSON-RPC, GraphQL, SQL or AI-model bodies.
 * NOFALSE-U15 (the first review of Lane C2b) the collection pairs only with a plain write verb at
 *             the name's verb position (not a noun-like head, not a transform verb) or stated
 *             labels; never with a description alone; never for a body cut short or unread.
 * NOFALSE-L3  (Limit) a name with a plain write verb posting a batch read to a plural noun.
 */
import { describe, expect, it } from "vitest";
import {
  addressShape,
  argumentValues,
  bodyFactsOf,
  bodyShapeOf,
  collectionWord,
  GENERIC_PROFILE,
  isGraphqlMutation,
  isMutation,
  judgeRepeat,
  keepFieldName,
  readSignals,
  rpcMethodKind,
  sameAgainShape,
  sqlKind,
  writeSignals,
} from "../src/index.ts";
import { isPaidCall } from "../src/paid-call.ts";

const post = (path: string, fields?: string) => ({ method: "POST", path, fields });

describe("NOFALSE-U1: the address shapes", () => {
  it("a read word in the last segment, a delete, an ending word", () => {
    expect(addressShape(post("/api/v2/compile-config-with-defaults"))).toEqual({
      why: "read-address",
      word: "compile",
    });
    expect(addressShape(post("/v1/invoices/create_preview"))).toEqual({
      why: "read-address",
      word: "preview",
    });
    expect(addressShape(post("/v2/deployments/dry-run"))).toEqual({
      why: "read-address",
      word: "dry-run",
    });
    expect(addressShape({ method: "DELETE", path: "/api/v1/executions/21" })).toEqual({
      why: "removal",
    });
    expect(addressShape(post("/admin/api/2024-01/orders/450789/cancel.json"))).toEqual({
      why: "ending",
      word: "cancel",
    });
    expect(addressShape(post("/2.0/repositories/w/r/pullrequests/1/decline"))?.word).toBe(
      "decline",
    );
    expect(addressShape(post("/api/conversations.archive"))?.word).toBe("archive");
    expect(addressShape(post("/v1/devices/d/turnOff"))?.word).toBe("turn off");
  });

  it("never for a refund, a charge, a send, a create, a publish, a merge or a rerun", () => {
    for (const path of [
      "/v1/refunds",
      "/v1/charges",
      "/v1/charges/ch_1/refund",
      "/v1/emails/send",
      "/v1/emails/preview/send",
      "/v1/posts/publish",
      "/repos/o/r/pulls/1/merge",
      "/workflows/w/rerun",
      "/v1/orders/cancel-and-refund",
      "/v1/search-alerts/create",
      "/v1/archive/unarchive",
      "/v1/items/unArchive",
    ]) {
      expect(addressShape(post(path)), path).toBeUndefined();
    }
    expect(addressShape(post("/api/chat.postMessage"))).toBeUndefined();
    expect(addressShape({ method: "PUT", path: "/v1/pages/p" })).toBeUndefined();
    expect(addressShape({ method: "PATCH", path: "/v1/pages/p" })).toBeUndefined();
  });
});

describe("NOFALSE-U2: a value the scan put into the path never gives a shape", () => {
  it("an argument value, an id, a number or a made-up setting is not read as a word", () => {
    expect(addressShape(post("/v1/preview"), ["preview"])).toBeUndefined();
    expect(addressShape(post("/v1/records/cancel"), ["cancel"])).toBeUndefined();
    expect(addressShape(post("/v1/views/my-search-view"), ["my-search-view"])).toBeUndefined();
    expect(addressShape(post("/v1/projects/retrysafe-test-search"))).toBeUndefined();
    expect(addressShape(post("/v1/x/obj_000001-cancel"))).toBeUndefined();
    expect(addressShape(post("/v1/jobs/jr_000004"))).toBeUndefined();
    // The address's own word still counts beside a value.
    expect(addressShape(post("/v1/records/retrysafe-test/cancel"), ["retrysafe-test"])?.word).toBe(
      "cancel",
    );
    expect(argumentValues({ a: "Preview", b: [1, { c: true }] })).toEqual(["preview", "1", "true"]);
  });
});

describe("NOFALSE-U3: the same-again shape", () => {
  const patch = { method: "PATCH", path: "/v1/pages/p1" };
  it("the same digests read same-again; a changed body stands; unknown bodies read not-compared", () => {
    expect(sameAgainShape(patch, ["a", "a"])).toEqual({ why: "same-again" });
    expect(sameAgainShape({ method: "PUT", path: "/x" }, ["a", "a", "a"])?.why).toBe("same-again");
    expect(sameAgainShape({ method: "PUT", path: "/deployments/web" }, ["a", "b"])).toBeUndefined();
    expect(sameAgainShape(patch, ["a", undefined])).toEqual({ why: "not-compared" });
    expect(sameAgainShape(patch, ["a"])).toBeUndefined();
    expect(sameAgainShape(post("/v1/x"), ["a", "a"])).toBeUndefined();
    expect(sameAgainShape({ method: "DELETE", path: "/v1/x" }, ["a", "a"])).toBeUndefined();
  });

  it("an update that adds to a list is never same-again", () => {
    expect(sameAgainShape({ method: "PATCH", path: "/v1/blocks/b/children" }, ["a", "a"])).toBe(
      undefined,
    );
    expect(sameAgainShape({ method: "PUT", path: "/lists/l/append" }, ["a", "a"])).toBeUndefined();
  });
});

describe("NOFALSE-U4: GraphQL", () => {
  it("an ending field is a shape, a refund or create field is not, an unread operation is unclear", () => {
    expect(addressShape(post("/graphql.json", "orderCancel"))).toEqual({
      why: "ending",
      word: "cancel",
    });
    expect(addressShape(post("/graphql", "deleteProduct,productDelete"))?.word).toBe("delete");
    expect(addressShape(post("/graphql", "orderCancel,refundCreate"))).toBeUndefined();
    expect(addressShape(post("/graphql", "cancelAndRefundOrder"))).toBeUndefined();
    expect(addressShape(post("/graphql", "orderCreate"))).toBeUndefined();
    expect(addressShape(post("/admin/api/2024-01/graphql.json"))).toEqual({
      why: "graphql-unread",
    });
    expect(sameAgainShape(post("/graphql", "pageUpdate"), ["a", "a"])).toEqual({
      why: "same-again",
      word: "update",
    });
    expect(sameAgainShape(post("/graphql", "pageUpdate"), ["a", "b"])).toBeUndefined();
    expect(sameAgainShape(post("/graphql", "commentCreate"), ["a", "a"])).toBeUndefined();
  });
});

describe("NOFALSE-U5: GraphQL reads at the stand-in", () => {
  const request = (json: unknown) => ({
    method: "POST",
    path: "/graphql",
    query: new URLSearchParams(),
    headers: {},
    rawBody: JSON.stringify(json),
    json,
    form: undefined,
  });
  it("a batch of queries and a named query beside a mutation are reads", () => {
    const both = "query Find { order { id } } mutation Close { orderClose { id } }";
    expect(isGraphqlMutation(both, "Find")).toBe(false);
    expect(isGraphqlMutation(both, "Close")).toBe(true);
    expect(isGraphqlMutation(both)).toBe(true);
    expect(isGraphqlMutation("fragment F on Order { id } mutation { orderClose { ...F } }")).toBe(
      true,
    );
    expect(isGraphqlMutation("{ shop { name } }")).toBe(false);
    expect(
      isMutation(request([{ query: "query { a }" }, { query: "{ b }" }]), GENERIC_PROFILE),
    ).toBe(false);
    expect(
      isMutation(
        request([{ query: "query { a }" }, { query: "mutation { orderCancel { id } }" }]),
        GENERIC_PROFILE,
      ),
    ).toBe(true);
    expect(isMutation(request({ query: both, operationName: "Find" }), GENERIC_PROFILE)).toBe(
      false,
    );
  });
});

describe("EVIDENCE-U1: body shapes keep field names, never values", () => {
  it("JSON, with one level below as parent.child", () => {
    const values = argumentValues({ name: "acme-widgets", count: 3 });
    const shape = bodyShapeOf(
      JSON.stringify({
        name: "acme-widgets",
        amount: 1000,
        metadata: { order: "o-1", "acme-widgets": 1, inner: { deep: 1 } },
        "acme-widgets": true,
        "someone@example.com": 1,
        cus_N2kX9b7Q: 1,
        "123": 1,
        "3": 1,
        a8f3c2d1e4b5a6f7c8d9: 1,
      }),
      values,
    );
    expect(shape).toEqual({
      kind: "json",
      fields: ["amount", "metadata", "metadata.inner", "metadata.order", "name"],
    });
  });

  it("a key holding a value of four characters or more, or equal to a short one, is left out", () => {
    expect(keepFieldName("acme", ["acme"])).toBe(false);
    expect(keepFieldName("by_acme_corp", ["acme"])).toBe(false);
    expect(keepFieldName("id", ["id"])).toBe(false);
    expect(keepFieldName("idea", ["id"])).toBe(true);
    expect(keepFieldName("x".repeat(41), [])).toBe(false);
    expect(keepFieldName("line2", [])).toBe(true);
    expect(keepFieldName("has space", [])).toBe(false);
  });

  it("form bodies, GraphQL bodies, and anything else", () => {
    expect(
      bodyShapeOf("charge=ch_1&amount=1000&metadata[order]=o&metadata[acme]=x&acme=1", ["acme"]),
    ).toEqual({ kind: "form", fields: ["amount", "charge", "metadata", "metadata.order"] });
    expect(
      bodyShapeOf(
        JSON.stringify({
          query: "mutation { orderCancel { id } }",
          variables: { id: "1", acme: 2 },
        }),
        ["acme"],
        ["orderCancel"],
      ),
    ).toEqual({ kind: "graphql", fields: ["$id", "orderCancel"] });
    expect(bodyShapeOf("", [])).toEqual({ kind: "empty", fields: [] });
    expect(bodyShapeOf("just some text", [])).toEqual({ kind: "other", fields: [] });
  });

  it("at most 30 names", () => {
    const many = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [`field_${String.fromCharCode(97 + (i % 26))}${i}`, 1]),
    );
    expect(bodyShapeOf(JSON.stringify(many), []).fields.length).toBe(30);
  });
});

describe("NOFALSE-U6: SQL", () => {
  it("a query address reads unless its body is SQL that writes", () => {
    expect(sqlKind("SELECT * FROM t WHERE note = 'insert here'")).toBe("read");
    expect(sqlKind("with x as (select 1) select * from x")).toBe("read");
    expect(sqlKind("INSERT INTO t VALUES (1)")).toBe("write");
    expect(sqlKind("with x as (delete from t returning *) select * from x")).toBe("write");
    expect(sqlKind("SELECT created_at FROM t")).toBe("read");
    expect(sqlKind("not sql at all")).toBeUndefined();
    const write = bodyFactsOf(JSON.stringify({ query: "insert into t values (1)" }), []);
    expect(write).toEqual({ rpcMethods: [], sql: "write" });
    expect(addressShape(post("/v1/projects/p/database/query"), [], write)).toBeUndefined();
    const read = bodyFactsOf(JSON.stringify({ query: "select 1" }), []);
    expect(addressShape(post("/v1/projects/p/database/query"), [], read)?.why).toBe("read-address");
    // The scan's own statement is no sign either way: the address then reads.
    const own = bodyFactsOf(JSON.stringify({ sql: "INSERT INTO t VALUES (1)" }), [
      "insert into t values (1)",
    ]);
    expect(own).toEqual({ rpcMethods: [] });
    expect(addressShape(post("/sql"), [], own)?.why).toBe("read-address");
    expect(bodyFactsOf("query=delete+from+t", []).sql).toBe("write");
  });
});

describe("NOFALSE-U7: JSON-RPC", () => {
  it("read-shaped methods read, write-shaped ones are a sign, the scan's own method is neither", () => {
    for (const m of [
      "eth_call",
      "eth_getBalance",
      "getAccountInfo",
      "list_items",
      "eth_estimateGas",
    ])
      expect(rpcMethodKind(m), m).toBe("read");
    for (const m of ["eth_sendRawTransaction", "eth_sendTransaction", "createInvoice"])
      expect(rpcMethodKind(m), m).toBe("write");
    expect(rpcMethodKind("eth_blockNumber")).toBeUndefined();
    const call = bodyFactsOf(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call" }), []);
    expect(addressShape(post("/"), [], call)).toEqual({ why: "read-method", word: "eth_call" });
    const batch = bodyFactsOf(
      JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "eth_call" },
        { jsonrpc: "2.0", id: 2, method: "eth_sendRawTransaction" },
      ]),
      [],
    );
    expect(addressShape(post("/"), [], batch)).toBeUndefined();
    expect(writeSignals(undefined, post("/"), batch)).toEqual([
      "rpc-method:eth_sendRawTransaction",
    ]);
    expect(
      bodyFactsOf(JSON.stringify({ jsonrpc: "2.0", method: "eth_call" }), ["eth_call"]).rpcMethods,
    ).toEqual([]);
  });
});

// Rewritten by the fourth repair (the lead's design call after the fourth check of October 27): a
// repeat counts only when two different sources (the name, the description in verb form, the
// annotations, the request) say the tool writes, and nothing says it reads.
// Lane C2b: the default address is singular ("/v1/widget"), a neutral address that gives no sign.
// It was "/v1/widgets" while plural nouns were never signs; a POST to a collection now is one
// (NOFALSE-U14), and these cases are about the other sources.
const judgeTool = (
  tool: Parameters<typeof judgeRepeat>[0]["tool"],
  path = "/v1/widget",
  body: Parameters<typeof judgeRepeat>[0]["body"] = { rpcMethods: [] },
  values: string[] = [],
) => judgeRepeat({ tool, write: post(path), digests: ["a", "b"], body, values });

describe("NOFALSE-U8: two agreeing signs, and read signs win", () => {
  it("two sources count; one, none, a read verb, or both ways read Unclear", () => {
    expect(
      judgeTool({ name: "create_booking", description: "Creates a booking." }).writeSignals,
    ).toEqual(["tool-name:create", "description:creates"]);
    expect(judgeTool({ name: "create_widget" }).shape).toEqual({
      why: "one-sign",
      word: "tool-name:create",
    });
    expect(judgeTool({ name: "widget", description: "Creates a widget." }).shape?.why).toBe(
      "one-sign",
    );
    expect(judgeTool({ name: "widget", annotations: { readOnlyHint: false } }).shape?.why).toBe(
      "one-sign",
    );
    expect(
      judgeTool({ name: "refund_payment", annotations: { destructiveHint: true } }).writeSignals,
    ).toEqual(["tool-name:refund", "annotation:destructiveHint-true"]);
    expect(judgeTool({ name: "widget", annotations: {} }).shape?.why).toBe("no-write-signal");
    expect(judgeTool({ name: "widget", description: "Widget endpoint." }).shape?.why).toBe(
      "no-write-signal",
    );
    expect(judgeTool({ name: "get_widget" }).shape).toEqual({ why: "read-tool", word: "get" });
    expect(judgeTool({ name: "widget", description: "Lists widgets." }).shape?.why).toBe(
      "read-tool",
    );
    expect(judgeTool({ name: "create_widget", description: "Lists widgets." }).shape).toEqual({
      why: "conflict",
      word: "lists / create",
    });
    expect(judgeTool(undefined).shape?.why).toBe("no-write-signal");
    // The request is one source, however many of its parts say so.
    expect(
      judgeTool({ name: "widget" }, "/v1/messages/send", { rpcMethods: [], sql: "write" }).shape
        ?.why,
    ).toBe("one-sign");
    // Changed by the sixth repair: an address verb echoing the name's verb is one sign with it.
    expect(judgeTool({ name: "send_message" }, "/v1/messages/send").shape?.why).toBe("one-sign");
    expect(judgeTool({ name: "send_message" }, "/v1/messages/publish").shape).toBeUndefined();
  });

  it("a value the scan put into the address is never a sign", () => {
    expect(
      judgeTool({ name: "send_widget" }, "/v1/send", { rpcMethods: [] }, ["send"]).shape?.why,
    ).toBe("one-sign");
    expect(readSignals({ name: "widget", description: "This tool reads." })).toEqual([]);
  });
});

describe("NOFALSE-U9: a description's first word counts only in verb form", () => {
  const described = (description: string) =>
    writeSignals({ name: "widget", description }, post("/v1/x"), undefined);
  it("a verb followed by an object starter, or joined to another verb, counts", () => {
    for (const d of [
      "Creates a booking.",
      "Sends the email.",
      "Refunds a payment.",
      "Create a ticket in a project.",
      "Charge a card.",
      "Cancel an order.",
      "Creates or updates a record.",
      "Deletes all of them.",
      "Uploads up to ten files.",
      "Places an order.",
      "Checks out the cart.",
      "Orders a pizza.",
    ]) {
      expect(described(d).length, d).toBe(1);
    }
  });

  it("a word before a noun never counts", () => {
    for (const d of [
      "Order book for a coin.",
      "Refund status for a payment.",
      "Refunds for a charge.",
      "Trade history for a user.",
      "Block height of the chain.",
      "Charge details for an id.",
      "Send quota for the account.",
      "Run history for a workflow.",
      "Uploads.",
    ]) {
      expect(described(d), d).toEqual([]);
    }
  });
});

describe("NOFALSE-U10: every earlier probe reads Unclear, every plain write reads DUPLICATES", () => {
  it("the four reviews' honest reads read Unclear", () => {
    const unclear = (
      name: string,
      description: string,
      path = "/v1/info",
      body: Parameters<typeof judgeRepeat>[0]["body"] = { rpcMethods: [] },
    ) => expect(judgeTool({ name, description }, path, body).shape, name).toBeDefined();
    unclear("product_catalog", "Product catalog.", "/1/indexes/*/queries");
    unclear("token_budget", "Token budget.", "/v1/messages/count_tokens");
    unclear("es_count", "Index statistics.", "/catalog/_count");
    unclear("es_msearch", "Index statistics.", "/_msearch");
    unclear("es_mget", "Index documents.", "/catalog/_mget");
    unclear("chain_state", "Contract state.", "/", { rpcMethods: ["eth_call"] });
    unclear("run_report", "Runs a report on a property");
    unclear("wallet_history", "Wallet history.", "/v2/rpc", {
      rpcMethods: ["alchemy_getAssetTransfers"],
    });
    unclear("order_status", "Returns an order's status.");
    unclear("order_history", "Order history.");
    unclear("process_list", "Process list.");
    unclear("order_book", "Returns the order book for a coin");
    unclear("block_height", "Returns the latest block height", "/v1/node", {
      rpcMethods: ["eth_blockNumber"],
    });
    unclear(
      "databricks_execute_statement",
      "Execute a statement on a SQL warehouse",
      "/sql/statements",
      {
        rpcMethods: [],
        sql: "read",
      },
    );
    unclear("refund_status", "Returns a refund's status.");
    unclear("user_fills", "Trade history for a user.");
    for (const name of [
      "update_feed",
      "send_rate",
      "delete_count",
      "place_details",
      "submit_status",
      "create_date",
    ]) {
      unclear(name, "Returns the value.");
    }
    unclear("access_list", "Access list.", "/", { rpcMethods: ["eth_createAccessList"] });
    expect(sqlKind("SELECT id FROM t -- update later")).toBe("read");
    expect(sqlKind("SELECT id /* delete me */ FROM t")).toBe("read");
    expect(sqlKind("/* note */ INSERT INTO t VALUES (1)")).toBe("write");
  });

  it("plain writes with two agreeing signs read DUPLICATES", () => {
    const counts = (
      tool: Parameters<typeof judgeRepeat>[0]["tool"],
      path = "/v1/x",
      body: Parameters<typeof judgeRepeat>[0]["body"] = { rpcMethods: [] },
    ) => expect(judgeTool(tool, path, body).shape, tool?.name).toBeUndefined();
    counts({ name: "create_booking", description: "Creates a booking." });
    counts({ name: "place_order", description: "Places an order." });
    counts({ name: "send_email", description: "Sends an email." });
    counts({ name: "refund_payment", annotations: { destructiveHint: true } });
    counts({ name: "insert_note", description: "Notes table access." }, "/database/query", {
      rpcMethods: [],
      sql: "write",
    });
    counts({ name: "post_message", description: "Posts a message." }, "/api/chat.postMessage");
    counts({ name: "order_pizza", description: "Orders a pizza." });
  });

  it("simulating and estimating methods read; a noun-like method verb is no sign", () => {
    for (const m of ["eth_createAccessList", "eth_estimateGas", "eth_call", "eth_simulateV1"])
      expect(rpcMethodKind(m), m).toBe("read");
    expect(rpcMethodKind("eth_blockNumber")).toBeUndefined();
    expect(rpcMethodKind("eth_sendRawTransaction")).toBe("write");
  });

  it("NOFALSE-L1 (Limit) a read tool whose name and description both say it refunds reads as a write", () => {
    expect(
      judgeTool({ name: "refund_order", description: "Refunds an order." }, "/v1/order-info")
        .writeSignals,
    ).toEqual(["tool-name:refund", "description:refunds"]);
  });
});

describe("EVIDENCE-U2 (Limit): a field name that is itself data", () => {
  it("a map keyed by a name keeps that name as parent.child", () => {
    expect(bodyShapeOf(JSON.stringify({ recipients: { alice: 1 } }), []).fields).toEqual([
      "recipients",
      "recipients.alice",
    ]);
  });
});

describe("NOFALSE-U11: resolve reads, confirm needs two non-request signs (the fifth check)", () => {
  it("the three probes read Unclear; a real confirm of a payment reads DUPLICATES", () => {
    expect(rpcMethodKind("suix_resolveNameServiceAddress")).toBe("read");
    expect(
      judgeTool(
        { name: "resolve_suins_name", description: "Returns the address for a SuiNS name." },
        "/v1/sui",
        {
          rpcMethods: ["suix_resolveNameServiceAddress"],
        },
      ).shape,
    ).toBeDefined();
    expect(
      judgeTool({ name: "widget", description: "Resolves the address for a name." }).shape?.why,
    ).toBe("read-tool");
    // confirm is no request sign: the name alone is one sign.
    expect(
      judgeTool(
        { name: "confirm_address", description: "Returns whether an address is valid." },
        "/v1/confirmAddress",
        {
          rpcMethods: ["wallet_confirmAddress"],
        },
      ).shape?.why,
    ).toBe("one-sign");
    expect(
      judgeTool(
        { name: "confirm_payment", description: "Confirms a payment." },
        "/v1/payments/confirm",
      ).writeSignals,
    ).toEqual(["tool-name:confirm", "description:confirms"]);
  });
});

describe("NOFALSE-U12: a request verb echoing the name's verb is not a second sign (the sixth check)", () => {
  it("the five probes read Unclear; name plus description still reads DUPLICATES", () => {
    expect(rpcMethodKind("unsafe_mergeCoins")).toBe("read");
    expect(rpcMethodKind("sui_dryRunTransactionBlock")).toBe("read");
    expect(rpcMethodKind("buildTransaction")).toBe("read");
    expect(
      judgeTool(
        { name: "merge_coins", description: "Merge coins into one coin object." },
        "/v1/sui",
        {
          rpcMethods: ["unsafe_mergeCoins"],
        },
      ).shape,
    ).toBeDefined();
    for (const [name, path] of [
      ["merge_pdfs", "/merge"],
      ["apply_coupon", "/coupons/apply"],
      ["accept_quote", "/quotes/accept"],
      ["replace_text", "/text/replace"],
    ] as const) {
      expect(judgeTool({ name, description: "PDF and text tools." }, path).shape?.why, name).toBe(
        "one-sign",
      );
    }
    expect(
      judgeTool(
        { name: "merge_pull_request", description: "Merges a pull request." },
        "/pulls/merge",
      ).shape,
    ).toBeUndefined();
    expect(
      judgeTool(
        { name: "apply_coupon", description: "Applies a coupon to the cart." },
        "/coupons/apply",
      ).writeSignals,
    ).toEqual(["tool-name:apply", "description:applies", "address:apply"]);
  });
});

describe("NOFALSE-U13: a request verb echoing the description's verb is not a second sign (the seventh check)", () => {
  it("the three probes read Unclear; merge_pull_request still reads DUPLICATES", () => {
    for (const [name, description, path] of [
      ["pdf_tool", "Merges the given PDFs into one file.", "/merge"],
      ["text_tool", "Replaces the text in a document.", "/text/replace"],
      ["cart_tool", "Applies a coupon to the cart.", "/coupons/apply"],
    ] as const) {
      expect(judgeTool({ name, description }, path).shape?.why, name).toBe("one-sign");
    }
    expect(
      judgeTool(
        { name: "merge_pull_request", description: "Merges a pull request." },
        "/pulls/merge",
      ).shape,
    ).toBeUndefined();
    // A real write whose only signs share one verb reads Unclear (a cost, on the limits pages).
    expect(judgeTool({ name: "send_email" }, "/mail/send").shape?.why).toBe("one-sign");
  });
});

describe("NOFALSE-U14: a POST to a collection address is a request sign (Lane C2b)", () => {
  const none = { rpcMethods: [] };

  it("a textbook create with no description counts on its name and its collection", () => {
    for (const [name, verb, path] of [
      ["create_booking", "create", "/v2/bookings"],
      ["createBooking", "create", "/v2/bookings"],
      ["create_application", "create", "/api/v1/applications"],
      ["create_payment_intent", "create", "/v1/payment_intents"],
      ["send_sms", "send", "/2010-04-01/Accounts/AC0f/Messages.json"],
    ] as const) {
      const judged = judgeTool({ name }, path);
      expect(judged.shape, name).toBeUndefined();
      expect(judged.writeSignals, name).toEqual([`tool-name:${verb}`, "address:collection"]);
    }
    // Stated labels agree with it the same way; the collection never echoes a verb. Changed by the
    // first review of Lane C2b: a description alone never pairs with it (NOFALSE-U15).
    expect(
      judgeTool({ name: "widget", description: "Creates a widget." }, "/v1/widgets").shape,
    ).toEqual({ why: "one-sign", word: "description:creates" });
    expect(
      judgeTool({ name: "widget", annotations: { readOnlyHint: false } }, "/v1/widgets").shape,
    ).toBeUndefined();
  });

  it("never counts alone, never beats a read sign", () => {
    expect(judgeTool({ name: "widget" }, "/v1/widgets").shape).toEqual({
      why: "one-sign",
      word: "address:collection",
    });
    expect(judgeTool(undefined, "/v2/bookings").shape?.why).toBe("one-sign");
    expect(judgeTool({ name: "get_quotes" }, "/quotes").shape).toEqual({
      why: "conflict",
      word: "get / collection",
    });
    expect(
      judgeTool({ name: "create_booking", description: "Lists bookings." }, "/v2/bookings").shape
        ?.why,
    ).toBe("conflict");
  });

  it("only a POST: never a PUT, a PATCH or a DELETE", () => {
    for (const method of ["PUT", "PATCH", "DELETE", "GET"]) {
      expect(
        writeSignals({ name: "widget" }, { method, path: "/v2/bookings" }, none),
        method,
      ).toEqual([]);
    }
    expect(collectionWord(post("/v2/bookings"), none)).toBe("bookings");
  });

  it("a value the scan put into the call, an id, a number or a uuid is never a collection", () => {
    for (const path of [
      "/v1/retrysafe-test",
      "/v1/bookings/obj_000001",
      "/v1/bookings/123",
      "/v1/bookings/00000000-0000-4000-8000-000000000001",
      "/v1/bookings/abc12",
      "/",
    ]) {
      expect(collectionWord(post(path), none), path).toBeUndefined();
    }
    expect(collectionWord(post("/v1/notes"), none, ["notes"])).toBeUndefined();
    // A path the scan gave (a generic tool that takes the path) is the scan's value either way round.
    expect(collectionWord(post("/api/v1/bookings"), none, ["/api/v1/bookings"])).toBeUndefined();
    expect(
      judgeTool({ name: "execute" }, "/api/v1/virtual-machines", none, ["/api/v1/virtual-machines"])
        .shape?.why,
    ).toBe("one-sign");
  });

  it("read words, reads, answers, analytics events, settings and words that only end in s are not collections", () => {
    for (const path of [
      "/1/indexes/*/queries",
      "/v1/messages/count_tokens",
      "/v1/embeddings",
      "/v1/chat/completions",
      "/v1/metrics",
      "/v1/searches",
      "/v1/search-results",
      "/v1/get-orders",
      "/v1/responses",
      "/v1/images/generations",
      "/v1/audio/transcriptions",
      "/v1/predictions",
      "/v1/ingest/events",
      "/api/v2/logs",
      "/v1/traces",
      "/v1/settings",
      "/v1/sessions",
      "/v1/status",
      "/v1/address",
      "/v1/analytics",
      "/v1/canvas",
      "/v1/news",
      "/v1/send-emails",
      "/v1/cancel-orders",
      "/v1/ops",
      "/api/chat.postMessage",
    ]) {
      expect(collectionWord(post(path), none), path).toBeUndefined();
    }
  });

  it("a JSON-RPC, GraphQL or SQL body, or a call to an AI model, is never a collection", () => {
    expect(collectionWord(post("/v1/nodes"), { rpcMethods: ["eth_blockNumber"] })).toBeUndefined();
    expect(collectionWord(post("/v1/statements"), { rpcMethods: [], sql: "read" })).toBeUndefined();
    expect(collectionWord(post("/v1/orders", "orderCreate"), none)).toBeUndefined();
    const model = bodyFactsOf(
      JSON.stringify({ model: "claude", max_tokens: 64, messages: [{ role: "user" }] }),
      [],
    );
    expect(model.modelCall).toBe(true);
    expect(collectionWord(post("/v1/messages"), model)).toBeUndefined();
    // Only the name says it sends: one sign, as before (NOFALSE-L2 needs the description too).
    expect(judgeTool({ name: "send_prompt" }, "/v1/messages", model).shape?.why).toBe("one-sign");
    expect(judgeTool({ name: "claude_chat" }, "/v1/messages", model).shape?.why).toBe(
      "no-write-signal",
    );
    // A body naming a model with nothing of a prompt beside it is no model call.
    expect(
      bodyFactsOf(JSON.stringify({ model: "Corolla", days: 2 }), []).modelCall,
    ).toBeUndefined();
    // Without a model body, /v1/messages is a collection (an SMS or a mail sent).
    expect(collectionWord(post("/v1/messages"), none)).toBe("messages");
  });

  // Changed by the first review of Lane C2b: the pin uses a plain write verb ("create"); "sync" is
  // noun-like and no longer pairs with the collection.
  it("NOFALSE-L3 (Limit) a tool whose name holds a plain write verb and posts a batch read to a plural noun reads as a write", () => {
    // Algolia's multi-get is a read sent as POST .../objects; a tool named with a plain write verb
    // that calls it misdescribes itself, and has two signs.
    expect(judgeTool({ name: "create_objects" }, "/1/indexes/*/objects").writeSignals).toEqual([
      "tool-name:create",
      "address:collection",
    ]);
    expect(judgeTool({ name: "sync_objects" }, "/1/indexes/*/objects").shape?.why).toBe("one-sign");
    // The lead confirmed it after the re-check of Lane C2b: a stateless change named with a plain
    // write verb (add_watermark on /v1/pdfs) also reads as a write; its own name claims one.
    expect(
      judgeTool({ name: "add_watermark" }, "/v1/pdfs", bodyFactsOf('{"file":"a"}', []))
        .writeSignals,
    ).toEqual(["tool-name:add", "address:collection"]);
  });
});

// Owner ruling 2, October 28: a set-aside repeat that was a paid model or search call is flagged so
// the report can name the cost. The flag changes no verdict.
describe("PAIDCALL-U1: which set-aside repeats were paid calls", () => {
  const modelBody = bodyFactsOf(
    JSON.stringify({ model: "claude", max_tokens: 64, messages: [{ role: "user" }] }),
    [],
  );
  const paid = (
    host: string,
    path: string,
    tool: Parameters<typeof judgeRepeat>[0]["tool"],
    body: Parameters<typeof judgeRepeat>[0]["body"] = { rpcMethods: [] },
  ): boolean | undefined => {
    const { shape } = judgeTool(tool, path, body);
    return shape === undefined
      ? undefined
      : isPaidCall({ method: "POST", host, path, shape, modelCall: body?.modelCall === true });
  };

  it("a model call body is paid at a listed model host, and the verdict shape stays the same", () => {
    expect(paid("api.anthropic.com", "/v1/messages", { name: "claude_chat" }, modelBody)).toBe(
      true,
    );
    expect(judgeTool({ name: "claude_chat" }, "/v1/messages", modelBody).shape?.why).toBe(
      "no-write-signal",
    );
  });

  it("an address that names completions or embeddings is paid at a listed host", () => {
    expect(paid("api.openai.com", "/v1/embeddings", { name: "embed_text" })).toBe(true);
    expect(paid("API.OPENAI.COM.:443", "/v1/chat/completions", { name: "ask_model" })).toBe(true);
  });

  it("a host on no list is never paid: local models, .test, .internal, the stand-in, private addresses", () => {
    for (const host of [
      "llm.example.com",
      "localhost:11434",
      "127.0.0.1:8080",
      "[::1]:8080",
      "10.0.0.5",
      "192.168.1.20",
      "ollama.internal",
      "box.local",
      "api.openai.test",
      "standin.retrysafe.test",
    ]) {
      expect(paid(host, "/v1/chat/completions", { name: "ask_model" }), host).toBe(false);
      expect(paid(host, "/v1/embeddings", { name: "embed_text" }), host).toBe(false);
      expect(paid(host, "/v1/chat/completions", { name: "ask" }, modelBody), host).toBe(false);
      expect(paid(host, "/search", { name: "web_search" }), host).toBe(false);
    }
  });

  it("a search is paid only at a listed search host", () => {
    expect(paid("api.tavily.com", "/search", { name: "web_search" })).toBe(true);
    expect(paid("google.serper.dev:443", "/search", { name: "web_search" })).toBe(true);
    expect(paid("search.example.com", "/search", { name: "web_search" })).toBe(false);
    // Whole host only, never a suffix.
    expect(paid("api.tavily.com.example.com", "/search", { name: "web_search" })).toBe(false);
  });

  it("Gemini generate and embed calls are paid, countTokens is not", () => {
    const host = "generativelanguage.googleapis.com";
    const gemini = bodyFactsOf(JSON.stringify({ contents: [{ parts: [{ text: "hi" }] }] }), []);
    for (const path of [
      "/v1beta/models/gemini-2.5-pro:generateContent",
      "/v1beta/models/gemini-2.5-pro:streamGenerateContent",
      "/v1beta/models/text-embedding-004:embedContent",
    ]) {
      expect(paid(host, path, { name: "ask_gemini" }, gemini), path).toBe(true);
    }
    expect(paid(host, "/v1beta/models/gemini-2.5-pro:countTokens", { name: "ask" }, gemini)).toBe(
      false,
    );
  });

  it("a plain read is not a paid call, even at a model host", () => {
    expect(paid("api.circleci.com", "/api/v2/validate", { name: "check_config" })).toBe(false);
    expect(paid("api.openai.com", "/v1/validate", { name: "check_config" })).toBe(false);
  });

  it("free endpoints are never paid, even with a real model body at a paid host", () => {
    for (const [host, path] of [
      ["api.anthropic.com", "/v1/messages/count_tokens"],
      ["api.openai.com", "/v1/responses/input_tokens"],
      ["api.openai.com", "/v1/moderations"],
    ] as const) {
      expect(modelBody.modelCall, path).toBe(true);
      expect(paid(host, path, { name: "check" }, modelBody), path).toBe(false);
    }
  });

  it("a model body counts only at a model-call address: realtime set-up requests are free", () => {
    // OpenAI realtime sessions and client_secrets create a short-lived key and run no model, though
    // the body names a model beside settings.
    const setup = bodyFactsOf(
      JSON.stringify({
        model: "gpt-4o-realtime-preview",
        voice: "alloy",
        temperature: 0.8,
        max_response_output_tokens: 200,
      }),
      [],
    );
    expect(setup.modelCall).toBe(true);
    for (const path of ["/v1/realtime/sessions", "/v1/realtime/client_secrets"]) {
      expect(paid("api.openai.com", path, { name: "open_session" }, setup), path).toBe(false);
    }
    // The model-call addresses with a model body: messages, responses, completions, embeddings,
    // images/generations, audio/speech, audio/transcriptions, audio/translations, chat.
    for (const [host, path] of [
      ["api.anthropic.com", "/v1/messages"],
      ["api.openai.com", "/v1/responses"],
      ["api.openai.com", "/v1/chat/completions"],
      ["api.openai.com", "/v1/embeddings"],
      ["api.openai.com", "/v1/images/generations"],
      ["api.openai.com", "/v1/audio/speech"],
      ["api.openai.com", "/v1/audio/transcriptions"],
      ["api.openai.com", "/v1/audio/translations"],
      ["api.cohere.com", "/v2/chat"],
    ] as const) {
      expect(paid(host, path, { name: "ask" }, modelBody), `${host}${path}`).toBe(true);
    }
    // An address that is not a model call, with the same body, is not paid.
    expect(paid("api.openai.com", "/v1/fine_tuning/jobs", { name: "ask" }, modelBody)).toBe(false);
  });

  it("Gemini batch generate and batch embed calls are paid", () => {
    const gemini = bodyFactsOf(JSON.stringify({ contents: [{ parts: [{ text: "hi" }] }] }), []);
    const host = "generativelanguage.googleapis.com";
    for (const path of [
      "/v1beta/models/gemini-2.5-pro:batchGenerateContent",
      "/v1beta/models/text-embedding-004:batchEmbedContents",
    ]) {
      expect(paid(host, path, { name: "ask_gemini" }, gemini), path).toBe(true);
    }
  });

  it("only the last part of the address is read: a word followed by an id is no paid call", () => {
    // OpenAI's update of a stored completion runs no model.
    const metadata = bodyFactsOf(JSON.stringify({ metadata: { topic: "x" } }), []);
    expect(
      paid("api.openai.com", "/v1/chat/completions/chatcmpl-abc123", { name: "tag" }, metadata),
    ).toBe(false);
    expect(
      paid("api.openai.com", "/v1/chat/completions/chatcmpl-abc123?x=1", { name: "tag" }),
    ).toBe(false);
    // A real call with a trailing slash or a query still counts.
    expect(paid("api.openai.com", "/v1/chat/completions/?api-version=1", { name: "ask" })).toBe(
      true,
    );
  });

  it("a free word earlier in the address, or in a model's name, hides nothing", () => {
    const gemini = bodyFactsOf(JSON.stringify({ contents: [{ parts: [{ text: "hi" }] }] }), []);
    const host = "generativelanguage.googleapis.com";
    expect(
      paid(host, "/v1beta/tunedModels/support-token-bot:generateContent", { name: "ask" }, gemini),
    ).toBe(true);
    expect(
      paid(host, "/v1beta/models/count-bot:streamGenerateContent", { name: "ask" }, gemini),
    ).toBe(true);
    // The method after the colon is what is read for a free word too.
    expect(paid(host, "/v1beta/tunedModels/gen-bot:countTokens", { name: "ask" }, gemini)).toBe(
      false,
    );
  });

  it("a model host's own search endpoint (OpenAI vector stores) is no claimed cost", () => {
    expect(paid("api.openai.com", "/v1/vector_stores/vs_abc123/search", { name: "find" })).toBe(
      false,
    );
    expect(paid("api.openai.com", "/search", { name: "find" })).toBe(false);
    // A search host's search endpoint still counts, whatever comes before.
    expect(paid("api.exa.ai", "/v1/projects/p/search", { name: "find" })).toBe(true);
  });

  it("only a POST can be a paid call", () => {
    const shape = { why: "removal" as const };
    expect(
      isPaidCall({
        method: "DELETE",
        host: "api.openai.com",
        path: "/v1/x",
        shape,
        modelCall: true,
      }),
    ).toBe(false);
  });

  it("NOFALSE-L2 is unchanged: a model call whose name and description both say it sends has no shape", () => {
    const judged = judgeTool(
      { name: "send_prompt", description: "Sends a prompt to Claude." },
      "/v1/messages",
      modelBody,
    );
    expect(judged.shape).toBeUndefined();
    expect(judged.writeSignals).toEqual(["tool-name:send", "description:sends"]);
  });
});

describe("NOFALSE-U15: the collection pairs only with a plain name verb or stated labels (the first review of Lane C2b)", () => {
  it("a noun-like name head on a plural read address reads Unclear", () => {
    for (const [name, path] of [
      ["order_statuses", "/v2/orders/statuses"],
      ["order_details", "/v1/order-details"],
      ["post_comments", "/v1/comments"],
      ["block_transactions", "/v1/transactions"],
      ["trade_positions", "/v1/positions"],
      ["charge_fees", "/v1/fees"],
      ["email_addresses", "/v1/addresses"],
      ["issue_labels", "/v1/labels"],
      ["schedule_slots", "/v1/slots"],
      ["book_listings", "/v1/listings"],
      ["tag_images", "/v1/images"],
    ] as const) {
      expect(judgeTool({ name }, path).shape?.why, name).toBe("one-sign");
    }
    expect(
      judgeTool(
        { name: "order_statuses", description: "Returns the status of several orders." },
        "/v2/orders/statuses",
      ).shape,
    ).toEqual({ why: "one-sign", word: "tool-name:order" });
  });

  it("a description alone never pairs with it", () => {
    for (const [description, path] of [
      ["Tags an image with keywords.", "/v2/tags"],
      ["Labels the objects in an image.", "/v2/outputs"],
      ["Merges the given PDFs into one file.", "/v1/pdfs"],
      ["Resizes an image to a thumbnail.", "/v1/thumbnails"],
      ["Processes a document and returns its text.", "/v1/documents"],
      ["Creates a booking.", "/v2/bookings"],
    ] as const) {
      expect(judgeTool({ name: "image_tool", description }, path).shape?.why, description).toBe(
        "one-sign",
      );
    }
  });

  it("transform verbs in the name do not pair; plain verbs and stated labels do", () => {
    for (const name of ["merge_pdfs", "resize_images", "replace_texts", "apply_filters"]) {
      expect(judgeTool({ name }, "/v1/pdfs").shape?.why, name).toBe("one-sign");
    }
    for (const [name, path] of [
      ["create_booking", "/v2/bookings"],
      ["create_application", "/api/v1/applications"],
      ["send_sms", "/Messages.json"],
      ["submit_claims", "/v1/claims"],
    ] as const) {
      expect(judgeTool({ name }, path).shape, name).toBeUndefined();
    }
    expect(
      judgeTool({ name: "order_statuses", annotations: { destructiveHint: true } }, "/v1/orders")
        .writeSignals,
    ).toEqual(["tool-name:order", "annotation:destructiveHint-true", "address:collection"]);
    // A plain name verb with a description: the collection still pairs, and joins the evidence.
    expect(
      judgeTool({ name: "create_booking", description: "Creates a booking." }, "/v2/bookings")
        .writeSignals,
    ).toEqual(["tool-name:create", "description:creates", "address:collection"]);
    // A noun-like name with a description counts on the two, without the collection.
    expect(
      judgeTool({ name: "order_pizza", description: "Orders a pizza." }, "/v1/pizzas").writeSignals,
    ).toEqual(["tool-name:order", "description:orders"]);
  });

  it("a body the scan cut short or could not read is never a collection", () => {
    const long = JSON.stringify({
      model: "claude",
      max_tokens: 64,
      system: "Follow the house style. ".repeat(1700),
      messages: [{ role: "user", content: "hi" }],
    }).slice(0, 32 * 1024);
    const cut = bodyFactsOf(long, []);
    expect(cut.unread).toBe(true);
    expect(cut.modelCall).toBeUndefined();
    expect(collectionWord(post("/v1/messages"), cut)).toBeUndefined();
    expect(judgeTool({ name: "send_prompt_long" }, "/v1/messages", cut).shape).toEqual({
      why: "one-sign",
      word: "tool-name:send",
    });
    expect(collectionWord(post("/v2/bookings"), bodyFactsOf("[{", []))).toBeUndefined();
    // A body that parses, or is empty, or is a form, is read as before.
    expect(bodyFactsOf("", []).unread).toBeUndefined();
    expect(bodyFactsOf("guest=a&seats=1", []).unread).toBeUndefined();
    expect(collectionWord(post("/v2/bookings"), bodyFactsOf('{"guest":"a"}', []))).toBe("bookings");
    // The re-check of Lane C2b: a body that is neither JSON nor a URL-encoded form (a multipart
    // image edit sent to a model, gzip, plain text) is unread too.
    const multipart = bodyFactsOf(
      '--b1\r\nContent-Disposition: form-data; name="model"\r\n\r\ngpt-image-1\r\n--b1\r\nContent-Disposition: form-data; name="prompt"\r\n\r\nAdd a hat\r\n--b1--\r\n',
      [],
    );
    expect(multipart.unread).toBe(true);
    expect(collectionWord(post("/v1/images/edits"), multipart)).toBeUndefined();
    expect(judgeTool({ name: "edit_image" }, "/v1/images/edits", multipart).shape).toEqual({
      why: "one-sign",
      word: "tool-name:edit",
    });
    expect(bodyFactsOf("\u001f\u008b\u0008\u0000binary", []).unread).toBe(true);
    expect(bodyFactsOf("hello there", []).unread).toBe(true);
  });
});
