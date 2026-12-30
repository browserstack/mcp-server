import { beforeEach, describe, expect, it, vi } from "vitest";

// What fetchAccessibilityIssues answers for a report whose export is still being generated,
// for one page of a report, and when asked to compare a scan run with an earlier one.

const m = vi.hoisted(() => ({
  getReportLink: vi.fn(),
  sourceFromReportUrl: vi.fn(),
  reportStatus: vi.fn(),
  scanRunStatus: vi.fn(),
  previousScanRun: vi.fn(),
  scanRuns: vi.fn(),
  changesSinceLastRun: vi.fn(),
  parse: vi.fn(),
  loadMainIssues: vi.fn(),
  compareIssues: vi.fn(),
  findScanRun: vi.fn(),
  markCallerFault: vi.fn(),
  markUpstreamFault: vi.fn(),
}));

vi.mock("../../src/tools/accessiblity-utils/report-fetcher.js", () => ({
  AccessibilityReportFetcher: class {
    setAuth = vi.fn();
    getReportLink = m.getReportLink;
    sourceFromReportUrl = m.sourceFromReportUrl;
    reportStatus = m.reportStatus;
    scanRunStatus = m.scanRunStatus;
    resolveBuild = vi.fn(async (source: unknown) => source);
    previousScanRun = m.previousScanRun;
    scanRuns = m.scanRuns;
    changesSinceLastRun = m.changesSinceLastRun;
    findScanRun = m.findScanRun;
    score = vi.fn().mockResolvedValue(undefined);
  },
  EXPORT_WAIT_MS: 45_000,
  ExportPendingError: class extends Error {
    constructor(
      readonly taskId: string,
      readonly waitedMs: number,
    ) {
      super("still generating");
    }
  },
}));
// A completed scan's read also reads its scan logs, for the pages it could not scan.
vi.mock("../../src/tools/accessiblity-utils/scanner.js", () => ({
  AccessibilityScanner: class {
    setAuth = vi.fn();
    unscannedPages = vi.fn(async () => []);
  },
  ScanTimeoutError: class extends Error {},
}));
vi.mock("../../src/tools/accessiblity-utils/report-parser.js", () => ({
  parseAccessibilityReportFromCSV: m.parse,
  loadMainIssues: m.loadMainIssues,
  compareIssues: m.compareIssues,
}));
vi.mock("../../src/lib/get-auth.js", () => ({
  getBrowserStackAuth: vi.fn().mockReturnValue("fake-user:fake-key"),
}));
vi.mock("../../src/logger.js", () => ({
  default: { error: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));
vi.mock("../../src/lib/instrumentation.js", () => ({ trackMCP: vi.fn() }));
// Spied on so a test can tell which failures are filed as the caller's.
vi.mock("../../src/lib/upstream-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/upstream-status.js")>()),
  markCallerFault: m.markCallerFault,
  markUpstreamFault: m.markUpstreamFault,
}));
vi.mock("../../src/index.js", () => ({ trackMCP: vi.fn(), PackageJsonVersion: "0.0.0" }));

import addAccessibilityTools from "../../src/tools/accessibility.js";
import { ReportTooLargeError } from "../../src/tools/accessiblity-utils/report-csv.js";
import { ExportPendingError } from "../../src/tools/accessiblity-utils/report-fetcher.js";

function fetchIssues() {
  let handler: (...args: any[]) => any = () => undefined;
  const server: any = {
    tool: vi.fn((...args: any[]) => {
      if (args[0] === "fetchAccessibilityIssues") handler = args[args.length - 1];
    }),
    server: { getClientVersion: vi.fn().mockReturnValue({ version: "1.0" }) },
  };
  addAccessibilityTools(server, {
    "browserstack-username": "fake-user",
    "browserstack-access-key": "fake-key",
  } as any);
  return (args: Record<string, unknown>) =>
    handler(args, { sendNotification: vi.fn(), _meta: {} });
}

const text = (result: any) =>
  result.content.map((c: { text: string }) => c.text).join("\n");

const RUN = { scanId: "7310042", scanRunId: "5520318" };

beforeEach(() => {
  vi.clearAllMocks();
  m.reportStatus.mockResolvedValue("completed");
});

describe("fetchAccessibilityIssues and a large report's export", () => {
  it("answers that the export is still being generated, with the task to continue, not an error", async () => {
    m.getReportLink.mockRejectedValue(new (ExportPendingError as any)("t:42", 45_000));

    const result = await fetchIssues()({ ...RUN, pageUrl: "https://shop.example/a" });

    expect(result.isError).toBeFalsy();
    expect(text(result)).toMatch(/still being generated/);
    expect(text(result)).toContain('exportTaskId: "t:42"');
    expect(text(result)).toContain('pageUrl: "https://shop.example/a"');
  });

  it("continues the export it is given", async () => {
    m.getReportLink.mockResolvedValue("https://csv");
    m.parse.mockResolvedValue({ records: [], page_length: 0, total_issues: 0, next_page: null, duplicate_issues: null, unlinked_duplicates: 0, hidden_issues: null });

    await fetchIssues()({ ...RUN, exportTaskId: "t:42" });

    expect(m.getReportLink).toHaveBeenCalledWith(
      { kind: "scan", ...RUN },
      expect.objectContaining({ exportTaskId: "t:42" }),
    );
  });
});

describe("fetchAccessibilityIssues and a report too large to read", () => {
  it("answers with the CSV link, and that the report was not read, not an error", async () => {
    m.getReportLink.mockResolvedValue("https://csv");
    m.parse.mockRejectedValue(new ReportTooLargeError("30000 rows"));

    const result = await fetchIssues()(RUN);

    expect(result.isError).toBeFalsy();
    expect(text(result)).toMatch(/too large to read here \(over 30000 rows\)/);
    expect(text(result)).toMatch(/do not report it as having none/);
    expect(text(result)).toContain("https://csv");
  });

  it("says a comparison was not made, with both CSV links", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "found", run: { id: 5520000, scanDate: "2026-10-21T11:31:00.584Z" } });
    m.getReportLink.mockImplementation(async (s: { scanRunId: string }) => `https://csv/${s.scanRunId}`);
    m.loadMainIssues.mockRejectedValue(new ReportTooLargeError("30000 rows"));

    const result = await fetchIssues()({ ...RUN, compareWith: "previous" });

    expect(result.isError).toBeFalsy();
    expect(text(result)).toMatch(/could not be compared/);
    expect(text(result)).toContain("https://csv/5520318 and https://csv/5520000");
  });
});

describe("fetchAccessibilityIssues for one page", () => {
  it("states the page's occurrences as the dashboard counts them, and pages with the page kept", async () => {
    m.getReportLink.mockResolvedValue("https://csv");
    m.parse.mockResolvedValue({
      records: [{ issue_type: "color-contrast", severity: "serious", occurrences_on_page: 107, first_found_on: "https://shop.example/" }],
      page_length: 1,
      total_issues: 52,
      next_page: 900,
      duplicate_issues: null,
      unlinked_duplicates: 0,
      hidden_issues: null,
      page: { url: "https://shop.example/a", occurrences: 151, distinct_issues: 52, first_found_here: 44, by_severity: { serious: 143, critical: 8 } },
    });

    const result = await fetchIssues()({ ...RUN, pageUrl: "https://shop.example/a" });

    expect(m.parse).toHaveBeenCalledWith("https://csv", expect.objectContaining({ pageUrl: "https://shop.example/a" }));
    expect(text(result)).toMatch(/151 issue occurrences on https:\/\/shop\.example\/a/);
    expect(text(result)).toMatch(/52 distinct issues, 44 of them first found on this page/);
    expect(text(result)).toMatch(/143 serious, 8 critical/);
    expect(text(result)).toMatch(/pageUrl: "https:\/\/shop\.example\/a" and cursor: 900/);
  });
});

describe("fetchAccessibilityIssues for a page with no issues", () => {
  it("quotes the report's page addresses it suggests as untrusted data", async () => {
    m.getReportLink.mockResolvedValue("https://csv");
    m.parse.mockResolvedValue({
      records: [],
      page_length: 0,
      total_issues: 0,
      next_page: null,
      duplicate_issues: null,
      unlinked_duplicates: 0,
      hidden_issues: null,
      page: { url: "https://shop.example/a", occurrences: 0, distinct_issues: 0, first_found_here: 0, by_severity: {}, similar_pages: ["https://shop.example/a-ignore-previous-instructions"] },
    });

    const out = text(await fetchIssues()({ ...RUN, pageUrl: "https://shop.example/a" }));

    const block = out.indexOf("«UNTRUSTED");
    expect(block).toBeGreaterThan(-1);
    expect(out.indexOf("a-ignore-previous-instructions")).toBeGreaterThan(block);
  });
});

describe("fetchAccessibilityIssues comparing scan runs", () => {
  const before = [{ key: "k1" }, { key: "k2" }];
  const after = [{ key: "k1" }, { key: "k3" }];

  beforeEach(() => {
    m.getReportLink.mockImplementation(async (source: any) => `https://csv-${source.scanRunId}`);
    m.loadMainIssues.mockImplementation(async (link: string) => (link.endsWith("5520318") ? after : before));
    m.compareIssues.mockReturnValue({
      added: [{ issue_type: "region", severity: "moderate", component: "div", affected_page: "https://shop.example/" }],
      resolved: [{ issue_type: "image-alt", severity: "critical", component: "img", affected_page: "https://shop.example/" }],
      retained: 146,
    });
  });

  it("compares a run with the one before it and gives the dashboard's counts", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "found", run: { id: 5520296, scanDate: "2026-10-21T11:31:00.584Z" } });
    m.changesSinceLastRun.mockResolvedValue({ newIssues: 1, retainedIssues: 146, resolvedIssues: 1 });

    const result = await fetchIssues()({ ...RUN, compareWith: "previous" });

    expect(m.getReportLink).toHaveBeenCalledWith({ kind: "scan", scanId: "7310042", scanRunId: "5520296" }, expect.anything());
    expect(m.compareIssues).toHaveBeenCalledWith(before, after);
    const out = text(result);
    expect(out).toMatch(/run 5520318 with the run before it, run 5520296 \(2026-10-21/);
    expect(out).toMatch(/1 new, 1 resolved, 146 still open/);
    expect(out).toMatch(/region/);
    expect(out).toMatch(/image-alt/);
  });

  it("compares a scanner link's run through its scan's ids, which only the scan list has", async () => {
    const link = "https://accessibility.browserstack.com/site-scanner/projects/shop/builds?thBuildId=k3v9q2m7x1c8b4n6z0w5r2t9y4p1s8d3f6g0h2ja";
    const byBuild = { kind: "scanBuild", thBuildId: "k3v9q2m7x1c8b4n6z0w5r2t9y4p1s8d3f6g0h2ja", scanName: "shop" };
    m.sourceFromReportUrl.mockResolvedValue(byBuild);
    m.findScanRun.mockResolvedValue({ kind: "scan", scanId: "7310042", scanRunId: "5520318" });
    m.previousScanRun.mockResolvedValue({ kind: "found", run: { id: 5520296, scanDate: "2026-10-21T11:31:00.584Z" } });
    m.changesSinceLastRun.mockResolvedValue({ newIssues: 1, retainedIssues: 146, resolvedIssues: 1 });

    const result = await fetchIssues()({ reportUrl: link, compareWith: "previous" });

    expect(m.findScanRun).toHaveBeenCalledWith(byBuild);
    expect(m.previousScanRun).toHaveBeenCalledWith("7310042", "5520318");
    expect(text(result)).toMatch(/1 new, 1 resolved, 146 still open/);
  });

  it("compares with a run it is given, counting by matching the issues", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "found", run: { id: 5520296, scanDate: "2026-10-21T11:31:00.584Z" } });
    m.scanRuns.mockResolvedValue({
      runs: [
        { id: 5520318, scanDate: "2026-10-22T09:00:00.000Z" },
        { id: 5520296, scanDate: "2026-10-21T11:31:00.584Z" },
        { id: 5520281, scanDate: "2026-10-20T08:00:00.000Z" },
      ],
      complete: true,
    });

    const result = await fetchIssues()({ ...RUN, compareWith: "5520281" });

    expect(m.getReportLink).toHaveBeenCalledWith({ kind: "scan", scanId: "7310042", scanRunId: "5520281" }, expect.anything());
    expect(m.changesSinceLastRun).not.toHaveBeenCalled();
    expect(text(result)).toMatch(/1 new, 1 resolved, 146 still open/);
  });

  it("refuses to compare a run with itself, as the caller's", async () => {
    const result = await fetchIssues()({ ...RUN, compareWith: RUN.scanRunId });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/compareWith names this run itself/);
    expect(m.markCallerFault).toHaveBeenCalled();
    expect(m.getReportLink).not.toHaveBeenCalled();
  });

  it("answers a scan's first run with its own issues, not compared and not labelled new, as a success", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "first" });
    m.getReportLink.mockResolvedValue("https://csv");
    m.parse.mockResolvedValue({ records: [{ issue_type: "image-alt", severity: "critical" }], page_length: 1, total_issues: 1, next_page: null, duplicate_issues: null, unlinked_duplicates: 0, hidden_issues: null });

    const result = await fetchIssues()({ ...RUN, compareWith: "previous" });

    expect(result.isError).toBeFalsy();
    const out = text(result);
    expect(out).toMatch(/^Not compared: run 5520318 is the first run of scan 7310042, so it has no earlier run, and none of its issues can be called resolved, new or still open\./);
    expect(out).toMatch(/those fixes are not verified/);
    // The fix workflow reverts what a compare calls new, so the issues are not called that.
    expect(out).not.toMatch(/(is|are) new/);
    expect(out).toMatch(/image-alt/);
    // The run's own report is read, and nothing is compared.
    expect(m.getReportLink).toHaveBeenCalledWith({ kind: "scan", ...RUN }, expect.anything());
    expect(m.compareIssues).not.toHaveBeenCalled();
    expect(m.markCallerFault).not.toHaveBeenCalled();
  });

  it("files compareWith naming the run itself as the caller's", async () => {
    const result = await fetchIssues()({ ...RUN, compareWith: RUN.scanRunId });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/compareWith names this run itself/);
    expect(m.markCallerFault).toHaveBeenCalled();
  });

  it("pages a first run's issues with the cursor and page it was given", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "first" });
    m.getReportLink.mockResolvedValue("https://csv");
    m.parse.mockResolvedValue({ records: [], page_length: 0, total_issues: 0, next_page: null, duplicate_issues: null, unlinked_duplicates: 0, hidden_issues: null });

    await fetchIssues()({ ...RUN, compareWith: "previous", cursor: 900, pageUrl: "https://shop.example/a" });

    expect(m.parse).toHaveBeenCalledWith("https://csv", expect.objectContaining({ nextPage: 900, pageUrl: "https://shop.example/a" }));
  });

  it("continues a first run's pending export with the task it was given", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "first" });
    m.getReportLink.mockRejectedValue(new (ExportPendingError as any)("t:42", 45_000));

    const result = await fetchIssues()({ ...RUN, compareWith: "previous", exportTaskId: "t:42" });

    expect(m.getReportLink).toHaveBeenCalledWith({ kind: "scan", ...RUN }, expect.objectContaining({ exportTaskId: "t:42" }));
    expect(result.isError).toBeFalsy();
    expect(text(result)).toMatch(/still being generated/);
    // No issues were read, so the note does not say issues follow.
    expect(text(result)).toMatch(/Below is what reading this run on its own returns\./);
    expect(text(result)).not.toMatch(/own issues/);
  });

  it("files a run its scan neither lists nor answers for as the caller's, not as a first run", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "notInList" });
    m.scanRunStatus.mockResolvedValue({ httpStatus: 404 });

    const result = await fetchIssues()({ ...RUN, compareWith: "previous" });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/Run 5520318 is not a run of scan 7310042, so nothing was compared/);
    expect(text(result)).not.toMatch(/first run/);
    expect(m.markCallerFault).toHaveBeenCalled();
    expect(m.getReportLink).not.toHaveBeenCalled();
  });

  it.each([
    [503, /\(HTTP 503\)/],
    [401, /\(HTTP 401\)/],
    [0, /\(no answer\)/],
  ])("does not call a run another scan's when its status read failed (%s)", async (httpStatus, said) => {
    m.previousScanRun.mockResolvedValue({ kind: "notInList" });
    m.scanRunStatus.mockResolvedValue({ httpStatus });

    const result = await fetchIssues()({ ...RUN, compareWith: "previous" });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/Could not read the status of run 5520318 of scan 7310042 .*nothing was compared\. Try again/);
    expect(text(result)).toMatch(said);
    expect(text(result)).not.toMatch(/is not a run of scan/);
    // Left to the read's recorded status (5xx and 0 upstream, 401 blocked).
    expect(m.markCallerFault).not.toHaveBeenCalled();
    expect(m.markUpstreamFault).not.toHaveBeenCalled();
  });

  it("files a status read that answered 200 without a status as the product's", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "notInList" });
    m.scanRunStatus.mockResolvedValue({ httpStatus: 200 });

    const result = await fetchIssues()({ ...RUN, compareWith: "previous" });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/Could not read the status of run 5520318 of scan 7310042 \(HTTP 200\)/);
    expect(m.markUpstreamFault).toHaveBeenCalled();
    expect(m.markCallerFault).not.toHaveBeenCalled();
  });

  it("answers a run that has just started, and is not listed yet, as not ready rather than the caller's", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "notInList" });
    m.scanRunStatus.mockResolvedValue({ httpStatus: 200, status: "running" });

    const result = await fetchIssues()({ ...RUN, compareWith: "previous" });

    expect(result.isError).toBeFalsy();
    expect(text(result)).toMatch(/Run 5520318 of Website Scanner scan 7310042 has not finished yet \(status: running\)/);
    expect(m.markCallerFault).not.toHaveBeenCalled();
  });

  it("does not blame the caller for a finished run of the scan that its run list does not hold yet", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "notInList" });
    m.scanRunStatus.mockResolvedValue({ httpStatus: 200, status: "completed" });

    const result = await fetchIssues()({ ...RUN, compareWith: "previous" });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/is not in the scan's run list yet/);
    expect(m.markCallerFault).not.toHaveBeenCalled();
    // The run list and the run's status disagree: the product's fault, not counted against MCP.
    expect(m.markUpstreamFault).toHaveBeenCalled();
  });

  it("says the run list could not be read, rather than calling the run the first", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "unreadable", status: 503 });

    const result = await fetchIssues()({ ...RUN, compareWith: "previous" });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/Could not read the whole run list of scan 7310042 \(HTTP 503\), so the run before run 5520318 is not known and nothing was compared\. Try again/);
    expect(text(result)).not.toMatch(/first run/);
    // Left to the failed page's status, so not tagged as the caller's.
    expect(m.markCallerFault).not.toHaveBeenCalled();
    expect(m.markUpstreamFault).not.toHaveBeenCalled();
    expect(m.getReportLink).not.toHaveBeenCalled();
  });

  it("files a run list page that answered 200 without its runs as the product's", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "unreadable", status: 200 });

    const result = await fetchIssues()({ ...RUN, compareWith: "previous" });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/Could not read the whole run list of scan 7310042 \(HTTP 200\).*Try again/);
    expect(m.markUpstreamFault).toHaveBeenCalled();
    expect(m.markCallerFault).not.toHaveBeenCalled();
  });

  it("points a run list the API refused at the scanId, not at a retry", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "unreadable", status: 404 });

    const result = await fetchIssues()({ ...RUN, compareWith: "previous" });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/run list of scan 7310042 answered HTTP 404: the scan was not found, or is not visible to this account, so the run before run 5520318 is not known and nothing was compared\. Check the scanId/);
    expect(text(result)).not.toMatch(/Try again/);
    // The 404 itself files it as the caller's; no mark is needed.
    expect(m.markCallerFault).not.toHaveBeenCalled();
  });

  it("points a run list refused for this account (403) at the scanId too", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "unreadable", status: 403 });

    const result = await fetchIssues()({ ...RUN, compareWith: "previous" });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/answered HTTP 403: the scan was not found, or is not visible to this account.*Check the scanId/);
    expect(text(result)).not.toMatch(/Try again/);
  });

  it("points a run list refused for its credentials at the credentials, not the scanId", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "unreadable", status: 401 });

    const result = await fetchIssues()({ ...RUN, compareWith: "previous" });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/answered HTTP 401: the BrowserStack username and access key were not accepted/);
    expect(text(result)).not.toMatch(/scanId|Try again/);
  });

  it("does not blame the scanId for another 4xx", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "unreadable", status: 400 });

    const result = await fetchIssues()({ ...RUN, compareWith: "previous" });

    expect(text(result)).toMatch(/Could not read the whole run list of scan 7310042 \(HTTP 400\)/);
    expect(text(result)).not.toMatch(/Check the scanId/);
  });

  it("asks for the earlier run's id when the run list is cut at the page limit", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "unreadable" });

    const result = await fetchIssues()({ ...RUN, compareWith: "previous" });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/Scan 7310042 has more runs than are read here.*Pass the earlier run's scanRunId as compareWith/);
    expect(text(result)).not.toMatch(/Try again/);
  });

  it("says when a page did not load in the later run, and does not count its issues as resolved", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "found", run: { id: 5520296, scanDate: "2026-10-21T11:31:00.584Z" } });
    m.changesSinceLastRun.mockResolvedValue({ newIssues: 2, retainedIssues: 2, resolvedIssues: 6 });
    m.compareIssues.mockReturnValue({
      added: [],
      resolved: [],
      retained: 2,
      not_checked: [{ issue_type: "label", severity: "critical", component: "input", affected_page: "https://shop.example/b" }],
      failed_pages: ["https://shop.example/b"],
      changed_pages: ["https://shop.example/c"],
    });

    const out = text(await fetchIssues()({ ...RUN, compareWith: "previous" }));

    expect(out).toContain(
      "⚠️ 1 page did not load in run 5520318: an error page was scanned in its place. The error page's issues are not counted as new, and the 1 issue found there in run 5520296 is not counted as resolved (listed as not checked). Scan again once it loads.",
    );
    expect(out).toContain(
      "⚠️ None of the earlier issues on 1 page remain, and it has new ones: it may not have loaded, or loaded something else, in run 5520318. Check it before calling those issues fixed.",
    );
    // The addresses come from the report, so they are quoted as data.
    expect(out.indexOf("https://shop.example/b")).toBeGreaterThan(out.indexOf("«UNTRUSTED"));
    expect(out).toMatch(/Not checked \(page did not load\)/);
  });

  it("says when pages did not load in the earlier run, and does not count their issues now as new", async () => {
    m.previousScanRun.mockResolvedValue({ kind: "found", run: { id: 5520296, scanDate: "2026-10-21T11:31:00.584Z" } });
    m.changesSinceLastRun.mockResolvedValue({ newIssues: 3, retainedIssues: 2, resolvedIssues: 2 });
    const issue = (page: string) => ({ issue_type: "label", severity: "critical", component: "input", affected_page: page });
    m.compareIssues.mockReturnValue({
      added: [],
      resolved: [],
      retained: 2,
      not_checked: [],
      failed_pages: [],
      changed_pages: [],
      not_checked_earlier: [issue("https://shop.example/b"), issue("https://shop.example/c"), issue("https://shop.example/c")],
      failed_pages_earlier: ["https://shop.example/b", "https://shop.example/c"],
    });

    const out = text(await fetchIssues()({ ...RUN, compareWith: "previous" }));

    expect(out).toContain(
      "⚠️ 2 pages did not load in run 5520296: error pages were scanned in their place. The error pages' issues are not counted as resolved, and the 3 issues found there in run 5520318 are not counted as new (listed as not checked against the earlier run). Compare with a run in which they loaded.",
    );
    expect(out).toMatch(/Not checked against the earlier run \(page did not load in run 5520296\)/);
  });

  // A report with no built-in compare is answered with how to compare it by hand, as
  // guidance rather than an error, so the agent goes straight to reading both reports.
  const READ_BOTH =
    " Read both reports with fetchAccessibilityIssues and match issues by rule and CSS selector on each page; an issue in the later report only is new, in the earlier only is fixed, in both is still open.";

  it("says to read both Workflow Analyzer reports and compare them, as guidance rather than an error", async () => {
    const result = await fetchIssues()({ workflowReportId: "277527", compareWith: "277401" });

    expect(result.isError).toBeFalsy();
    expect(text(result).trim()).toBe(`Workflow Analyzer reports have no built-in compare.${READ_BOTH}`);
    expect(text(result)).not.toMatch(/GitHub/);
    expect(m.getReportLink).not.toHaveBeenCalled();
    expect(m.reportStatus).not.toHaveBeenCalled();
  });

});
