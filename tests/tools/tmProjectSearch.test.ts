import { beforeEach, describe, expect, it, vi } from "vitest";

const get = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/apiClient.js", () => ({ apiClient: { get } }));
vi.mock("../../src/lib/tm-base-url.js", () => ({
  getTMBaseURL: async () => "https://tm.example.test",
}));
vi.mock("../../src/logger.js", () => ({
  default: { error: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

import { searchProjects } from "../../src/tools/testmanagement-utils/TCG-utils/api.js";

const CFG = { "browserstack-username": "u", "browserstack-access-key": "k" };
const page = (projects: unknown[], next: number | null) => ({
  data: { success: true, projects, info: { next } },
});

describe("searchProjects", () => {
  beforeEach(() => get.mockReset());

  it("sends the name as an encoded query and reads every page", async () => {
    get
      .mockResolvedValueOnce(
        page([{ id: 1, identifier: "PR-1", name: "A & B", extra: 1 }], 2),
      )
      .mockResolvedValueOnce(
        page([{ id: 2, identifier: "PR-2", name: "A & C" }], null),
      );
    const found = await searchProjects("A & B", CFG);
    expect(found).toEqual([
      { id: 1, identifier: "PR-1", name: "A & B" },
      { id: 2, identifier: "PR-2", name: "A & C" },
    ]);
    expect(get.mock.calls.map((c) => c[0].url)).toEqual([
      "https://tm.example.test/api/v1/projects/?q=A%20%26%20B&page=1",
      "https://tm.example.test/api/v1/projects/?q=A%20%26%20B&page=2",
    ]);
    expect(get.mock.calls[0][0].headers["API-TOKEN"]).toBe("u:k");
  });

  it("stops after ten pages", async () => {
    get.mockResolvedValue(page([], 99));
    await searchProjects("x", CFG);
    expect(get).toHaveBeenCalledTimes(10);
  });

  it("fails when the list cannot be read", async () => {
    get.mockResolvedValueOnce({ data: { success: false }, status: 500 });
    await expect(searchProjects("x", CFG)).rejects.toThrow(
      "Failed to search projects: 500",
    );
  });
});
