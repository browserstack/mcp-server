import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  afterEach,
} from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { apiClient } from "../../src/lib/apiClient";
import { fetchAutomationScreenshots } from "../../src/tools/automate-utils/fetch-screenshots";
import { SessionType } from "../../src/lib/constants";

vi.mock("../../src/index", () => ({ trackMCP: vi.fn() }));
vi.mock("../../src/lib/get-auth", () => ({
  getBrowserStackAuth: vi.fn(() => "user:key"),
}));

vi.mock("../../src/config", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { default: { ...actual.default, REMOTE_MCP: true } };
});

const config = {
  "browserstack-username": "user",
  "browserstack-access-key": "key",
} as any;

const HUGE_BYTES = 30 * 1024 * 1024;
const LONG_LOG_BYTES = 8 * 1024 * 1024;
const FILLER_LINE = `2026-10-15 10:0:0:100 REQUEST [abc] POST /session/sid/url {"url":"https://example.com/${"p".repeat(400)}"}\n`;

// The parser only accepts allowlisted https hosts, so the log carries real
// BrowserStack URLs and the apiClient spy routes them to the local server.
const HUGE_URL = "https://automate.browserstack.com/s3-debug/huge.png";
const SMALL_URL = "https://automate.browserstack.com/s3-debug/small.png";

const LOCAL_PATH: Record<string, string> = {
  [HUGE_URL]: "/huge.png",
  [SMALL_URL]: "/small.png",
};

// Mirrors the SeleniumHub log shape: a timestamped REQUEST followed by its RESPONSE.
function screenshotLog(urls: string[]): string {
  return urls
    .map(
      (u, i) =>
        `2026-10-15 10:0:${i}:100 REQUEST [abc] GET /session/sid/screenshot\n` +
        `2026-10-15 10:0:${i}:200 RESPONSE {"value":"${u}"}`,
    )
    .join("\n");
}

describe("fetchAutomationScreenshots with oversized downloads", () => {
  let server: http.Server;
  let base: string;
  let logsBody = "";
  const bytesSent: Record<string, number> = {};

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/logs") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(logsBody);
        return;
      }
      if (req.url === "/small.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(Buffer.from("small-png"));
        return;
      }
      if (req.url === "/long-logs") {
        // Well past the 5 MB that used to be the most a log could be, with the
        // screenshots where a session puts them: at the end.
        res.writeHead(200, { "Content-Type": "text/plain" });
        let sent = 0;
        const write = () => {
          while (sent < LONG_LOG_BYTES) {
            sent += FILLER_LINE.length;
            bytesSent[req.url!] = sent;
            if (!res.write(FILLER_LINE)) return void res.once("drain", write);
          }
          bytesSent[req.url!] = sent + logsBody.length;
          res.end(logsBody);
        };
        write();
        return;
      }
      // /huge.png and /huge-logs stream 30 MB unless the client aborts first
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      const chunk = Buffer.alloc(64 * 1024, 1);
      let sent = 0;
      const write = () => {
        while (sent < HUGE_BYTES) {
          sent += chunk.length;
          bytesSent[req.url!] = sent;
          if (!res.write(chunk)) return void res.once("drain", write);
        }
        res.end();
      };
      res.on("error", () => {});
      write();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  });

  afterEach(() => vi.restoreAllMocks());

  function routeLogsTo(path: string) {
    const realGet = Object.getPrototypeOf(apiClient).get.bind(apiClient);
    vi.spyOn(apiClient, "get").mockImplementation((opts) =>
      realGet({
        ...opts,
        url: opts.url.endsWith("/logs")
          ? `${base}${path}`
          : `${base}${LOCAL_PATH[opts.url] ?? opts.url}`,
      }),
    );
  }

  it("skips an oversized screenshot, aborts its download, and returns the rest", async () => {
    logsBody = screenshotLog([HUGE_URL, SMALL_URL]);
    routeLogsTo("/logs");

    const shots = await fetchAutomationScreenshots(
      "sid",
      SessionType.Automate,
      config,
    );

    expect(shots).toEqual([
      {
        url: SMALL_URL,
        base64: Buffer.from("small-png").toString("base64"),
        mimeType: "image/png",
        takenAt: "2026-10-15 10:00:01",
        position: 2,
        total: 2,
      },
    ]);
    expect(bytesSent["/huge.png"]).toBeLessThan(HUGE_BYTES);
  });

  it("throws a too-large error when every screenshot is oversized", async () => {
    logsBody = screenshotLog([HUGE_URL]);
    routeLogsTo("/logs");

    await expect(
      fetchAutomationScreenshots("sid", SessionType.Automate, config),
    ).rejects.toThrow(/screenshots in this session are too large/);
  });

  it("finds the screenshots at the end of a session log too large to buffer", async () => {
    logsBody = screenshotLog([SMALL_URL]);
    routeLogsTo("/long-logs");

    const shots = await fetchAutomationScreenshots(
      "sid",
      SessionType.Automate,
      config,
    );

    expect(shots.map((s) => s.url)).toEqual([SMALL_URL]);
    expect(bytesSent["/long-logs"]).toBeGreaterThan(LONG_LOG_BYTES);
  });

  it("reads a log that is one endless line without holding it", async () => {
    routeLogsTo("/huge-logs");

    const shots = await fetchAutomationScreenshots(
      "sid",
      SessionType.Automate,
      config,
    );

    expect(shots).toEqual([]);
    expect(bytesSent["/huge-logs"]).toBe(HUGE_BYTES);
  });

  it("does not cap screenshot downloads for local (non-remote) servers", async () => {
    vi.resetModules();
    vi.doMock("../../src/config", async (importOriginal) => {
      const actual: any = await importOriginal();
      return { default: { ...actual.default, REMOTE_MCP: false } };
    });
    const { MAX_SCREENSHOT_BYTES } =
      await import("../../src/tools/automate-utils/fetch-screenshots");
    expect(MAX_SCREENSHOT_BYTES).toBeUndefined();
  });
});
