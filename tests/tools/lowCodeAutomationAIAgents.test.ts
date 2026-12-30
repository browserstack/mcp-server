import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { indexedAgents } from "../../src/tools/ask-browserstack/agent-tools.js";
import { addAskBrowserStackAITool } from "../../src/tools/ask-browserstack/register.js";
import { agentsOf } from "../../src/tools/capability-registry/agents.js";
import {
  CapabilityRegistry,
  IndexError,
  readAgentProductFile,
} from "../../src/tools/capability-registry/index-loader.js";

vi.mock("../../src/lib/instrumentation.js", () => ({ trackMCP: vi.fn() }));
const projectIdentifierToId = vi.hoisted(() => vi.fn());
const searchProjects = vi.hoisted(() => vi.fn());
vi.mock("../../src/tools/testmanagement-utils/TCG-utils/api.js", () => ({
  projectIdentifierToId,
  searchProjects,
}));
vi.mock("../../src/logger.js", () => ({
  default: { error: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

/**
 * Low Code Automation agents: the shipped lca index, which carries agents and no
 * capabilities, and the `lowCodeAutomationAIAgents` tool built from it.
 *
 * The shipped index, not a fixture: the block is the thing under test, and a fixture copy
 * would pass while the shipped one drifted.
 */
const path = (name: string) =>
  fileURLToPath(new URL(`../../capability/${name}`, import.meta.url));
const SHIPPED = path("lca.capability-index.json");
const LCA = JSON.parse(readFileSync(SHIPPED, "utf8")).lca;
const TOOL = "lowCodeAutomationAIAgents";
const PERM = "perm-" + "c".repeat(32);

async function connect(
  reply: unknown = { status: 200, body: { status: "ok", answer: "done" } },
  config?: any,
) {
  const server = new McpServer({ name: "t", version: "0" });
  const sent: any[] = [];
  const tools = addAskBrowserStackAITool(
    server,
    {
      agentUrl: () => "https://atlas.example.test/agent",
      mintToken: async () => "t",
      credentialsFor: () => ({ username: "", accessKey: "" }),
      deferredTransport: async (_url, _h, body) => {
        sent.push(body);
        return reply as never;
      },
      agentsFor: indexedAgents,
    },
    config,
  );
  const client = new Client({ name: "c", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res: any = await client.callTool({ name, arguments: args });
    if (res.isError && res.content.length === 1) return res;
    const [shown, internal] = res.content;
    const rest = internal
      ? JSON.parse(internal.text.split("\n").slice(1).join("\n"))
      : {};
    return { ...JSON.parse(shown.text), ...rest };
  };
  return { client, tools, call, sent };
}

describe("the shipped lca agents", () => {
  it("are LCA's chat agents, under BrowserStack AI's names", () => {
    // `tm/lca-automation` is Test Management's agent, linked into LCA's chat: BrowserStack
    // AI resolves a linked agent by `<owner>/<name>`.
    expect(indexedAgents("lca").map((a) => a.name)).toEqual([
      "tm/lca-automation",
      "lca-explore-url",
    ]);
  });

  it("are well-formed, so none is silently dropped at load", () => {
    expect(agentsOf(LCA).length).toBe(LCA.agents.length);
  });

  it("each carry a handle and a tagline, so the client can tell them apart", () => {
    for (const agent of LCA.agents) {
      expect(agent.handle).toMatch(/^[a-z_]+$/);
      expect(agent.tagline.length).toBeGreaterThan(0);
    }
  });
});

describe("an agent-only product in the capability registry", () => {
  const both = () =>
    CapabilityRegistry.fromFiles([path("tra.capability-index.json"), SHIPPED]);

  it("loads its agents apart from the products that publish capabilities", () => {
    const registry = both();
    expect(registry.agentProducts.lca.agents.length).toBe(LCA.agents.length);
    // listProducts, searchCapability and invokeCapability read these: lca has nothing in
    // them to list, search or call.
    expect(registry.productNames()).toEqual(["tra"]);
    expect(registry.index.products).not.toHaveProperty("lca");
  });

  it("is read only when the file has agents and no capabilities key", () => {
    expect(
      readAgentProductFile({ schema_version: 1, lca: { agents: [] } }),
    ).toEqual({ name: "lca", product: { agents: [] } });
    expect(
      readAgentProductFile({
        schema_version: 1,
        tm: { agents: [], capabilities: [], entities: {} },
      }),
    ).toBeUndefined();
    expect(
      readAgentProductFile({ schema_version: 1, tm: { summary: "" } }),
    ).toBeUndefined();
    expect(
      readAgentProductFile({ schema_version: 2, lca: { agents: [] } }),
    ).toBeUndefined();
  });

  it("still refuses a file with neither agents nor capabilities", () => {
    const dir = mkdtempSync(join(tmpdir(), "lca-index-"));
    const file = join(dir, "lca.capability-index.json");
    writeFileSync(file, JSON.stringify({ schema_version: 1, lca: {} }));
    expect(() =>
      CapabilityRegistry.fromFiles([path("tra.capability-index.json"), file]),
    ).toThrow(IndexError);
  });

  it("refuses an agent-only file stored under another product's name", () => {
    const dir = mkdtempSync(join(tmpdir(), "lca-index-"));
    const file = join(dir, "tm.capability-index.json");
    writeFileSync(file, readFileSync(SHIPPED, "utf8"));
    expect(() => CapabilityRegistry.fromFiles([file])).toThrow(
      /stored as product 'tm' but declares 'lca'/,
    );
  });
});

describe("lowCodeAutomationAIAgents", () => {
  it("lists every lca agent in `agent`'s enum, within the description budget", async () => {
    const { client } = await connect();
    const tool = (await client.listTools()).tools.find((t) => t.name === TOOL)!;
    expect(tool.description).toBe(
      "Run a BrowserStack AI agent for Low Code Automation, not askBrowserStackAI or " +
        "single tools. It does the whole task and asks before saving.",
    );
    expect(tool.description!.length).toBeLessThanOrEqual(200);
    const agent = (tool.inputSchema.properties as any).agent;
    expect(agent.enum).toEqual(["automate_test_cases", "explore_website"]);
    expect(agent.description).toContain(
      "- automate_test_cases: a test described in words, or test cases (folder, IDs, CSV), as LCA tests, no code",
    );
    expect(tool.inputSchema.required).toEqual(["agent"]);
    expect(tool.inputSchema.properties).not.toHaveProperty("product");
  });

  it.each([
    ["automate_test_cases", "tm/lca-automation", "Low Code Authoring Agent"],
    ["explore_website", "lca-explore-url", "Exploratory Agent"],
  ])(
    "starts %s as an @%s mention on product lca",
    async (handle, name, title) => {
      const { call, sent } = await connect();
      await call(TOOL, { agent: handle, query: "for the checkout flow" });
      expect(sent[0]).toMatchObject({
        task: `@${name} for the checkout flow`,
        product: "lca",
        context: { mentions: [{ type: "agent", id: name, title }] },
      });
    },
  );

  it("returns an approval that is answered through it, with the agent", async () => {
    const parked = {
      status: 200,
      body: {
        status: "needs_approval",
        run_id: "run-lca",
        asks: [
          {
            perm_id: PERM,
            product: "lca",
            mode: "ask-once",
            description: "Save 5 automated tests to Low Code Automation",
          },
        ],
      },
    };
    const { call } = await connect(parked);
    const out = await call(TOOL, {
      agent: "automate_test_cases",
      query: "automate the checkout test cases",
    });
    expect(out.status).toBe("needs_approval");
    expect(out.next_step.call).toBe(TOOL);
    expect(out.next_step.instruction).not.toContain("askBrowserStackAI");
    expect(out.next_step.params).toEqual({
      agent: "automate_test_cases",
      run_id: "run-lca",
      perm_id: PERM,
      decision: expect.any(String),
    });
  });

  it("does not add a fallback line when a run fails: no single tool does this job", async () => {
    const { call } = await connect({
      status: 200,
      body: { status: "error", error: "boom" },
    });
    const res: any = await call(TOOL, {
      agent: "automate_test_cases",
      query: "automate TC-1",
    });
    expect(JSON.stringify(res)).not.toContain("fetchRCA");
  });
});

describe("the project an agent works in", () => {
  const CFG = { "browserstack-username": "u", "browserstack-access-key": "k" };

  it("is offered as an optional `project`", async () => {
    const { client } = await connect();
    const tool = (await client.listTools()).tools.find((t) => t.name === TOOL)!;
    const field = (tool.inputSchema.properties as any).project;
    expect(field.description.length).toBeLessThanOrEqual(60);
    expect(tool.inputSchema.required).toEqual(["agent"]);
  });

  it("is sent as the page's project: a numeric id as given", async () => {
    const { call, sent } = await connect();
    await call(TOOL, {
      agent: "automate_test_cases",
      query: "automate TC-1",
      project: "1234567",
    });
    expect(sent[0].context).toMatchObject({ project_id: "1234567" });
    expect(projectIdentifierToId).not.toHaveBeenCalled();
  });

  it("finds a project named with digits by its name first", async () => {
    searchProjects.mockResolvedValueOnce([
      { id: 31, identifier: "PR-31", name: "2024" },
    ]);
    const { call, sent } = await connect(undefined, CFG);
    await call(TOOL, {
      agent: "automate_test_cases",
      query: "automate TC-1",
      project: "2024",
    });
    expect(sent[0].context).toMatchObject({ project_id: "31" });
  });

  it("guesses no project when several are named with the digits", async () => {
    searchProjects.mockResolvedValueOnce([
      { id: 31, identifier: "PR-31", name: "2024" },
      { id: 32, identifier: "PR-32", name: "2024" },
    ]);
    const { call, sent } = await connect(undefined, CFG);
    const out = await call(TOOL, {
      agent: "automate_test_cases",
      query: "automate TC-1",
      project: "2024",
    });
    expect(JSON.stringify(out)).toContain(
      'Several Test Management projects are named \\"2024\\"',
    );
    expect(sent).toEqual([]);
  });

  it("sends digits as the id when no project has them as its name", async () => {
    searchProjects.mockResolvedValueOnce([
      { id: 31, identifier: "PR-31", name: "Release 2024" },
    ]);
    const { call, sent } = await connect(undefined, CFG);
    await call(TOOL, {
      agent: "automate_test_cases",
      query: "automate TC-1",
      project: "2024",
    });
    expect(sent[0].context).toMatchObject({ project_id: "2024" });
  });

  it("looks a PR- identifier up in Test Management", async () => {
    projectIdentifierToId.mockResolvedValueOnce(42);
    const { call, sent } = await connect(undefined, CFG);
    await call(TOOL, {
      agent: "automate_test_cases",
      query: "automate TC-1",
      project: "pr-42",
    });
    expect(projectIdentifierToId).toHaveBeenCalledWith("PR-42", CFG);
    expect(sent[0].context).toMatchObject({ project_id: "42" });
  });

  it("stops before the run when the project cannot be found", async () => {
    projectIdentifierToId.mockRejectedValueOnce(
      new Error("Project with identifier PR-9 not found."),
    );
    const { call, sent } = await connect(undefined, CFG);
    const out = await call(TOOL, {
      agent: "automate_test_cases",
      query: "x",
      project: "PR-9",
    });
    expect(JSON.stringify(out)).toContain("PR-9 not found");
    expect(sent).toEqual([]);
  });

  it("cannot be looked up without credentials", async () => {
    const { call, sent } = await connect();
    const out = await call(TOOL, {
      agent: "automate_test_cases",
      query: "x",
      project: "PR-9",
    });
    expect(JSON.stringify(out)).toContain("Cannot look up project PR-9");
    expect(sent).toEqual([]);
  });

  const P = (id: number, identifier: string, name: string) => ({
    id,
    identifier,
    name,
  });

  it("finds a project by its name, case ignored", async () => {
    searchProjects.mockResolvedValueOnce([
      P(7, "PR-7", "BStackDemo Archive"),
      P(8, "PR-8", "BStackDemo"),
    ]);
    const { call, sent } = await connect(undefined, CFG);
    await call(TOOL, {
      agent: "automate_test_cases",
      query: "automate the checkout tests",
      project: "bstackdemo",
    });
    expect(searchProjects).toHaveBeenCalledWith("bstackdemo", CFG);
    expect(sent[0].context).toMatchObject({ project_id: "8" });
  });

  it("guesses no project when several have the name, and lists them", async () => {
    searchProjects.mockResolvedValueOnce([
      P(7, "PR-7", "Shop"),
      P(9, "PR-9", "shop"),
    ]);
    const { call, sent } = await connect(undefined, CFG);
    const out = JSON.stringify(
      await call(TOOL, {
        agent: "automate_test_cases",
        query: "x",
        project: "Shop",
      }),
    );
    expect(out).toContain("Several Test Management projects are named");
    expect(out).toContain("PR-7: Shop");
    expect(out).toContain("PR-9: shop");
    expect(sent).toEqual([]);
  });

  it("offers close names when none has the name, as untrusted data", async () => {
    searchProjects.mockResolvedValueOnce(
      [1, 2, 3, 4, 5, 6].map((n) => P(n, `PR-${n}`, `Demo ${n}`)),
    );
    const { call, sent } = await connect(undefined, CFG);
    const out = JSON.stringify(
      await call(TOOL, {
        agent: "automate_test_cases",
        query: "x",
        project: "Demo",
      }),
    );
    expect(out).toContain("No Test Management project is named");
    expect(out).toContain("UNTRUSTED Test Management project list");
    expect(out).toContain("PR-5: Demo 5");
    expect(out).not.toContain("PR-6");
    expect(sent).toEqual([]);
  });

  it("asks for the exact name when the search finds nothing", async () => {
    searchProjects.mockResolvedValueOnce([]);
    const { call, sent } = await connect(undefined, CFG);
    const out = JSON.stringify(
      await call(TOOL, {
        agent: "automate_test_cases",
        query: "x",
        project: "Nope",
      }),
    );
    expect(out).toContain("exact name or its PR-");
    expect(sent).toEqual([]);
  });

  it("refuses an empty project", async () => {
    const { client } = await connect();
    const res: any = await client.callTool({
      name: TOOL,
      arguments: { agent: "automate_test_cases", query: "x", project: "  " },
    });
    expect(res.isError).toBe(true);
  });

  it("is left out when the caller names none", async () => {
    const { call, sent } = await connect();
    await call(TOOL, { agent: "automate_test_cases", query: "automate TC-1" });
    expect(sent[0].context).not.toHaveProperty("project_id");
  });
});

describe("an error Atlas explains", () => {
  it.each([
    [
      { error: "missing_rows", ids: ["r0"] },
      "that answer does not match (missing_rows)",
    ],
    [{ ids: ["r0"] }, "that answer does not match"],
    [undefined, "that answer does not match"],
  ])("carries its reason %j", async (detail, shown) => {
    const { call } = await connect({
      status: 200,
      body: {
        status: "error",
        error: "that answer does not match",
        detail,
      },
    });
    const out = await call(TOOL, { agent: "automate_test_cases", query: "x" });
    expect(out.error).toBe(shown);
  });
});

describe("askBrowserStackAI on lca", () => {
  it("takes product lca and sends it as the run's product", async () => {
    const { call, sent } = await connect();
    await call("askBrowserStackAI", {
      product: "lca",
      query: "what can LCA's agents do?",
    });
    expect(sent[0]).toMatchObject({
      product: "lca",
      task: "what can LCA's agents do?",
    });
    expect(sent[0].context?.mentions).toBeUndefined();
  });
});
