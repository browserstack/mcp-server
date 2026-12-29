import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { indexedAgents } from "../../src/tools/ask-browserstack/agent-tools.js";
import { addAskBrowserStackAITool } from "../../src/tools/ask-browserstack/register.js";

vi.mock("../../src/lib/instrumentation.js", () => ({ trackMCP: vi.fn() }));
vi.mock("../../src/logger.js", () => ({
  default: { error: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));
const projectIdentifierToId = vi.hoisted(() => vi.fn());
const searchProjects = vi.hoisted(() => vi.fn());
const projectIdentifierOf = vi.hoisted(() => vi.fn());
const listTMFolders = vi.hoisted(() => vi.fn());
const getTMFolder = vi.hoisted(() => vi.fn());
vi.mock("../../src/tools/testmanagement-utils/TCG-utils/api.js", () => ({
  projectIdentifierToId,
  searchProjects,
  projectIdentifierOf,
  listTMFolders,
  getTMFolder,
}));
const lcaGet = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/apiClient.js", () => ({
  apiClient: { get: lcaGet, post: vi.fn() },
}));
vi.mock("../../src/lib/tm-base-url.js", () => ({
  getTMBaseURL: async () => "https://test-management.example.test",
}));

/**
 * The folder an LCA agent works in (`folder`, looked up in the project's folder tree and
 * sent as the page's folder), and the save question's folder picker (the folder the user
 * named, looked up in LCA and sent as the picker's answer).
 */
const TOOL = "lowCodeAutomationAIAgents";
const CONFIG = {
  "browserstack-username": "u",
  "browserstack-access-key": "k",
} as any;
const RUN = "run-" + "a".repeat(32);
const ASK = "wfq-" + "c".repeat(32);

// BStackDemo (1) → Checkout (2), Regression (3); Archive (4) → Checkout (5)
const TREE: Record<string, any[]> = {
  top: [
    { id: 1, name: "BStackDemo", parent_id: null, sub_folders_count: 2 },
    { id: 4, name: "Archive", parent_id: null, sub_folders_count: 1 },
  ],
  1: [
    { id: 2, name: "Checkout", parent_id: 1, sub_folders_count: 0 },
    { id: 3, name: "Regression", parent_id: 1, sub_folders_count: 0 },
  ],
  4: [{ id: 5, name: "Checkout", parent_id: 4, sub_folders_count: 0 }],
};

const saveQuestion = {
  status: 200,
  body: {
    status: "needs_input",
    conversation_id: RUN,
    questions: [
      {
        ask_id: ASK,
        questions: [
          {
            id: "save_tests",
            prompt: "Where do you want to save these tests?",
            slot: "lca-save-tests",
          },
        ],
      },
    ],
  },
};

async function connect(reads: any[] = [saveQuestion]) {
  const sent: any[] = [];
  const server = new McpServer({ name: "t", version: "0" });
  addAskBrowserStackAITool(
    server,
    {
      agentUrl: () => "https://atlas.example.test/agent",
      mintToken: async () => "t",
      credentialsFor: () => ({ username: "", accessKey: "" }),
      deferredTransport: async (_url, _h, body) => {
        sent.push(body);
        return {
          status: 200,
          body: { status: "ok", answer: "Saved.", conversation_id: RUN },
        } as never;
      },
      getTransport: async () =>
        (reads.length > 1 ? reads.shift() : reads[0]) as never,
      settleClock: { sleep: async () => {}, now: () => 0 },
      agentsFor: indexedAgents,
    },
    CONFIG,
  );
  const client = new Client({ name: "c", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  const call = async (args: Record<string, unknown>) => {
    const res: any = await client.callTool({ name: TOOL, arguments: args });
    const [shown, internal] = res.content;
    const rest = internal
      ? JSON.parse(internal.text.split("\n").slice(1).join("\n"))
      : {};
    return { isError: res.isError, ...JSON.parse(shown.text), ...rest };
  };
  return { call, sent };
}

beforeEach(() => {
  vi.clearAllMocks();
  projectIdentifierToId.mockResolvedValue(42);
  projectIdentifierOf.mockResolvedValue("PR-42");
  listTMFolders.mockImplementation(async (_p, parent) => ({
    folders: TREE[parent === undefined ? "top" : String(parent)] ?? [],
    next: false,
  }));
});

describe("the folder an LCA agent works in", () => {
  const start = { agent: "automate_test_cases", project: "PR-42" };

  it("is sent as the page's folder when one folder has the path", async () => {
    const { call, sent } = await connect();
    await call({
      ...start,
      folder: "bstackdemo/checkout",
      query: "automate the checkout tests",
    });
    expect(sent[0].context).toMatchObject({
      project_id: "42",
      folder_id: "2",
      entities: [
        { type: "project", id: "42" },
        { type: "folder", id: "2", title: "Checkout" },
      ],
    });
  });

  it("takes the id of one of the project's folders", async () => {
    const { call, sent } = await connect();
    await call({ ...start, folder: "3", query: "automate these" });
    expect(sent[0].context.folder_id).toBe("3");
  });

  it("finds a folder named with digits by its name first", async () => {
    TREE[1].push({ id: 6, name: "2", parent_id: 1, sub_folders_count: 0 });
    try {
      const { call, sent } = await connect();
      await call({ ...start, folder: "2", query: "automate these" });
      expect(sent[0].context.folder_id).toBe("6");
    } finally {
      TREE[1].pop();
    }
  });

  it("sends no id the project has no folder for", async () => {
    const { call, sent } = await connect();
    const out = await call({ ...start, folder: "77", query: "automate" });
    expect(out.error).toMatch(/No folder in this project is named "77"/);
    expect(sent).toHaveLength(0);
  });

  it("asks for the id when the tree is too large to read whole", async () => {
    listTMFolders.mockImplementation(async (_p, parent, page) => ({
      folders:
        parent === undefined && page === 1
          ? [{ id: 2, name: "Checkout", parent_id: null, sub_folders_count: 0 }]
          : [],
      next: true,
    }));
    const { call, sent } = await connect();
    const out = await call({ ...start, folder: "Checkout", query: "automate" });
    expect(out.error).toMatch(/too many folders/);
    expect(sent).toHaveLength(0);
  });

  describe("an id past the cap of a tree too large to read whole", () => {
    beforeEach(() => {
      listTMFolders.mockImplementation(async () => ({
        folders: [],
        next: true,
      }));
    });

    it("is read directly and sent, as the error asks", async () => {
      getTMFolder.mockResolvedValue({
        id: 1144,
        name: "Checkout",
        parent_id: 9,
        sub_folders_count: 0,
      });
      const { call, sent } = await connect();
      await call({ ...start, folder: "1144", query: "automate" });
      expect(getTMFolder).toHaveBeenCalledWith("42", "1144", CONFIG);
      expect(sent[0].context.folder_id).toBe("1144");
      expect(sent[0].context.entities).toContainEqual({
        type: "folder",
        id: "1144",
        title: "Checkout",
      });
    });

    it("is refused, without asking for an id again, when the project has no such folder", async () => {
      getTMFolder.mockResolvedValue(undefined);
      const { call, sent } = await connect();
      const out = await call({ ...start, folder: "1144", query: "automate" });
      expect(out.error).toMatch(/no folder with the id 1144/);
      expect(out.error).not.toMatch(/too many folders/);
      expect(sent).toHaveLength(0);
    });
  });

  it("guesses no folder when several have the name, and lists their paths", async () => {
    const { call, sent } = await connect();
    const out = await call({ ...start, folder: "Checkout", query: "automate" });
    expect(out.isError).toBe(true);
    expect(out.error).toMatch(/Several folders/);
    expect(out.error).toContain("BStackDemo/Checkout");
    expect(out.error).toContain("Archive/Checkout");
    expect(sent).toHaveLength(0);
  });

  it("offers close names when none has the name", async () => {
    const { call } = await connect();
    const out = await call({ ...start, folder: "Regress", query: "automate" });
    expect(out.error).toMatch(/No folder in this project is named "Regress"/);
    expect(out.error).toContain("BStackDemo/Regression");
  });

  it("needs a project to look the folder up in", async () => {
    const { call, sent } = await connect();
    const out = await call({
      agent: "automate_test_cases",
      folder: "Checkout",
      query: "automate",
    });
    expect(out.error).toMatch(/pass `project` with `folder`/);
    expect(sent).toHaveLength(0);
  });

  it("carries the project on every next step", async () => {
    const { call } = await connect();
    const out = await call({
      agent: "automate_test_cases",
      project: "PR-42",
      conversation_id: RUN,
    });
    expect(out.next_step.params).toMatchObject({
      agent: "automate_test_cases",
      project: "PR-42",
      perm_id: ASK,
    });
  });
});

describe("the save question's folder picker", () => {
  const answer = (text: string, project: string | undefined = "PR-42") => ({
    agent: "automate_test_cases",
    ...(project ? { project } : {}),
    run_id: RUN,
    perm_id: ASK,
    answers: { save_tests: text },
  });

  it("sends the LCA folder the user named as the picker's answer", async () => {
    lcaGet.mockResolvedValue({
      data: {
        folders: [
          { id: 812, name: "Checkout E2E" },
          { id: 9, name: "Checkout" },
        ],
      },
    });
    const { call, sent } = await connect();
    await call(answer("checkout e2e"));
    expect(lcaGet.mock.calls[0][0].url).toBe(
      "https://lcnc-api.example.test/api/v1/public/projects/42/folders?name=checkout%20e2e&per_page=50",
    );
    expect(sent[0].values).toEqual({
      save_tests: {
        folder_id: 812,
        folder_name: "Checkout E2E",
        folder_path: "Checkout E2E",
      },
    });
  });

  it("sends All tests for a blank answer or All tests, with no lookup", async () => {
    const { call, sent } = await connect();
    await call(answer("All tests"));
    expect(sent[0].values.save_tests).toEqual({
      folder_id: 0,
      folder_name: "All tests",
      folder_path: "All tests",
    });
    expect(lcaGet).not.toHaveBeenCalled();
  });

  it("asks again when no LCA folder has the name, and sends nothing", async () => {
    lcaGet.mockResolvedValue({
      data: { folders: [{ id: 9, name: "Checkout Old" }] },
    });
    const { call, sent } = await connect();
    const out = await call(answer("Checkout"));
    expect(out.isError).toBe(true);
    expect(out.error).toMatch(
      /No Low Code Automation folder is named "Checkout"/,
    );
    expect(out.error).toContain("Checkout Old");
    expect(out.error).toMatch(/Nothing was sent/);
    expect(sent).toHaveLength(0);
  });

  it("sends the text as it was when the lookup cannot run", async () => {
    lcaGet.mockRejectedValue(new Error("network"));
    const { call, sent } = await connect();
    await call(answer("Checkout E2E"));
    expect(sent[0].values).toEqual({ save_tests: "Checkout E2E" });
  });

  it("leaves a question without the picker alone", async () => {
    const plain = {
      status: 200,
      body: {
        status: "needs_input",
        questions: [
          { ask_id: ASK, questions: [{ id: "save_tests", prompt: "Where?" }] },
        ],
      },
    };
    const { call, sent } = await connect([plain]);
    await call(answer("Checkout"));
    expect(sent[0].values).toEqual({ save_tests: "Checkout" });
    expect(lcaGet).not.toHaveBeenCalled();
  });

  it("leaves the answer alone without a project to look it up in", async () => {
    const { call, sent } = await connect();
    await call(answer("Checkout", undefined));
    expect(sent[0].values).toEqual({ save_tests: "Checkout" });
  });
});
