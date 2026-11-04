import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultLedgerDir, defaultLedgerPath, ledgerFileName } from "../src/ledger-location.js";

describe("default ledger location", () => {
  it("uses XDG_STATE_HOME/retrysafe when it is an absolute path, else ~/.retrysafe", () => {
    expect(defaultLedgerDir({ env: { XDG_STATE_HOME: "/state" }, home: "/home/a" })).toBe(
      join("/state", "retrysafe"),
    );
    expect(defaultLedgerDir({ env: {}, home: "/home/a" })).toBe(join("/home/a", ".retrysafe"));
    // A relative XDG_STATE_HOME is invalid by the XDG rules, so it is ignored.
    expect(defaultLedgerDir({ env: { XDG_STATE_HOME: "state" }, home: "/home/a" })).toBe(
      join("/home/a", ".retrysafe"),
    );
    expect(defaultLedgerDir({ env: { XDG_STATE_HOME: " " }, home: "/home/a" })).toBe(
      join("/home/a", ".retrysafe"),
    );
  });

  it("names the file by server id, the same from any working folder", () => {
    const options = { env: { XDG_STATE_HOME: "/state" }, home: "/home/a" };
    expect(defaultLedgerPath("retrysafe-stripe", options)).toBe(
      join("/state", "retrysafe", "retrysafe-stripe.db"),
    );
    const before = process.cwd();
    process.chdir("/");
    try {
      expect(defaultLedgerPath("retrysafe-stripe", options)).toBe(
        join("/state", "retrysafe", "retrysafe-stripe.db"),
      );
    } finally {
      process.chdir(before);
    }
  });

  it("encodes every other character, so ids never collide or leave the folder", () => {
    expect(ledgerFileName("node:server.js")).toBe("node%3Aserver.js.db");
    expect(ledgerFileName("example.com/mcp")).toBe("example.com%2Fmcp.db");
    expect(ledgerFileName("../../etc")).toBe("..%2F..%2Fetc.db");
    expect(ledgerFileName("a/b")).not.toBe(ledgerFileName("a_b"));
    expect(ledgerFileName("a%2Fb")).not.toBe(ledgerFileName("a/b"));
    expect(ledgerFileName("é")).toBe("%C3%A9.db");
    expect(() => ledgerFileName("")).toThrow(TypeError);
  });
});
