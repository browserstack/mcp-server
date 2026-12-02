import { describe, expect, it } from "vitest";

import { formatToolResult } from "../../src/tools/sdk-utils/common/utils";
import type { RunTestsInstructionResult } from "../../src/tools/sdk-utils/common/types";

/**
 * The SDK setup result's closing pointer to root cause analysis: once the build has run,
 * the client is sent to the Test Reporting & Analytics agent tool for its failed tests.
 */
const RCA_LINE =
  "After the build has run, root cause analysis (RCA) of its failed tests is available " +
  "from testReportingAIAgents (agent analyse_test_failures).";

const result = (
  extra: Partial<RunTestsInstructionResult> = {},
): RunTestsInstructionResult => ({
  steps: [{ type: "instruction", title: "Install", content: "npm i" } as never],
  requiresPercy: false,
  missingDependencies: [],
  ...extra,
});

const texts = async (
  ...args: Parameters<typeof formatToolResult>
): Promise<string[]> =>
  (await formatToolResult(...args)).content.map((c) =>
    c.type === "text" ? c.text : "",
  );

describe("formatToolResult's root cause analysis pointer", () => {
  it("sends an SDK run's failed tests to testReportingAIAgents", async () => {
    const out = await texts(result(), "bstack");
    expect(out[out.length - 1]).toBe(RCA_LINE);
  });

  it("is left out of a Percy Web setup, which has no test results to analyse", async () => {
    const out = await texts(result(), "percy-web");
    expect(out).not.toContain(RCA_LINE);
    expect(out.join("\n")).not.toMatch(/root cause/i);
  });

  it("is left out when the steps are returned unformatted", async () => {
    const out = await texts(result({ shouldSkipFormatting: true }), "bstack");
    expect(out).toEqual(["npm i"]);
  });
});
