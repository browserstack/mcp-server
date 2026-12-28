import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, Mock, vi } from "vitest";

// Reading a report's CSV as it downloads: what is kept of each row, the hosted server's
// limits, and how many reports are read at once.

const config = vi.hoisted(() => ({ REMOTE_MCP: true }));
vi.mock("../../src/config.js", () => ({ default: config }));
vi.mock("../../src/lib/apiClient.js", () => ({ apiClient: { get: vi.fn() } }));
vi.mock("../../src/logger.js", () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import {
  withUpstreamScope,
  type UpstreamScope,
} from "../../src/lib/upstream-status.js";
import { callScope } from "../../src/lib/call-context.js";
import { apiClient } from "../../src/lib/apiClient.js";
import logger from "../../src/logger.js";
import {
  DOWNLOAD_IDLE_MS,
  HOSTED_MAX_READ_MS,
  HOSTED_MAX_REPORT_BYTES,
  HOSTED_MAX_REPORT_ROWS,
  HOSTED_MAX_WAIT_MS,
  loadReport,
  MAX_CONCURRENT_REPORTS,
  notReadResponse,
  ReportsBusyError,
  ReportTooLargeError,
  reportLimits,
  reportNotReadNote,
} from "../../src/tools/accessiblity-utils/report-csv.js";
import { diffExports } from "../../src/tools/accessiblity-utils/compare-lists.js";

const get = apiClient.get as Mock;
const LINK = "https://csv.example/report.csv?signature=secret";
const HEADER = "Issue type,HTML snippet,Internal id\n";

const answer = (data: unknown) => ({ ok: true, statusText: "OK", data });
const serve = (chunks: Iterable<string | Buffer>) => {
  const body = Readable.from(chunks);
  get.mockResolvedValueOnce(answer(body));
  return body;
};

beforeEach(() => {
  vi.resetAllMocks();
  config.REMOTE_MCP = true;
});
afterEach(() => vi.useRealTimers());

describe("loadReport", () => {
  it("asks for a stream, and reads rows and characters split across chunks", async () => {
    const bytes = Buffer.from(`${HEADER}label,"<p>é😀</p>",1\nregion,<b>,2\n`);
    serve(Array.from(bytes, (b) => Buffer.from([b])));

    const { parsed } = await loadReport(LINK);

    expect(get).toHaveBeenCalledWith({
      url: LINK,
      responseType: "stream",
      timeout: HOSTED_MAX_READ_MS,
    });
    expect(parsed.map((r) => ({ ...r }))).toEqual([
      { "Issue type": "label", "HTML snippet": "<p>é😀</p>" },
      { "Issue type": "region", "HTML snippet": "<b>" },
    ]);
  });

  it("names every column but keeps only the ones the answers read", async () => {
    serve([`${HEADER}label,<b>,1\n`]);

    const { parsed, columns } = await loadReport(LINK);

    expect(columns).toEqual(["Issue type", "HTML snippet", "Internal id"]);
    expect(Object.keys(parsed[0])).toEqual(["Issue type", "HTML snippet"]);
  });

  it("finds an error page by the part of its snippet that is then cut off", async () => {
    const snippet = `<div>${"x".repeat(500)}dashboard-privoxy-page`;
    serve([`${HEADER}label,${snippet},1\nlabel,<b>,2\n`]);

    const { parsed, errorPageRows } = await loadReport(LINK);

    expect([...errorPageRows]).toEqual([parsed[0]]);
    expect(parsed[0]["HTML snippet"]).toBe(
      `${snippet.slice(0, 400)}… (${snippet.length - 400} more characters in the CSV)`,
    );
  });

  it("logs the size read, never the link", async () => {
    serve([`${HEADER}label,<b>,1\n`]);
    await loadReport(LINK);

    const [line] = (logger.info as Mock).mock.calls[0];
    expect(line).toMatch(/\d+ bytes, 1 rows/);
    expect(line).not.toContain("secret");
  });

  it("reads rows that stop short, and skips empty lines", async () => {
    serve([`${HEADER}label\n\nregion,<b>,2\n`]);
    const { parsed } = await loadReport(LINK);
    expect(parsed.map((r) => ({ ...r }))).toEqual([
      { "Issue type": "label" },
      { "Issue type": "region", "HTML snippet": "<b>" },
    ]);
  });

  it("fails, and stops the download, when the CSV's address refuses it", async () => {
    const body = new Readable({ read() {} });
    get.mockResolvedValueOnce({ ok: false, statusText: "Forbidden", data: body });
    await expect(loadReport(LINK)).rejects.toThrow(
      "Failed to download report: Forbidden",
    );
    expect(body.destroyed).toBe(true);
  });

  it("leaves no timer behind, whether the read works or fails", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    serve([`${HEADER}label,<b>,1\n`]);
    await loadReport(LINK);
    expect(vi.getTimerCount()).toBe(0);
    serve([`${HEADER}label,<b>,1,extra,cells\n`]);
    await expect(loadReport(LINK)).rejects.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails when the download breaks off", async () => {
    serve(
      (function* () {
        yield `${HEADER}label,<b>,1\n`;
        throw new Error("socket hang up");
      })(),
    );
    await expect(loadReport(LINK)).rejects.toThrow("socket hang up");
  });

  it("gives up on a download that goes quiet", async () => {
    vi.useFakeTimers();
    const body = new Readable({ read() {} });
    body.push(HEADER);
    get.mockResolvedValueOnce(answer(body));

    const failed = expect(loadReport(LINK)).rejects.toThrow(/stalled for 30s/);
    await vi.advanceTimersByTimeAsync(DOWNLOAD_IDLE_MS + 1);

    await failed;
    expect(body.destroyed).toBe(true);
  });
});

describe("a download that trickles in", () => {
  /** Sends a row every 10 seconds, so it never goes quiet. */
  async function trickle() {
    vi.useFakeTimers();
    const body = new Readable({ read() {} });
    body.push(HEADER);
    get.mockResolvedValueOnce(answer(body));
    const scope: UpstreamScope = {};
    const read = withUpstreamScope(scope, () => loadReport(LINK)).then(
      (report) => report.parsed.length,
      (error: Error) => error.message,
    );
    for (let ms = 0; ms <= HOSTED_MAX_READ_MS; ms += 10_000) {
      if (!body.destroyed) body.push("label,<b>,1\n");
      await vi.advanceTimersByTimeAsync(10_000);
    }
    return { body, read, scope };
  }

  it("is stopped on the hosted server, as the download's failure", async () => {
    const { body, read, scope } = await trickle();
    expect(await read).toMatch(/took over 120s/);
    expect(body.destroyed).toBe(true);
    expect(scope.upstreamFault).toBe(true);
  });

  it("is read to its end by a local install", async () => {
    config.REMOTE_MCP = false;
    const { body, read } = await trickle();
    body.push(null);
    await vi.advanceTimersByTimeAsync(1);
    expect(await read).toBe(13);
  });
});

describe("loadReport's limits", () => {
  // Small ones, so the tests do not parse 100 MB; that these are the ones used is tested apart.
  const KB = 1024;
  const LIMITS = { bytes: 256 * KB, rows: 50 };
  const rows = (count: number) => [HEADER, "label,<b>,1\n".repeat(count)];

  it("has limits on the hosted server only", () => {
    expect(reportLimits()).toEqual({
      bytes: HOSTED_MAX_REPORT_BYTES,
      rows: HOSTED_MAX_REPORT_ROWS,
    });
    config.REMOTE_MCP = false;
    expect(reportLimits()).toEqual({ bytes: Infinity, rows: Infinity });
  });

  it("stops the download once it is over the size limit", async () => {
    let sent = 0;
    const body = serve(
      (function* () {
        yield HEADER;
        for (;;) {
          sent += KB;
          // One cell that never ends, so the row limit is not what stops it.
          yield "x".repeat(KB);
        }
      })(),
    );

    await expect(loadReport(LINK, LIMITS)).rejects.toThrow(/over 0\.25 MB/);

    expect(body.destroyed).toBe(true);
    expect(sent).toBeLessThan(LIMITS.bytes * 2);
  });

  it("reads a report at the row limit, and refuses one past it", async () => {
    serve(rows(LIMITS.rows));
    expect((await loadReport(LINK, LIMITS)).parsed).toHaveLength(LIMITS.rows);

    serve(rows(LIMITS.rows + 1));
    await expect(loadReport(LINK, LIMITS)).rejects.toThrow(ReportTooLargeError);
  });

  it("reads a report of exactly the size limit", async () => {
    const csv = `${HEADER}label,<b>,1\n`;
    serve([csv]);
    const limits = { bytes: csv.length, rows: 50 };
    expect((await loadReport(LINK, limits)).parsed).toHaveLength(1);
  });

  it("does not file a report over a limit as the product's failure", async () => {
    serve(rows(LIMITS.rows + 1));
    const scope: UpstreamScope = {};
    await withUpstreamScope(scope, () => loadReport(LINK, LIMITS)).catch(() => {});
    expect(scope).toEqual({});
  });

  it("applies the hosted limits when given none", async () => {
    const many = () => [HEADER, "label,,\n".repeat(HOSTED_MAX_REPORT_ROWS + 1)];
    serve(many());
    await expect(loadReport(LINK)).rejects.toThrow(ReportTooLargeError);

    config.REMOTE_MCP = false;
    serve(many());
    expect((await loadReport(LINK)).parsed).toHaveLength(
      HOSTED_MAX_REPORT_ROWS + 1,
    );
  });

  it("keeps the CSV link out of the error, which telemetry gets, and in the answer", async () => {
    serve(rows(LIMITS.rows + 1));
    const error = await loadReport(LINK, LIMITS).catch((e) => e);

    expect(error.message).not.toContain("secret");
    expect(reportNotReadNote(error, [LINK])).toContain(LINK);
  });
});

describe("comparing two reports", () => {
  it("reads both in one turn, however long the first takes and whoever is waiting", async () => {
    vi.useFakeTimers();
    const asked: string[] = [];
    const answers: ((value: unknown) => void)[] = [];
    get.mockImplementation(({ url }: { url: string }) => {
      asked.push(url);
      return new Promise((resolve) => answers.push(resolve));
    });
    const fetcher = {
      getReportLink: async (source: { scanRunId: string }) => source.scanRunId,
    };
    const run = (scanRunId: string) =>
      ({ kind: "scan", scanId: "1", scanRunId }) as const;

    const compared = diffExports(fetcher as never, run("later"), run("earlier"), "runs");
    await vi.advanceTimersByTimeAsync(0);
    const other = loadReport("other");
    await vi.advanceTimersByTimeAsync(HOSTED_MAX_WAIT_MS - 1000);
    answers[0](answer("Issue type,Issue status\nlabel,visible\n"));
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toEqual(["later", "earlier"]);
    answers[1](answer("Issue type,Issue status\n"));

    const result = await compared;
    expect("diff" in result && result.diff.added).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toEqual(["later", "earlier", "other"]);
    answers[2](answer(HEADER));
    await other;
  });
});

describe("reports read at once", () => {
  it("makes the ones past the limit wait, and frees a turn when a read fails", async () => {
    const answers: ((value: unknown) => void)[] = [];
    get.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const outcome = () =>
      loadReport(LINK).then(
        () => "read",
        () => "failed",
      );

    const first = Array.from({ length: MAX_CONCURRENT_REPORTS }, outcome);
    const second = outcome();
    const third = outcome();
    await settle();
    expect(answers).toHaveLength(MAX_CONCURRENT_REPORTS);

    answers[0]({ ok: false, statusText: "Gone", data: "" });
    expect(await first[0]).toBe("failed");
    await settle();
    expect(answers).toHaveLength(MAX_CONCURRENT_REPORTS + 1);

    answers[MAX_CONCURRENT_REPORTS](answer(HEADER));
    expect(await second).toBe("read");
    await settle();
    answers[MAX_CONCURRENT_REPORTS + 1](answer(HEADER));
    expect(await third).toBe("read");
  });

  it("gives up its place after the longest wait, and the next in line still gets its turn", async () => {
    vi.useFakeTimers();
    const answers: ((value: unknown) => void)[] = [];
    get.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));

    const first = Array.from({ length: MAX_CONCURRENT_REPORTS }, () => loadReport(LINK));
    const gaveUp = loadReport(LINK).catch((e) => e);
    await vi.advanceTimersByTimeAsync(HOSTED_MAX_WAIT_MS - 1000);
    const next = loadReport(LINK);
    await vi.advanceTimersByTimeAsync(1000);
    const error = await gaveUp;
    expect(error).toBeInstanceOf(ReportsBusyError);

    answers.forEach((give) => give(answer(HEADER)));
    await Promise.all(first);
    await vi.advanceTimersByTimeAsync(0);
    expect(answers).toHaveLength(MAX_CONCURRENT_REPORTS + 1);
    answers[MAX_CONCURRENT_REPORTS](answer(HEADER));
    expect((await next).parsed).toEqual([]);

    const call: { extras?: Record<string, unknown> } = {};
    const result = callScope.run(call as never, () =>
      notReadResponse(error, [LINK], ["Scan done."]),
    );
    // The link must not reach telemetry, which otherwise copies the answer's text.
    expect(call.extras).toEqual({
      failure_class: "mcp",
      error_message: error.message,
    });
    expect(error.message).not.toContain("secret");
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(
      /Scan done\.[^]*report\.csv[^]*try again in a minute/,
    );
  });

  it("waits as long as it takes in a local install", async () => {
    vi.useFakeTimers();
    config.REMOTE_MCP = false;
    const answers: ((value: unknown) => void)[] = [];
    get.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const first = loadReport(LINK);
    const second = loadReport(LINK);
    await vi.advanceTimersByTimeAsync(HOSTED_MAX_WAIT_MS * 2);
    answers[0](answer(HEADER));
    await first;
    await vi.advanceTimersByTimeAsync(0);
    answers[1](answer(HEADER));
    expect((await second).parsed).toEqual([]);
  });
});
