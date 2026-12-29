import { describe, it, expect, vi, beforeEach } from "vitest";
import { withToolCall } from "../../src/lib/instrumentation";
import { apiClient } from "../../src/lib/apiClient";
import { recordOnCall } from "../../src/lib/call-context";
import {
  agentResultNote,
  withAgentFallback,
} from "../../src/tools/ask-browserstack/agent-tools";
import { limitToUsAccounts } from "../../src/lib/tool-latency";
import { withAccountRegion } from "../../src/lib/region-context";

vi.mock("../../src/lib/apiClient", () => ({
  apiClient: { post: vi.fn().mockResolvedValue({ status: 200, data: {} }) },
}));
vi.mock("../../src/logger", () => ({
  default: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const clientInfo = { name: "claude-code", version: "1.2.3" };
const config = {
  "browserstack-username": "user",
  "browserstack-access-key": "key",
};
const rows = () =>
  (apiClient.post as any).mock.calls.map(
    (c: any) => c[0].body.event_properties,
  );
const call = (tool: string, fn: () => unknown) =>
  withToolCall(
    tool,
    () => clientInfo,
    config,
    async () => fn(),
  );

describe("agent telemetry flags", () => {
  beforeEach(() => vi.clearAllMocks());

  it("marks a legacy tool's row when its result carries the agent note", async () => {
    await call("getFailureLogs", () => {
      agentResultNote("tra", {
        question: "why this session failed",
        agent: "tfa-debug-session",
        adds: "explains it",
      });
      return { content: [] };
    });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({
      tool_name: "getFailureLogs",
      agent_note: true,
    });
  });

  it("marks the agent tool's row when the fallback line is added", async () => {
    await call("testFailureAnalysisAIAgent", () =>
      withAgentFallback("tra", {
        content: [{ type: "text", text: JSON.stringify({ status: "error" }) }],
        isError: true,
      }),
    );
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ agent_fallback: true });
  });

  it("marks the row when an account outside the US is refused with the fallback", async () => {
    const tools: any = { t: { handler: () => ({ content: [] }) } };
    limitToUsAccounts(tools, "BrowserStack AI", () => "\nuse the other tools");
    await withAccountRegion("eu", () =>
      call("testFailureAnalysisAIAgent", () => tools.t.handler()),
    );
    expect(rows()[0]).toMatchObject({ agent_fallback: true });
  });

  it("leaves a row without either when nothing was added", async () => {
    await call("getFailureLogs", () => ({ content: [] }));
    expect(rows()[0]).not.toHaveProperty("agent_note");
    expect(rows()[0]).not.toHaveProperty("agent_fallback");
  });

  it("does nothing outside a tool call", () => {
    recordOnCall({ agent_note: true });
    expect(apiClient.post).not.toHaveBeenCalled();
  });
});
