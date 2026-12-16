import { describe, expect, it, vi } from "vitest";

import { CallerError } from "../../src/lib/error";
import {
  UpstreamScope,
  withUpstreamScope,
} from "../../src/lib/upstream-status";
import {
  incompleteResume,
  missingQuery,
} from "../../src/tools/ask-browserstack/deferred";
import { NoSessionsError } from "../../src/tools/automate-utils/resolve-hashed-build-id";

vi.mock("../../src/logger", () => ({
  default: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

/**
 * Refusals a tool returns or throws before anything reaches a product. Each must mark
 * the call as the caller's, or telemetry files it as unknown and the health report
 * counts it against this server.
 */
describe("refusals that are the caller's", () => {
  it.each([
    ["a run started with no query", missingQuery],
    ["a resume missing its handles", incompleteResume],
  ])("%s marks the call as the caller's and sends nothing", (_, refuse) => {
    const scope: UpstreamScope = {};
    const result = withUpstreamScope(scope, refuse);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Nothing was sent/);
    expect(scope.callerFault).toBe(true);
  });

  it("a build that never had sessions to list is the caller's", () => {
    const scope: UpstreamScope = {};
    const error = withUpstreamScope(scope, () => new NoSessionsError("b1"));
    expect(error).toBeInstanceOf(CallerError);
    expect(error.name).toBe("NoSessionsError");
    expect(scope.callerFault).toBe(true);
  });
});
