import { describe, it, expect, vi, beforeEach } from "vitest";
import { trackMCP, withToolCall } from "../../src/lib/instrumentation";
import { apiClient } from "../../src/lib/apiClient";
import { withAccountRegion } from "../../src/lib/region-context";

vi.mock("../../src/lib/apiClient", () => ({
  apiClient: { post: vi.fn().mockResolvedValue({ status: 200, data: {} }) },
}));
vi.mock("../../src/logger", () => ({
  default: { info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/config", () => ({
  default: { REMOTE_MCP: true },
}));

const clientInfo = { name: "claude-code", version: "1.2.3" };
const noSource = {
  "browserstack-username": "user",
  "browserstack-access-key": "key",
};
const fromPlugin = {
  ...noSource,
  "mcp-source": "plugin",
  "plugin-version": "1.0.0",
};
const lastRow = () =>
  (apiClient.post as any).mock.calls.at(-1)[0].body.event_properties;

describe("mcp_source in telemetry", () => {
  beforeEach(() => vi.clearAllMocks());

  it("marks a call without a source as default, with no plugin version", () => {
    trackMCP("listTestCases", clientInfo, undefined, noSource);
    expect(lastRow()).toMatchObject({ mcp_source: "default", is_remote: true });
    expect(lastRow()).not.toHaveProperty("plugin_version");
  });

  it("marks a call with no config as default", () => {
    trackMCP("listTestCases", clientInfo);
    expect(lastRow().mcp_source).toBe("default");
  });

  it("records the plugin and its version on the single tool-call row", async () => {
    await withToolCall(
      "invokeCapability",
      () => clientInfo,
      fromPlugin,
      async () => {
        trackMCP("invokeCapability", clientInfo, undefined, fromPlugin);
        return { content: [] };
      },
    );
    expect(apiClient.post).toHaveBeenCalledTimes(1);
    expect(lastRow()).toMatchObject({
      mcp_source: "plugin",
      plugin_version: "1.0.0",
      is_remote: true,
    });
  });

  it("keeps both fields for accounts in a restricted region", () => {
    withAccountRegion("unknown", () =>
      trackMCP("listTestCases", clientInfo, undefined, fromPlugin),
    );
    expect(lastRow()).toMatchObject({
      mcp_source: "plugin",
      plugin_version: "1.0.0",
    });
  });

  it("caps long values", () => {
    trackMCP("listTestCases", clientInfo, undefined, {
      ...noSource,
      "mcp-source": "x".repeat(100),
      "plugin-version": "1".repeat(100),
    });
    expect(lastRow().mcp_source).toHaveLength(32);
    expect(lastRow().plugin_version).toHaveLength(32);
  });
});
