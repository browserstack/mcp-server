/**
 * Tests for the shared x-agents resolver (scripts/lib/x-agents.ts).
 *
 * Ported from the reference resolver's Python test suite. The fixture spec is a compact
 * stand-in for a product's bundled OpenAPI spec: one root `x-agents` block and a handful of
 * operations that exercise enablement, name override, description resolution, the rate-limit
 * tables and host resolution. The guide's worked example (`close_test_run`) is reproduced so
 * the resolved numbers can be asserted against the documented answer.
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as xa from "../../scripts/lib/x-agents.js";

const SPEC_PATH = fileURLToPath(
  new URL("../fixtures/x-agents/synth-spec.yaml", import.meta.url),
);

function loadSpec(): unknown {
  return xa.loadSpecFile(SPEC_PATH);
}

function opsById(spec: unknown): Record<string, xa.OperationTuple> {
  const out: Record<string, xa.OperationTuple> = {};
  for (const t of xa.iterOperations(spec)) {
    const id = t.op["operationId"];
    if (typeof id === "string") out[id] = t;
  }
  return out;
}

describe("x-agents shared resolver", () => {
  it("rejects a duplicate key", () => {
    expect(() => xa.loadSpecText("a: 1\na: 2\n")).toThrow();
  });

  it("snake_cases operationIds the way the guide documents", () => {
    expect(xa.toCapabilityName("closeTestRun")).toBe("close_test_run");
    expect(xa.toCapabilityName("closeTestRunV2")).toBe("close_test_run_v2");
    expect(xa.toCapabilityName("importDatasetCsv")).toBe("import_dataset_csv");
    expect(xa.toCapabilityName("getSharedStepsById")).toBe("get_shared_steps_by_id");
    expect(xa.toCapabilityName("getSharedStepsByID")).toBe("get_shared_steps_by_i_d");
  });

  it("prefers an explicit capability name, else derives one", () => {
    const ops = opsById(loadSpec());
    const list = ops["getTestRunsV2"];
    expect(xa.capabilityName(xa.operationXagents(list.op), list.op)).toBe("list_test_runs");
    const search = ops["searchTestCases"]; // no explicit name -> derived
    expect(xa.capabilityName(xa.operationXagents(search.op), search.op)).toBe("search_test_cases");
  });

  it("filters enabled-for to known agents", () => {
    const ops = opsById(loadSpec());
    expect(xa.enabledFor(xa.operationXagents(ops["getTestRunsV2"].op))).toEqual(["mcp", "atlas"]);
    expect(xa.enabledFor(xa.operationXagents(ops["searchTestCases"].op))).toEqual(["mcp"]);
    expect(xa.enabledFor(xa.operationXagents(ops["internalPing"].op))).toEqual([]);
  });

  it("resolves descriptions in the documented order", () => {
    const ops = opsById(loadSpec());
    const close = ops["closeTestRunV2"].op;
    const xaClose = xa.operationXagents(close);
    expect(xa.descriptionFor(xaClose, close, "mcp")).toMatch(/^Close a test run\. Send no body/);
    expect(xa.descriptionFor(xaClose, close, "atlas")).toMatch(/^Close a test run after the user confirms/);
    const create = ops["createTestRunV2"].op;
    expect(xa.descriptionFor(xa.operationXagents(create), create, "mcp")).toMatch(
      /^Create a test run from test case IDs/,
    );
    const search = ops["searchTestCases"].op;
    expect(xa.descriptionFor(xa.operationXagents(search), search, "mcp")).toBe(
      "Search test cases across projects.",
    );
  });

  it("resolves the MCP rate-limit tables (guide worked example)", () => {
    const spec = loadSpec();
    const root = xa.rootBlock(spec);
    const ops = opsById(spec);
    const rl = xa.resolveRateLimit(xa.operationXagents(ops["closeTestRunV2"].op), root, "mcp");
    expect(rl.endpoint).toEqual({ per_user: 5, per_group: 100 });
    expect(rl.product).toEqual({ per_user: 60, per_group: 300 });
    expect(rl.global).toBe(1000);
  });

  it("resolves the Atlas rate-limit tables (guide worked example)", () => {
    const spec = loadSpec();
    const root = xa.rootBlock(spec);
    const ops = opsById(spec);
    const rl = xa.resolveRateLimit(xa.operationXagents(ops["closeTestRunV2"].op), root, "atlas");
    expect(rl.endpoint).toEqual({ per_user: 10, per_group: 100 });
    expect(rl.product).toEqual({ per_user: 120, per_group: 300 });
    expect(rl.global).toBe(1000);
  });

  it("falls back to the per-endpoint cap when an operation sets no own limit", () => {
    const spec = loadSpec();
    const root = xa.rootBlock(spec);
    const ops = opsById(spec);
    const create = xa.operationXagents(ops["createTestRunV2"].op);
    expect(xa.resolveRateLimit(create, root, "mcp").endpoint).toEqual({ per_endpoint: 30 });
    expect(xa.resolveRateLimit(create, root, "atlas").endpoint).toEqual({ per_endpoint: 40 });
  });

  it("resolves the host (default vs named)", () => {
    const spec = loadSpec();
    const root = xa.rootBlock(spec);
    const ops = opsById(spec);
    const [closeName, closeRegions] = xa.resolveHost(
      xa.operationXagents(ops["closeTestRunV2"].op),
      root,
    );
    expect(closeName).toBe("default");
    expect(String(closeRegions?.["us"])).toMatch(/browserstack\.com$/);
    const [apiName, apiRegions] = xa.resolveHost(
      xa.operationXagents(ops["searchTestCases"].op),
      root,
    );
    expect(apiName).toBe("api");
    expect(String(apiRegions?.["us"])).toMatch(/^https:\/\/api-/);
  });

  it("resolves only the operations an agent is enabled for", () => {
    const spec = loadSpec();
    const mcp = xa.resolvedOperations(spec, "mcp");
    expect(mcp.map((r) => r.capabilityName).sort(xa.byCodePoint)).toEqual([
      "close_test_run",
      "create_test_run",
      "list_test_runs",
      "search_test_cases",
    ]);
    const atlas = xa.resolvedOperations(spec, "atlas");
    expect(atlas.map((r) => r.operationId).sort(xa.byCodePoint)).toEqual([
      "closeTestRunV2",
      "getTestRunsV2",
      "uploadAttachments",
    ]);
  });
});
