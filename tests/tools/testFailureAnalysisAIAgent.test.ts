import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  agentFallback,
  agentFirst,
  agentPointer,
  agentResultNote,
  indexedAgents,
  rcaRoute,
  withAgentFallback,
} from "../../src/tools/ask-browserstack/agent-tools.js";
import { addAskBrowserStackAITool } from "../../src/tools/ask-browserstack/register.js";
import { withSessionNote } from "../../src/tools/get-failure-logs.js";
import { withAccountRegion } from "../../src/lib/region-context.js";
import { limitToUsAccounts } from "../../src/lib/tool-latency.js";
import {
  agentsOf,
  matchAgents,
} from "../../src/tools/capability-registry/agents.js";

/**
 * Test Reporting & Analytics agents: the shipped tra index's `agents` block, and the
 * `testFailureAnalysisAIAgent` tool built from it.
 *
 * The shipped index, not a fixture: the block is the thing under test, and a fixture copy
 * would pass while the shipped one drifted.
 */
const SHIPPED = fileURLToPath(
  new URL("../../capability/tra.capability-index.json", import.meta.url),
);
const TRA = JSON.parse(readFileSync(SHIPPED, "utf8")).tra;
const TOOL = "testFailureAnalysisAIAgent";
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
    // Counts and trend questions are Test Analytics too, in the user's words and in the
    // shorter wording a client sends to searchCapability.
    [
      "How many of my executions failed in Sample E-Commerce Application in the last 7 days?",
      "test-analytics",
    ],
    ["count failed test runs in a project over last 7 days", "test-analytics"],
    [
      "How many defects have been logged in TM UI Automation?",
      "test-analytics",
    ],
    ["defects logged in project", "test-analytics"],
    [
      "Is stability improving or slipping in Sample E-Commerce Application?",
      "test-analytics",
    ],
    [
      "How flaky are my tests right now in Sample E-Commerce Application?",
      "test-analytics",
    ],
    // Judgments about builds and "why" questions belong to the agents.
    [
      "Did anything regress between build TMTO #1177 and #1178 in TM UI Automation?",
      "test-analytics",
    ],
    [
      "Compare build #1178 against #1177 in TM UI Automation.",
      "test-analytics",
    ],
    [
      "Find the always-failing tests in this build and explain why each one keeps failing",
      "tfa-triage",
    ],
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
    "list failed tests in build 42",
    "get the failed test runs of build 42",
    // A plain listing stays with the single tools, even when it names a smart tag.
    "Find the always-failing tests in this build",
    "list the always-failing tests in build 13",
    "show build insights for build 42",
  ])("leaves a plain read or delete to the capabilities: %s", (query) => {
    expect(names(query)).toEqual([]);
  });
});

describe("testFailureAnalysisAIAgent", () => {
  it("lists every tra agent in `agent`'s enum, within the description budget", async () => {
    const { client } = await connect();
    const tool = (await client.listTools()).tools.find((t) => t.name === TOOL)!;
    expect(tool.description).toBe(
      "Run a BrowserStack AI agent for Test Reporting & Analytics, not askBrowserStackAI: " +
        'RCA, judgments, "why" questions, multi-step tasks. Asks before saving.',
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

  it("tells the client to keep the conversation on every follow-up, whatever the agent", async () => {
    const { client, call } = await connect({
      status: 200,
      body: { status: "ok", answer: "done", conversation_id: "conv-9" },
    });
    const tool = (await client.listTools()).tools.find((t) => t.name === TOOL)!;
    expect(
      (tool.inputSchema.properties as any).conversation_id.description,
    ).toBe("Pass the last result's id on every follow-up.");
    const out = await call({
      agent: "debug_sessions",
      query: "debug session 4f2a",
    });
    expect(out.next_step.instruction).toBe(
      "On any follow-up in this chat, pass this conversation_id with your next query, " +
        "even if the follow-up needs a different TRA agent. For more on this result (detail, " +
        "what it observed, a fix), ask the agent again instead of answering from this reply.",
    );
    expect(out.next_step.call).toBe(TOOL);
    expect(out.next_step.params.conversation_id).toEqual(expect.any(String));
  });

  it("is named, with the other agent tools, in askBrowserStackAI's one agent sentence", async () => {
    const { client, tools } = await connect();
    expect(Object.keys(tools)).toEqual([
      "askBrowserStackAI",
      "testManagementAIAgents",
      TOOL,
      "lowCodeAutomationAIAgents",
    ]);
    const ask = (await client.listTools()).tools.find(
      (t) => t.name === "askBrowserStackAI",
    )!;
    expect(ask.description).toMatch(
      / To run an agent, use testManagementAIAgents, testFailureAnalysisAIAgent or lowCodeAutomationAIAgents\.$/,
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
      / To run an agent, use testManagementAIAgents, accessibilityAIAgents or testFailureAnalysisAIAgent\.$/,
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

  it("hands an RCA request to testFailureAnalysisAIAgent", async () => {
    const out = await search("get RCA for the failing tests in build 123");
    expect(Object.keys(out)[0]).toBe("use_agent");
    expect(out.use_agent.next_step).toMatch(
      /Call testFailureAnalysisAIAgent with `agent`/,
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

describe("the one-line pointer on single-purpose tra tools", () => {
  afterEach(() => {
    delete process.env.ASK_BROWSERSTACK_DISABLED;
  });

  it("names the agent tool after the tool's own job", () => {
    expect(agentPointer("tra", "Why it failed")).toBe(
      " Why it failed: testFailureAnalysisAIAgent.",
    );
  });

  it("is empty when askBrowserStackAI is switched off, so no missing tool is named", () => {
    process.env.ASK_BROWSERSTACK_DISABLED = "true";
    expect(agentPointer("tra", "Why it failed")).toBe("");
  });

  it("is empty for a product with no agents", () => {
    expect(agentPointer("a11y", "Why")).toBe("");
  });
  it("rides on listTestIds, fetchBuildInsights and getFailureLogs, after each tool's own job", async () => {
    const { BrowserStackMcpServer } =
      await import("../../src/server-factory.js");
    const server = new BrowserStackMcpServer({
      "browserstack-username": "u",
      "browserstack-access-key": "k",
    } as any);
    const [c, s] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "c", version: "0" });
    await Promise.all([client.connect(c), server.getInstance().connect(s)]);
    const { tools } = await client.listTools();
    await client.close();
    const desc = (n: string) => tools.find((t) => t.name === n)!.description!;

    expect(desc("listTestIds")).toMatch(
      /^List a build's tests, .* Why they fail: testFailureAnalysisAIAgent\./,
    );
    expect(desc("fetchBuildInsights")).toMatch(
      /^A TRA build's details .* Verdicts, trends, comparisons: testFailureAnalysisAIAgent\.$/,
    );
    expect(desc("getFailureLogs")).toMatch(
      /^Raw logs or video URL .* Why it failed: testFailureAnalysisAIAgent\./,
    );
  });
});

describe("the agent note on single-purpose tra tool results", () => {
  afterEach(() => {
    delete process.env.ASK_BROWSERSTACK_DISABLED;
  });

  const session = {
    question: "why this session failed",
    agent: "tfa-debug-session",
    adds: "explains it",
  };

  it("is conditioned on the user's question, names the agent and says how to call it", () => {
    expect(agentResultNote("tra", session)?.text).toBe(
      "\nIf the user asked why this session failed: testFailureAnalysisAIAgent with agent " +
        "'debug_sessions' explains it. Pass the user's request, verbatim, as `query`.",
    );
  });

  it("names a second agent for the narrower case", () => {
    const text = agentResultNote("tra", {
      question: "why these tests failed",
      agent: "tfa-triage",
      adds: "finds the cause",
      alt: { agent: "tfa-lca-triage", when: "a Low Code Automation build" },
    })?.text;
    expect(text).toContain(
      "'analyse_test_failures' finds the cause. For a Low Code Automation build, " +
        "use agent 'analyse_low_code_test_failures'.",
    );
  });

  it("drops a second agent the index does not list, keeping the first", () => {
    const text = agentResultNote("tra", {
      ...session,
      alt: { agent: "no-such-agent", when: "x" },
    })?.text;
    expect(text).not.toContain("For x");
    expect(text).toContain("'debug_sessions'");
  });

  it("is absent when askBrowserStackAI is switched off", () => {
    process.env.ASK_BROWSERSTACK_DISABLED = "true";
    expect(agentResultNote("tra", session)).toBeUndefined();
  });

  it("is absent for an agent the index does not list", () => {
    expect(
      agentResultNote("tra", { ...session, agent: "no-such-agent" }),
    ).toBeUndefined();
  });

  it("is absent for an account outside the US, which the agent tool refuses", () => {
    expect(
      withAccountRegion("eu", () => agentResultNote("tra", session)),
    ).toBeUndefined();
    expect(withAccountRegion("eu", () => rcaRoute())).toBe(
      "listTestIds, then fetchRCA",
    );
    expect(
      withAccountRegion("us", () => agentResultNote("tra", session)),
    ).toBeDefined();
  });
});

describe("getFailureLogs with the session agent note", () => {
  const ok = { content: [{ type: "text" as const, text: "logs" }] };

  it("adds it after the logs", () => {
    const out = withSessionNote(["sessionLogs"], ok);
    expect(out.content).toHaveLength(2);
    expect((out.content[1] as any).text).toMatch(
      /^\nIf the user asked why this session failed: testFailureAnalysisAIAgent with agent 'debug_sessions' /,
    );
  });

  it("leaves a video-only fetch and an error as they are", () => {
    expect(withSessionNote(["video"], ok)).toBe(ok);
    const err = { ...ok, isError: true };
    expect(withSessionNote(["sessionLogs"], err)).toBe(err);
  });
});

describe("fetchRCA after the agent", () => {
  afterEach(() => {
    delete process.env.ASK_BROWSERSTACK_DISABLED;
  });

  const FALLBACK =
    /BrowserStack AI is not available for this request\. getFailureLogs/;
  const textOf = (res: any) => res.content.map((c: any) => c.text).join("\n");
  const asResult = (status: string) => ({
    content: [{ type: "text" as const, text: JSON.stringify({ status }) }],
  });

  it("leads a legacy tool's description with the agent tool", () => {
    expect(agentFirst("tra", "RCA", "fetchRCA")).toBe(
      "Fallback: for RCA use testFailureAnalysisAIAgent unless it errors or fetchRCA is named. ",
    );
  });

  it("leaves the legacy description alone when the agent tool is not registered", () => {
    process.env.ASK_BROWSERSTACK_DISABLED = "true";
    expect(agentFirst("tra", "RCA", "fetchRCA")).toBe("");
    delete process.env.ASK_BROWSERSTACK_DISABLED;
    expect(agentFirst("a11y", "RCA", "fetchRCA")).toBe("");
  });

  it("leads fetchRCA's description, so a match on its name still reads it", async () => {
    const { BrowserStackMcpServer } =
      await import("../../src/server-factory.js");
    const server = new BrowserStackMcpServer({
      "browserstack-username": "u",
      "browserstack-access-key": "k",
    } as any);
    const [c, s] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "c", version: "0" });
    await Promise.all([client.connect(c), server.getInstance().connect(s)]);
    const { tools } = await client.listTools();
    await client.close();
    const fetchRCA = tools.find((t) => t.name === "fetchRCA")!;
    expect(fetchRCA.description).toMatch(
      /^Fallback: for RCA use testFailureAnalysisAIAgent unless .* fetchRCA is named\. AI root cause /,
    );
  });

  it("points an errored run at the other tools, on its own line", () => {
    const out = withAgentFallback("tra", {
      ...asResult("error"),
      isError: true,
    });
    expect(out.content.at(-1)).toEqual({
      type: "text",
      text: expect.stringMatching(/^\nBrowserStack AI is not available/),
    });
  });

  it("points a call that failed before any status at the other tools", () => {
    const failed = {
      content: [{ type: "text" as const, text: "Failed: boom" }],
      isError: true,
    };
    expect(textOf(withAgentFallback("tra", failed))).toMatch(FALLBACK);
  });

  it.each([
    "ok",
    "needs_approval",
    "blocked",
    "running",
    "needs_input",
    "rate_limited",
  ])("leaves a %s run alone, so it carries one next step", (status) => {
    // isError as toAudienceResult sets it: true for rate_limited.
    const result = { ...asResult(status), isError: status === "rate_limited" };
    expect(withAgentFallback("tra", result)).toBe(result);
  });

  it("names the other tools when an account outside the US is refused", async () => {
    const tools: any = {
      [TOOL]: { handler: () => ({ content: [] }) },
      askBrowserStackAI: { handler: () => ({ content: [] }) },
    };
    limitToUsAccounts(tools, "BrowserStack AI", (name) =>
      name === TOOL ? agentFallback("tra") : undefined,
    );
    const agent = await withAccountRegion("eu", () => tools[TOOL].handler());
    expect(agent.isError).toBe(true);
    expect(agent.content.at(-1).text).toMatch(FALLBACK);
    const ask = await withAccountRegion("eu", () =>
      tools.askBrowserStackAI.handler(),
    );
    expect(ask.content).toHaveLength(1);
  });

  it("adds nothing for a product without a fallback", () => {
    const result = { ...asResult("error"), isError: true };
    expect(withAgentFallback("tm", result)).toBe(result);
  });

  it("leaves a rate-limited run alone through the tool", async () => {
    const { client } = await connect({ status: 429, body: {} });
    const res: any = await client.callTool({
      name: TOOL,
      arguments: {
        agent: "analyse_test_failures",
        query: "why did build 42 fail",
      },
    });
    await client.close();
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).status).toBe("rate_limited");
    expect(textOf(res)).not.toMatch(FALLBACK);
  });

  it("points a failed dashboard run at the other tools too", async () => {
    const { client } = await connect({ status: 500, body: null });
    const res = await client.callTool({
      name: TOOL,
      arguments: {
        agent: "analyse_test_data",
        query: "create a dashboard for checkout stability",
      },
    });
    await client.close();
    expect(textOf(res)).toMatch(FALLBACK);
  });

  it("reaches the client when BrowserStack AI fails", async () => {
    const { client } = await connect({ status: 500, body: null });
    const res = await client.callTool({
      name: TOOL,
      arguments: {
        agent: "analyse_test_failures",
        query: "why did build 42 fail",
      },
    });
    await client.close();
    expect(textOf(res)).toMatch(FALLBACK);
  });

  it("is not added to an answer", async () => {
    const { client } = await connect();
    const res = await client.callTool({
      name: TOOL,
      arguments: {
        agent: "analyse_test_failures",
        query: "why did build 42 fail",
      },
    });
    await client.close();
    expect(textOf(res)).not.toMatch(FALLBACK);
  });
});

describe("one RCA order everywhere", () => {
  afterEach(() => {
    delete process.env.ASK_BROWSERSTACK_DISABLED;
  });

  it("names the agent tool first, fetchRCA only on an error", () => {
    expect(rcaRoute()).toBe(
      "testFailureAnalysisAIAgent (fetchRCA only if it errors)",
    );
  });

  it("falls back to the plain fetchRCA route when the agent tool is off", () => {
    process.env.ASK_BROWSERSTACK_DISABLED = "true";
    expect(rcaRoute()).toBe("listTestIds, then fetchRCA");
  });
});

describe("test-analytics stays off plain failure questions", () => {
  // "compare" alone used to open the gate; comparing tests is not comparing builds.
  it("does not take a comparison of two failing tests", () => {
    expect(names("compare these two failing tests")).not.toContain(
      "test-analytics",
    );
  });

  it("still takes a comparison of builds", () => {
    expect(names("compare these two builds")[0]).toBe("test-analytics");
  });
});

describe("an agent needs more than one shared word", () => {
  // Each of these handed off on a single word: "rca", "dashboard"/"widget", "quality gate".
  it.each([
    "retrigger rca analysis",
    "delete a dashboard widget",
    "get project quality gate settings",
  ])("does not hand off %j", (query) => {
    expect(names(query)).toEqual([]);
  });

  it("still takes session RCA, dashboard changes and gating questions", () => {
    expect(names("rca for this session")).toEqual(["tfa-debug-session"]);
    expect(names("add a widget to this dashboard")).toEqual(["test-analytics"]);
    expect(
      names("is the quality gate on this project actually gating"),
    ).toEqual(["test-analytics"]);
  });

  it("keeps a test RCA on test failure analysis alone", () => {
    expect(names("get RCA for all the failing tests")).toEqual(["tfa-triage"]);
  });
});

describe("TRA-only wording", () => {
  it("does not change askBrowserStackAI's follow-up step for other products", async () => {
    const { withConversation } =
      await import("../../src/tools/ask-browserstack/workflows.js");
    const body = { conversation_id: "conv-1" };
    const step = (product: string) =>
      withConversation({ status: "ok" } as any, body, product).next_step!
        .instruction;
    expect(step("tm")).toBe(
      "To follow up on this, pass this conversation_id with your next query.",
    );
    expect(step("a11y")).toBe(step("tm"));
    expect(step("tra")).toMatch(
      /even if the follow-up needs a different TRA agent/,
    );
  });
});

describe("plain session and quality gate questions", () => {
  it.each([
    ["why did this session fail", "tfa-debug-session"],
    ["why did my session fail on browserstack", "tfa-debug-session"],
    ["what is the quality gate threshold", "test-analytics"],
  ])("hands off %j", (query, agent) => {
    expect(names(query)).toEqual([agent]);
  });
});
