import { describe, it, expect, vi, beforeEach } from "vitest";
import { trackMCP, withToolCall } from "../../src/lib/instrumentation";
import { apiClient } from "../../src/lib/apiClient";

vi.mock("../../src/lib/apiClient", () => ({
  apiClient: { post: vi.fn().mockResolvedValue({ status: 200, data: {} }) },
}));
vi.mock("../../src/logger", () => ({
  default: { info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/config", () => ({
  default: { REMOTE_MCP: false, DEV_MODE: true },
}));

const clientInfo = { name: "claude-code", version: "1.2.3" };
const config = {
  "browserstack-username": "user",
  "browserstack-access-key": "key",
};

describe("telemetry in a development build", () => {
  beforeEach(() => vi.clearAllMocks());

  it("records nothing for a tool call, whether it succeeds or fails", async () => {
    await withToolCall(
      "listTestCases",
      () => clientInfo,
      config,
      async () => {
        trackMCP("listTestCases", clientInfo, undefined, config);
        return { content: [] };
      },
    );
    await withToolCall(
      "fetchRCA",
      () => clientInfo,
      config,
      async () => {
        trackMCP("fetchRCA", clientInfo, new Error("boom"), config);
        return { content: [], isError: true };
      },
    );

    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it("records nothing outside a tool call either", () => {
    trackMCP("started", clientInfo, undefined, config);

    expect(apiClient.post).not.toHaveBeenCalled();
  });
});
