/**
 * REPRO-SIGNED (15 December 2026): a signed run's "Reproduce this" never guesses a package name.
 * The badge test repository retrysafe/retrysafe-badge-test is not on npm, yet its page said
 * `npx -y retrysafe-badge-test@0.1.0`. A signed run keeps only the program's name, never its
 * arguments, so the page points at a checkout of the repository the signed token named, with
 * that repository's own start command.
 */
import { describe, expect, it } from "vitest";
import { renderReportPage, signedRunRepository, type VerificationInfo } from "../src/render.ts";
import { validateReport } from "../src/schema.ts";
import { duplicatesReport } from "./fixtures.ts";

function page(verification: VerificationInfo): string {
  const checked = validateReport(duplicatesReport());
  if (!checked.ok) throw new Error("fixture invalid");
  return renderReportPage({
    report: checked.report,
    verification,
    newerUnverified: null,
    reportId: "rpt_1",
    createdAt: "2026-10-12T10:00:00.000Z",
    displayName: "Dupe MCP",
    repoUrl: null,
    baseUrl: "https://retrysafe.com",
  });
}

const signed: VerificationInfo = {
  verified: true,
  reason: null,
  repository: "retrysafe/retrysafe-badge-test",
  workflowRef: null,
  runId: null,
};

function reproducePanel(html: string): string {
  const start = html.indexOf('<div class="rp-repro">');
  return html.slice(start, html.indexOf("</div>", start));
}

describe("REPRO-SIGNED: a signed run's reproduce line", () => {
  it("REPRO-SIGNED-1 names the repository's checkout and its own start command, no package", () => {
    const panel = reproducePanel(page(signed));
    expect(panel).toContain(
      "npx -y @retrysafe/cli test -- &lt;the repository&#39;s start command&gt;",
    );
    expect(panel).toContain(
      'from a checkout of <a href="https://github.com/retrysafe/retrysafe-badge-test"',
    );
    expect(panel).toContain("does not guess one");
    expect(panel).not.toMatch(/npx -y (?!@retrysafe\/cli)\S+@/);
  });

  it("REPRO-SIGNED-2 an unverified upload and a Run by RetrySafe page keep the published-package line", () => {
    const unverified = reproducePanel(page({ ...signed, verified: false, repository: null }));
    expect(unverified).toMatch(/npx -y @retrysafe\/cli test -- npx -y \S+@/);
    expect(signedRunRepository({ ...signed, runByRetrySafe: true })).toBeNull();
  });

  it("REPRO-SIGNED-3 a repository name that is not owner/name is never put in the link", () => {
    expect(signedRunRepository({ ...signed, repository: 'a/b"><script>' })).toBeNull();
    expect(signedRunRepository({ ...signed, repository: "no-slash" })).toBeNull();
    expect(signedRunRepository(signed)).toBe("retrysafe/retrysafe-badge-test");
  });
});
