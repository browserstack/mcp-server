import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { indexedAgents } from "../../src/tools/ask-browserstack/agent-tools.js";
import { addAskBrowserStackAITool } from "../../src/tools/ask-browserstack/register.js";
import {
  agentsOf,
  matchAgents,
} from "../../src/tools/capability-registry/agents.js";

/**
 * Test Reporting & Analytics agents: the shipped tra index's `agents` block, and the
 * `testReportingAIAgents` tool built from it.
 *
 * The shipped index, not a fixture: the block is the thing under test, and a fixture copy
 * would pass while the shipped one drifted.
 */
const SHIPPED = fileURLToPath(
  new URL("../../capability/tra.capability-index.json", import.meta.url),
);
const TRA = JSON.parse(readFileSync(SHIPPED, "utf8")).tra;
const TOOL = "testReportingAIAgents";
const PERM = "perm-" + "b".repeat(32);

const names = (query: string) =>
  matchAgents(TRA, query).map((m) => m.agent.name);

async function connect(
  reply: unknown = { status: 200, body: { status: "ok", answer: "done" } },
) {
  const server = new McpServer({ name: "t", version: "0" });
  const sent: any[] = [];
  const tools = addAskBrowserStackAITool(server, {
    agentUrl: () => "https://atlas.example.test/agent",
    mintToken: async () => "t",
    credentialsFor: () => ({ username: "", accessKey: "" }),
    deferredTransport: async (_url, _h, body) => {
      sent.push(body);
      return reply as never;
    },
    agentsFor: indexedAgents,
  });
  const client = new Client({ name: "c", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  const call = async (args: Record<string, unknown>) => {
    const res: any = await client.callTool({ name: TOOL, arguments: args });
    if (res.isError && res.content.length === 1) return res;
    const [shown, internal] = res.content;
    const rest = internal
      ? JSON.parse(internal.text.split("\n").slice(1).join("\n"))
      : {};
    return { ...JSON.parse(shown.text), ...rest };
  };
  return { client, tools, call, sent };
}

describe("the shipped tra agents", () => {
  it("are the four TRA agents, under BrowserStack AI's names", () => {
    expect(indexedAgents("tra").map((a) => a.name)).toEqual([
      "tfa-triage",
      "tfa-lca-triage",
      "tfa-debug-session",
      "test-analytics",
    ]);
  });

  it("are well-formed, so none is silently dropped at load", () => {
    expect(agentsOf(TRA).length).toBe(TRA.agents.length);
  });

  it("each carry a handle and a tagline, so the client can tell them apart", () => {
    for (const agent of TRA.agents) {
      expect(agent.handle).toMatch(/^[a-z_]+$/);
      expect(agent.tagline.length).toBeGreaterThan(0);
    }
  });
});

describe("matching a request to a tra agent", () => {
  it.each([
    ["get RCA for the failing tests in build 123", "tfa-triage"],
    ["triage the failures in my latest build", "tfa-triage"],
    ["show me the RCA for test LoginTest", "tfa-triage"],
    ["RCA for the failing tests in this LCA build", "tfa-lca-triage"],
    ["debug session 4f2a9c", "tfa-debug-session"],
    ["rca for all failing sessions in this build", "tfa-debug-session"],
    ["is this build safe to ship", "test-analytics"],
    ["show the flakiness trend for the last 30 days", "test-analytics"],
    ["create a dashboard for checkout stability", "test-analytics"],
  ])("%s → %s first", (query, agent) => {
    expect(names(query)[0]).toBe(agent);
  });

  it.each([
    "list builds for project Web",
    "list sessions in this build",
    "list flaky tests",
    "get the dashboard list",
    "delete this dashboard",
    "list unique errors",
    "show failing tests in build 42",
    "fetch the quality gate settings",
  ])("leaves a plain read or delete to the capabilities: %s", (query) => {
    expect(names(query)).toEqual([]);
  });
});

describe("testReportingAIAgents", () => {
  it("lists every tra agent in `agent`'s enum, within the description budget", async () => {
    const { client } = await connect();
    const tool = (await client.listTools()).tools.find((t) => t.name === TOOL)!;
    expect(tool.description).toMatch(
      /^Run a BrowserStack AI agent for Test Reporting & Analytics, not askBrowserStackAI/,
    );
    expect(tool.description!.length).toBeLessThanOrEqual(200);
    const agent = (tool.inputSchema.properties as any).agent;
    expect(agent.enum).toEqual([
      "analyse_test_failures",
      "analyse_low_code_test_failures",
      "debug_sessions",
      "analyse_test_data",
    ]);
    expect(agent.description).toContain(
      "- analyse_low_code_test_failures: the same, for a Low Code Automation (LCA) build",
    );
    expect(tool.inputSchema.required).toEqual(["agent"]);
    expect(tool.inputSchema.properties).not.toHaveProperty("product");
  });

  it.each([
    ["analyse_test_failures", "tfa-triage", "Test failure analysis"],
    [
      "analyse_low_code_test_failures",
      "tfa-lca-triage",
      "Low code test failure analysis",
    ],
    ["debug_sessions", "tfa-debug-session", "Session analysis"],
    ["analyse_test_data", "test-analytics", "Test analytics"],
  ])(
    "starts %s as an @%s mention on product tra",
    async (handle, name, title) => {
      const { call, sent } = await connect();
      await call({ agent: handle, query: "for build 42" });
      expect(sent[0]).toMatchObject({
        task: `@${name} for build 42`,
        product: "tra",
        context: { mentions: [{ type: "agent", id: name, title }] },
      });
    },
  );

  it("passes a next-batch ask through as the user's words", async () => {
    const { call, sent } = await connect();
    await call({
      agent: "analyse_test_failures",
      query: "analyse the next batch",
      conversation_id: "conv-1",
    });
    expect(sent[0]).toMatchObject({
      task: "@tfa-triage analyse the next batch",
      conversation_id: "conv-1",
    });
  });

  it("returns an approval that is answered through it, with the agent", async () => {
    const parked = {
      status: 200,
      body: {
        status: "needs_approval",
        run_id: "run-tra",
        asks: [
          {
            perm_id: PERM,
            product: "tra",
            mode: "ask-once",
            description: "Add a widget to the Release Health dashboard",
          },
        ],
      },
    };
    const { call } = await connect(parked);
    const out = await call({
      agent: "analyse_test_data",
      query: "add flakiness by folder to my Release Health dashboard",
    });
    expect(out.status).toBe("needs_approval");
    expect(out.next_step.call).toBe(TOOL);
    expect(out.next_step.instruction).not.toContain("askBrowserStackAI");
    expect(out.next_step.params).toEqual({
      agent: "analyse_test_data",
      run_id: "run-tra",
      perm_id: PERM,
      decision: expect.any(String),
    });
  });

  it("is named, with the tm tool, in askBrowserStackAI's one agent sentence", async () => {
    const { client, tools } = await connect();
    expect(Object.keys(tools)).toEqual([
      "askBrowserStackAI",
      "testManagementAIAgents",
      TOOL,
    ]);
    const ask = (await client.listTools()).tools.find(
      (t) => t.name === "askBrowserStackAI",
    )!;
    expect(ask.description).toMatch(
      / To run an agent, use testManagementAIAgents or testReportingAIAgents\.$/,
    );
  });
});

describe("askBrowserStackAI's agent sentence", () => {
  async function askDescription(withAgents: string[]) {
    const server = new McpServer({ name: "t", version: "0" });
    addAskBrowserStackAITool(server, {
      agentUrl: () => "https://atlas.example.test/agent",
      mintToken: async () => "t",
      credentialsFor: () => ({ username: "", accessKey: "" }),
      agentsFor: (product) =>
        withAgents.includes(product) ? indexedAgents("tra") : [],
    });
    const client = new Client({ name: "c", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    return (await client.listTools()).tools.find(
      (t) => t.name === "askBrowserStackAI",
    )!.description!;
  }

  it("names every agent tool in one sentence, in product order", async () => {
    expect(await askDescription(["tra", "a11y", "tm"])).toMatch(
      / To run an agent, use testManagementAIAgents, accessibilityAIAgents or testReportingAIAgents\.$/,
    );
  });

  it("has no agent sentence when no product has agents", async () => {
    const description = await askDescription([]);
    expect(description).not.toContain("To run an agent");
    expect(description).toMatch(/One task per call\.$/);
  });
});

describe("searchCapability on tra", () => {
  beforeEach(() => {
    process.env.CAPABILITY_REGISTRY_INDEX = SHIPPED;
    vi.resetModules();
  });
  afterEach(() => {
    delete process.env.CAPABILITY_REGISTRY_INDEX;
    delete process.env.ASK_BROWSERSTACK_DISABLED;
  });

  async function search(query: string) {
    const { BrowserStackMcpServer } =
      await import("../../src/server-factory.js");
    const t = new BrowserStackMcpServer({
      "browserstack-username": "u",
      "browserstack-access-key": "k",
    } as any).getTools() as any;
    const raw = await t.searchCapability.handler({ query, product: "tra" });
    return JSON.parse(raw.content[0].text);
  }

  it("hands an RCA request to testReportingAIAgents", async () => {
    const out = await search("get RCA for the failing tests in build 123");
    expect(Object.keys(out)[0]).toBe("use_agent");
    expect(out.use_agent.next_step).toMatch(
      /Call testReportingAIAgents with `agent`/,
    );
    expect(out.use_agent.agents[0].agent).toBe("analyse_test_failures");
  });

  it("says nothing about agents for a plain listing", async () => {
    const out = await search("list builds for project Web");
    expect(out.use_agent).toBeUndefined();
  });

  it("advertises no agent when askBrowserStackAI is switched off", async () => {
    process.env.ASK_BROWSERSTACK_DISABLED = "true";
    const out = await search("get RCA for the failing tests in build 123");
    expect(out.use_agent).toBeUndefined();
  });
});
