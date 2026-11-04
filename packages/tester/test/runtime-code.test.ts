import { describe, expect, it } from "vitest";
import { runtimeCodeFrom } from "../src/session.ts";

describe("through-runtime detection reads RetrySafe's answer from _meta first", () => {
  it("RC-1 the code is read from _meta, with or without structured content", () => {
    const meta = { "com.retrysafe/answer": { code: "retrysafe.uncertain", operation_id: "OP" } };
    expect(runtimeCodeFrom({ isError: true, content: [], _meta: meta })).toBe(
      "retrysafe.uncertain",
    );
    // The structured content of the server's own result does not matter when _meta has the answer.
    expect(
      runtimeCodeFrom({ isError: true, content: [], structuredContent: { id: "x" }, _meta: meta }),
    ).toBe("retrysafe.uncertain");
  });

  it("RC-2 a server that still sends the code as structured content is read as before", () => {
    expect(
      runtimeCodeFrom({ isError: true, structuredContent: { code: "retrysafe.uncertain" } }),
    ).toBe("retrysafe.uncertain");
    expect(
      runtimeCodeFrom({ isError: true, structuredContent: { code: "some_provider_code" } }),
    ).toBe(null);
  });

  it("RC-3 a repeat marker means deduplicated, and a plain result means no runtime", () => {
    expect(
      runtimeCodeFrom({ _meta: { "com.retrysafe/repeat": { repeat_of_earlier_call: true } } }),
    ).toBe("retrysafe.deduplicated");
    expect(runtimeCodeFrom({ content: [], structuredContent: { id: "ch_1" } })).toBe(null);
  });
});
