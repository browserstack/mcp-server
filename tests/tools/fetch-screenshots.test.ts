import { describe, it, expect, vi, beforeEach, Mock } from "vitest";
import { Readable } from "node:stream";
import {
  fetchAutomationScreenshots,
  MAX_LINE_SCAN_CHARS,
  parseScreenshotUrls,
  scanLines,
  ScreenshotUrlScanner,
} from "../../src/tools/automate-utils/fetch-screenshots";
import { SessionType } from "../../src/lib/constants";
import { apiClient } from "../../src/lib/apiClient";
import { RedirectRefusedError } from "../../src/lib/trusted-hosts";

vi.mock("../../src/lib/apiClient", () => ({
  apiClient: { get: vi.fn() },
}));
vi.mock("../../src/logger", () => ({
  default: { error: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const mockConfig = {
  "browserstack-username": "fake-user",
  "browserstack-access-key": "fake-key",
};

const S = "9eaca30c2d3fb8517ac11e469724ab2421bc63c3";
const S3 = `https://automate.browserstack.com/s3-debug/browserstack-debug-screenshots-prod-use1/${S}`;

const debugOnlyLogs = [
  `2026-10-13 9:12:45:16 REQUEST [2026-10-13 9:12:45:16] POST /session/${S}/url {"url":"https://bstackdemo.com/signin"}`,
  `2026-10-13 9:12:46:632 DEBUG ${S3}/screenshot-4.jpeg`,
  `2026-10-13 9:12:46:633 RESPONSE {"text":{"response":{"guid":"response@23b4"}}}`,
  `2026-10-13 9:12:48:839 REQUEST [2026-10-13 9:12:48:839] POST /session/${S}/click {"selector":"#username"}`,
  `2026-10-13 9:12:49:127 DEBUG ${S3}/screenshot-6.jpeg`,
  `2026-10-13 9:12:49:200 RESPONSE {"text":{}}`,
].join("\n");

const requestedOnlyLogs = [
  `2026-10-13 9:18:20:871 REQUEST [2026-10-13 9:18:20:871] GET /session/${S}/screenshot {"text":{"fullPage":false}}`,
  `2026-10-13 9:18:21:3 RESPONSE {"value":"${S3}/screenshot-playwright-85c8de7c55.png"}`,
  `2026-10-13 9:18:23:992 REQUEST [2026-10-13 9:18:23:992] GET /session/${S}/screenshot {"text":{}}`,
  `2026-10-13 9:18:24:81 RESPONSE {"value":"${S3}/screenshot-playwright-304ad8e401.png"}`,
].join("\n");

describe("parseScreenshotUrls", () => {
  it("extracts DEBUG visual-log screenshots", () => {
    expect(parseScreenshotUrls(debugOnlyLogs)).toEqual([
      `${S3}/screenshot-4.jpeg`,
      `${S3}/screenshot-6.jpeg`,
    ]);
  });

  it("extracts screenshots requested via GET /screenshot", () => {
    expect(parseScreenshotUrls(requestedOnlyLogs)).toEqual([
      `${S3}/screenshot-playwright-85c8de7c55.png`,
      `${S3}/screenshot-playwright-304ad8e401.png`,
    ]);
  });

  it("merges both sources in log order", () => {
    const logs = [
      `2026-10-13 9:20:22:000 REQUEST [2026-10-13 9:20:22:000] POST /session/${S}/url {"url":"https://example.com"}`,
      `2026-10-13 9:20:22:114 DEBUG ${S3}/screenshot-24ff228371.jpeg`,
      `2026-10-13 9:20:22:200 RESPONSE {"value":null}`,
      `2026-10-13 9:20:23:500 REQUEST [2026-10-13 9:20:23:500] GET /session/${S}/screenshot {}`,
      `2026-10-13 9:20:23:740 RESPONSE {"value":"${S3}/screenshot-selenium-2d84facd1a.png"}`,
    ].join("\n");

    expect(parseScreenshotUrls(logs)).toEqual([
      `${S3}/screenshot-24ff228371.jpeg`,
      `${S3}/screenshot-selenium-2d84facd1a.png`,
    ]);
  });

  it("accepts B2 and direct bucket URLs on DEBUG lines", () => {
    const b2 = `https://automate.browserstack.com/b2-debug/bucket/s3.us-east-005.backblazeb2.com/${S}/screenshot-2.jpeg`;
    const direct = `https://browserstack-debug-screenshots-prod-use1.s3.amazonaws.com/${S}/screenshot-3.jpeg`;
    const logs = [
      `2026-10-13 9:00:00:000 DEBUG ${b2}`,
      `2026-10-13 9:00:01:000 DEBUG ${direct}`,
    ].join("\r\n");

    expect(parseScreenshotUrls(logs)).toEqual([b2, direct]);
  });

  it("accepts regional S3 bucket hosts with dashed region segments", () => {
    const west = `https://bstack-shots.s3-us-west-2.amazonaws.com/${S}/a.png`;
    const dual = `https://bstack-shots.s3.dualstack.us-east-1.amazonaws.com/${S}/b.png`;
    const dotRegion = `https://bstack-shots.s3.ap-south-1.amazonaws.com/${S}/c.png`;
    const logs = [
      `2026-10-13 9:00:00:000 DEBUG ${west}`,
      `2026-10-13 9:00:01:000 DEBUG ${dual}`,
      `2026-10-13 9:00:02:000 DEBUG ${dotRegion}`,
    ].join("\r\n");

    expect(parseScreenshotUrls(logs)).toEqual([west, dual, dotRegion]);
  });

  it("skips intermediate lines between a screenshot request and its response", () => {
    const logs = [
      `2026-10-13 9:00:00:000 REQUEST [2026-10-13 9:00:00:000] GET /session/${S}/screenshot {}`,
      `2026-10-13 9:00:00:050 PERFORMANCE {"lcp":120}`,
      `2026-10-13 9:00:00:100 RESPONSE {"value":"${S3}/screenshot-selenium-1.png"}`,
    ].join("\n");

    expect(parseScreenshotUrls(logs)).toEqual([
      `${S3}/screenshot-selenium-1.png`,
    ]);
  });

  it("does not borrow a later request's response value", () => {
    const logs = [
      `2026-10-13 9:00:00:000 REQUEST [2026-10-13 9:00:00:000] GET /session/${S}/screenshot {}`,
      `2026-10-13 9:00:01:000 REQUEST [2026-10-13 9:00:01:000] GET /session/${S}/title`,
      `2026-10-13 9:00:01:100 RESPONSE {"value":"Example Domain"}`,
    ].join("\n");

    expect(parseScreenshotUrls(logs)).toEqual([]);
  });

  it("ignores DEBUG and response URLs echoed inside request payloads", () => {
    const logs = [
      `2026-10-13 9:00:00:000 REQUEST [2026-10-13 9:00:00:000] POST /session/${S}/value {"text":"x DEBUG https://evil.browserstack.com.attacker.io/a.png"}`,
      `2026-10-13 9:00:00:100 RESPONSE {"value":null}`,
      `2026-10-13 9:00:01:000 REQUEST [2026-10-13 9:00:01:000] POST /session/${S}/execute {"script":"GET /session/x/screenshot"}`,
      `2026-10-13 9:00:01:100 RESPONSE {"value":"https://automate.browserstack.com/not-a-screenshot"}`,
      `2026-10-13 9:00:02:000 REQUEST [2026-10-13 9:00:02:000] GET /session/${S}/screenshot {}`,
      `2026-10-13 9:00:02:100 RESPONSE {"other":{"value":"${S3}/nested.png"}}`,
    ].join("\n");

    expect(parseScreenshotUrls(logs)).toEqual([]);
  });

  it("drops URLs outside BrowserStack, S3 and B2 hosts", () => {
    const logs = [
      `2026-10-13 9:00:00:000 DEBUG http://169.254.169.254/latest/meta-data/`,
      `2026-10-13 9:00:01:000 DEBUG https://169.254.169.254/latest/meta-data/`,
      `2026-10-13 9:00:02:000 DEBUG https://localhost/screenshot-1.jpeg`,
      `2026-10-13 9:00:03:000 DEBUG https://browserstack.com.evil.io/screenshot-2.jpeg`,
      `2026-10-13 9:00:04:000 DEBUG https://sts.amazonaws.com/screenshot-3.jpeg`,
      `2026-10-13 9:00:05:000 DEBUG ${S3}/screenshot-4.jpeg`,
    ].join("\n");

    expect(parseScreenshotUrls(logs)).toEqual([`${S3}/screenshot-4.jpeg`]);
  });

  it("accepts single-digit month and day in log timestamps", () => {
    const logs = [
      `2026-11-2 9:12:46:632 DEBUG ${S3}/screenshot-1.jpeg`,
      `2026-11-2 9:18:20:871 REQUEST [2026-11-2 9:18:20:871] GET /session/${S}/screenshot {}`,
      `2026-11-2 9:18:21:3 RESPONSE {"value":"${S3}/screenshot-playwright-2.png"}`,
      `2026-1-9 10:0:0:5 DEBUG ${S3}/screenshot-3.jpeg`,
    ].join("\n");

    expect(parseScreenshotUrls(logs)).toEqual([
      `${S3}/screenshot-1.jpeg`,
      `${S3}/screenshot-playwright-2.png`,
      `${S3}/screenshot-3.jpeg`,
    ]);
  });

  it("returns nothing when the session has no screenshots", () => {
    const logs = [
      `2026-10-13 9:21:1:278 REQUEST [2026-10-13 9:21:1:278] POST /session/${S}/url {"url":"https://example.com"}`,
      `2026-10-13 9:21:3:848 RESPONSE {"value":null}`,
    ].join("\n");

    expect(parseScreenshotUrls(logs)).toEqual([]);
  });
});

describe("scanLines", () => {
  it("reads a streamed log whose lines are split across chunks", async () => {
    const logs = [
      `2026-10-13 9:00:00:000 DEBUG ${S3}/screenshot-1.jpeg`,
      `2026-10-13 9:00:01:000 REQUEST [2026-10-13 9:00:01:000] GET /session/${S}/screenshot {}`,
      `2026-10-13 9:00:01:100 RESPONSE {"value":"${S3}/screenshot-2.png"}`,
    ].join("\n");
    const chunks: Buffer[] = [];
    for (let i = 0; i < logs.length; i += 7) {
      chunks.push(Buffer.from(logs.slice(i, i + 7)));
    }
    const scanner = new ScreenshotUrlScanner();
    await scanLines(Readable.from(chunks), scanner);
    expect(scanner.urls()).toEqual([
      `${S3}/screenshot-1.jpeg`,
      `${S3}/screenshot-2.png`,
    ]);
  });

  it("keeps only the start of a line that runs on, and the lines after it", async () => {
    const logs = [
      `2026-10-13 9:00:00:000 RESPONSE {"value":"<html>${"x".repeat(MAX_LINE_SCAN_CHARS * 3)}</html>"}`,
      `2026-10-13 9:00:01:000 DEBUG ${S3}/screenshot-1.jpeg`,
    ].join("\n");
    const scanner = new ScreenshotUrlScanner();
    await scanLines(Readable.from([Buffer.from(logs)]), scanner);
    expect(scanner.urls()).toEqual([`${S3}/screenshot-1.jpeg`]);
  });

  it("stops past the scan limit and says the log is too large", async () => {
    const scanner = new ScreenshotUrlScanner();
    const line = Buffer.from(`2026-10-13 9:00:00:000 DEBUG ${S3}/a.jpeg\n`);
    await expect(
      scanLines(Readable.from([line, line, line]), scanner, {
        maxBytes: line.length * 2,
      }),
    ).rejects.toThrow(/logs for this session are too large/);
  });
});

describe("fetchAutomationScreenshots", () => {
  beforeEach(() => vi.clearAllMocks());

  it("streams the session log", async () => {
    const logs = `2026-10-13 9:00:00:000 DEBUG ${S3}/screenshot-1.jpeg\n`;
    (apiClient.get as Mock).mockImplementation(
      async ({ url, responseType }) => {
        if (url.endsWith("/logs")) {
          expect(responseType).toBe("stream");
          return {
            ok: true,
            status: 200,
            data: Readable.from([Buffer.from(logs)]),
          };
        }
        return { ok: true, status: 200, data: jpeg };
      },
    );

    const result = await fetchAutomationScreenshots(
      S,
      SessionType.Automate,
      mockConfig,
    );
    expect(result.map((s) => s.url)).toEqual([`${S3}/screenshot-1.jpeg`]);
  });

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);

  it("returns the last five screenshots with detected mime types", async () => {
    const urls = Array.from(
      { length: 6 },
      (_, i) => `${S3}/screenshot-${i}.jpeg`,
    );
    const logs = urls
      .map((u, i) => `2026-10-13 9:00:0${i}:000 DEBUG ${u}`)
      .concat(requestedOnlyLogs.split("\n").slice(0, 2))
      .join("\n");

    (apiClient.get as Mock).mockImplementation(async ({ url }) => {
      if (url.endsWith("/logs")) {
        return { ok: true, status: 200, data: logs };
      }
      return { ok: true, status: 200, data: url.endsWith(".png") ? png : jpeg };
    });

    const result = await fetchAutomationScreenshots(
      S,
      SessionType.Automate,
      mockConfig,
    );

    expect(result.map((s) => s.url)).toEqual([
      ...urls.slice(2),
      `${S3}/screenshot-playwright-85c8de7c55.png`,
    ]);
    expect(result.map((s) => s.mimeType)).toEqual([
      "image/jpeg",
      "image/jpeg",
      "image/jpeg",
      "image/jpeg",
      "image/png",
    ]);
  });

  it("refuses, rather than returns nothing, when every screenshot is on an unknown host", async () => {
    const logs = [
      `2026-10-13 9:00:00:000 DEBUG https://screenshots.example.net/screenshot-1.jpeg`,
      `2026-10-13 9:00:01:000 DEBUG https://screenshots.example.net/screenshot-2.jpeg`,
    ].join("\n");
    (apiClient.get as Mock).mockResolvedValue({
      ok: true,
      status: 200,
      data: logs,
    });

    await expect(
      fetchAutomationScreenshots(S, SessionType.Automate, mockConfig),
    ).rejects.toThrow(/host this server does not recognise/);
  });

  it("skips a screenshot whose download is refused for redirecting off trusted hosts", async () => {
    const good = `${S3}/good.png`;
    const bad = `${S3}/bad.png`;
    const logs = [
      `2026-10-13 9:00:00:000 DEBUG ${good}`,
      `2026-10-13 9:00:01:000 DEBUG ${bad}`,
    ].join("\n");

    (apiClient.get as Mock).mockImplementation(async ({ url }) => {
      if (url.endsWith("/logs")) {
        return { ok: true, status: 200, data: logs };
      }
      if (url === bad) {
        // Mirror how axios + the redirect library surface the guard's error:
        // wrapped two levels down the cause chain.
        const refusal = new RedirectRefusedError("nope");
        const frFailure = Object.assign(new Error("redirect failed"), {
          code: "ERR_FR_REDIRECTION_FAILURE",
          cause: refusal,
        });
        throw Object.assign(new Error("Request failed"), {
          name: "AxiosError",
          cause: frFailure,
        });
      }
      return { ok: true, status: 200, data: png };
    });

    const result = await fetchAutomationScreenshots(
      S,
      SessionType.Automate,
      mockConfig,
    );

    expect(result.map((s) => s.url)).toEqual([good]);
  });
});
