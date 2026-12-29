import { describe, it, expect, vi } from "vitest";

vi.mock("../../src/lib/get-auth", () => ({
  getBrowserStackAuth: vi.fn(() => "user:key"),
}));

import { screenshotSummary } from "../../src/tools/automate";

const shots = (positions: number[], total: number) =>
  positions.map((position) => ({ position, total }));

describe("screenshotSummary", () => {
  it("says the last N of the total when older ones were left out", () => {
    expect(screenshotSummary(shots([8, 9, 10, 11, 12], 12))).toBe(
      "Retrieved the last 5 of 12 screenshots in the session, oldest first.",
    );
  });

  it("says when one of the last screenshots could not be fetched", () => {
    const text = screenshotSummary(shots([1, 2, 3, 4], 5));

    expect(text).toContain(
      "Retrieved 4 of the last 5 screenshots in the session (5 in all)",
    );
    expect(text).toContain("1 could not be fetched");
    expect(text).not.toContain("the last 4 of 5");
  });

  it("keeps the plain text when every screenshot came back", () => {
    expect(screenshotSummary(shots([1, 2], 2))).toBe(
      "Retrieved 2 screenshot(s) from the end of the session.",
    );
  });

  it("keeps the plain text for screenshots without positions", () => {
    expect(screenshotSummary([{}, {}])).toBe(
      "Retrieved 2 screenshot(s) from the end of the session.",
    );
  });
});
