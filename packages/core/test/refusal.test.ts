/**
 * The refusal a blocked call is told. The text is a snapshot on purpose:
 * it is the words a person reads at the worst moment, so any change to it must be seen in review.
 * It must be plain words, name the exact resolve command with the operation ID filled in, and
 * give the new-operation-ID option.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  blockedActionText,
  isPlaceholderNote,
  isTooShortNote,
  ledgerFlag,
  NOTE_PLACEHOLDER,
  resolveCommand,
  shellWord,
} from "../src/refusal.js";

const ID = "01KTESTOPERATIONID0000000000";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the refusal text", () => {
  it("F01 snapshot: an identical call is blocked (nothing was sent), record in the default place", () => {
    vi.stubEnv("XDG_STATE_HOME", "/home/alice/.local/state");
    expect(
      blockedActionText(ID, {
        serverId: "retrysafe-stripe",
        ledgerPath: "/home/alice/.local/state/retrysafe/retrysafe-stripe.db",
      }),
    ).toMatchSnapshot();
  });

  it("F02 snapshot: the call itself was sent and got no clear answer, record in a chosen place", () => {
    vi.stubEnv("XDG_STATE_HOME", "/home/alice/.local/state");
    expect(
      blockedActionText(
        ID,
        { serverId: "node-3f9a1c0b7d2e", ledgerPath: "/srv/my agent/ledger.db" },
        true,
      ),
    ).toMatchSnapshot();
  });

  it("F03 names both commands with the operation ID filled in, and the new-ID option", () => {
    vi.stubEnv("XDG_STATE_HOME", "/s");
    const text = blockedActionText(ID, { serverId: "x", ledgerPath: "/s/retrysafe/x.db" });
    expect(text).toContain(
      `retrysafe ops resolve ${ID} --confirmed --note "<describe what you checked with the provider>" --server-id x`,
    );
    expect(text).toContain(
      `retrysafe ops resolve ${ID} --not-executed --note "<describe what you checked with the provider>" --server-id x`,
    );
    expect(text).toContain("with a new operation ID");
    expect(text).toContain("sends nothing");
    expect(text).toContain(
      "Check with the provider first, then run one of these, replacing the note with what you found. Settling without checking with the provider is a guess, and a wrong guess can make the action run twice or not at all.",
    );
  });

  it("F06 the printed note is a placeholder that resolve refuses", () => {
    expect(NOTE_PLACEHOLDER).toBe("<describe what you checked with the provider>");
    expect(isPlaceholderNote(NOTE_PLACEHOLDER)).toBe(true);
    expect(isPlaceholderNote("what you checked")).toBe(true);
    expect(isPlaceholderNote("<anything in brackets>")).toBe(true);
    expect(isPlaceholderNote("checked the dashboard, no refund")).toBe(false);
    expect(isPlaceholderNote("")).toBe(false);
    for (const standIn of ["todo", "TBD.", "n/a", "NA", "none", "x", "Test"]) {
      expect(isPlaceholderNote(standIn), standIn).toBe(true);
    }
    expect(isTooShortNote("ok")).toBe(true);
    expect(isTooShortNote("looked it up")).toBe(false);
    expect(isTooShortNote("")).toBe(false);
  });

  it("F04 uses no jargon in the words a person reads", () => {
    vi.stubEnv("XDG_STATE_HOME", "/s");
    const text = blockedActionText(ID, { serverId: "x", ledgerPath: "/s/retrysafe/x.db" });
    for (const word of [
      "ledger",
      "reconcil",
      "UNCERTAIN",
      "RECONCILED",
      "idempoten",
      "state machine",
      "DISPATCHED",
      "transition",
    ]) {
      expect(text.toLowerCase()).not.toContain(word.toLowerCase());
    }
    expect(text).not.toContain("vibes");
  });

  it("F05 points the command at the record the call was made against", () => {
    vi.stubEnv("XDG_STATE_HOME", "/s");
    expect(ledgerFlag({ serverId: "a", ledgerPath: "/s/retrysafe/a.db" })).toBe("--server-id a");
    expect(ledgerFlag({ serverId: "a", ledgerPath: "/elsewhere/a.db" })).toBe(
      "--ledger /elsewhere/a.db",
    );
    // Words a shell would split or expand are quoted.
    expect(ledgerFlag({ serverId: "a", ledgerPath: "/with space/it's.db" })).toBe(
      "--ledger '/with space/it'\\''s.db'",
    );
    expect(
      ledgerFlag({ serverId: "host:8080/mcp", ledgerPath: "/s/retrysafe/host%3A8080%2Fmcp.db" }),
    ).toBe("--server-id host:8080/mcp");
    expect(shellWord("a b")).toBe("'a b'");
    expect(
      resolveCommand(ID, "confirmed", { serverId: "a", ledgerPath: "/s/retrysafe/a.db" }),
    ).toBe(
      `retrysafe ops resolve ${ID} --confirmed --note "<describe what you checked with the provider>" --server-id a`,
    );
  });
});
