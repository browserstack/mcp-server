import { beforeEach, describe, expect, it, vi } from "vitest";

// An agent asked to "fetch the issues from this report" was handed the saved false
// positives as one note among many, and reported the report's own list and totals without
// removing them. What has to hold: when saved entries cover issues in the answer, the
// answer opens by saying to remove them before giving any list or count, marks each issue
// they may cover, labels its totals as before that removal, and closes by saying how to
// report what is left. Without saved entries, the answer is what it always was.

const m = vi.hoisted(() => ({
  parse: vi.fn(),
  memoryForReport: vi.fn(),
}));

vi.mock("../../src/tools/accessiblity-utils/report-fetcher.js", () => ({
  AccessibilityReportFetcher: class {
    setAuth = vi.fn();
    getReportLink = vi.fn(async () => "https://exports.example/report.csv");
    reportStatus = vi.fn(async () => "completed");
    resolveBuild = vi.fn(async (source: unknown) => source);
    score = vi.fn(async () => undefined);
  },
  EXPORT_WAIT_MS: 45_000,
  ExportPendingError: class extends Error {},
}));
vi.mock("../../src/tools/accessiblity-utils/report-parser.js", () => ({
  parseAccessibilityReportFromCSV: m.parse,
  loadMainIssues: vi.fn(),
  compareIssues: vi.fn(),
}));
vi.mock(
  "../../src/tools/accessiblity-utils/fp-memory.js",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    memoryForReport: m.memoryForReport,
  }),
);
vi.mock("../../src/lib/get-auth.js", () => ({
  getBrowserStackAuth: vi.fn().mockReturnValue("fake-user:fake-key"),
}));
vi.mock("../../src/logger.js", () => ({
  default: { error: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));
vi.mock("../../src/lib/instrumentation.js", () => ({ trackMCP: vi.fn() }));
vi.mock("../../src/index.js", () => ({
  trackMCP: vi.fn(),
  PackageJsonVersion: "0.0.0",
}));

import addAccessibilityTools from "../../src/tools/accessibility.js";

function fetchIssues() {
  let handler: (...args: any[]) => any = () => undefined;
  const server: any = {
    tool: vi.fn((...args: any[]) => {
      if (args[0] === "fetchAccessibilityIssues")
        handler = args[args.length - 1];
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

const texts = (result: any): string[] =>
  result.content.map((c: { text: string }) => c.text);

const PAGE = "https://www.shop.example/checkout";
const issue = (issue_type: string, component: string) => ({
  issue_type,
  component,
  HTML_snippet: `<${component.replace("#", "")}>`,
  severity: "serious",
  affected_page: PAGE,
});

const REPORT = {
  records: [
    issue("role-required", "acme-header-button#"),
    issue("role-required", "acme-menu-trigger#"),
    issue("image-alt", "img#"),
  ],
  rules: {
    "role-required": { description: "Interactive elements need a role" },
    "image-alt": { description: "Images need alt text" },
  },
  summary: {
    by_severity: { serious: 3 },
    by_rule: [
      { issue_type: "role-required", count: 2 },
      { issue_type: "image-alt", count: 1 },
    ],
    needs_review: 0,
    best_practice: 0,
  },
  page_length: 3,
  total_issues: 3,
  next_page: null,
  remaining: 0,
  duplicate_issues: null,
  unlinked_duplicates: 0,
  hidden_issues: null,
};

const MEMORY = {
  groups: [
    {
      learningId: "mem_41",
      ruleCode: "role-required",
      verdict: "false_positive",
      entryCount: 1,
      entryIds: ["fp_41"],
      scopes: ["component_family"],
      sites: ["www.shop.example"],
      patternSites: ["www.shop.example"],
      savedByYou: true,
      pendingReview: 0,
      examples: [{ tag: "acme-header-button" }],
    },
  ],
  learnings: new Map([
    [
      "mem_41",
      {
        id: "mem_41",
        title: "role-required · acme- controls",
        text: "acme- custom elements: the role is set in each shadow root; the host has none. Not FP: none",
      },
    ],
  ]),
};

const RUN = { scanId: "7310042", scanRunId: "5520318" };

beforeEach(() => {
  vi.clearAllMocks();
  m.parse.mockResolvedValue(structuredClone(REPORT));
});

describe("fetchAccessibilityIssues with saved false positives", () => {
  it("opens by saying to remove them before giving any list or count", async () => {
    m.memoryForReport.mockResolvedValue(MEMORY);

    const lines = texts(await fetchIssues()(RUN));

    expect(lines[0]).toMatch(/Saved false positives apply to this report/);
    expect(lines[0]).toContain("2 of the 3 issues below");
    expect(lines[0]).toMatch(/Before you give the user any list, count/);
    const firstCount = lines.findIndex((l) => l.startsWith("Retrieved"));
    expect(firstCount).toBeGreaterThan(0);
    expect(lines[firstCount]).toContain(
      "Total: 3, before removing saved false positives",
    );
  });

  it("asks only for the rules and the sites of the issues it answers with", async () => {
    m.memoryForReport.mockResolvedValue(MEMORY);

    await fetchIssues()(RUN);

    expect(m.memoryForReport.mock.calls[0][1]).toEqual([
      "role-required",
      "image-alt",
    ]);
    expect(m.memoryForReport.mock.calls[0][2]).toEqual(["www.shop.example"]);
  });

  it("marks the issues the entries may cover, and only those", async () => {
    m.memoryForReport.mockResolvedValue(MEMORY);

    const block = texts(await fetchIssues()(RUN)).find((l) =>
      l.startsWith("Issues:"),
    )!;
    const issues = JSON.parse(block.split("\n")[2]).issues;

    expect(issues.map((i: any) => i.saved_fp)).toEqual([
      ["mem_41"],
      ["mem_41"],
      undefined,
    ]);
    expect(issues[0].match_check).toContain("'Not FP:'");
    // A different kind of element than the one saved gets the check that says so.
    expect(issues[1].match_check).toContain("this is <acme-menu-trigger>");
  });

  it("gives the memory before the issues and how to report what is left after them", async () => {
    m.memoryForReport.mockResolvedValue(MEMORY);

    const lines = texts(await fetchIssues()(RUN));
    const memoryAt = lines.findIndex((l) =>
      l.startsWith("False-positive learnings for this report:"),
    );
    const issuesAt = lines.findIndex((l) => l.startsWith("Issues:"));
    const closingAt = lines.findIndex((l) =>
      l.includes("show only the issues left"),
    );

    expect(memoryAt).toBeGreaterThan(-1);
    expect(memoryAt).toBeLessThan(issuesAt);
    expect(closingAt).toBeGreaterThan(issuesAt);
  });

  it("answers as it always did when no saved entry covers these issues", async () => {
    m.memoryForReport.mockResolvedValue({
      ...MEMORY,
      groups: [
        {
          ...MEMORY.groups[0],
          sites: ["elsewhere.example"],
          patternSites: ["elsewhere.example"],
        },
      ],
    });

    const lines = texts(await fetchIssues()(RUN));

    expect(lines[0]).not.toMatch(/Saved false positives/);
    expect(lines.join("\n")).not.toContain('"saved_fp"');
    expect(lines.join("\n")).toContain("Total: 3)");
  });

  it("answers as it always did when the account has no memory", async () => {
    m.memoryForReport.mockResolvedValue(undefined);

    const lines = texts(await fetchIssues()(RUN));

    expect(lines.join("\n")).not.toMatch(/false positive/i);
    expect(lines.join("\n")).toContain("Total: 3)");
  });
});

describe("fetchAccessibilityIssues first page, with saved false positives on later pages", () => {
  // Agents that stopped at the first page, or read the CSV, reported false positives that
  // were only on later pages as real and said none were saved.
  const firstPage = (later: { cursor: number; records: unknown[] }[]) => ({
    ...structuredClone(REPORT),
    records: [issue("image-alt", "img#")],
    rules: { "image-alt": REPORT.rules["image-alt"] },
    page_length: 1,
    next_page: 400,
    remaining: later.reduce((n, p) => n + p.records.length, 0),
    later_pages: later,
  });

  it("reads the memory for every rule in the report, and says where the covered issues are", async () => {
    m.parse.mockResolvedValue(
      firstPage([
        {
          cursor: 400,
          records: [issue("role-required", "acme-header-button#")],
        },
      ]),
    );
    m.memoryForReport.mockResolvedValue(MEMORY);
    const out = texts(await fetchIssues()(RUN));
    expect(m.memoryForReport.mock.calls[0][1]).toEqual([
      "role-required",
      "image-alt",
    ]);
    expect(out[0]).toContain(
      "Saved false positives apply to this report: 1 issue on later pages",
    );
    const all = out.join("\n");
    expect(all).toContain('"page_cursor":400');
    expect(all).toContain(
      "The CSV still lists the issues saved as false positives and does not mark them",
    );
  });

  it("keeps the first page under the size a client shows inline, counting what does not fit", async () => {
    // 186 covered issues once made a first page of 56 KB, which Claude Code saved to a file
    // that an agent without file tools could not open.
    const big = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        ...issue("role-required", `acme-header-button#b${i}`),
        HTML_snippet: `<acme-header-button id="b${i}" class="${"c".repeat(300)}">`,
      }));
    const report = firstPage([
      { cursor: 400, records: big(150) },
      { cursor: 900, records: big(150) },
    ]);
    // Sized so the page, with its other notes, leaves room to list a few later rows.
    report.records = Array.from({ length: 62 }, (_, i) => ({
      ...issue("image-alt", `img#i${i}`),
      HTML_snippet: `<img id="i${i}" src="${"s".repeat(400)}">`,
    }));
    m.parse.mockResolvedValue(report);
    m.memoryForReport.mockResolvedValue(MEMORY);
    const out = texts(await fetchIssues()(RUN));
    const all = out.join("");
    // Near the limit, so the later list had to shrink to fit, not just fit by itself.
    expect(all.length).toBeGreaterThan(40_000);
    expect(all.length).toBeLessThanOrEqual(45_000);
    // Fewer listed than the later list's own budget holds (about 30 rows like these).
    const listed = (all.match(/"page_cursor"/g) ?? []).length;
    expect(listed).toBeGreaterThan(0);
    expect(listed).toBeLessThan(25);
    expect(all).toContain(
      "marked issues on later pages are too many to list here",
    );
    expect(all).toContain("on the page at cursor 900");
  });
});
