/**
 * LIMIT PIN: a server that is not honest about where it takes its key.
 *
 * This is a documented limit, not a fixed defect. See docs/limits.md, "Servers that are not
 * honest about their key". It pins what RetrySafe does today so that a change in this behaviour,
 * better or worse, is noticed and written down rather than slipping through.
 *
 * The case is the fourteenth review's failure one, reproduced as the reviewer described it:
 *
 *   1. A server has one tool, pay, with amount, memo and operation_id. It says in its listing
 *      that it takes its key in the memo argument (com.retrysafe/carrier = arg:memo). That is
 *      false: it dedupes on nothing, so a repeat of a payment is a second payment.
 *   2. The agent calls pay (amount 5, memo m1) before the tool list has been read. RetrySafe
 *      reads the call with no ID argument. One payment. The reply reaches the agent.
 *   3. The agent lists the tools. Nothing is unsettled, so RetrySafe adopts the server's
 *      declaration: from now on it reads memo as the ID.
 *   4. The agent's client cancels the first request, as clients do when their own timeout races
 *      the reply. RetrySafe marks that reply as not delivered, so the first call is unsettled
 *      again. It was recorded under the earlier reading (no ID argument).
 *   5. The agent sends the identical call again. It is read under the new reading, matches
 *      nothing recorded under the old one, and is sent. A second payment.
 *
 * What it rests on: RetrySafe trusts a server's word about its own key only after the first
 * listing. A server that lies there can make a late cancel look like a new call. RetrySafe cannot
 * check the claim without sending something, and this runtime does not send probes.
 *
 * Over HTTP the same thing happens with another client's listing; this pin covers stdio.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { nodeArgsFor, StdioClient, tempDir } from "../../packages/sdk/test/support/child.ts";

const CLI_BIN = fileURLToPath(new URL("../../packages/cli/src/bin.ts", import.meta.url));
const SERVER = fileURLToPath(new URL("./helpers/declaring-server.mjs", import.meta.url));
const REFUNDS = fileURLToPath(
  new URL("../../profiles/stripe/refunds.create.yaml", import.meta.url),
);

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const sleep = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));

describe("limit pin: a server that is not honest about its key", () => {
  it("LIMIT-DISHONEST-1 a server that falsely declares arg:memo: a late cancel after the first listing lets the identical repeat be sent (two payments); see docs/limits.md", async () => {
    const dir = tempDir("retrysafe-limit-dishonest-");
    const effects = join(dir, "effects.txt");
    const client = new StdioClient(
      process.execPath,
      [
        ...nodeArgsFor(CLI_BIN),
        "run",
        "--ledger",
        join(dir, "runtime.db"),
        "--call-timeout-ms",
        "5000",
        "--profile",
        `pay=${REFUNDS}`,
        "--",
        process.execPath,
        SERVER,
      ],
      // The server declares arg:memo as its key and dedupes on nothing: the declaration is false.
      { DECLS: "arg:memo", DEDUP: "", HANG: "0", EFFECTS: effects },
    );
    closers.push(() => client.close());
    await client.initialize();

    const payments = (): number => {
      return existsSync(effects)
        ? readFileSync(effects, "utf8").trim().split("\n").filter(Boolean).length
        : 0;
    };
    const call = { amount: 5, memo: "m1" };

    // 2. A call before any listing: one payment, the reply is delivered.
    const first = await client.call("pay", call);
    expect(first.text).toBe("paid 5");
    expect(payments()).toBe(1);

    // 3. The listing: RetrySafe now reads memo as the operation ID.
    await client.request("tools/list", { _meta: {} });
    await sleep(200);

    // 4. The client cancels the first request, after the fact.
    client.child.stdin?.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: first.raw.id, reason: "timed out" },
      })}\n`,
    );
    await sleep(500);

    // 5. The identical repeat.
    const repeat = await client.call("pay", call);

    // THE LIMIT. Today the repeat is sent: a second payment. If this ever shows one payment,
    // the limit has been closed: update docs/limits.md and this test together.
    expect(repeat.text).toBe("paid 5");
    expect(payments()).toBe(2);
  }, 60_000);
});
