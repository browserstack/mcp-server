import { describe, it, expect, vi, beforeEach, Mock } from "vitest";
import {
  LogsNotFoundError,
  retrieveAppNetworkLogs,
} from "../../src/tools/failurelogs-utils/app-automate";
import { apiClient } from "../../src/lib/apiClient";

vi.mock("../../src/lib/apiClient", () => ({
  apiClient: { get: vi.fn() },
}));
vi.mock("../../src/logger", () => ({
  default: { error: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const config = {
  "browserstack-username": "fake-user",
  "browserstack-access-key": "fake-key",
};

function entry(url: string, status: number, time: number, error?: string) {
  return {
    startedDateTime: "2026-12-15T10:00:00.000+00:00",
    time,
    request: { method: "GET", url },
    response: { status, statusText: "", ...(error && { _error: error }) },
  };
}

function serve(status: number, data: unknown) {
  (apiClient.get as Mock).mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    data,
  });
}

describe("retrieveAppNetworkLogs", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reads the App Automate session's HAR, served as text", async () => {
    serve(
      200,
      JSON.stringify({
        log: {
          entries: [
            entry("https://api.example.com/ok", 200, 120),
            entry("https://api.example.com/login", 503, 300),
          ],
        },
      }),
    );

    const text = await retrieveAppNetworkLogs("sid", "bid", config);

    expect((apiClient.get as Mock).mock.calls[0][0].url).toMatch(
      /\/app-automate\/builds\/bid\/sessions\/sid\/networklogs$/,
    );
    expect(text).toContain("Network Failures (1 found)");
    expect(text).toContain("https://api.example.com/login");
    expect(text).not.toContain("https://api.example.com/ok");
    expect(text).not.toContain("Slow Requests");
  });

  it("lists the slowest requests, slowest first", async () => {
    serve(200, {
      log: {
        entries: [
          entry("https://api.example.com/fast", 200, 80),
          entry("https://api.example.com/slow", 200, 6_000),
          entry("https://api.example.com/slower", 200, 31_000),
        ],
      },
    });

    const text = await retrieveAppNetworkLogs("sid", "bid", config);

    expect(text).toContain("No network failures found");
    expect(text).toContain("Slow Requests (2 took 5 s or more, slowest first)");
    expect(text.indexOf("/slower")).toBeLessThan(text.indexOf('/slow"'));
    expect(text).not.toContain("/fast");
  });

  it("reports a request with no response as a failure", async () => {
    serve(200, {
      log: {
        entries: [entry("https://api.example.com/hang", 0, 30_000, "timeout")],
      },
    });

    const text = await retrieveAppNetworkLogs("sid", "bid", config);

    expect(text).toContain("Network Failures (1 found)");
    expect(text).toContain("timeout");
  });

  it("explains how to record network logs when the session has none", async () => {
    serve(200, "");

    expect(await retrieveAppNetworkLogs("sid", "bid", config)).toContain(
      "networkLogs capability",
    );
  });

  it("treats an empty HAR as no network logs recorded", async () => {
    serve(200, JSON.stringify({ log: { entries: [] } }));

    expect(await retrieveAppNetworkLogs("sid", "bid", config)).toContain(
      "networkLogs capability",
    );
  });

  it("does not throw on a body that is not a HAR", async () => {
    serve(200, "<html>not json</html>");

    expect(await retrieveAppNetworkLogs("sid", "bid", config)).toContain(
      "No network logs found for this session",
    );
  });

  it("returns the not-available text on 404, or throws when asked to", async () => {
    serve(404, "");

    expect(await retrieveAppNetworkLogs("sid", "bid", config)).toBe(
      "No network logs available for this session",
    );
    await expect(
      retrieveAppNetworkLogs("sid", "bid", config, { throwOnNotFound: true }),
    ).rejects.toBeInstanceOf(LogsNotFoundError);
  });
});
