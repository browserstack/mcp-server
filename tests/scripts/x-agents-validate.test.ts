/**
 * Tests for the x-agents validator (scripts/lib/x-agents-validate.ts): one spec that passes,
 * then one minimally broken copy per check, each of which must raise exactly that check.
 *
 * The last block pins the promise the validator makes to the build: a spec it passes is a spec
 * the transformer builds a non-empty index from.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { buildIndex } from "../../scripts/lib/mcp-transform.js";
import {
  CHECKS,
  errorsOf,
  formatReport,
  runCli,
  validateSpec,
  type Finding,
} from "../../scripts/lib/x-agents-validate.js";
import { loadSpecFile, loadSpecText } from "../../scripts/lib/x-agents.js";

type Dict = Record<string, any>;

const PROJECT = "/projects/{project_id}";
const RUNS = "/projects/{project_id}/runs";
const CLOSE = "/runs/{run_id}/close";

/** A spec that passes: two mcp + atlas operations, one mcp-only, one atlas-only. */
function spec(): Dict {
  return {
    openapi: "3.0.3",
    info: { title: "Demo", version: "1.0", description: "Demo keeps a team's runs." },
    paths: {
      [PROJECT]: {
        get: {
          operationId: "getProject",
          description: "Get one project.",
          responses: { "200": { description: "OK" } },
          "x-agents": { "enabled-for": ["mcp", "atlas"], entity: "project", mode: "read" },
        },
      },
      [RUNS]: {
        get: {
          operationId: "listRuns",
          description: "List runs.",
          responses: { "200": { description: "OK" } },
          "x-agents": {
            "enabled-for": ["mcp"],
            entity: "run",
            mode: "read",
            "mcp-description": "List the runs in a project.",
            "rate-limit": { per_user: 10, per_group: 100 },
          },
        },
        post: {
          operationId: "createRun",
          description: "Create a run.",
          responses: { "201": { description: "Created" } },
          "x-agents": {
            "enabled-for": ["atlas"],
            permission: "ask-always",
            warning: "Creates a run.",
            host: "api",
          },
        },
      },
      [CLOSE]: {
        post: {
          operationId: "closeTestRunV2", // carries a version token on purpose...
          description: "Close a run.",
          responses: { "200": { description: "OK" } },
          "x-agents": {
            "enabled-for": ["mcp", "atlas"],
            entity: "run",
            mode: "destructive",
            name: "close_test_run", // ...which the explicit name drops
            async: { callback: { in: "header", name: "X-CB" }, callback_timeout_seconds: 300 },
          },
        },
      },
    },
    "x-agents": {
      product: "demo",
      title: "Demo Product",
      hosts: {
        default: { us: "https://demo.example.com", eu: "https://demo-eu.example.com" },
        api: { us: "https://api-demo.example.com" },
      },
      entities: {
        project: { description: "A container of runs.", aliases: ["proj"] },
        run: { description: "One execution cycle." },
      },
      "rate-limit": { global: 1000, per_user: 120, per_group: 300, per_endpoint: 30 },
      "mcp-rate-limit": { per_user: 60 },
    },
  };
}

/** The mcp-only `listRuns` operation of a fresh spec, and its `x-agents` block. */
function withRuns(): { s: Dict; op: Dict; xa: Dict } {
  const s = spec();
  const op = s.paths[RUNS].get;
  return { s, op, xa: op["x-agents"] };
}

/** The atlas-only `createRun` operation of a fresh spec. */
function withAtlasOnly(): { s: Dict; op: Dict; xa: Dict } {
  const s = spec();
  const op = s.paths[RUNS].post;
  return { s, op, xa: op["x-agents"] };
}

const checks = (findings: Finding[]): string[] => [...new Set(findings.map((f) => f.check))].sort();
const show = (findings: Finding[]): string => formatReport(findings, "spec");

function expectOnly(s: unknown, check: string, opts: { product?: string } = {}): Finding[] {
  const findings = validateSpec(s, opts);
  expect(checks(findings), show(findings)).toEqual([check]);
  return findings;
}

function expectClean(s: unknown, opts: { product?: string } = {}): void {
  const findings = validateSpec(s, opts);
  expect(findings, show(findings)).toEqual([]);
}

// ---------------------------------------------------------------- the happy path

describe("a valid spec", () => {
  it("passes clean", () => {
    expectClean(spec());
  });

  it("is quiet when the expected product matches", () => {
    expectClean(spec(), { product: "demo" });
  });

  it("warns, without failing, when the expected product differs", () => {
    const findings = expectOnly(spec(), "A8", { product: "other" });
    expect(errorsOf(findings)).toEqual([]);
  });

  it("the committed fixture spec passes clean", () => {
    const fixture = fileURLToPath(new URL("../fixtures/x-agents/synth-spec.yaml", import.meta.url));
    expectClean(loadSpecFile(fixture));
  });
});

// ---------------------------------------------------------------- OpenAPI structure

describe("structure", () => {
  it("F1: the top level must be a map", () => {
    expectOnly(["not", "a", "map"], "F1");
  });

  it("F1: the loader refuses a repeated key", () => {
    expect(() => loadSpecText("a: 1\na: 2\n")).toThrow();
  });

  it("O1: openapi must be a 3.x version", () => {
    const s = spec();
    s.openapi = "2.0";
    expectOnly(s, "O1");
  });

  it("O1: info is required", () => {
    const s = spec();
    delete s.info;
    s["x-agents"].summary = "Demo keeps a team's runs."; // the summary no longer comes from info
    expectOnly(s, "O1");
  });

  it("O1: paths must be a map", () => {
    const s = spec();
    s.paths = [];
    expectOnly(s, "O1");
  });

  it("O2: a path item must not be an external $ref", () => {
    const s = spec();
    s.paths["/x"] = { $ref: "paths/x.yaml" };
    expectOnly(s, "O2");
  });

  it("O2: a path item and an operation must be maps", () => {
    const s = spec();
    s.paths["/x"] = "nope";
    s.paths["/y"] = { get: "nope" };
    const findings = expectOnly(s, "O2");
    expect(findings.map((f) => f.where)).toEqual(["paths./x", "paths./y.get"]);
  });

  it("O3: an mcp-enabled operation needs an operationId", () => {
    const { s, op } = withRuns();
    delete op.operationId;
    expectOnly(s, "O3");
  });

  it("O3: an operation that is not exposed may omit its operationId", () => {
    const s = spec();
    s.paths["/internal/health"] = { get: { responses: { "200": { description: "OK" } } } };
    expectClean(s);
  });

  it("O4: no two operations share an operationId", () => {
    const { s, op } = withAtlasOnly();
    op.operationId = "getProject";
    expectOnly(s, "O4");
  });

  it("O5: an mcp-enabled operation needs a description", () => {
    const { s, op, xa } = withRuns();
    delete op.description;
    delete xa["mcp-description"];
    expectOnly(s, "O5");
  });

  it("O5: guidance stands in for the description", () => {
    const { s, op, xa } = withRuns();
    delete op.description;
    delete xa["mcp-description"];
    xa.guidance = ["Page with limit and cursor."];
    expectClean(s);
  });

  it("O6: an mcp-enabled operation needs responses", () => {
    const { s, op } = withRuns();
    delete op.responses;
    expectOnly(s, "O6");
  });
});

// ---------------------------------------------------------------- operation x-agents

describe("operation x-agents", () => {
  it("A1: the block must be a map", () => {
    const s = spec();
    s.paths[PROJECT].get["x-agents"] = ["mcp"];
    expectOnly(s, "A1");
  });

  it("A2: enabled-for must be a list of known agents with no repeats", () => {
    for (const value of [["mcp", "ftp"], ["mcp", "mcp"]]) {
      const s = spec();
      s.paths[PROJECT].get["x-agents"]["enabled-for"] = value;
      expectOnly(s, "A2");
    }
  });

  it("A2: a value that is not a list enables nothing, so the mcp keys beside it are warned about too", () => {
    const s = spec();
    s.paths[PROJECT].get["x-agents"]["enabled-for"] = "mcp";
    const findings = validateSpec(s);
    expect(errorsOf(findings).map((f) => f.check)).toEqual(["A2"]);
    expect(checks(findings)).toEqual(["A2", "A8"]);
  });

  it("A3: an unknown key is refused", () => {
    const s = spec();
    s.paths[PROJECT].get["x-agents"].bogus = 1;
    expectOnly(s, "A3");
  });

  it("A3: an unknown key is refused on an operation of another agent too", () => {
    const { s, xa } = withAtlasOnly();
    xa.enabled_for = ["mcp"];
    expectOnly(s, "A3");
  });

  it("A4: the entity must be defined in the root block", () => {
    const { s, xa } = withRuns();
    xa.entity = "widget";
    expectOnly(s, "A4");
  });

  it("A4: an mcp-enabled operation needs an entity", () => {
    const { s, xa } = withRuns();
    delete xa.entity;
    expectOnly(s, "A4");
  });

  it("A5: mode must be read, write or destructive", () => {
    const { s, xa } = withRuns();
    xa.mode = "readwrite";
    expectOnly(s, "A5");
  });

  it("A6: a description key must be non-empty text", () => {
    const { s, xa } = withRuns();
    xa["mcp-description"] = "  ";
    expectOnly(s, "A6");
  });

  it("A9: intent and guidance are accepted in every shape", () => {
    const shapes = [
      "Page with limit and cursor.",
      ["Page with limit and cursor.", "An empty list means no runs."],
      { shared: ["True on both."], local: "Open the file.", remote: ["Ask for a link."] },
      { remote: "Ask for a link." },
    ];
    for (const guidance of shapes) {
      const { s, xa } = withRuns();
      Object.assign(xa, { intent: "List the runs of a project.", guidance });
      expectClean(s);
    }
  });

  it("A9: intent must be non-empty text", () => {
    const { s, xa } = withRuns();
    xa.intent = "  ";
    expectOnly(s, "A9");
  });

  it("A9: a malformed guidance is refused", () => {
    const shapes = ["  ", [], ["ok", ""], ["ok", 3], 7, {}, { shared: [] }, { local: ["ok", ""] }, { everywhere: ["ok"] }];
    for (const guidance of shapes) {
      const { s, xa } = withRuns();
      xa.guidance = guidance;
      expectOnly(s, "A9");
    }
  });

  it("A8: mcp keys on an operation not enabled for mcp have no effect", () => {
    const { s, xa } = withAtlasOnly();
    Object.assign(xa, { intent: "Create a run.", guidance: ["Ask first."], "accepts-null": ["x"] });
    const findings = expectOnly(s, "A8");
    expect(errorsOf(findings)).toEqual([]);
    expect(findings[0].message).toContain("intent, guidance, accepts-null");
  });

  it("H1: host must name a root host", () => {
    const { s, xa } = withRuns();
    xa.host = "cdn";
    expectOnly(s, "H1");
  });

  it("L1: an operation limit is a positive integer", () => {
    for (const limits of [{ per_user: 0 }, { per_user: 1.5 }, { per_user: "10" }, "10"]) {
      const { s, xa } = withRuns();
      xa["rate-limit"] = limits;
      expectOnly(s, "L1");
    }
  });

  it("L1: an operation limit allows only per_user and per_group", () => {
    const { s, xa } = withRuns();
    xa["mcp-rate-limit"] = { per_endpoint: 5 };
    expectOnly(s, "L1");
  });
});

// ---------------------------------------------------------------- accepts-null

describe("accepts-null", () => {
  /** The mcp-enabled `close` POST, given a query parameter and a JSON body to name. */
  function withBody(): { s: Dict; xa: Dict } {
    const s = spec();
    const op = s.paths[CLOSE].post;
    op.parameters = [{ name: "after", in: "query", schema: { type: ["string", "null"] } }];
    op.requestBody = { content: { "application/json": { schema: { $ref: "#/components/schemas/Move" } } } };
    s.components = {
      schemas: {
        Move: {
          allOf: [{ type: "object", properties: { targetId: { type: ["string", "null"] } } }],
          properties: {
            settings: { $ref: "#/components/schemas/Settings" },
            items: { type: "array", items: { type: "object", properties: { rank: { type: "string" } } } },
          },
        },
        Settings: { type: ["object", "null"], properties: { owner: { type: ["string", "null"] } } },
      },
    };
    return { s, xa: op["x-agents"] };
  }

  it("A10: names a query parameter, a body field, or a field one level inside a body field", () => {
    for (const value of ["targetId", ["targetId"], ["after", "settings.owner", "items.rank", " targetId "]]) {
      const { s, xa } = withBody();
      xa["accepts-null"] = value;
      expectClean(s);
    }
  });

  it("A10: sees the path-item parameters of its own path only", () => {
    const { s, xa } = withBody();
    s.paths[CLOSE].parameters = [{ name: "shared", in: "query", schema: { type: "string" } }];
    s.paths[RUNS].parameters = [{ name: "elsewhere", in: "query", schema: { type: "string" } }];
    xa["accepts-null"] = ["shared"];
    expectClean(s);
    xa["accepts-null"] = ["elsewhere"]; // a parameter of another path
    expectOnly(s, "A10");
  });

  it("A10: a malformed or unknown name is refused", () => {
    const bad = [[], "", ["targetId", ""], 3, ["targetid"], ["settings.nobody"], ["nothing.owner"], ["settings.owner.deep"], ["run_id"]];
    for (const value of bad) {
      const { s, xa } = withBody();
      xa["accepts-null"] = value;
      expectOnly(s, "A10");
    }
  });

  it("A10: reports every bad name, not just the first", () => {
    const { s, xa } = withBody();
    xa["accepts-null"] = ["nope", "targetId", "settings.nobody"];
    const findings = expectOnly(s, "A10");
    expect(findings).toHaveLength(2);
  });

  it("A10: a body field of a GET is not a target, because the transformer binds no body there", () => {
    const { s, op, xa } = withRuns();
    op.requestBody = {
      content: { "application/json": { schema: { type: "object", properties: { targetId: { type: "string" } } } } },
    };
    xa["accepts-null"] = ["targetId"];
    expectOnly(s, "A10");
  });
});

// ---------------------------------------------------------------- what is left to other agents

describe("keys and operations of another agent", () => {
  it("another agent's keys are known by name, so they are not typos", () => {
    const { s, xa } = withRuns(); // mcp only
    Object.assign(xa, {
      permission: "ask-always",
      warning: "Careful.",
      "approval-label": "List runs",
      "atlas-summary": "List the runs of a project",
      "atlas-description": "For the other agent.",
    });
    expectClean(s);
  });

  it("the shape of another agent's key is not checked here", () => {
    const s = spec();
    const xa = s.paths[CLOSE].post["x-agents"]; // mcp + atlas
    Object.assign(xa, {
      permission: "maybe",
      warning: "",
      async: { callback: { in: "header" } },
      "atlas-description": "",
      "atlas-rate-limit": { per_endpoint: 0 },
    });
    s["x-agents"]["atlas-rate-limit"] = { bogus: -1 };
    expectClean(s);
  });

  it("an operation enabled only for another agent is checked for its block shape alone", () => {
    const { s, op, xa } = withAtlasOnly();
    delete op.operationId;
    delete op.description;
    delete op.responses;
    Object.assign(xa, { host: "cdn", description: "", "rate-limit": { per_user: 0 } });
    expectClean(s);
  });
});

// ---------------------------------------------------------------- naming

describe("capability names", () => {
  it("N1: a derived name carries no version token", () => {
    const s = spec();
    delete s.paths[CLOSE].post["x-agents"].name; // derives close_test_run_v2
    expectOnly(s, "N1");
  });

  it("N1: an explicit name carries no version token either", () => {
    const s = spec();
    s.paths[CLOSE].post["x-agents"].name = "close_test_run_v2";
    expectOnly(s, "N1");
  });

  it("N2: an acronym must not split into single letters", () => {
    const s = spec();
    s.paths[PROJECT].get.operationId = "getProjectByID";
    expectOnly(s, "N2");
  });

  it("N3: no two mcp operations share a capability name", () => {
    const { s, xa } = withRuns();
    xa.name = "get_project";
    expectOnly(s, "N3");
  });

  it("N4: a name is verb-first", () => {
    const { s, xa } = withRuns();
    xa.name = "runs_list";
    expectOnly(s, "N4");
  });

  it("N5: an explicit name is snake_case", () => {
    for (const name of ["Close_Test_Run", "close__run", "close_run_", "", 7]) {
      const s = spec();
      s.paths[CLOSE].post["x-agents"].name = name;
      expectOnly(s, "N5");
    }
  });

  it("N6: a name carries no path parameter", () => {
    const s = spec();
    s.paths[PROJECT].get.operationId = "getProjectIdCustomFields";
    expectOnly(s, "N6");
  });

  it("N6: a single-word path parameter is not mistaken for part of the name", () => {
    const s = spec();
    s.paths["/projects/{projects}"] = {
      get: {
        operationId: "listProjects",
        description: "List projects.",
        responses: { "200": { description: "OK" } },
        "x-agents": { "enabled-for": ["mcp"], entity: "project", mode: "read" },
      },
    };
    expectClean(s);
  });
});

// ---------------------------------------------------------------- root x-agents

describe("root x-agents", () => {
  it("R1: the root block is required once an operation is enabled for mcp", () => {
    const s = spec();
    delete s["x-agents"];
    const findings = validateSpec(s);
    expect(checks(findings)).toContain("R1");
  });

  it("R2: product is a lower-case slug", () => {
    for (const product of ["Demo Product", "", undefined, "9lives"]) {
      const s = spec();
      s["x-agents"].product = product;
      expectOnly(s, "R2");
    }
  });

  it("R3: title is required", () => {
    const s = spec();
    delete s["x-agents"].title;
    expectOnly(s, "R3");
  });

  it("R4: hosts need a default with a us url, and every url is https", () => {
    const mutations: Array<(root: Dict) => void> = [
      (root) => delete root.hosts,
      (root) => (root.hosts = {}),
      (root) => (root.hosts.default = { eu: "https://demo-eu.example.com" }),
      (root) => (root.hosts.default.us = "http://demo.example.com"),
      (root) => (root.hosts.api = {}),
    ];
    for (const mutate of mutations) {
      const s = spec();
      mutate(s["x-agents"]);
      expectOnly(s, "R4");
    }
  });

  it("R4: a missing default host is reported", () => {
    const s = spec();
    delete s["x-agents"].hosts.default;
    expect(checks(validateSpec(s))).toContain("R4");
  });

  it("R5: every entity has a one-line description of at most 140 characters", () => {
    for (const doc of [{}, { description: "x".repeat(141) }, { description: "two\nlines" }, "run"]) {
      const s = spec();
      s["x-agents"].entities.run = doc;
      expectOnly(s, "R5");
    }
  });

  it("R5: the 140-character limit counts characters, not UTF-16 units", () => {
    const s = spec();
    s["x-agents"].entities.run = { description: "\u{1F600}".repeat(140) };
    expectClean(s);
    s["x-agents"].entities.run = { description: "\u{1F600}".repeat(141) };
    expectOnly(s, "R5");
  });

  it("R5: entities must be a non-empty map, and aliases a list of strings", () => {
    const s = spec();
    s["x-agents"].entities.run.aliases = "execution";
    expectOnly(s, "R5");
    for (const entities of [undefined, {}, ["run"]]) {
      const broken = spec();
      broken["x-agents"].entities = entities;
      expect(checks(validateSpec(broken))).toContain("R5");
    }
  });

  it("R6: the product rate limit needs per_user and positive integers", () => {
    const mutations: Array<(root: Dict) => void> = [
      (root) => (root["rate-limit"] = { global: 1000 }),
      (root) => (root["rate-limit"].per_user = 0),
      (root) => delete root["rate-limit"],
      (root) => (root["rate-limit"].per_minute = 5),
      (root) => (root["mcp-rate-limit"] = 60),
      (root) => (root["mcp-rate-limit"] = { per_user: -1 }),
    ];
    for (const mutate of mutations) {
      const s = spec();
      mutate(s["x-agents"]);
      expectOnly(s, "R6");
    }
  });

  it("R7: an unknown root key is refused", () => {
    const s = spec();
    s["x-agents"].routing_terms = ["demo"];
    expectOnly(s, "R7");
  });

  it("summary, routing terms, auth and the entity enrichment pass", () => {
    const s = spec();
    Object.assign(s["x-agents"], {
      summary: "Demo is where a team keeps its runs. Here you can list and close them.",
      "routing-terms": ["demo", "run shelf"],
      auth: { type: "http", scheme: "basic" },
    });
    Object.assign(s["x-agents"].entities.run, {
      title: "Run",
      "id-convention": "UUID; take it from a list call.",
      parents: ["project"],
      relations: [{ entity: "project", via: "projectId" }, { via: "ownerId" }],
      "key-facts": ["A closed run cannot be reopened."],
    });
    expectClean(s);
    const others = [
      { type: "oauth2", scopes: ["demo.read"], token_url: "https://auth.example/token" },
      { type: "apiKey", in: "header", name: "Api-Token", template: "{username}_{access_key}" },
    ];
    for (const auth of others) {
      s["x-agents"].auth = auth;
      expectClean(s);
    }
  });

  it("R8: a malformed summary, routing-terms or auth is refused", () => {
    const bad: Array<[string, unknown]> = [
      ["summary", "  "],
      ["routing-terms", []],
      ["routing-terms", ["ok", ""]],
      ["routing-terms", "demo"],
      ["auth", "basic"],
      ["auth", {}],
      ["auth", { type: "digest" }],
      ["auth", { type: "http", schema: "basic" }],
      ["auth", { type: "oauth2", name: "X" }],
      ["auth", { type: "oauth2", scopes: "demo.read" }],
      ["auth", { type: "http", scheme: "" }],
    ];
    for (const [key, value] of bad) {
      const s = spec();
      s["x-agents"][key] = value;
      expectOnly(s, "R8");
    }
  });

  it("R9: a malformed entity enrichment, or an unknown entity key, is refused", () => {
    const bad: Array<[string, unknown]> = [
      ["title", ""],
      ["id-convention", 3],
      ["parents", []],
      ["parents", ["ok", ""]],
      ["key-facts", "one fact"],
      ["relations", []],
      ["relations", [{}]],
      ["relations", [{ entity: "project", by: "x" }]],
      ["relations", ["project"]],
      ["key_facts", ["a typo of key-facts"]],
    ];
    for (const [key, value] of bad) {
      const s = spec();
      s["x-agents"].entities.run[key] = value;
      expectOnly(s, "R9");
    }
  });
});

// ---------------------------------------------------------------- paging

describe("paging", () => {
  /** `listRuns` takes `limit` and returns `{items, info: {next}}` through a `$ref`. */
  function paged(): Dict {
    const { s, op } = withRuns();
    op.parameters = [{ name: "limit", in: "query", schema: { type: "integer", maximum: 100 } }];
    op.responses["200"].content = { "application/json": { schema: { $ref: "#/components/schemas/Page" } } };
    s.components = {
      schemas: {
        Page: {
          allOf: [{ type: "object", properties: { items: { type: "array" } } }, { $ref: "#/components/schemas/PageInfo" }],
        },
        PageInfo: { type: "object", properties: { info: { type: "object", properties: { next: { type: "string" } } } } },
      },
    };
    s["x-agents"].paging = { size: "limit", cursor: "/info/next" };
    return s;
  }

  it("a rule that matches an operation passes, and the transformer marks that operation", () => {
    const s = paged();
    expectClean(s);
    const product = buildIndex(s, { buildId: "t" })["demo"] as Dict;
    const listRuns = product.capabilities.find((c: Dict) => c.name === "list_runs");
    expect(listRuns.paginated).toBe(true);
    expect(listRuns.max_page_size).toBe(100);
  });

  it("R10: a malformed rule is refused", () => {
    const bad = [
      "limit",
      {},
      { size: "limit" },
      { cursor: "/info/next" },
      { size: "limit", cursor: "info.next" },
      { size: "limit", cursor: "/info//next" },
      { size: "", cursor: "/next" },
      { size: "limit", cursor: "/info/next", page: "p" },
    ];
    for (const paging of bad) {
      const s = paged();
      s["x-agents"].paging = paging;
      expectOnly(s, "R10");
    }
  });

  it("R11: a rule that matches nothing warns, without failing", () => {
    const unmatched = [
      { size: "per_page", cursor: "/info/next" },
      { size: "limit", cursor: "/info/nxt" },
      { size: "limit", cursor: "/next" },
    ];
    for (const paging of unmatched) {
      const s = paged();
      s["x-agents"].paging = paging;
      const findings = expectOnly(s, "R11");
      expect(findings.map((f) => f.level)).toEqual(["warning"]);
    }
  });

  it("R11: an operation not enabled for mcp does not count as a match", () => {
    const s = paged();
    s.paths[RUNS].get["x-agents"]["enabled-for"] = ["atlas"];
    expect(checks(validateSpec(s))).toContain("R11");
  });
});

// ---------------------------------------------------------------- what the MCP build needs

describe("what the build needs", () => {
  const atlasOnly = (): Dict => ({
    openapi: "3.0.3",
    info: { title: "X", version: "1", description: "X." },
    paths: {
      "/a": {
        get: {
          operationId: "getA",
          description: "A.",
          responses: { "200": { description: "OK" } },
          "x-agents": { "enabled-for": ["atlas"], permission: "always-allow" },
        },
      },
    },
    "x-agents": {
      product: "x",
      title: "X Product",
      hosts: { default: { us: "https://x.example.com" } },
      "rate-limit": { per_user: 60 },
    },
  });

  it("M1: a spec with no mcp-enabled operation fails, because its index would be empty", () => {
    const findings = expectOnly(atlasOnly(), "M1");
    expect(errorsOf(findings)).toHaveLength(1);
    // The transformer, left alone, would write an index with nothing in it.
    expect((buildIndex(atlasOnly(), { buildId: "t" })["x"] as Dict).capabilities).toEqual([]);
  });

  it("M1: a spec with no x-agents at all fails the same way", () => {
    const s = atlasOnly();
    delete s["x-agents"];
    delete s.paths["/a"].get["x-agents"];
    expectOnly(s, "M1");
  });

  it("M2: the product needs a summary", () => {
    const s = spec();
    delete s.info.description;
    expectOnly(s, "M2");
    expect(() => buildIndex(s, { buildId: "t" })).toThrow(/summary/);
    s["x-agents"].summary = "Demo keeps a team's runs.";
    expectClean(s);
  });

  it("T1: a spec only the transformer can refuse is still refused", () => {
    const { s, op } = withRuns();
    op.parameters = [{ $ref: "#/components/parameters/Missing" }];
    const findings = expectOnly(s, "T1");
    expect(findings[0].message).toContain("does not resolve");
  });

  it("T1 is not reported on top of another error", () => {
    const { s, op, xa } = withRuns();
    op.parameters = [{ $ref: "#/components/parameters/Missing" }];
    delete xa.mode;
    expectOnly(s, "A5");
  });

  it("a spec with no error builds a non-empty index", () => {
    const variants: Dict[] = [spec()];
    const guided = withRuns();
    Object.assign(guided.xa, { intent: "List the runs.", guidance: { shared: ["Page it."] } });
    variants.push(guided.s);
    const mismatched = spec(); // a warning only
    variants.push(mismatched);
    for (const s of variants) {
      const findings = validateSpec(s, s === mismatched ? { product: "other" } : {});
      expect(errorsOf(findings), show(findings)).toEqual([]);
      const product = buildIndex(s, { buildId: "t" })["demo"] as Dict;
      expect(product.capabilities.length).toBeGreaterThan(0);
    }
  });

  it("validating does not change the spec", () => {
    const s = spec();
    s.paths[CLOSE].post.requestBody = {
      content: { "application/json": { schema: { type: "object", properties: { note: { type: "string" } } } } },
    };
    s.paths[CLOSE].post["x-agents"]["accepts-null"] = ["note"];
    const before = JSON.stringify(s);
    expectClean(s);
    expect(JSON.stringify(s)).toBe(before);
  });
});

// ---------------------------------------------------------------- the check table and the CLI

describe("the check table", () => {
  it("every check has a level and a description", () => {
    for (const [id, [level, text]] of Object.entries(CHECKS)) {
      expect(["error", "warning"], id).toContain(level);
      expect(text.length, id).toBeGreaterThan(20);
    }
  });

  it("names no check it never raises for another agent's keys", () => {
    expect(Object.keys(CHECKS)).not.toContain("A7");
  });
});

describe("validate:spec", () => {
  const dir = mkdtempSync(join(tmpdir(), "x-agents-validate-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const write = (name: string, content: string): string => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };
  const run = (argv: string[]): { code: number; out: string; err: string } => {
    let out = "";
    let err = "";
    const code = runCli(argv, { out: (t) => (out += t), err: (t) => (err += t) });
    return { code, out, err };
  };

  it("exits 0 on a spec with no error", () => {
    const { code, out } = run(["--spec", write("ok.json", JSON.stringify(spec())), "--product", "demo"]);
    expect(code).toBe(0);
    expect(out).toContain("0 error(s), 0 warning(s)");
  });

  it("exits 0 when there are only warnings", () => {
    const { code, out } = run([`--spec=${write("warn.json", JSON.stringify(spec()))}`, "--product=other"]);
    expect(code).toBe(0);
    expect(out).toContain("WARNING A8");
    expect(out).toContain("0 error(s), 1 warning(s)");
  });

  it("exits 1 and prints one line per finding on a spec with errors", () => {
    const { s, xa } = withRuns();
    delete xa.mode;
    xa.bogus = true;
    const { code, out } = run(["--spec", write("bad.json", JSON.stringify(s))]);
    expect(code).toBe(1);
    expect(out).toContain(`ERROR   A3  GET ${RUNS}: unknown x-agents key "bogus"`);
    expect(out).toContain(`ERROR   A5  GET ${RUNS}:`);
    expect(out).toContain("2 error(s), 0 warning(s)");
  });

  it("exits 2 when the spec cannot be read, parsed, or the arguments are wrong", () => {
    expect(run(["--spec", join(dir, "missing.yaml")]).code).toBe(2);
    const repeated = run(["--spec", write("dup.yaml", "openapi: 3.0.3\nopenapi: 3.0.3\n")]);
    expect(repeated.code).toBe(2);
    expect(repeated.out).toContain("ERROR   F1");
    expect(run([]).code).toBe(2);
    expect(run(["--spec"]).code).toBe(2);
    expect(run(["--nope", "x"]).code).toBe(2);
  });

  it("lists every check", () => {
    const { code, out } = run(["--list-checks"]);
    expect(code).toBe(0);
    expect(out.trimEnd().split("\n")).toHaveLength(Object.keys(CHECKS).length);
  });

  it("the script itself exits with the same code", () => {
    const script = fileURLToPath(new URL("../../scripts/validate-spec.mts", import.meta.url));
    const { s, xa } = withRuns();
    delete xa.mode;
    const bad = spawnSync(process.execPath, ["--import", "tsx", script, "--spec", write("exit1.json", JSON.stringify(s))], {
      encoding: "utf8",
    });
    expect(bad.status, bad.stderr).toBe(1);
    expect(bad.stdout).toContain("ERROR   A5");
    const good = spawnSync(process.execPath, ["--import", "tsx", script, "--spec", write("exit0.json", JSON.stringify(spec()))], {
      encoding: "utf8",
    });
    expect(good.status, good.stderr).toBe(0);
  });
});
