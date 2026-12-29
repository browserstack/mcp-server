import { beforeEach, describe, expect, it, vi } from "vitest";

let nextResponse: any;
vi.mock("../../src/lib/apiClient.js", () => ({
  apiClient: {
    post: vi.fn(async () => {
      if (nextResponse instanceof Error) throw nextResponse;
      return nextResponse;
    }),
  },
}));
vi.mock("../../src/logger.js", () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

async function start(body: unknown) {
  nextResponse = { data: body };
  const { AccessibilityScanner } =
    await import("../../src/tools/accessiblity-utils/scanner.js");
  const scanner = new AccessibilityScanner();
  scanner.setAuth({ username: "u", password: "p" });
  return scanner.startScan("scan", ["https://example.com"]);
}

describe("startScan surfaces the API's reason when success is false", () => {
  beforeEach(() => vi.resetModules());

  it("reports the errors array when the API sends one", async () => {
    await expect(
      start({ success: false, errors: ["Bad URL"] }),
    ).rejects.toThrow("Unable to start scan: Bad URL");
  });

  it("falls back to the raw body when errors is absent, never 'undefined'", async () => {
    const err = await start({ success: false }).catch((e: Error) => e);
    expect(err.message).toContain('Unable to start scan: {"success":false}');
    expect(err.message).not.toContain("undefined");
  });

  it("falls back when errors is an empty array", async () => {
    const err = await start({ success: false, errors: [] }).catch(
      (e: Error) => e,
    );
    expect(err.message).toContain('{"success":false,"errors":[]}');
  });

  // On 11 Dec 2026 a 200 came back as {success: false, data: null, error: {…}}, and the
  // user was shown the whole body instead of the reason inside `error`.
  it("reports the message of an error object", async () => {
    const err = await start({
      success: false,
      data: null,
      error: { message: "Scan limit reached for your plan", details: ["50"] },
    }).catch((e: Error) => e);
    expect(err.message).toBe(
      "Failed to start scan: Unable to start scan: Scan limit reached for your plan",
    );
  });

  it("quotes an error object with no message, not the whole body", async () => {
    const err = await start({
      success: false,
      data: null,
      error: { code: "SCAN_REFUSED", details: ["x"] },
    }).catch((e: Error) => e);
    expect(err.message).toBe(
      'Failed to start scan: Unable to start scan: {"code":"SCAN_REFUSED","details":["x"]}',
    );
  });

  it("joins an errors array of objects by their messages, never [object Object]", async () => {
    const err = await start({
      success: false,
      errors: [{ message: "Bad URL" }, { message: "Bad name" }],
    }).catch((e: Error) => e);
    expect(err.message).toBe(
      "Failed to start scan: Unable to start scan: Bad URL, Bad name",
    );
  });
});

// The API answers a page address it does not take with a 200 and the addresses in
// `error.invalidUrls`. With no 4xx behind it the row was filed `unknown`, which reads as
// this server's own failure, and the user was told the scan failed to start.
describe("startScan when the API does not accept the page address", () => {
  beforeEach(() => vi.resetModules());

  const ADDRESS = "http://203.0.113.5:8884/app";
  const REFUSAL = {
    success: false,
    data: null,
    error: {
      message: "urlList must contain at least 1 valid URL",
      invalidUrls: [ADDRESS],
    },
  };
  // The backend reason + refused address are now fenced, so assert the stable
  // guidance plus that the backend detail sits inside an untrusted-content block.
  const REFUSAL_PRE =
    "No scan was started: the API did not accept the page address (";
  const REFUSAL_POST =
    "). Use an http or https address with a domain name, not an IP address. If it already is one and opens in a browser, contact BrowserStack support.";
  const REFUSAL_DETAIL = `urlList must contain at least 1 valid URL: ${ADDRESS}`;
  function expectAddressRefusal(message: string) {
    expect(message).toContain(REFUSAL_PRE);
    expect(message).toContain(REFUSAL_POST);
    expect(message).toContain(REFUSAL_DETAIL);
    expect(message).toContain("«UNTRUSTED API refusal reason ");
    expect(message).toContain("«END UNTRUSTED ");
  }

  async function attributed(response: unknown) {
    const { withUpstreamScope } =
      await import("../../src/lib/upstream-status.js");
    const { AccessibilityScanner } =
      await import("../../src/tools/accessiblity-utils/scanner.js");
    nextResponse = response;
    const scanner = new AccessibilityScanner();
    scanner.setAuth({ username: "u", password: "p" });
    const scope: Record<string, unknown> = {};
    const error = await withUpstreamScope(scope, () =>
      scanner
        .startScan("scan", ["https://example.com"])
        .catch((e: Error) => e as any),
    );
    return { error, scope };
  }

  it("names the refused address in a plain refusal, filed as the caller's", async () => {
    const { error, scope } = await attributed({ data: REFUSAL });
    expect(error.name).toBe("ScanRefusedError");
    expectAddressRefusal(error.message);
    expect(scope).toEqual({ callerFault: true });
  });

  it("answers the same when the API refuses it with a 422", async () => {
    const { error, scope } = await attributed(
      Object.assign(new Error("Request failed with status code 422"), {
        response: { status: 422, data: REFUSAL },
      }),
    );
    expect(error.name).toBe("ScanRefusedError");
    expectAddressRefusal(error.message);
    expect(scope).toEqual({ callerFault: true });
  });

  it("leaves a failure that names no address untagged", async () => {
    const { error, scope } = await attributed({
      data: {
        success: false,
        error: { message: "Internal error", invalidUrls: [] },
      },
    });
    expect(error.name).toBe("Error");
    expect(error.message).toBe(
      "Failed to start scan: Unable to start scan: Internal error",
    );
    expect(scope).toEqual({});
  });
});

// A refusal whose reason is an object reached the user as "Failed to start scan:
// [object Object]" (prod, 10 Dec 2026, a 403), so they never learnt why.
describe("startScan says why the API refused it when the reason is an object", () => {
  beforeEach(() => vi.resetModules());

  async function refused(status: number, data: unknown) {
    const { AccessibilityScanner } =
      await import("../../src/tools/accessiblity-utils/scanner.js");
    nextResponse = Object.assign(
      new Error(`Request failed with status code ${status}`),
      { response: { status, data } },
    );
    const scanner = new AccessibilityScanner();
    scanner.setAuth({ username: "u", password: "p" });
    return scanner
      .startScan("scan", ["https://example.com"])
      .catch((e: Error) => e);
  }

  it("uses the message of an error object", async () => {
    const err = await refused(403, {
      error: { message: "Website Scanner is not enabled for your group" },
    });
    expect(err.message).toBe(
      "Failed to start scan: Website Scanner is not enabled for your group",
    );
  });

  it("quotes an error object with no message as JSON, never [object Object]", async () => {
    const err = await refused(403, { error: { code: "FORBIDDEN" } });
    expect(err.message).toBe('Failed to start scan: {"code":"FORBIDDEN"}');
  });

  it("joins an errors array of objects by their messages", async () => {
    const err = await refused(403, {
      errors: [{ message: "Plan expired" }, { message: "Contact sales" }],
    });
    expect(err.message).toBe(
      "Failed to start scan: Plan expired, Contact sales",
    );
  });

  it("joins a list of reasons with a space after each comma", async () => {
    const err = await refused(403, {
      error: ["Plan expired", "Contact sales"],
    });
    expect(err.message).toBe(
      "Failed to start scan: Plan expired, Contact sales",
    );
  });

  it("skips empty entries in a list of reasons", async () => {
    const err = await refused(403, { errors: ["", null, "Plan expired"] });
    expect(err.message).toBe("Failed to start scan: Plan expired");
  });

  it("reads the message when the error field is null", async () => {
    const err = await refused(403, { error: null, message: "Plan expired" });
    expect(err.message).toBe("Failed to start scan: Plan expired");
  });

  it("quotes an error object whose message is not text as JSON", async () => {
    const err = await refused(403, {
      error: { message: { text: "denied" }, code: "E1" },
    });
    expect(err.message).toBe(
      'Failed to start scan: {"message":{"text":"denied"},"code":"E1"}',
    );
  });
});
