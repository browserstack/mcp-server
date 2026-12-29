import { beforeEach, describe, expect, it, vi } from "vitest";

const get = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/apiClient.js", () => ({ apiClient: { get } }));
vi.mock("../../src/lib/tm-base-url.js", () => ({
  getTMBaseURL: async () => "https://tm.example.test",
}));
vi.mock("../../src/logger.js", () => ({
  default: { error: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

import {
  listTMFolders,
  projectIdentifierOf,
  searchProjects,
} from "../../src/tools/testmanagement-utils/TCG-utils/api.js";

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

describe("projectIdentifierOf", () => {
  beforeEach(() => get.mockReset());

  it("reads the PR- identifier of a numeric project id", async () => {
    get.mockResolvedValueOnce({
      data: { success: true, data: { project: { identifier: "PR-7" } } },
    });
    expect(await projectIdentifierOf("42", CFG)).toBe("PR-7");
    expect(get.mock.calls[0][0].url).toBe(
      "https://tm.example.test/api/v1/projects/42",
    );
  });

  it("fails when the project cannot be read", async () => {
    get.mockResolvedValueOnce({ data: { success: false } });
    await expect(projectIdentifierOf("42", CFG)).rejects.toThrow(
      "Failed to read project 42",
    );
  });
});

describe("listTMFolders", () => {
  beforeEach(() => get.mockReset());
  const folder = {
    id: 2,
    name: "Checkout",
    parent_id: 1,
    sub_folders_count: 0,
  };

  // Shapes as Test Management answers them: the top level has no `success` and pages
  // with `info`; sub-folders have `success` and no paging.
  it("reads a top-level page and whether another follows", async () => {
    get.mockResolvedValueOnce({
      data: {
        folders: [{ ...folder, id: 1, parent_id: null, cases_count: 0 }],
        info: { page: 1, next: 2 },
      },
    });
    expect(await listTMFolders("PR-7", undefined, 1, CFG)).toEqual({
      folders: [
        { id: 1, name: "Checkout", parent_id: null, sub_folders_count: 0 },
      ],
      next: true,
    });
    expect(get.mock.calls[0][0].url).toBe(
      "https://tm.example.test/api/v2/projects/PR-7/folders?p=1",
    );
  });

  it("reads a folder's sub-folders", async () => {
    get.mockResolvedValueOnce({ data: { success: true, folders: [folder] } });
    expect(await listTMFolders("PR-7", 1, 1, CFG)).toEqual({
      folders: [folder],
      next: false,
    });
    expect(get.mock.calls[0][0].url).toBe(
      "https://tm.example.test/api/v2/projects/PR-7/folders/1/sub-folders?p=1",
    );
  });

  it("fails when the list cannot be read", async () => {
    get.mockResolvedValueOnce({
      data: { success: false, error: "Unauthorized" },
      status: 401,
    });
    await expect(listTMFolders("PR-7", undefined, 1, CFG)).rejects.toThrow(
      "Failed to list folders: Unauthorized",
    );
  });
});
