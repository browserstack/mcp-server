/**
 * Tests for the build-time MCP transformer (scripts/lib/mcp-transform.ts).
 *
 * Ported from the reference transformer's Python test suite, plus:
 *  - a byte-for-byte check against the committed golden file (`synth-index.expected.json`). It
 *    began as the reference Python transformer's output on the same fixture spec; the one
 *    addition since is the per-entity `capabilities` list, which this transformer derives and
 *    the reference does not emit; and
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

/** Operations that author `intent` and `guidance` in each accepted form. */
const GUIDED_SPEC = `
openapi: 3.0.1
info: {title: t, version: '1', description: a guided spec}
x-agents:
  product: p
  entities:
    widget: {description: A widget.}
paths:
  /widgets:
    get:
      operationId: listWidgets
      description: The operation's own description.
      x-agents:
        enabled-for: [mcp]
        entity: widget
        mode: read
        intent: List the widgets of a project.
        guidance:
          - Page with limit and cursor.
          - An empty list means the project has no widgets.
      responses: {'200': {description: ok}}
    post:
      operationId: createWidget
      x-agents:
        enabled-for: [mcp]
        entity: widget
        mode: write
        description: Create a widget.
        intent: Create one widget in a project.
        guidance: Send a fresh idempotency key.
      responses: {'201': {description: created}}
  /widgets/{id}:
    get:
      operationId: getWidget
      x-agents:
        enabled-for: [mcp]
        entity: widget
        mode: read
        description: Read one widget.
      parameters:
        - {name: id, in: path, required: true, schema: {type: string}}
      responses: {'200': {description: ok}}
  /widgets/{id}/file:
    post:
      operationId: uploadWidgetFile
      x-agents:
        enabled-for: [mcp]
        entity: widget
        mode: write
        intent: Attach a file to a widget.
        guidance:
          shared: [Only .png and .jpg are accepted.]
          local: [The file must sit inside the upload directory.]
          remote: [Ask the user for a public link instead.]
      parameters:
        - {name: id, in: path, required: true, schema: {type: string}}
      responses: {'200': {description: ok}}
`;

/** A root block that authors the product-level fields and the entity enrichment. */
const ROOT_SPEC = `
openapi: 3.0.1
info: {title: t, version: '1', description: The generic API description.}
x-agents:
  product: p
  title: Widgets
  summary: "  Widgets is where a team keeps its widgets. Here you can list and create them.  "
  routing-terms: [widgets, " gadget shelf ", ""]
  auth: {type: oauth2, scopes: [widgets.read], bogus: dropped}
  hosts: {default: {us: 'https://widgets.example'}}
  entities:
    widget:
      title: Widget
      description: One widget of a project.
      aliases: [gadget]
      id-convention: UUID; take it from a list call.
      parents: [project]
      relations:
        - {entity: project, via: projectId}
        - {via: ownerId}
        - not-a-map
      key-facts:
        - A widget keeps no history.
        - ""
    project: {description: A container of widgets.}
paths:
  /widgets:
    get:
      operationId: listWidgets
      x-agents: {enabled-for: [mcp], entity: widget, mode: read, description: List widgets.}
      responses: {'200': {description: ok}}
`;

/** Nested body fields, nullable types and the `accepts-null` opt-in. */
const NESTED_SPEC = `
openapi: 3.1.0
info: {title: t, version: '1', description: a nested spec}
x-agents:
  product: p
  entities: {widget: {description: A widget.}}
paths:
  /widgets/move:
    post:
      operationId: moveWidgets
      x-agents:
        enabled-for: [mcp]
        entity: widget
        mode: write
        description: Move widgets.
        accepts-null: [targetId, settings.owner, after]
      parameters:
        - {name: after, in: query, schema: {type: [string, 'null']}}
      requestBody:
        content:
          application/json:
            schema:
              type: object
              required: [items, targetId]
              properties:
                targetId:
                  type: [string, 'null']
                  description: Where to move them; null for the top level.
                parentId:
                  type: [string, 'null']
                  description: Nullable in the schema, but not opted in.
                items:
                  type: array
                  items:
                    type: object
                    required: [id]
                    properties:
                      id: {type: string, description: " Widget id. ", example: w-1}
                      kind: {type: string, enum: [a, b]}
                      label: {type: string, minLength: 1, maxLength: 40, pattern: '^[a-z]+$', format: slug}
                      count: {type: integer, minimum: 1, maximum: 9, multipleOf: 1, default: 1}
                      tags: {type: array, minItems: 1, maxItems: 5, uniqueItems: true, items: {type: string}}
                settings:
                  type: [object, 'null']
                  properties:
                    owner: {type: [string, 'null'], description: Who owns it; null for nobody.}
                    note: {type: [string, 'null']}
      responses: {'200': {description: ok}}
`;

/** A product that states its paging convention once, at the root. */
const PAGED_SPEC = `
openapi: 3.0.1
info: {title: t, version: '1', description: a paged spec}
x-agents:
  product: p
  paging:
    size: limit
    cursor: /info/next
  entities: {widget: {description: A widget.}}
components:
  schemas:
    Page:
      allOf:
        - type: object
          properties:
            items: {type: array, items: {type: object, properties: {id: {type: string}}}}
        - $ref: '#/components/schemas/PageInfo'
    PageInfo:
      type: object
      properties:
        info: {type: object, properties: {next: {type: string, nullable: true}}}
paths:
  /widgets:
    get:
      operationId: listWidgets
      x-agents: {enabled-for: [mcp], entity: widget, mode: read, description: List widgets.}
      parameters:
        - {name: limit, in: query, schema: {type: integer, minimum: 1, maximum: 100}}
        - {name: cursor, in: query, schema: {type: string}}
      responses:
        '200': {description: ok, content: {application/json: {schema: {$ref: '#/components/schemas/Page'}}}}
  /widgets/recent:
    get:
      operationId: listRecentWidgets
      x-agents: {enabled-for: [mcp], entity: widget, mode: read, description: List recent widgets.}
      parameters:
        - {name: limit, in: query, schema: {type: integer}}
      responses:
        '200': {description: ok, content: {application/json: {schema: {$ref: '#/components/schemas/Page'}}}}
  /widgets/top:
    get:
      operationId: listTopWidgets
      x-agents: {enabled-for: [mcp], entity: widget, mode: read, description: The top widgets, unpaged.}
      parameters:
        - {name: limit, in: query, schema: {type: integer, maximum: 10}}
      responses:
        '200': {description: ok, content: {application/json: {schema: {type: object, properties: {items: {type: array, items: {type: string}}}}}}}
  /widgets/{id}:
    get:
      operationId: getWidget
      x-agents: {enabled-for: [mcp], entity: widget, mode: read, description: Read one widget.}
      parameters:
        - {name: id, in: path, required: true, schema: {type: string}}
      responses:
        '200': {description: ok, content: {application/json: {schema: {$ref: '#/components/schemas/Page'}}}}
`;

describe("mcp-transform build", () => {
  it("reproduces the committed golden output byte-for-byte", () => {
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

  describe("authored intent and guidance", () => {
    const caps = () => {
      const product = buildIndex(loadSpecText(GUIDED_SPEC), { buildId: "b", version: "v" })["p"] as {
        capabilities: Array<Record<string, unknown>>;
      };
      return Object.fromEntries(product.capabilities.map((c) => [c["name"] as string, c]));
    };

    it("emits intent and a guidance list as authored", () => {
      const list = caps()["list_widgets"];
      expect(list["intent"]).toBe("List the widgets of a project.");
      expect(list["guidance"]).toEqual([
        "Page with limit and cursor.",
        "An empty list means the project has no widgets.",
      ]);
    });

    it("turns one guidance string into one line, in place of the description", () => {
      const create = caps()["create_widget"];
      expect(create["intent"]).toBe("Create one widget in a project.");
      // Authored guidance replaces the description fallback; it is not added to it.
      expect(create["guidance"]).toEqual(["Send a fresh idempotency key."]);
    });

    it("falls back to the description when no guidance is authored, and emits no intent", () => {
      const get = caps()["get_widget"];
      expect(get["guidance"]).toEqual(["Read one widget."]);
      expect("intent" in get).toBe(false);
    });

    it("keeps guidance split by surface, and the registry folds it for the surface it serves", () => {
      const upload = caps()["upload_widget_file"];
      expect(upload["guidance"]).toEqual({
        shared: ["Only .png and .jpg are accepted."],
        local: ["The file must sit inside the upload directory."],
        remote: ["Ask the user for a public link instead."],
      });
      const dir = mkdtempSync(join(tmpdir(), "capgen-guided-"));
      try {
        const file = join(dir, "p.capability-index.json");
        writeFileSync(file, JSON.stringify(buildIndex(loadSpecText(GUIDED_SPEC), {}), null, 2));
        const registry = CapabilityRegistry.fromFile(file);
        const loaded = registry.index.products.p.capabilities.find((c) => c.name === "upload_widget_file")!;
        // Loaded guidance is always a plain list holding the shared lines plus one surface's.
        expect(Array.isArray(loaded.guidance)).toBe(true);
        expect(loaded.guidance).toContain("Only .png and .jpg are accepted.");
        expect((loaded.guidance as string[]).length).toBe(2);
        expect(registry.index.products.p.capabilities.find((c) => c.name === "list_widgets")!.intent).toBe(
          "List the widgets of a project.",
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("authored product-level fields and entity enrichment", () => {
    const product = () =>
      buildIndex(loadSpecText(ROOT_SPEC), { buildId: "b", version: "v" })["p"] as Record<string, unknown>;

    it("takes summary, routing terms and auth from the root block", () => {
      const p = product();
      // The root summary wins over info.description, and is trimmed.
      expect(p["summary"]).toBe("Widgets is where a team keeps its widgets. Here you can list and create them.");
      expect(p["routing_terms"]).toEqual(["widgets", "gadget shelf"]);
      // Known AuthScheme keys only.
      expect(p["auth"]).toEqual({ type: "oauth2", scopes: ["widgets.read"] });
      expect(p["base_url"]).toBe("https://widgets.example");
    });

    it("carries the entity enrichment under the index's own field names", () => {
      const entities = product()["entities"] as Record<string, Record<string, unknown>>;
      // Only entities a capability uses are emitted: `project` is not.
      expect(Object.keys(entities)).toEqual(["widget"]);
      expect(entities["widget"]).toEqual({
        entity: "widget",
        title: "Widget",
        description: "One widget of a project.",
        aliases: ["gadget"],
        id_convention: "UUID; take it from a list call.",
        parents: ["project"],
        relations: [{ entity: "project", via: "projectId" }, { via: "ownerId" }],
        key_facts: ["A widget keeps no history."],
        capabilities: ["list_widgets"],
      });
    });

    it("falls back to info.description, and emits no routing terms or auth, when the root has none", () => {
      const p = buildIndex(loadSpecText(GUIDED_SPEC), { buildId: "b", version: "v" })["p"] as Record<string, unknown>;
      expect(p["summary"]).toBe("a guided spec");
      expect("routing_terms" in p).toBe(false);
      expect("auth" in p).toBe(false);
      expect((p["entities"] as Record<string, unknown>)["widget"]).toEqual({
        entity: "widget",
        description: "A widget.",
        capabilities: ["create_widget", "get_widget", "list_widgets", "upload_widget_file"],
      });
    });

    it("loads through the registry with the product auth and routing terms in place", () => {
      const dir = mkdtempSync(join(tmpdir(), "capgen-root-"));
      try {
        const file = join(dir, "p.capability-index.json");
        writeFileSync(file, JSON.stringify(buildIndex(loadSpecText(ROOT_SPEC), {}), null, 2));
        const loaded = CapabilityRegistry.fromFile(file).index.products.p;
        expect(loaded.auth).toEqual({ type: "oauth2", scopes: ["widgets.read"] });
        expect(loaded.routing_terms).toEqual(["widgets", "gadget shelf"]);
        expect(loaded.entities.widget.key_facts).toEqual(["A widget keeps no history."]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("nested body fields and accepts-null", () => {
    const move = (text = NESTED_SPEC) => {
      const product = buildIndex(loadSpecText(text), { buildId: "b", version: "v" })["p"] as {
        capabilities: Array<Record<string, unknown>>;
      };
      return product.capabilities[0];
    };
    const body = () => Object.fromEntries((move()["body"] as Array<Record<string, unknown>>).map((p) => [p["name"] as string, p]));

    it("keeps example and description on a field one level inside a body field", () => {
      expect(body()["items"]["fields"]).toEqual([
        { name: "id", type: "string", required: true, example: "w-1", description: "Widget id." },
        { name: "kind", type: "string", values: ["a", "b"] },
        { name: "label", type: "string", minLength: 1, maxLength: 40, pattern: "^[a-z]+$", format: "slug" },
        { name: "count", type: "integer", minimum: 1, maximum: 9, multipleOf: 1, default: 1 },
        { name: "tags", type: "array", minItems: 1, maxItems: 5, uniqueItems: true },
      ]);
    });

    it("keeps every constraint on a nested field, so the server can check it before the call", () => {
      const fields = body()["items"]["fields"] as Array<Record<string, unknown>>;
      const label = fields.find((f) => f["name"] === "label")!;
      expect(label).toMatchObject({ minLength: 1, maxLength: 40, pattern: "^[a-z]+$", format: "slug" });
      // Nothing is invented: a field that declares no constraint gets none.
      expect(Object.keys(fields.find((f) => f["name"] === "kind")!).sort()).toEqual(["name", "type", "values"]);
    });

    it("keeps the fields of an object whose type is nullable", () => {
      const fields = body()["settings"]["fields"] as Array<Record<string, unknown>>;
      expect(fields.map((f) => f["name"])).toEqual(["owner", "note"]);
      expect(body()["settings"]["type"]).toBe("object");
    });

    it("sets accepts_null only on the names the operation lists", () => {
      const b = body();
      expect(b["targetId"]["accepts_null"]).toBe(true);
      // Nullable in the schema, not listed: no flag. Nullability alone never opts a field in.
      expect("accepts_null" in b["parentId"]).toBe(false);
      expect("accepts_null" in b["settings"]).toBe(false);
      const fields = Object.fromEntries(
        (b["settings"]["fields"] as Array<Record<string, unknown>>).map((f) => [f["name"] as string, f]),
      );
      expect(fields["owner"]["accepts_null"]).toBe(true);
      expect("accepts_null" in fields["note"]).toBe(false);
      // A query parameter can be listed too.
      expect((move()["query"] as Array<Record<string, unknown>>)[0]).toMatchObject({ name: "after", accepts_null: true });
    });

    it("fails the build when accepts-null names something the operation does not have", () => {
      const withList = (list: string) => NESTED_SPEC.replace("[targetId, settings.owner, after]", list);
      expect(() => move(withList("[targetid]"))).toThrow(/accepts-null names "targetid", which is not a body field or query parameter/);
      expect(() => move(withList("[settings.nobody]"))).toThrow(/"settings" has no field "nobody"/);
      expect(() => move(withList("[nothing.owner]"))).toThrow(/whose first part is not a body field/);
      expect(() => move(withList("[settings.owner.deep]"))).toThrow(/one level/);
    });
  });

  describe("paging declared once at the root", () => {
    const caps = (text = PAGED_SPEC) => {
      const product = buildIndex(loadSpecText(text), { buildId: "b", version: "v" })["p"] as {
        capabilities: Array<Record<string, unknown>>;
      };
      return Object.fromEntries(product.capabilities.map((c) => [c["name"] as string, c]));
    };

    it("marks an operation that takes the size parameter and returns the cursor", () => {
      const list = caps()["list_widgets"];
      expect(list["paginated"]).toBe(true);
      // The largest page is the size parameter's own maximum.
      expect(list["max_page_size"]).toBe(100);
    });

    it("states no largest page when the size parameter declares none", () => {
      const recent = caps()["list_recent_widgets"];
      expect(recent["paginated"]).toBe(true);
      expect("max_page_size" in recent).toBe(false);
    });

    it("needs both halves: the size parameter alone, or the cursor alone, is not paging", () => {
      const all = caps();
      // Takes `limit`, but its response has no cursor: a capped list, not a paged one.
      expect("paginated" in all["list_top_widgets"]).toBe(false);
      // Returns the cursor shape, but takes no size parameter.
      expect("paginated" in all["get_widget"]).toBe(false);
    });

    it("marks nothing when the product declares no paging", () => {
      const all = caps(PAGED_SPEC.replace("  paging:\n    size: limit\n    cursor: /info/next\n", ""));
      for (const cap of Object.values(all)) expect("paginated" in cap).toBe(false);
    });

    it("fails the build on a paging block it cannot use", () => {
      expect(() => caps(PAGED_SPEC.replace("cursor: /info/next", "cursor: info.next"))).toThrow(TransformError);
      expect(() => caps(PAGED_SPEC.replace("    size: limit\n", ""))).toThrow(/x-agents.paging is malformed/);
    });
  });

  describe("the capabilities list of an entity", () => {
    it("is derived: every capability that names the entity, in the order they are emitted", () => {
      const tm = build(loadSpecFile(SPEC_PATH))["tm"] as {
        capabilities: Array<{ name: string; entity: string }>;
        entities: Record<string, { capabilities?: string[] }>;
      };
      expect(tm.entities["test_run"].capabilities).toEqual(["close_test_run", "create_test_run", "list_test_runs"]);
      expect(tm.entities["test_case"].capabilities).toEqual(["search_test_cases"]);
      // Complete and exclusive: each capability is listed once, under its own entity.
      const listed = Object.entries(tm.entities).flatMap(([entity, doc]) =>
        (doc.capabilities ?? []).map((name) => `${entity}/${name}`),
      );
      expect(listed.sort()).toEqual(tm.capabilities.map((c) => `${c.entity}/${c.name}`).sort());
    });

    it("cannot be authored: a list written in the spec is not what is emitted", () => {
      const spec = GUIDED_SPEC.replace(
        "widget: {description: A widget.}",
        "widget: {description: A widget., capabilities: [made_up]}",
      );
      const widget = (buildIndex(loadSpecText(spec), { buildId: "b", version: "v" })["p"] as {
        entities: Record<string, { capabilities?: string[] }>;
      }).entities["widget"];
      expect(widget.capabilities).toEqual(["create_widget", "get_widget", "list_widgets", "upload_widget_file"]);
    });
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
