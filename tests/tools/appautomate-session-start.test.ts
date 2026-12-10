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

function classify(error: unknown): { error: Error; scope: UpstreamScope } {
  const scope: UpstreamScope = {};
  const result = withUpstreamScope(scope, () => sessionStartError(error));
  return { error: result, scope };
}

describe("sessionStartReason", () => {
  it("drops webdriverio's heading and keeps the hub's sentence", () => {
    expect(
      sessionStartReason(
        new Error(
          "Failed to create session.\nAll parallel tests are currently in use, including the queued tests.",
        ),
      ),
    ).toBe(
      "All parallel tests are currently in use, including the queued tests.",
    );
  });

  it("bounds a long reason", () => {
    const reason = sessionStartReason(new Error("x".repeat(500)));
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
      new Error(
        "Failed to create session.\nAll parallel tests are currently in use, including the queued tests. Please wait to finish or upgrade your plan to add more sessions.",
      ),
    );
    expect(error.message).toMatch(
      /^BrowserStack refused to start the device session: All parallel tests/,
    );
    expect(scope).toEqual({ callerFault: true, blocked: true });
  });

  it("marks bad credentials as the account's, blocked", () => {
    const { error, scope } = classify(
      new Error("Failed to create session.\nInvalid username or password"),
    );
    expect(error.message).toMatch(/refused to start the device session/);
    expect(scope).toEqual({ callerFault: true, blocked: true });
  });

  it("marks an app or capability the hub rejected as the request's", () => {
    const { error, scope } = classify(
      new Error(
        "Failed to create session.\n[BROWSERSTACK_INVALID_APP_URL] Invalid app url: bs://abc",
      ),
    );
    expect(error.message).toMatch(
      /^BrowserStack could not start the device session with these inputs: \[BROWSERSTACK_INVALID_APP_URL\]/,
    );
    expect(scope).toEqual({ callerFault: true });
  });

  it("marks anything else, a timeout or a hub error, as the product's", () => {
    const { error, scope } = classify(
      new Error("Request timed out after 120000ms"),
    );
    expect(error.message).toBe(
      "BrowserStack could not start the device session (Request timed out after 120000ms). Please try again.",
    );
    expect(scope).toEqual({ upstreamFault: true });
  });
});
