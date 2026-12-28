import { describe, it, expect, vi, beforeEach } from "vitest";
import { Readable } from "node:stream";
import { apiClient } from "../../src/lib/apiClient";
import {
  findPageSources,
  LogsNotFoundError,
  retrievePageSource,
} from "../../src/tools/failurelogs-utils/app-automate";

vi.mock("../../src/lib/get-auth", () => ({
  getBrowserStackAuth: vi.fn(() => "user:key"),
}));

const config = {
  "browserstack-username": "user",
  "browserstack-access-key": "key",
} as any;

const sid = "abc123";
const xmlIos =
  '<?xml version="1.0" encoding="UTF-8"?><AppiumAUT><XCUIElementTypeApplication name="Sample"/></AppiumAUT>';
const xmlAndroid =
  "<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>\r\n<hierarchy rotation=\"0\"/>";

function textLog(lines: string[]): string {
  return lines.join("\n");
}

const failedFind = [
  `2026-12-1 7:0:38:581 REQUEST [2026-12-1 7:0:38:581] POST /session/${sid}/element {"using":"accessibility id","value":"account-row"}`,
  '2026-12-1 7:0:39:302 SELFHEAL {"status":"false"}',
  '2026-12-1 7:0:39:302 RESPONSE {"value":{"error":"no such element","message":"An element could not be located"}}',
];

describe("findPageSources", () => {
  it("returns the full page source the test requested", () => {
    const { last, count, failure } = findPageSources(
      textLog([
        ...failedFind,
        `2026-12-1 7:0:42:339 REQUEST [2026-12-1 7:0:42:339] GET /session/${sid}/source {}`,
        `2026-12-1 7:0:42:555 RESPONSE ${JSON.stringify({ value: xmlIos })}`,
      ]),
    );
    expect(last).toEqual({ at: "2026-12-1 7:0:42:339", xml: xmlIos });
    expect(count).toBe(1);
    expect(failure).toEqual({
      command: `POST /session/${sid}/element {"using":"accessibility id","value":"account-row"}`,
      error: "no such element",
    });
  });

  it("reads `mobile: source` and keeps Android line breaks", () => {
    const { last } = findPageSources(
      textLog([
        `2026-12-1 7:0:38:177 REQUEST [2026-12-1 7:0:38:177] POST /session/${sid}/execute/sync {"script":"mobile: source","args":[]}`,
        `2026-12-1 7:0:38:271 RESPONSE ${JSON.stringify({ value: xmlAndroid })}`,
      ]),
    );
    expect(last).toEqual({ at: "2026-12-1 7:0:38:177", xml: xmlAndroid });
  });

  it("ignores responses to other commands", () => {
    const { last, count } = findPageSources(
      textLog([
        `2026-12-1 7:0:36:199 REQUEST [2026-12-1 7:0:36:199] GET /session/${sid}/title`,
        '2026-12-1 7:0:36:199 RESPONSE {"value":"<b>not a page source</b>"}',
        `2026-12-1 7:0:36:300 REQUEST [2026-12-1 7:0:36:300] POST /session/${sid}/execute/sync {"script":"mobile: scroll"}`,
        '2026-12-1 7:0:36:400 RESPONSE {"value":"<x/>"}',
      ]),
    );
    expect(last).toBeUndefined();
    expect(count).toBe(0);
  });

  it("does not show the body of a command that types text", () => {
    const { failure } = findPageSources(
      textLog([
        `2026-12-1 7:0:40:000 REQUEST [2026-12-1 7:0:40:000] POST /session/${sid}/element/el-1/value {"text":"hunter2"}`,
        '2026-12-1 7:0:40:100 RESPONSE {"value":{"error":"stale element reference"}}',
        `2026-12-1 7:0:42:339 REQUEST [2026-12-1 7:0:42:339] GET /session/${sid}/source {}`,
        `2026-12-1 7:0:42:555 RESPONSE ${JSON.stringify({ value: xmlIos })}`,
      ]),
    );
    expect(failure?.command).toBe(`POST /session/${sid}/element/el-1/value`);
    expect(JSON.stringify(failure)).not.toContain("hunter2");
  });
});

describe("retrievePageSource", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("reads the session's text logs and returns the last capture", async () => {
    const get = vi.spyOn(apiClient, "get").mockResolvedValue({
      ok: true,
      status: 200,
      data: textLog([
        `2026-12-1 7:0:30:000 REQUEST [2026-12-1 7:0:30:000] GET /session/${sid}/source {}`,
        `2026-12-1 7:0:30:100 RESPONSE ${JSON.stringify({ value: "<first/>" })}`,
        ...failedFind,
        `2026-12-1 7:0:42:339 REQUEST [2026-12-1 7:0:42:339] GET /session/${sid}/source {}`,
        `2026-12-1 7:0:42:555 RESPONSE ${JSON.stringify({ value: xmlIos })}`,
      ]),
    } as any);

    const text = await retrievePageSource(sid, "build123", config);

    expect(get).toHaveBeenCalledWith(
      expect.objectContaining({
        url: `https://api.browserstack.com/app-automate/builds/build123/sessions/${sid}/logs`,
      }),
    );
    expect(text).toContain("captured at 2026-12-1 7:0:42:339 (the last of 2");
    expect(text).toContain("no such element");
    expect(text).toMatch(
      /UNTRUSTED session log[^]*no such element[^]*END UNTRUSTED/,
    );
    expect(text).toContain(xmlIos);
    expect(text).not.toContain("<first/>");
    expect(text).toContain("UNTRUSTED page source");
  });

  it("says how to capture one when the test never asked", async () => {
    vi.spyOn(apiClient, "get").mockResolvedValue({
      ok: true,
      status: 200,
      data: textLog(failedFind),
    } as any);

    const text = await retrievePageSource(sid, "build123", config);

    expect(text).toContain("No page source");
    expect(text).toContain("driver.getPageSource()");
  });

  it("reports missing text logs", async () => {
    vi.spyOn(apiClient, "get").mockResolvedValue({
      ok: false,
      status: 404,
      data: "",
    } as any);

    expect(await retrievePageSource(sid, "build123", config)).toBe(
      "No text logs available for this session",
    );
  });
  it("reads a text log over 5 MB as a stream and keeps the last capture", async () => {
    const filler = `2026-12-1 7:0:31:000 RESPONSE ${JSON.stringify({ value: "<old/>".padEnd(200_000, " ") })}`;
    const lines = [
      ...Array.from({ length: 40 }, (_, i) => [
        `2026-12-1 7:0:31:000 REQUEST [2026-12-1 7:0:31:000] GET /session/${sid}/source {}`,
        filler.replace("<old/>", `<old-${i}/>`),
      ]).flat(),
      ...failedFind,
      `2026-12-1 7:0:42:339 REQUEST [2026-12-1 7:0:42:339] GET /session/${sid}/source {}`,
      `2026-12-1 7:0:42:555 RESPONSE ${JSON.stringify({ value: xmlIos })}`,
    ];
    const log = Buffer.from(lines.join("\n"));
    expect(log.length).toBeGreaterThan(5 * 1024 * 1024);
    const chunks = Array.from(
      { length: Math.ceil(log.length / 65536) },
      (_, i) => log.subarray(i * 65536, (i + 1) * 65536),
    );
    const get = vi.spyOn(apiClient, "get").mockResolvedValue({
      ok: true,
      status: 200,
      data: Readable.from(chunks),
    } as any);

    const text = await retrievePageSource(sid, "build123", config);

    expect(get).toHaveBeenCalledWith(
      expect.objectContaining({ responseType: "stream" }),
    );
    expect(get.mock.calls[0][0]).not.toHaveProperty("maxContentLength");
    expect(text).toContain("(the last of 41");
    expect(text).toContain(xmlIos);
    expect(text).not.toContain("<old");
  });

  it("says the request failed when the test asked for the page source", async () => {
    vi.spyOn(apiClient, "get").mockResolvedValue({
      ok: true,
      status: 200,
      data: textLog([
        `2026-12-1 7:0:42:339 REQUEST [2026-12-1 7:0:42:339] GET /session/${sid}/source {}`,
        '2026-12-1 7:0:42:555 RESPONSE {"value":{"error":"unknown error","message":"source timed out"}}',
      ]),
    } as any);

    const text = await retrievePageSource(sid, "build123", config);

    expect(text).toContain("requested the page source at 2026-12-1 7:0:42:339");
    expect(text).toContain("unknown error: source timed out");
    expect(text).not.toContain("driver.getPageSource()");
  });

  it("says the request got no response when the log ends after it", async () => {
    vi.spyOn(apiClient, "get").mockResolvedValue({
      ok: true,
      status: 200,
      data: textLog([
        ...failedFind,
        `2026-12-1 7:0:42:339 REQUEST [2026-12-1 7:0:42:339] GET /session/${sid}/source {}`,
      ]),
    } as any);

    const text = await retrievePageSource(sid, "build123", config);

    expect(text).toContain("requested the page source at 2026-12-1 7:0:42:339");
    expect(text).toContain("no response recorded");
    expect(text).not.toContain("driver.getPageSource()");
  });

  it("throws on 404 when asked, so framework sessions can fall back", async () => {
    vi.spyOn(apiClient, "get").mockResolvedValue({
      ok: false,
      status: 404,
      data: "",
    } as any);

    await expect(
      retrievePageSource(sid, "build123", config, { throwOnNotFound: true }),
    ).rejects.toBeInstanceOf(LogsNotFoundError);
  });
});
