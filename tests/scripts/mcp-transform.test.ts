/**
 * Tests for the build-time MCP transformer (scripts/lib/mcp-transform.ts).
 *
 * Ported from the reference transformer's Python test suite, plus:
 *  - a byte-for-byte parity check against the committed oracle (`synth-index.expected.json`),
 *    which was produced by the reference Python transformer on the same fixture spec; and
 *  - a round-trip that loads the generated index through `CapabilityRegistry` and resolves its
 *    `$schema` references, so a dangling reference fails the test.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildIndex,
  regionalHostReport,
  TransformError,
} from "../../scripts/lib/mcp-transform.js";
import { loadSpecFile, loadSpecText } from "../../scripts/lib/x-agents.js";
import {
  CapabilityRegistry,
  resolveResponses,
} from "../../src/tools/capability-registry/index-loader.js";

const FIXTURE_DIR = fileURLToPath(new URL("../fixtures/x-agents/", import.meta.url));
const SPEC_PATH = join(FIXTURE_DIR, "synth-spec.yaml");
const EXPECTED_PATH = join(FIXTURE_DIR, "synth-index.expected.json");

function build(spec: unknown) {
  return buildIndex(spec, { product: "tm", buildId: "test", version: "t" });
}

/** A spec with a self-referential component schema, for the ref-rewrite + cycle-guard paths. */
const REF_SPEC = `
openapi: 3.0.1
info: {title: t, version: '1', description: a ref spec}
paths:
  /x:
    post:
      operationId: makeX
      description: d
      x-agents: {enabled-for: [mcp], entity: x, mode: write}
      requestBody:
        content:
          application/json:
            schema: {$ref: '#/components/schemas/Node'}
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema: {$ref: '#/components/schemas/Node'}
components:
  schemas:
    Node:
      type: object
      properties:
        id: {type: string}
        child: {$ref: '#/components/schemas/Node'}
x-agents:
  product: p
  title: P
  hosts: {default: {us: https://p.example.com}}
  entities: {x: {description: a node}}
  rate-limit: {per_user: 10}
`;

/** check-contract's resolver: every property name reachable from a node via `$schema` refs. */
function deepNames(
  schemas: Record<string, unknown>,
  node: unknown,
  seen: ReadonlySet<string> = new Set(),
): Set<string> {
  const out = new Set<string>();
  if (typeof node !== "object" || node === null) return out;
  const n = node as Record<string, unknown>;
  if ("$schema" in n) {
    const k = n["$schema"] as string;
    if (seen.has(k)) return out;
    return deepNames(schemas, schemas[k] ?? {}, new Set([...seen, k]));
  }
  const props = (n["properties"] as Record<string, unknown>) ?? {};
  for (const [name, sub] of Object.entries(props)) {
    out.add(name);
    for (const x of deepNames(schemas, sub, seen)) out.add(x);
  }
  for (const key of ["items", "schema"]) {
    if (key in n) for (const x of deepNames(schemas, n[key], seen)) out.add(x);
  }
  for (const m of (n["allOf"] as unknown[]) ?? []) {
    for (const x of deepNames(schemas, m, seen)) out.add(x);
  }
  return out;
}

describe("mcp-transform build", () => {
  it("reproduces the reference Python output byte-for-byte", () => {
    const got = JSON.stringify(build(loadSpecFile(SPEC_PATH)), null, 2);
    const expected = readFileSync(EXPECTED_PATH, "utf8").replace(/\n$/, "");
    expect(got).toBe(expected);
  });

  it("builds the expected envelope shape", () => {
    const index = build(loadSpecFile(SPEC_PATH));
    expect(index.schema_version).toBe(1);
    expect(index.build_id).toBe("test");
    expect(index.version).toBe("t");
    expect(Object.keys(index).filter((k) => !["schema_version", "version", "build_id"].includes(k))).toEqual([
      "tm",
    ]);
    const tm = index.tm as Record<string, unknown>;
    expect(tm.title).toBe("Test Management");
    expect(tm.base_url).toBe("https://test-management.browserstack.com");
    expect(tm.hosts).toEqual({ api: "https://api-test-management.browserstack.com" });
    expect(Object.keys(tm.entities as object).sort()).toEqual(["test_case", "test_run"]);
    expect((tm.capabilities as unknown[]).length).toBe(4);
  });

  it("projects capability fields", () => {
    const tm = build(loadSpecFile(SPEC_PATH)).tm as { capabilities: Record<string, unknown>[] };
    const caps = Object.fromEntries(tm.capabilities.map((c) => [c.name as string, c]));
    const close = caps["close_test_run"];
    expect(close.method).toBe("POST");
    expect(close.mode).toBe("destructive");
    expect(close.entity).toBe("test_run");
    expect((close.path_params as { name: string }[]).map((p) => p.name)).toEqual([
      "project_id",
      "test_run_id",
    ]);
    expect(close.guidance).toEqual(["Close a test run. Send no body; the run's results are frozen."]);
    expect((close.rate_limit as { endpoint: unknown }).endpoint).toEqual({
      per_user: 5,
      per_group: 100,
    });
    // a named-host capability records the host; the default-host one does not
    expect(caps["search_test_cases"].host).toBe("api");
    expect("host" in close).toBe(false);
    // body params come from the request body schema
    expect((caps["create_test_run"].body as { name: string }[]).map((b) => b.name)).toEqual([
      "name",
      "run_state",
    ]);
  });

  it("emits a `returns` list that agrees with the resolved 2xx schema at any depth", () => {
    const tm = build(loadSpecFile(SPEC_PATH)).tm as {
      capabilities: Record<string, unknown>[];
      schemas?: Record<string, unknown>;
    };
    const schemas = tm.schemas ?? {};
    for (const cap of tm.capabilities) {
      const ret = cap.returns as string[] | undefined;
      if (!ret) continue;
      const responses = cap.responses as Record<string, { schema: unknown }>;
      const firstStatus = Object.keys(responses)[0];
      const names = deepNames(schemas, responses[firstStatus].schema);
      for (const name of ret) expect(names.has(name)).toBe(true);
    }
  });

  it("emits no raw OpenAPI $ref (only $schema / $response resolve at runtime)", () => {
    const blob = JSON.stringify(build(loadSpecFile(SPEC_PATH)));
    expect(blob.includes('"$ref"')).toBe(false);
  });

  it("resolves internal refs with a cycle guard", () => {
    const index = buildIndex(loadSpecText(REF_SPEC), { product: "p" });
    const p = index.p as { capabilities: Record<string, unknown>[]; schemas: Record<string, unknown> };
    const cap = p.capabilities[0];
    expect(cap.name).toBe("make_x");
    expect(new Set(cap.returns as string[])).toEqual(new Set(["id", "child"]));
    expect("Node" in p.schemas).toBe(true);
    expect(JSON.stringify(index).includes('"$ref"')).toBe(false);
  });

  it("throws TransformError when no product key is available", () => {
    expect(() => buildIndex({ paths: {}, "x-agents": {} })).toThrow(TransformError);
  });

  it("throws TransformError when an mcp-enabled operation lacks a required contract field", () => {
    // mode/entity are required on Capability in types.ts; an mcp op missing one must fail loud.
    const noMode = `
openapi: 3.0.1
info: {title: t, version: '1', description: d}
paths:
  /x:
    get:
      operationId: getX
      description: d
      x-agents: {enabled-for: [mcp], entity: x}
      responses: {'200': {description: ok}}
x-agents:
  product: p
  entities: {x: {description: a thing}}
`;
    expect(() => buildIndex(loadSpecText(noMode))).toThrow(/x-agents\.mode/);

    // summary (spec info.description) is required on ProductIndex.
    const noSummary = `
openapi: 3.0.1
info: {title: t, version: '1'}
paths:
  /x:
    get:
      operationId: getX
      description: d
      x-agents: {enabled-for: [mcp], entity: x, mode: read}
      responses: {'200': {description: ok}}
x-agents:
  product: p
  entities: {x: {description: a thing}}
`;
    expect(() => buildIndex(loadSpecText(noSummary))).toThrow(/summary/);
  });

  it("reports host regions the index cannot carry", () => {
    const lines = regionalHostReport(loadSpecFile(SPEC_PATH));
    expect(lines.some((l) => l.includes("default") && l.includes("dropped regions eu, in"))).toBe(true);
    expect(lines.some((l) => l.includes('"api"') && l.includes("dropped regions eu"))).toBe(true);
  });

  describe("round-trip through CapabilityRegistry", () => {
    it("loads the generated TM index and exposes 4 capabilities / 2 entities", () => {
      const dir = mkdtempSync(join(tmpdir(), "capgen-tm-"));
      try {
        const file = join(dir, "tm.capability-index.json");
        writeFileSync(file, JSON.stringify(build(loadSpecFile(SPEC_PATH)), null, 2));
        const registry = CapabilityRegistry.fromFile(file);
        expect(registry.productNames()).toContain("tm");
        const tm = registry.index.products.tm;
        expect(tm.capabilities.length).toBe(4);
        expect(Object.keys(tm.entities).sort()).toEqual(["test_case", "test_run"]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("loads an index with $schema refs and resolves them with no dangling reference", () => {
      const dir = mkdtempSync(join(tmpdir(), "capgen-p-"));
      try {
        const file = join(dir, "p.capability-index.json");
        writeFileSync(file, JSON.stringify(buildIndex(loadSpecText(REF_SPEC), { product: "p" }), null, 2));
        const registry = CapabilityRegistry.fromFile(file);
        const product = registry.index.products.p;
        const cap = product.capabilities[0];
        const resolved = resolveResponses(product, cap, "success");
        expect(resolved).toBeDefined();
        const blob = JSON.stringify(resolved);
        // The top-level $schema must resolve inline (Node's `id` is now present) and no raw
        // OpenAPI $ref may survive.
        expect(blob.includes('"id"')).toBe(true);
        expect(blob.includes("$ref")).toBe(false);
        // Any $schema marker left (the Node.child self-reference breaks the cycle) must point
        // at a schema that exists in the product table — never a dangling reference.
        const residual = [...blob.matchAll(/"\$schema":"([^"]+)"/g)].map((m) => m[1]);
        for (const name of residual) expect(name in product.schemas!).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
