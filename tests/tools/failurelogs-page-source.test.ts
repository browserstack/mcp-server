import { describe, it, expect, vi, beforeEach } from "vitest";
import { apiClient } from "../../src/lib/apiClient";
import {
  findPageSources,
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
    const { captures, failure } = findPageSources(
      textLog([
        ...failedFind,
        `2026-12-1 7:0:42:339 REQUEST [2026-12-1 7:0:42:339] GET /session/${sid}/source {}`,
        `2026-12-1 7:0:42:555 RESPONSE ${JSON.stringify({ value: xmlIos })}`,
      ]),
    );
    expect(captures).toEqual([{ at: "2026-12-1 7:0:42:339", xml: xmlIos }]);
    expect(failure).toEqual({
      command: `POST /session/${sid}/element {"using":"accessibility id","value":"account-row"}`,
      error: "no such element",
    });
  });

  it("reads `mobile: source` and keeps Android line breaks", () => {
    const { captures } = findPageSources(
      textLog([
        `2026-12-1 7:0:38:177 REQUEST [2026-12-1 7:0:38:177] POST /session/${sid}/execute/sync {"script":"mobile: source","args":[]}`,
        `2026-12-1 7:0:38:271 RESPONSE ${JSON.stringify({ value: xmlAndroid })}`,
      ]),
    );
    expect(captures).toEqual([{ at: "2026-12-1 7:0:38:177", xml: xmlAndroid }]);
  });

  it("ignores responses to other commands", () => {
    const { captures } = findPageSources(
      textLog([
        `2026-12-1 7:0:36:199 REQUEST [2026-12-1 7:0:36:199] GET /session/${sid}/title`,
        '2026-12-1 7:0:36:199 RESPONSE {"value":"<b>not a page source</b>"}',
        `2026-12-1 7:0:36:300 REQUEST [2026-12-1 7:0:36:300] POST /session/${sid}/execute/sync {"script":"mobile: scroll"}`,
        '2026-12-1 7:0:36:400 RESPONSE {"value":"<x/>"}',
      ]),
    );
    expect(captures).toEqual([]);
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
});
