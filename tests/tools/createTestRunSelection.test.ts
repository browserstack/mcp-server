import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock(
  "../../src/tools/testmanagement-utils/create-testrun",
  async (orig) => ({
    ...(await orig<object>()),
    createTestRun: vi.fn(async () => ({
      content: [{ type: "text", text: "created" }],
    })),
  }),
);
vi.mock("../../src/lib/instrumentation", () => ({ trackMCP: vi.fn() }));

import addTestManagementTools from "../../src/tools/testmanagement.js";
import { createTestRun } from "../../src/tools/testmanagement-utils/create-testrun";
import { trackMCP } from "../../src/lib/instrumentation";

const config = {
  "browserstack-username": "u",
  "browserstack-access-key": "k",
} as never;

async function connect() {
  const server = new McpServer({ name: "t", version: "0" });
  addTestManagementTools(server, config);
  const client = new Client({ name: "c", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  const tool = (await client.listTools()).tools.find(
    (t) => t.name === "createTestRun",
  )!;
  const run = (args: Record<string, unknown>) =>
    client.callTool({
      name: "createTestRun",
      arguments: { project_identifier: "PR-1", ...args },
    }) as Promise<any>;
  return { tool, run };
}

const POINTER =
  "call testManagementAIAgents with agent 'create_test_run_from_requirement'";

describe("createTestRun, with the test selection agent reachable", () => {
  beforeEach(() => {
    vi.mocked(createTestRun).mockClear();
    vi.mocked(trackMCP).mockClear();
  });

  it("reads as it always did, and takes no extra parameter", async () => {
    const { tool } = await connect();
    expect(tool.description).not.toContain("testManagementAIAgents");
    // `allow_empty` existed only to escape the refusal this tool no longer makes.
    expect(tool.inputSchema.properties).not.toHaveProperty("allow_empty");
  });

  /**
   * THE REGRESSION THIS FILE EXISTS FOR. The empty run used to be refused, which broke
   * the ordinary "create the run, then add the cases" flow for everyone — including
   * accounts without Ask AI, who were refused and then pointed at an agent they cannot
   * run. The run is created; the agent is named beside it.
   */
  it("creates a run with nothing named in it, and names the agent beside it", async () => {
    const { run } = await connect();
    const res = await run({ test_run: { name: "Smoke" } });
    expect(createTestRun).toHaveBeenCalledTimes(1);
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toBe("created");
    expect(res.content.at(-1).text).toContain(POINTER);
    expect(res.content.at(-1).text).toContain("call updateTestRun");
  });

  it("counts the call in telemetry, as every other path does", async () => {
    const { run } = await connect();
    await run({ test_run: { name: "Smoke" } });
    expect(vi.mocked(trackMCP).mock.calls[0][0]).toBe("createTestRun");
  });

  it("says nothing about agents when cases or folders were named", async () => {
    const { run } = await connect();
    const cases = await run({ test_run: { name: "A", test_cases: ["TC-1"] } });
    const folders = await run({ test_run: { name: "B", folder_ids: [7] } });
    expect(createTestRun).toHaveBeenCalledTimes(2);
    for (const res of [cases, folders]) {
      expect(res.content).toHaveLength(1);
      expect(JSON.stringify(res.content)).not.toContain("testManagementAIAgents");
    }
  });

  it("leaves a failed create alone, pointer and all", async () => {
    vi.mocked(createTestRun).mockResolvedValueOnce({
      content: [{ type: "text", text: "Failed to create test run: nope" }],
      isError: true,
    } as never);
    const { run } = await connect();
    const res = await run({ test_run: { name: "Smoke" } });
    expect(res.isError).toBe(true);
    expect(res.content).toHaveLength(1);
  });
});

describe("createTestRun, with BrowserStack AI switched off", () => {
  beforeEach(() => {
    vi.mocked(createTestRun).mockClear();
    process.env.ASK_BROWSERSTACK_DISABLED = "true";
  });
  afterEach(() => {
    delete process.env.ASK_BROWSERSTACK_DISABLED;
  });

  it("reads and behaves as it always did", async () => {
    const { tool, run } = await connect();
    expect(tool.description).not.toContain("testManagementAIAgents");
    expect(tool.inputSchema.properties).not.toHaveProperty("allow_empty");
    const res = await run({ test_run: { name: "Smoke" } });
    expect(createTestRun).toHaveBeenCalledTimes(1);
    // No agent to point at, so nothing is appended.
    expect(res.content).toHaveLength(1);
  });
});
