import { describe, expect, it } from "vitest";

import {
  extractTestIds,
  smartTags,
} from "../../src/tools/rca-agent-utils/get-failed-test-id";
import { TestStatus } from "../../src/tools/rca-agent-utils/types";

/**
 * listTestIds reports a test's smart tags whatever its status, so "list the flaky
 * tests in this build" is answerable from it. An eval found the flaky tests of a build
 * had passed or been skipped, the tool showed no flag for them, and the client started
 * an agent run just to name them.
 */
const node = (id: number, status: TestStatus, details: object = {}) => ({
  status,
  display_name: `test ${id}`,
  details: {
    status,
    observability_url: `https://observability.example/builds/b/1?tab=tests&details=${id}`,
    ...details,
  },
});

describe("smart tags on listed tests", () => {
  const hierarchy = [
    node(1, TestStatus.PASSED, { is_flaky: true }),
    node(2, TestStatus.SKIPPED, { is_flaky: true, is_new_failure: false }),
    node(3, TestStatus.FAILED, {
      is_always_failing: true,
      is_new_failure: true,
      is_flaky: false,
    }),
    node(4, TestStatus.PASSED),
  ] as any;

  it("tags flaky tests that passed or were skipped, without includeFailureDetail", () => {
    const tests = extractTestIds(hierarchy);
    expect(tests.map((t) => [t.test_id, t.tags])).toEqual([
      ["1", ["flaky"]],
      ["2", ["flaky"]],
      ["3", ["always_failing", "new_failure"]],
      ["4", undefined],
    ]);
  });

  it("adds no tags field when no tag is set", () => {
    const [plain] = extractTestIds([node(9, TestStatus.PASSED)] as any);
    expect(plain).not.toHaveProperty("tags");
  });

  it("keeps the tags when a status filter is applied", () => {
    const failed = extractTestIds(hierarchy, TestStatus.FAILED);
    expect(failed).toHaveLength(1);
    expect(failed[0].tags).toEqual(["always_failing", "new_failure"]);
  });

  it("reads only true flags, in a fixed order", () => {
    expect(smartTags(undefined)).toEqual([]);
    expect(smartTags({ is_flaky: "true", is_always_failing: 1 })).toEqual([]);
    expect(
      smartTags({
        is_new_failure: true,
        is_always_failing: true,
        is_flaky: true,
      }),
    ).toEqual(["flaky", "always_failing", "new_failure"]);
  });
});
