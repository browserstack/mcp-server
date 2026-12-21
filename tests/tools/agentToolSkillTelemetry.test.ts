import { describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const track = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/instrumentation.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  trackMCP: track,
}));
vi.mock("../../src/index.js", () => ({ trackMCP: track }));
vi.mock("../../src/logger.js", () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import { addAskBrowserStackAITool } from "../../src/tools/ask-browserstack/register.js";
import { RUN_QUESTION_PREFIX } from "../../src/tools/ask-browserstack/workflows.js";

const agentTools = () =>
  addAskBrowserStackAITool(new McpServer({ name: "t", version: "0" }), {
    agentUrl: () => "https://atlas.example/agent",
    mintToken: async () => "minted",
    credentialsFor: () => ({ username: "", accessKey: "" }),
    agentsFor: (product) =>
      product === "tm"
        ? [
            {
              name: "tm-dedupe",
              handle: "find_duplicate_test_cases",
              description: "Finds duplicate test cases.",
              signals: ["duplicate"],
              intents: ["find duplicate test cases"],
            },
          ]
        : [],
  });

// Refused before anything is sent: a question round with no answers.
const refusedCall = {
  agent: "find_duplicate_test_cases",
  query: "q",
  run_id: "run-1",
  perm_id: `${RUN_QUESTION_PREFIX}1`,
};

describe("agent tool skill telemetry", () => {
  it("records the skill that made the call", async () => {
    track.mockClear();
    await (agentTools().testManagementAIAgents as any).handler(
      { ...refusedCall, skill: "clean-up-test-repository" },
      {},
    );
    const extras = track.mock.calls
      .filter((c) => c[0] === "testManagementAIAgents")
      .map((c) => c[4]);
    expect(extras).toContainEqual({ skill: "clean-up-test-repository" });
  });

  it("records the skill run id, separate from the agent's own run_id", async () => {
    track.mockClear();
    await (agentTools().testManagementAIAgents as any).handler(
      {
        ...refusedCall,
        skill: "clean-up-test-repository",
        skill_run_id: "k3x9q2m7",
      },
      {},
    );
    const extras = track.mock.calls
      .filter((c) => c[0] === "testManagementAIAgents")
      .map((c) => c[4]);
    expect(extras).toContainEqual({
      skill: "clean-up-test-repository",
      skill_run_id: "k3x9q2m7",
    });
  });

  it("records no skill when the call names none", async () => {
    track.mockClear();
    await (agentTools().testManagementAIAgents as any).handler(refusedCall, {});
    const extras = track.mock.calls.map((c) => c[4] ?? {});
    expect(extras.some((e) => "skill" in e)).toBe(false);
  });
});
