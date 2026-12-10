import { describe, it, expect } from "vitest";
import {
  sessionStartError,
  sessionStartReason,
  SESSION_START_FALLBACK,
} from "../../src/tools/appautomate-utils/native-execution/session-start-error";
import {
  UpstreamScope,
  withUpstreamScope,
} from "../../src/lib/upstream-status";

const HUB = "https://hub-cloud.browserstack.com/wd/hub/session";

/** An error the way webdriverio 10 raises it for a session request the hub refused. */
function wdioError(hubSaid: string, args?: string): Error {
  const trailer = args ? ` and args ${args}` : "";
  return new Error(
    `WebDriverError: ${hubSaid} when running "${HUB}" with method "POST"${trailer}`,
  );
}

function classify(error: unknown): { error: Error; scope: UpstreamScope } {
  const scope: UpstreamScope = {};
  const result = withUpstreamScope(scope, () => sessionStartError(error));
  return { error: result, scope };
}

describe("sessionStartReason", () => {
  it("drops webdriverio's heading and trailer and keeps the hub's sentence", () => {
    expect(
      sessionStartReason(
        wdioError(
          "All parallel tests are currently in use, including the queued tests.",
        ),
      ),
    ).toBe(
      "All parallel tests are currently in use, including the queued tests.",
    );
  });

  it("drops the request arguments webdriverio appends", () => {
    expect(
      sessionStartReason(
        wdioError(
          "Authorization required",
          '{"capabilities":{"alwaysMatch":{"platformName":"android"}}}',
        ),
      ),
    ).toBe("Authorization required");
  });

  it("says plainly that the hub did not answer", () => {
    expect(
      sessionStartReason(
        wdioError(
          'Request timed out! Consider increasing the "connectionRetryTimeout" option.',
        ),
      ),
    ).toBe("the hub did not answer");
  });

  it("says plainly that the hub could not be reached", () => {
    expect(
      sessionStartReason(
        wdioError(
          `Failed to fetch [POST] ${HUB}: please make sure you have a WebDriver compatible server running on https://hub-cloud.browserstack.com`,
        ),
      ),
    ).toBe("the hub could not be reached");
  });

  it("keeps a message that is not webdriverio's as it is", () => {
    expect(sessionStartReason(new Error("Device not available"))).toBe(
      "Device not available",
    );
  });

  it("bounds a long reason", () => {
    const reason = sessionStartReason(wdioError("x".repeat(500)));
    expect(reason).toHaveLength(301);
    expect(reason.endsWith("…")).toBe(true);
  });

  it("is empty for an error with no message", () => {
    expect(sessionStartReason(new Error(""))).toBe("");
    expect(sessionStartReason(undefined)).toBe("");
  });
});

describe("sessionStartError", () => {
  it("keeps the old wording, unattributed, when the hub gave no reason", () => {
    const { error, scope } = classify(new Error(""));
    expect(error.message).toBe(SESSION_START_FALLBACK);
    expect(scope).toEqual({});
  });

  it("marks parallels in use as the account's, blocked", () => {
    const { error, scope } = classify(
      wdioError(
        "All parallel tests are currently in use, including the queued tests. Please wait to finish or upgrade your plan to add more sessions.",
      ),
    );
    expect(error.message).toMatch(
      /^BrowserStack refused to start the device session: All parallel tests/,
    );
    expect(error.message).not.toMatch(/when running|WebDriverError/);
    expect(scope).toEqual({ callerFault: true, blocked: true });
  });

  it("marks a hub that wants authorization as the account's, blocked", () => {
    const { error, scope } = classify(wdioError("Authorization required"));
    expect(error.message).toBe(
      "BrowserStack refused to start the device session: Authorization required",
    );
    expect(scope).toEqual({ callerFault: true, blocked: true });
  });

  it("marks an app or capability the hub rejected as the request's", () => {
    const { error, scope } = classify(
      wdioError("[BROWSERSTACK_INVALID_APP_URL] Invalid app url: bs://abc"),
    );
    expect(error.message).toBe(
      "BrowserStack could not start the device session with these inputs: [BROWSERSTACK_INVALID_APP_URL] Invalid app url: bs://abc",
    );
    expect(scope).toEqual({ callerFault: true });
  });

  it("marks a hub that did not answer as the product's", () => {
    const { error, scope } = classify(
      wdioError(
        'Request timed out! Consider increasing the "connectionRetryTimeout" option.',
      ),
    );
    expect(error.message).toBe(
      "BrowserStack could not start the device session (the hub did not answer). Please try again.",
    );
    expect(scope).toEqual({ upstreamFault: true });
  });

  it("marks a hub error as the product's", () => {
    const { error, scope } = classify(wdioError("Internal Server Error"));
    expect(error.message).toBe(
      "BrowserStack could not start the device session (Internal Server Error). Please try again.",
    );
    expect(scope).toEqual({ upstreamFault: true });
  });
});
