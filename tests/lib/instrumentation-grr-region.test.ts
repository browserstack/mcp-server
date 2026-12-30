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
  default: { REMOTE_MCP: false },
}));

const lookup = vi.hoisted(() => ({ value: undefined as any }));
vi.mock("../../src/lib/account-region", () => ({
  accountRegion: () => undefined,
  regionLookup: () => lookup.value,
}));

const clientInfo = { name: "claude-code", version: "1.2.3" };
const config = {
  "browserstack-username": "user",
  "browserstack-access-key": "key",
};
const lastRow = () =>
  (apiClient.post as any).mock.calls.at(-1)[0].body.event_properties;

describe("telemetry by the account's region", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lookup.value = undefined;
  });

  const okRow = async (region: any) => {
    await withAccountRegion(region, () =>
      withToolCall(
        "listTestCases",
        () => clientInfo,
        config,
        async () => ({ content: [] }),
      ),
    );
    return lastRow();
  };

  it.each(["us", "eu", "unknown"])(
    "says how a %s account's region was found and why auth gave no token",
    async (region) => {
      lookup.value = { source: "probe", authFailure: "server_error" };
      expect(await okRow(region)).toMatchObject({
        outcome: "ok",
        account_region: region,
        region_source: "probe",
        region_auth_failure: "server_error",
      });
    },
  );

  it("adds no auth failure when the token named the region", async () => {
    lookup.value = { source: "token" };
    const row = await okRow("us");
    expect(row.region_source).toBe("token");
    expect(row).not.toHaveProperty("region_auth_failure");
  });

  it("adds neither field when nothing was looked up", async () => {
    const row = await okRow("us");
    expect(row).not.toHaveProperty("region_source");
    expect(row).not.toHaveProperty("region_auth_failure");
  });

  it("keeps only usage fields and the error text when the region is unknown", () => {
    withAccountRegion("unknown", () =>
      trackMCP("invokeCapability", clientInfo, new Error("boom"), config, {
        capability: "listTestRuns",
        change_summary: "close the checkout regression run",
        search_query: "checkout runs",
        feedback_message: "it failed",
      }),
    );
    const row = lastRow();
    expect(row).toMatchObject({
      error_type: "Error",
      error_message: "boom",
      capability: "listTestRuns",
    });
    for (const field of ["change_summary", "search_query", "feedback_message"])
      expect(row).not.toHaveProperty(field);
  });

  it("keeps the error text of a returned failure when the region is unknown", async () => {
    await withAccountRegion("unknown", () =>
      withToolCall(
        "listTestCases",
        () => clientInfo,
        config,
        async () => ({
          content: [{ type: "text", text: "Project PR-1 not found" }],
          isError: true,
        }),
      ),
    );
    expect(lastRow()).toMatchObject({
      outcome: "error_result",
      error_message: "Project PR-1 not found",
    });
  });

  it.each(["eu", "uk", "in", "au"])(
    "drops free text but keeps usage fields for a %s account",
    (region) => {
      withAccountRegion(region as any, () =>
        trackMCP("invokeCapability", clientInfo, new Error("boom"), config, {
          capability: "listTestRuns",
          upstream_status: 200,
          change_summary: "close the checkout regression run",
          search_query: "checkout runs",
          feedback_message: "it failed",
          feedback_category: "tool_error",
        }),
      );
      const row = lastRow();
      expect(row).toMatchObject({
        tool_name: "invokeCapability",
        mcp_client: "claude-code",
        success: false,
        error_type: "Error",
        capability: "listTestRuns",
        upstream_status: 200,
      });
      for (const field of [
        "error_message",
        "change_summary",
        "search_query",
        "feedback_message",
        "feedback_category",
      ])
        expect(row).not.toHaveProperty(field);
    },
  );

  it.each(["eu", "uk", "in", "au"])(
    "drops the error text of a returned failure for a %s account",
    async (region) => {
      await withAccountRegion(region as any, () =>
        withToolCall(
          "listTestCases",
          () => clientInfo,
          config,
          async () => ({
            content: [{ type: "text", text: "Project PR-1 not found" }],
            isError: true,
          }),
        ),
      );
      const row = lastRow();
      expect(row).toMatchObject({ outcome: "error_result", success: true });
      expect(row).not.toHaveProperty("error_message");
    },
  );

  it.each(["eu", "in", "unknown"])(
    "keeps only a known product and no entity for a %s account",
    (region) => {
      withAccountRegion(region as any, () => {
        trackMCP("searchCapability", clientInfo, undefined, config, {
          product: "tm",
          entity: "Acme release 4.2",
        });
        trackMCP("searchCapability", clientInfo, undefined, config, {
          product: "Acme release 4.2",
        });
      });
      const calls = (apiClient.post as any).mock.calls;
      const [known, typed] = calls
        .slice(-2)
        .map((c: any) => c[0].body.event_properties);
      expect(known.product).toBe("tm");
      expect(known).not.toHaveProperty("entity");
      expect(typed).not.toHaveProperty("product");
    },
  );

  it.each(["eu", "in", "unknown"])(
    "keeps bug_capture as a known product for a %s account",
    (region) => {
      withAccountRegion(region as any, () =>
        trackMCP("searchCapability", clientInfo, undefined, config, {
          product: "bug_capture",
        }),
      );
      expect(lastRow().product).toBe("bug_capture");
    },
  );

  it.each([undefined, "us"])(
    "sends every field when the region is %s",
    (region) => {
      withAccountRegion(region as any, () =>
        trackMCP("searchCapability", clientInfo, new Error("boom"), config, {
          search_query: "checkout runs",
        }),
      );
      expect(lastRow()).toMatchObject({
        error_message: "boom",
        search_query: "checkout runs",
      });
    },
  );
});
