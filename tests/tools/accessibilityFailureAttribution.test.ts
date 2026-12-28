import { describe, expect, it } from "vitest";
import { withUpstreamScope } from "../../src/lib/upstream-status.js";
import {
  attributeScanFailure,
  failedRunResponse,
} from "../../src/tools/accessiblity-utils/report-answers.js";

// A failed run comes back as a 200 with the reason in prose, so without this the row
// was an unexplained failure counted against MCP, whatever the scanner actually said.

function attributed(details: Parameters<typeof attributeScanFailure>[0]) {
  const scope: Record<string, unknown> = {};
  withUpstreamScope(scope, () => attributeScanFailure(details));
  return scope;
}

const page = (reason: string) => ({
  pageUrl: "https://site.example/",
  status: "failure",
  reason,
});

describe("attributeScanFailure", () => {
  it("files a plan's fair-usage refusal as the caller's, blocked", () => {
    expect(
      attributed({
        reason: "Fair usage limit reached for your plan",
        pages: [],
      }),
    ).toEqual({ callerFault: true, blocked: true });
  });

  it("files the scanner's own fault as upstream", () => {
    expect(attributed({ reason: "Something went wrong", pages: [] })).toEqual({
      upstreamFault: true,
    });
  });

  it("files a page the scanner could not reach as the caller's site", () => {
    expect(
      attributed({ reason: "The requested page is not reachable", pages: [] }),
    ).toEqual({ callerFault: true });
    expect(attributed({ pages: [page("[HTTP 403] Forbidden")] })).toEqual({
      callerFault: true,
    });
  });

  // The scanner joins one message per error code, and gives a code it has no message for
  // the general "Something went wrong" one, so the real cause can stand beside it.
  it.each([
    [
      "an unreachable page",
      "The requested page is not reachable. Please ensure the domain is accessible, Something went wrong. Please contact support if the issue persists, accessibility_test_case_save_failure",
    ],
    [
      "a refused login",
      "Something went wrong. Please contact support if the issue persists, accessibility_test_case_save_failure, Login failed due to incorrect username or password. Please enter the correct details and try again",
    ],
  ])(
    "files %s as the caller's when a general message stands beside it",
    (_, reason) => {
      expect(attributed({ reason, pages: [] })).toEqual({ callerFault: true });
    },
  );

  it("keeps a scan script timeout upstream", () => {
    expect(
      attributed({
        reason:
          "Something went wrong. Please contact support if the issue persists, script_timeout_error",
        pages: [page("Page loaded successfully; Failed to process issues")],
      }),
    ).toEqual({ upstreamFault: true });
  });

  it("keeps a scan script timeout upstream beside a site's cause", () => {
    expect(
      attributed({
        reason:
          "The requested page is not reachable. Please ensure the domain is accessible, Something went wrong. Please contact support if the issue persists, script_timeout_error",
        pages: [],
      }),
    ).toEqual({ upstreamFault: true });
  });

  it("files a crawl that failed on the scanner's side as upstream", () => {
    expect(
      attributed({
        reason:
          "The crawl failed on our side. Run the scan again, and contact support if it fails again.",
        pages: [],
      }),
    ).toEqual({ upstreamFault: true });
  });

  it("files a site's own limit or refusal as the caller's site, not the plan", () => {
    // "Method Not Allowed" and "Time limit exceeded" are the site's words, not a plan
    // limit, and a page's line never speaks for the plan whatever it says.
    expect(
      attributed({ pages: [page("[HTTP 405] Method Not Allowed")] }),
    ).toEqual({ callerFault: true });
    expect(attributed({ reason: "Time limit exceeded", pages: [] })).toEqual({
      callerFault: true,
    });
    expect(
      attributed({ pages: [page("Fair usage limit reached for your plan")] }),
    ).toEqual({ callerFault: true });
    expect(
      attributed({ reason: "Usage limit exceeded for your plan", pages: [] }),
    ).toEqual({ callerFault: true, blocked: true });
  });

  it("lets the run's own reason decide over its pages' lines", () => {
    expect(
      attributed({
        reason: "The requested page is not reachable",
        pages: [page("Failed to start the test")],
      }),
    ).toEqual({ callerFault: true });
  });

  it("records nothing when the API gave no reason at all", () => {
    expect(attributed({ pages: [] })).toEqual({});
    expect(attributed({ reason: "  ", pages: [page("")] })).toEqual({});
  });
});

// A failed report is answered with an error result and no 4xx behind it, so without an
// attribution the row was filed `unknown`, which reads as this server's own failure.
describe("failedRunResponse", () => {
  const PREFACE = "Read the report link as a build.";

  async function attributedFailure(
    source: Parameters<typeof failedRunResponse>[0],
  ) {
    const scope: Record<string, unknown> = {};
    const result = await withUpstreamScope(scope, () =>
      failedRunResponse(source, "failed", {} as any, [PREFACE]),
    );
    const text = (result?.content ?? [])
      .map((c) => ("text" in c ? c.text : ""))
      .join("\n");
    return { scope, result, text };
  }

  it("files a build with no accessibility results as the caller's set-up", async () => {
    const { scope, result, text } = await attributedFailure({
      kind: "build",
      buildId: "abc123",
    });
    expect(result?.isError).toBe(true);
    expect(text).toMatch(
      `${PREFACE}\nBuild abc123 has no accessibility results (status: failed).`,
    );
    expect(scope).toEqual({ callerFault: true });
  });

  it("files a Workflow Analyzer report whose processing stopped as upstream", async () => {
    const { scope, result, text } = await attributedFailure({
      kind: "workflow",
      reportId: "288526",
    });
    expect(result?.isError).toBe(true);
    expect(text).toMatch(
      `${PREFACE}\nWorkflow Analyzer report 288526 has no accessibility results (status: failed)`,
    );
    expect(scope).toEqual({ upstreamFault: true });
  });
});
