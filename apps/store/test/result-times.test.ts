/** W2 item 6: the server result page writes times for people, and its tool-by-tool section says Show. */
import { describe, expect, it } from "vitest";
import { formatUtc, formatUtcDate, renderReportPage } from "../src/render.ts";
import { validateReport } from "../src/schema.ts";
import { duplicatesReport } from "./fixtures.ts";

describe("W2-RESULT times and the Show section on the server result page", () => {
  it("W2-RESULT-1 times read '12 October 2026, 10:00 UTC', never ISO", () => {
    expect(formatUtc("2026-10-12T10:00:00.000Z")).toBe("12 October 2026, 10:00 UTC");
    expect(formatUtc("2026-01-05T07:05:00Z")).toBe("5 January 2026, 07:05 UTC");
    expect(formatUtcDate("2026-10-12T10:00:00.000Z")).toBe("12 October 2026");
    expect(formatUtc("not a time")).toBe("not a time");
    const checked = validateReport(duplicatesReport());
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const html = renderReportPage({
      report: checked.report,
      verification: {
        verified: false,
        reason: null,
        repository: null,
        workflowRef: null,
        runId: null,
      },
      newerUnverified: {
        reportId: "rpt_x",
        result: "SAFE",
        createdAt: "2026-10-13T08:30:00.000Z",
        reason: null,
      },
      reportId: "rpt_1",
      createdAt: "2026-10-12T10:00:00.000Z",
      displayName: "Dupe MCP",
      repoUrl: null,
      baseUrl: "https://retrysafe.com",
    });
    expect(html).toContain("Tested at: <time");
    expect(html).toContain(">12 October 2026, 10:00 UTC</time>");
    expect(html).toContain("uploaded at 13 October 2026, 08:30 UTC");
    expect(html).toContain("tested <time");
    expect(html).toContain(">12 October 2026</time>");
    expect(html).not.toMatch(/>\d{4}-\d\d-\d\dT\d\d:/);
  });

  it("W2-RESULT-2 'Every check, tool by tool' shows a marker and the word Show, then Hide", () => {
    const checked = validateReport(duplicatesReport());
    if (!checked.ok) throw new Error("fixture invalid");
    const html = renderReportPage({
      report: checked.report,
      verification: {
        verified: true,
        reason: null,
        repository: "a/b",
        workflowRef: null,
        runId: null,
      },
      newerUnverified: null,
      reportId: "rpt_1",
      createdAt: "2026-10-12T10:00:00.000Z",
      displayName: "Dupe MCP",
      repoUrl: null,
      baseUrl: "https://retrysafe.com",
    });
    expect(html).toContain("<span>Every check, tool by tool</span>");
    expect(html).toContain("Show ▸");
    expect(html).toContain("Hide ▾");
    expect(html).toContain(".rp-checks[open] .tog .when-open{display:inline}");
    expect(html).toContain(".rp-checks .tog .when-open{display:none}");
  });
});
