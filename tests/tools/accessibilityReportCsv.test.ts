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

import { apiClient } from "../../src/lib/apiClient.js";
import logger from "../../src/logger.js";
import {
  DOWNLOAD_IDLE_MS,
  HOSTED_MAX_REPORT_BYTES,
  HOSTED_MAX_REPORT_ROWS,
  loadReport,
  MAX_CONCURRENT_REPORTS,
  ReportTooLargeError,
  reportTooLargeNote,
} from "../../src/tools/accessiblity-utils/report-csv.js";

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

    expect(get).toHaveBeenCalledWith({ url: LINK, responseType: "stream" });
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

describe("loadReport's limits", () => {
  const MB = Buffer.alloc(1024 * 1024, "x");
  function* oversized(sent: { chunks: number }) {
    yield Buffer.from(HEADER);
    for (;;) {
      sent.chunks++;
      yield Buffer.concat([Buffer.from("label,"), MB, Buffer.from(",1\n")]);
    }
  }
  function* rows(count: number) {
    yield HEADER;
    for (let i = 0; i < count; i += 1000)
      yield "label,<b>,1\n".repeat(Math.min(1000, count - i));
  }

  it("stops the download once it is over the size limit", async () => {
    const sent = { chunks: 0 };
    const body = serve(oversized(sent));

    await expect(loadReport(LINK)).rejects.toThrow(ReportTooLargeError);

    expect(body.destroyed).toBe(true);
    expect(sent.chunks).toBeLessThan(HOSTED_MAX_REPORT_BYTES / MB.length + 50);
  });

  it("reads a report at the row limit, and refuses one past it", async () => {
    serve(rows(HOSTED_MAX_REPORT_ROWS));
    expect((await loadReport(LINK)).parsed).toHaveLength(HOSTED_MAX_REPORT_ROWS);

    serve(rows(HOSTED_MAX_REPORT_ROWS + 1));
    await expect(loadReport(LINK)).rejects.toThrow(ReportTooLargeError);
  });

  it("does not limit a local install", async () => {
    config.REMOTE_MCP = false;
    serve(rows(HOSTED_MAX_REPORT_ROWS + 1));
    expect((await loadReport(LINK)).parsed).toHaveLength(
      HOSTED_MAX_REPORT_ROWS + 1,
    );
  });

  it("keeps the CSV link out of the error, which telemetry gets, and in the answer", async () => {
    serve(rows(HOSTED_MAX_REPORT_ROWS + 1));
    const error = await loadReport(LINK).catch((e) => e);

    expect(error.message).not.toContain("secret");
    expect(reportTooLargeNote(error, [LINK])).toContain(LINK);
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
});
