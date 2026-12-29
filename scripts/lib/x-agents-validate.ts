/**
 * Validator for the `x-agents` blocks of an OpenAPI spec, as the MCP capability transformer
 * reads them.
 *
 * Run it before the transform: a spec that passes with no error is a spec `buildIndex` can
 * project, and the index it produces is not empty. It reads a spec that is already parsed; it
 * fetches nothing.
 *
 * WHAT IT CHECKS
 *  - the OpenAPI skeleton the transformer relies on (O*);
 *  - every operation `x-agents` block: shape, known keys, and for an mcp-enabled operation its
 *    entity, mode, description, intent, guidance, accepts-null, host, rate limits and
 *    capability name (A*, H1, L1, N*);
 *  - the root `x-agents` block: product, title, hosts, entities, rate limits, summary, routing
 *    terms, auth and paging (R*);
 *  - that the spec gives the MCP server something to load (M*), and that the transformer
 *    really does build an index from it (T1).
 *
 * WHAT IT LEAVES ALONE
 * An `x-agents` block is shared with other agents. Keys that only another agent reads
 * (`atlas-description`, `atlas-summary`, `atlas-rate-limit`, `permission`, `warning`,
 * `approval-label`, `async`, `stage-into-sandbox`, `attachments`) are known by NAME here, so they are not reported as
 * typos, but their shapes are not checked: that agent's own validator owns them. An operation
 * that is not enabled for mcp is checked only for the shape of its block (A1-A3) and for mcp
 * keys that have no effect on it (A8).
 *
 * ONE RESOLUTION
 * `accepts-null` (A10) and `paging` (R10, R11) are checked with the transformer's own
 * functions, not a second reading of `$ref` and `allOf`, so the two cannot disagree.
 */
import { readFileSync } from "node:fs";
import {
  applyAcceptsNull,
  buildIndex,
  operationParams,
  pageSizeParam,
  TransformError,
} from "./mcp-transform.js";
import * as xa from "./x-agents.js";
import { byCodePoint, isDict, isNonEmptyStr, isPosInt, loadSpecText } from "./x-agents.js";

type Dict = Record<string, unknown>;

export type Level = "error" | "warning";

const AGENTS = xa.AGENTS as readonly string[];
const MCP_MODES = xa.MCP_MODES as readonly string[];

/** Root `x-agents` keys. The `atlas-` one is known by name only. */
const ROOT_KEYS = [
  "product",
  "title",
  "summary",
  "routing-terms",
  "auth",
  "paging",
  "hosts",
  "entities",
  "rate-limit",
  "mcp-rate-limit",
  "atlas-rate-limit",
];
/** Keys of one root entity. Only `description` is required. */
const ENTITY_KEYS = ["description", "aliases", "title", "id-convention", "parents", "relations", "key-facts"];
const AUTH_TYPES = ["apiKey", "http", "oauth2"];
const AUTH_KEYS = ["type", "in", "name", "scheme", "template", "token_url", "scopes"];
/** Operation `x-agents` keys. The last nine belong to another agent and are known by name only. */
const OP_KEYS = [
  "enabled-for",
  "entity",
  "mode",
  "name",
  "description",
  "mcp-description",
  "intent",
  "guidance",
  "accepts-null",
  "rate-limit",
  "mcp-rate-limit",
  "host",
  "atlas-description",
  "atlas-rate-limit",
  "permission",
  "warning",
  "approval-label",
  "atlas-summary",
  "async",
  "stage-into-sandbox",
  "attachments",
];
/** Keys that only do something for mcp (the "no effect" warning). */
const MCP_ONLY_OP_KEYS = [
  "entity",
  "mode",
  "name",
  "intent",
  "guidance",
  "accepts-null",
  "mcp-description",
  "mcp-rate-limit",
];
const GUIDANCE_SURFACES = ["shared", "local", "remote"];
const ROOT_RATE_KEYS = ["global", "per_user", "per_group", "per_endpoint"];
const OP_RATE_KEYS = ["per_user", "per_group"];
/** Verbs accepted as the first word of a capability name. */
const KNOWN_VERBS = new Set([
  "get", "list", "create", "update", "delete", "close", "open", "add", "remove",
  "set", "search", "find", "import", "export", "run", "start", "stop", "cancel",
  "move", "copy", "archive", "restore", "upload", "download", "assign", "unassign",
  "enable", "disable", "duplicate", "clone", "generate", "fetch", "send", "trigger",
  "validate", "resolve", "reorder", "bulk", "attach", "detach", "link", "unlink",
  "undo", "redo", "sync", "publish", "unpublish", "approve", "reject", "share",
]);

/** Every check, by id. An "error" fails the run; a "warning" is printed but does not. */
export const CHECKS: Record<string, [Level, string]> = {
  F1: ["error", "The spec file parses as YAML/JSON, its top level is a map, and no map repeats a key."],
  O1: ["error", "`openapi` is a 3.x version, `info` is a map with title and version, and `paths` is a map."],
  O2: ["error", "Each path item and each operation is a map; no path item is an external $ref (use a bundled, self-contained spec)."],
  O3: ["error", "Every mcp-enabled operation has a non-empty operationId."],
  O4: ["error", "No two operations share an operationId."],
  O5: ["error", "Every mcp-enabled operation resolves a description (x-agents.mcp-description, x-agents.description or the operation's own `description`), or sets `guidance`."],
  O6: ["error", "Every mcp-enabled operation has a non-empty `responses`."],
  A1: ["error", "An operation `x-agents` is a map."],
  A2: ["error", "`enabled-for`, when set, is a list that is a subset of {mcp, atlas} with no repeats."],
  A3: ["error", "An operation `x-agents` holds only known keys (strict: catches typos like enabled_for)."],
  A4: ["error", "An mcp-enabled operation has an `entity`, and that entity is defined in root x-agents.entities."],
  A5: ["error", "An mcp-enabled operation has a `mode` of read, write or destructive."],
  A6: ["error", "`description` and `mcp-description`, when set, are non-empty text."],
  A8: ["warning", "An mcp key on an operation not enabled for mcp has no effect."],
  A9: ["error", "`intent`, when set, is non-empty text. `guidance`, when set, is non-empty text, a non-empty list of non-empty text, or a map of shared / local / remote (at least one), each of them text or a list of text."],
  A10: ["error", "`accepts-null`, when set, is a name or a non-empty list of names. Each one is a query parameter or a JSON request-body field of the operation, or `field.child` for a field one level inside a body field. (It is an opt-in: a nullable type alone never sets it.)"],
  H1: ["error", "An operation `host` names a key defined in root x-agents.hosts."],
  N1: ["error", "An mcp capability name carries no API version token (v1, v2)."],
  N2: ["error", "An mcp capability name has no single-letter run (getByID -> by_i_d): an acronym split wrong."],
  N3: ["error", "No two mcp-enabled operations share a capability name (explicit `name` or derived)."],
  N4: ["error", "An mcp capability name is verb-first."],
  N5: ["error", "An explicit x-agents.name is snake_case (lower-case words joined by single underscores)."],
  N6: ["error", "An mcp capability name carries no path parameter (e.g. project_id); name what it does."],
  L1: ["error", "An operation `rate-limit` / `mcp-rate-limit` block holds only per_user and per_group, each a positive integer."],
  R1: ["error", "Root `x-agents` is present and a map when an operation is enabled for mcp."],
  R2: ["error", "Root x-agents.product is a non-empty lower-case slug."],
  R3: ["error", "Root x-agents.title is non-empty text."],
  R4: ["error", "Root x-agents.hosts is a map with a `default` host; every host maps a region to an https URL; `default` has at least `us`."],
  R5: ["error", "Root x-agents.entities is a map; each entity has a one-line description of at most 140 characters; aliases, when set, are a list of strings."],
  R6: ["error", "Root x-agents.rate-limit has per_user, every value under it (and under mcp-rate-limit) is a positive integer, and only the keys global, per_user, per_group, per_endpoint appear."],
  R7: ["error", "Root `x-agents` holds only known keys (strict: catches typos)."],
  R8: ["error", "Root x-agents.summary, when set, is non-empty text; `routing-terms` is a non-empty list of non-empty text; `auth` is a map with a `type` of apiKey, http or oauth2 and only the keys type, in, name, scheme, template, token_url, scopes (oauth2 takes no in / name / template; `scopes` is a list of text)."],
  R9: ["error", "An entity holds only the keys description, aliases, title, id-convention, parents, relations, key-facts; `title` and `id-convention` are non-empty text; `parents` and `key-facts` are lists of non-empty text; `relations` is a list of maps with a non-empty `entity` and/or `via` and no other key."],
  R10: ["error", "Root x-agents.paging, when set, is a map of exactly `size` (the name of the page-size query parameter) and `cursor` (a JSON path into the response to the next-page cursor, written /like/this)."],
  R11: ["warning", "Root x-agents.paging matches at least one mcp-enabled operation: one that takes the `size` query parameter and whose success response has a field at `cursor`."],
  M1: ["error", "At least one operation is enabled for mcp. Without one the index would be empty."],
  M2: ["error", "The product has a summary: root x-agents.summary, or the spec's info.description."],
  T1: ["error", "The transformer builds an index from the spec. Checked only when every other check passes."],
};

export interface Finding {
  check: string;
  level: Level;
  where: string;
  message: string;
}

export interface ValidateOptions {
  /** The product key the caller expects; a different root `x-agents.product` is warned about. */
  product?: string;
}

// ---------------------------------------------------------------- small predicates

const isHttps = (v: unknown): boolean => typeof v === "string" && v.startsWith("https://");
const textList = (v: unknown): boolean => Array.isArray(v) && v.length > 0 && v.every((x) => isNonEmptyStr(x));
const repr = (v: unknown): string => (v === undefined ? "nothing" : JSON.stringify(v));

/** One piece of guidance: non-empty text, or a non-empty list of non-empty text. */
function guidanceLinesProblem(v: unknown): string | undefined {
  if (isNonEmptyStr(v) || textList(v)) return undefined;
  return "must be non-empty text or a non-empty list of non-empty text";
}

/** `guidance`: text, a list of text, or a map of shared / local / remote. */
function guidanceProblem(v: unknown): string | undefined {
  if (!isDict(v)) return guidanceLinesProblem(v);
  const unknown = Object.keys(v).filter((k) => !GUIDANCE_SURFACES.includes(k));
  if (unknown.length > 0) {
    return `has unknown key(s) ${unknown.map(repr).join(", ")}; allowed: ${GUIDANCE_SURFACES.join(", ")}`;
  }
  if (Object.keys(v).length === 0) return `is an empty map; set at least one of ${GUIDANCE_SURFACES.join(", ")}`;
  for (const k of GUIDANCE_SURFACES) {
    if (k in v) {
      const problem = guidanceLinesProblem(v[k]);
      if (problem) return `${k} ${problem}`;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------- naming

const isSnake = (name: unknown): boolean => typeof name === "string" && /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(name);

/** N1 / N2 problems common to any capability name (explicit or derived). */
function capabilityNameProblem(name: string): [string, string] | undefined {
  if (/(^|_)v\d+(_|$)/.test(name)) {
    return ["N1", "carries an API version token (v1, v2); use x-agents.name to drop it"];
  }
  if (/(^|_)[a-z]_[a-z](_|$)/.test(name)) {
    return ["N2", "has a single-letter run (e.g. _i_d): an acronym was split -- write it as one word (Id)"];
  }
  return undefined;
}

/** The path parameters of an operation, as snake_case tokens (`{projectId}` -> `project_id`). */
function pathParamNames(op: Dict, pathItem: Dict, path: string): Set<string> {
  const names = new Set<string>();
  for (const src of [op["parameters"], pathItem["parameters"]]) {
    if (!Array.isArray(src)) continue;
    for (const prm of src) {
      if (isDict(prm) && prm["in"] === "path" && isNonEmptyStr(prm["name"])) {
        names.add(xa.toCapabilityName(prm["name"]));
      }
    }
  }
  for (const match of path.matchAll(/\{([^}]+)\}/g)) names.add(xa.toCapabilityName(match[1]));
  names.delete("");
  return names;
}

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A path parameter that appears as a bounded run inside the name (`project_id` in
 * `get_project_id_custom_fields`), but not an incidental single word (`projects`).
 */
function nameHasPathParam(name: string, pathParams: Set<string>): string | undefined {
  const longestFirst = [...pathParams].sort((a, b) => b.length - a.length || byCodePoint(a, b));
  for (const pp of longestFirst) {
    if (!pp.includes("_")) continue; // a single word is too likely to be a legitimate noun
    if (new RegExp(`(^|_)${escapeRegex(pp)}(_|$)`).test(name)) return pp;
  }
  return undefined;
}

// ---------------------------------------------------------------- the validation

interface RawOperation {
  method: string;
  path: string;
  op: Dict;
  item: Dict;
}

/** Validate an already-parsed spec. Returns every finding, errors and warnings, in order. */
export function validateSpec(spec: unknown, opts: ValidateOptions = {}): Finding[] {
  const findings: Finding[] = [];
  const add = (check: string, where: string, message: string): void => {
    findings.push({ check, level: CHECKS[check][0], where, message });
  };

  if (!isDict(spec)) {
    add("F1", "spec", "top level is not a map");
    return findings;
  }

  // ---- O1: OpenAPI 3 skeleton
  const version = spec["openapi"];
  if (!String(version ?? "").startsWith("3")) add("O1", "openapi", `is ${repr(version)}, expected a 3.x version`);
  const info = spec["info"];
  if (!isDict(info) || !isNonEmptyStr(info["title"]) || !("version" in info)) {
    add("O1", "info", "must be a map with a title and a version");
  }
  const paths = spec["paths"];
  if (!isDict(paths)) {
    add("O1", "paths", "must be a map");
    return findings;
  }

  // ---- O2: path items / operations are maps, no external $ref path items
  const operations: RawOperation[] = [];
  const methods = xa.METHODS as readonly string[];
  for (const [path, item] of Object.entries(paths)) {
    if (isDict(item) && "$ref" in item) {
      add("O2", `paths.${path}`, `is an external $ref (${repr(item["$ref"])}); use a self-contained (bundled) spec`);
      continue;
    }
    if (!isDict(item)) {
      add("O2", `paths.${path}`, "path item is not a map");
      continue;
    }
    for (const [method, op] of Object.entries(item)) {
      if (!methods.includes(method.toLowerCase())) continue;
      if (!isDict(op)) add("O2", `paths.${path}.${method}`, "operation is not a map");
      else operations.push({ method: method.toUpperCase(), path, op, item });
    }
  }

  // ---- O3 / O4: operationId required on mcp-enabled ops; unique across all that set one
  const byId = new Map<string, string>();
  for (const { method, path, op } of operations) {
    const where = `${method} ${path}`;
    const oid = op["operationId"];
    if (!isNonEmptyStr(oid)) {
      if (xa.enabledFor(xa.operationXagents(op)).includes("mcp")) {
        add("O3", where, "no operationId (required for an operation enabled for mcp)");
      }
    } else if (byId.has(oid)) {
      add("O4", where, `operationId ${repr(oid)} is also used by ${byId.get(oid)}`);
    } else {
      byId.set(oid, where);
    }
  }

  const root = spec["x-agents"];
  const rootHosts = isDict(root) ? root["hosts"] : undefined;
  const rootEntities = isDict(root) ? root["entities"] : undefined;
  const hostNames = isDict(rootHosts) ? Object.keys(rootHosts) : [];
  const entityNames = isDict(rootEntities) ? Object.keys(rootEntities) : [];

  // ---- per-operation x-agents
  const mcpOperations: RawOperation[] = [];
  const mcpNames = new Map<string, string>();
  for (const operation of operations) {
    const { method, path, op, item } = operation;
    const where = `${method} ${path}`;
    if (!("x-agents" in op)) continue;
    const block = op["x-agents"];
    if (!isDict(block)) {
      add("A1", where, "x-agents must be a map");
      continue;
    }

    // A2: enabled-for
    if ("enabled-for" in block) {
      const value = block["enabled-for"];
      if (!Array.isArray(value)) {
        add("A2", where, "enabled-for must be a list, e.g. [mcp, atlas]");
      } else {
        const unknown = value.filter((x) => !AGENTS.includes(x as string));
        if (unknown.length > 0) {
          add("A2", where, `enabled-for has unknown ${unknown.map(repr).join(", ")}; use mcp and/or atlas`);
        } else if (new Set(value).size !== value.length) {
          add("A2", where, "enabled-for repeats an agent");
        }
      }
    }
    const forMcp = xa.enabledFor(block).includes("mcp");

    // A3: unknown keys (strict)
    for (const k of Object.keys(block)) {
      if (!OP_KEYS.includes(k)) add("A3", where, `unknown x-agents key ${repr(k)}`);
    }

    // A8: mcp keys with no effect
    if (!forMcp) {
      const dead = MCP_ONLY_OP_KEYS.filter((k) => k in block);
      if (dead.length > 0) add("A8", where, `not enabled for mcp, so ${dead.join(", ")} have no effect`);
      continue; // the rest is another agent's to check
    }
    mcpOperations.push(operation);

    // A6: description shapes
    for (const k of ["description", "mcp-description"]) {
      if (k in block && !isNonEmptyStr(block[k])) add("A6", where, `${k} must be non-empty text`);
    }

    // A9: intent + guidance shapes
    if ("intent" in block && !isNonEmptyStr(block["intent"])) add("A9", where, "intent must be non-empty text");
    const badGuidance = "guidance" in block ? guidanceProblem(block["guidance"]) : undefined;
    if (badGuidance) add("A9", where, `guidance ${badGuidance}`);

    // A10: accepts-null names real parameters, as the transformer resolves them
    if ("accepts-null" in block) {
      const raw = block["accepts-null"];
      const names = typeof raw === "string" ? [raw] : raw;
      if (!(Array.isArray(names) && names.length > 0 && names.every((n) => isNonEmptyStr(n)))) {
        add("A10", where, "accepts-null must be a name or a non-empty list of names");
      } else {
        try {
          const { query, body } = operationParams(spec, method, op, item);
          for (const name of names as string[]) {
            try {
              applyAcceptsNull(where, [name.trim()], query, body);
            } catch (err) {
              if (!(err instanceof TransformError)) throw err;
              add("A10", where, err.message.replace(`operation ${where}: x-agents.accepts-null `, "accepts-null "));
            }
          }
        } catch (err) {
          if (!(err instanceof TransformError)) throw err;
          add("A10", where, `accepts-null cannot be checked: ${err.message}`);
        }
      }
    }

    // A4 / A5: entity + mode
    const entity = block["entity"];
    if (!isNonEmptyStr(entity)) add("A4", where, "enabled for mcp but has no `entity`");
    else if (!entityNames.includes(entity)) {
      add("A4", where, `entity ${repr(entity)} is not defined in root x-agents.entities`);
    }
    if (!MCP_MODES.includes(block["mode"] as string)) {
      add("A5", where, `mode ${repr(block["mode"])} must be one of ${MCP_MODES.join(", ")}`);
    }

    // O5: a description, or guidance in its place
    const guided = "guidance" in block && !badGuidance;
    if (!guided && !isNonEmptyStr(xa.descriptionFor(block, op, "mcp"))) {
      add(
        "O5",
        where,
        "no description for mcp: set x-agents.description (or mcp-description), or the operation's own description, or x-agents.guidance",
      );
    }
    // O6: responses
    const responses = op["responses"];
    if (!(isDict(responses) && Object.keys(responses).length > 0)) {
      add("O6", where, "no `responses`: an mcp-enabled operation must declare its responses");
    }

    // H1: host names a root host
    if ("host" in block) {
      const host = block["host"];
      if (!isNonEmptyStr(host)) add("H1", where, "host must be a non-empty string");
      else if (!hostNames.includes(host)) {
        const known = [...hostNames].sort(byCodePoint).join(", ") || "none defined";
        add("H1", where, `host ${repr(host)} is not a key in root x-agents.hosts (${known})`);
      }
    }

    // L1: operation rate-limit shapes
    for (const key of ["rate-limit", "mcp-rate-limit"]) {
      if (!(key in block)) continue;
      const limits = block[key];
      if (!isDict(limits)) {
        add("L1", where, `${key} must be a map`);
        continue;
      }
      for (const [kk, vv] of Object.entries(limits)) {
        if (!OP_RATE_KEYS.includes(kk)) {
          add("L1", where, `${key}.${kk}: an operation limit allows only ${OP_RATE_KEYS.join(", ")}`);
        } else if (!isPosInt(vv)) {
          add("L1", where, `${key}.${kk} must be a positive integer`);
        }
      }
    }

    // N*: capability naming. An explicit x-agents.name overrides the derived one.
    let name: string | undefined;
    if ("name" in block) {
      const explicit = block["name"];
      if (!isNonEmptyStr(explicit)) add("N5", where, "x-agents.name must be non-empty text");
      else if (!isSnake(explicit)) add("N5", where, `x-agents.name ${repr(explicit)} must be snake_case`);
      else name = explicit;
    } else if (isNonEmptyStr(op["operationId"])) {
      name = xa.toCapabilityName(op["operationId"]);
    }
    if (name) {
      const hit = capabilityNameProblem(name);
      if (hit) add(hit[0], where, `capability name ${repr(name)} ${hit[1]}`);
      const pp = nameHasPathParam(name, pathParamNames(op, item, path));
      if (pp) add("N6", where, `capability name ${repr(name)} contains the path parameter ${repr(pp)}`);
      if (mcpNames.has(name)) add("N3", where, `capability name ${repr(name)} is also used by ${mcpNames.get(name)}`);
      else mcpNames.set(name, where);
      const first = name.split("_")[0];
      if (first && !KNOWN_VERBS.has(first)) {
        add("N4", where, `capability name ${repr(name)} is not verb-first (starts with ${repr(first)})`);
      }
    }
  }

  // ---- M1: something for the MCP server to load
  if (mcpOperations.length === 0) {
    add("M1", "spec", "no operation is enabled for mcp (no x-agents block lists mcp in enabled-for), so the index would be empty");
    warnProductMismatch(add, root, opts.product);
    return findings;
  }

  // ---- R*: the root block
  if (!isDict(root)) {
    add("R1", "x-agents", "root x-agents is missing or not a map, but operations are enabled for mcp");
    return findings;
  }
  for (const k of Object.keys(root)) {
    if (!ROOT_KEYS.includes(k)) add("R7", `x-agents.${k}`, "unknown root x-agents key");
  }
  if (!isNonEmptyStr(root["product"])) add("R2", "x-agents.product", "missing");
  else if (!/^[a-z][a-z0-9_-]*$/.test(root["product"])) {
    add("R2", "x-agents.product", `${repr(root["product"])} must be a lower-case slug`);
  }
  if (!isNonEmptyStr(root["title"])) add("R3", "x-agents.title", "missing");
  checkHosts(add, rootHosts);
  checkEntities(add, rootEntities);
  checkRootRateLimits(add, root);
  checkRootExtras(add, root);
  checkPaging(add, spec, root, mcpOperations);

  // ---- M2: a summary
  if (!isNonEmptyStr(root["summary"]) && !(isDict(info) && isNonEmptyStr(info["description"]))) {
    add("M2", "x-agents.summary", "no product summary: set root x-agents.summary, or the spec's info.description");
  }

  warnProductMismatch(add, root, opts.product);

  // ---- T1: the transformer itself, once nothing else is wrong
  if (!findings.some((f) => f.level === "error")) {
    try {
      buildIndex(spec, { product: opts.product, buildId: "validate" });
    } catch (err) {
      if (!(err instanceof TransformError)) throw err;
      add("T1", "spec", `the transformer cannot build an index: ${err.message}`);
    }
  }
  return findings;
}

type Add = (check: string, where: string, message: string) => void;

function warnProductMismatch(add: Add, root: unknown, product: string | undefined): void {
  if (product && isDict(root) && isNonEmptyStr(root["product"]) && root["product"] !== product) {
    add("A8", "x-agents.product", `is ${repr(root["product"])} but the expected product is ${repr(product)}`);
  }
}

function checkHosts(add: Add, hosts: unknown): void {
  if (!isDict(hosts) || Object.keys(hosts).length === 0) {
    add("R4", "x-agents.hosts", "must be a non-empty map with a `default` host");
    return;
  }
  if (!("default" in hosts)) add("R4", "x-agents.hosts", "has no `default` host");
  for (const [name, regions] of Object.entries(hosts)) {
    const where = `x-agents.hosts.${name}`;
    if (!isDict(regions) || Object.keys(regions).length === 0) {
      add("R4", where, "must be a non-empty map of region -> url");
      continue;
    }
    if (name === "default" && !("us" in regions)) add("R4", where, "the default host must have at least a `us` url");
    for (const [region, url] of Object.entries(regions)) {
      if (!isHttps(url)) add("R4", `${where}.${region}`, `${repr(url)} must be an https:// url`);
    }
  }
}

function checkEntities(add: Add, entities: unknown): void {
  const needed = "must be a non-empty map (every entity an mcp operation uses is described here)";
  if (entities === undefined || entities === null) {
    add("R5", "x-agents.entities", needed);
    return;
  }
  if (!isDict(entities)) {
    add("R5", "x-agents.entities", "must be a map");
    return;
  }
  if (Object.keys(entities).length === 0) {
    add("R5", "x-agents.entities", needed);
    return;
  }
  for (const [name, doc] of Object.entries(entities)) {
    const where = `x-agents.entities.${name}`;
    const desc = isDict(doc) ? doc["description"] : undefined;
    // Length in code points, the way the limit is counted everywhere else.
    if (!(isNonEmptyStr(desc) && !desc.trim().includes("\n") && [...desc].length <= 140)) {
      add("R5", where, "needs a one-line description of at most 140 characters");
    }
    if (!isDict(doc)) continue;
    if ("aliases" in doc) {
      const aliases = doc["aliases"];
      if (!(Array.isArray(aliases) && aliases.every((x) => typeof x === "string"))) {
        add("R5", `${where}.aliases`, "must be a list of strings");
      }
    }
    // R9: the optional enrichment, and no unknown key (a typo such as `key_facts` would
    // otherwise be dropped without a word).
    for (const k of Object.keys(doc)) {
      if (!ENTITY_KEYS.includes(k)) add("R9", `${where}.${k}`, `unknown entity key; allowed: ${ENTITY_KEYS.join(", ")}`);
    }
    for (const k of ["title", "id-convention"]) {
      if (k in doc && !isNonEmptyStr(doc[k])) add("R9", `${where}.${k}`, "must be non-empty text");
    }
    for (const k of ["parents", "key-facts"]) {
      if (k in doc && !textList(doc[k])) add("R9", `${where}.${k}`, "must be a non-empty list of non-empty text");
    }
    if ("relations" in doc) {
      const relations = doc["relations"];
      const ok =
        Array.isArray(relations) &&
        relations.length > 0 &&
        relations.every(
          (x) =>
            isDict(x) &&
            Object.keys(x).length > 0 &&
            Object.entries(x).every(([k, v]) => (k === "entity" || k === "via") && isNonEmptyStr(v)),
        );
      if (!ok) {
        add("R9", `${where}.relations`, "must be a non-empty list of maps holding `entity` and/or `via` as non-empty text");
      }
    }
  }
}

function checkRootRateLimits(add: Add, root: Dict): void {
  const base = root["rate-limit"];
  if (!isDict(base)) add("R6", "x-agents.rate-limit", "missing; a product-wide rate-limit with per_user is required");
  for (const key of ["rate-limit", "mcp-rate-limit"]) {
    const block = root[key];
    if (block === undefined || block === null) continue;
    if (!isDict(block)) {
      // The base block is already reported as missing above.
      if (key !== "rate-limit") add("R6", `x-agents.${key}`, "must be a map");
      continue;
    }
    for (const [kk, vv] of Object.entries(block)) {
      if (!ROOT_RATE_KEYS.includes(kk)) {
        add("R6", `x-agents.${key}.${kk}`, `unknown key; allowed: ${ROOT_RATE_KEYS.join(", ")}`);
      } else if (!isPosInt(vv)) {
        add("R6", `x-agents.${key}.${kk}`, "must be a positive integer");
      }
    }
  }
  if (!isDict(base) || !("per_user" in base)) {
    add("R6", "x-agents.rate-limit.per_user", "required (product-wide per-user cap)");
  }
}

function checkRootExtras(add: Add, root: Dict): void {
  if ("summary" in root && !isNonEmptyStr(root["summary"])) add("R8", "x-agents.summary", "must be non-empty text");
  if ("routing-terms" in root && !textList(root["routing-terms"])) {
    add("R8", "x-agents.routing-terms", "must be a non-empty list of non-empty text");
  }
  if (!("auth" in root)) return;
  const auth = root["auth"];
  if (!isDict(auth)) {
    add("R8", "x-agents.auth", "must be a map");
    return;
  }
  for (const k of Object.keys(auth)) {
    if (!AUTH_KEYS.includes(k)) add("R8", `x-agents.auth.${k}`, `unknown key; allowed: ${AUTH_KEYS.join(", ")}`);
  }
  const kind = auth["type"];
  if (!AUTH_TYPES.includes(kind as string)) {
    add("R8", "x-agents.auth.type", `${repr(kind)} must be one of ${AUTH_TYPES.join(", ")}`);
  }
  if (kind === "oauth2") {
    const refused = ["in", "name", "template"].filter((k) => k in auth);
    if (refused.length > 0) add("R8", "x-agents.auth", `oauth2 takes no ${refused.join(", ")}`);
  }
  for (const k of ["in", "name", "scheme", "template", "token_url"]) {
    if (k in auth && !isNonEmptyStr(auth[k])) add("R8", `x-agents.auth.${k}`, "must be non-empty text");
  }
  if ("scopes" in auth && !textList(auth["scopes"])) {
    add("R8", "x-agents.auth.scopes", "must be a non-empty list of non-empty text");
  }
}

function checkPaging(add: Add, spec: Dict, root: Dict, mcpOperations: RawOperation[]): void {
  if (!("paging" in root)) return;
  const paging = root["paging"];
  const rule = xa.pagingRule(root);
  const exact = isDict(paging) && Object.keys(paging).length === 2 && "size" in paging && "cursor" in paging;
  if (!rule || !exact) {
    add("R10", "x-agents.paging", "must be a map of exactly `size` (a query parameter name) and `cursor` (a JSON path such as /info/next)");
    return;
  }
  for (const { method, op, item } of mcpOperations) {
    try {
      const { query } = operationParams(spec, method, op, item);
      if (pageSizeParam(spec, op, query, rule)) return; // at least one operation is paged by this rule
    } catch (err) {
      if (!(err instanceof TransformError)) throw err;
      // An operation the transformer cannot read is reported by T1, not here.
    }
  }
  const cursor = (paging as Dict)["cursor"];
  add(
    "R11",
    "x-agents.paging",
    `no mcp-enabled operation takes a ${repr(rule.size)} query parameter and returns a field at ${repr(typeof cursor === "string" ? cursor.trim() : cursor)}, so nothing will be marked paginated`,
  );
}

// ---------------------------------------------------------------- report

export function errorsOf(findings: Finding[]): Finding[] {
  return findings.filter((f) => f.level === "error");
}

/** One line per finding, then a count: the text a CI log shows. */
export function formatReport(findings: Finding[], source: string): string {
  const lines = findings.map((f) => `${f.level.toUpperCase().padEnd(7)} ${f.check.padEnd(3)} ${f.where}: ${f.message}`);
  const errors = errorsOf(findings).length;
  lines.push("", `${source}: ${errors} error(s), ${findings.length - errors} warning(s)`);
  return lines.join("\n");
}

// ---------------------------------------------------------------- command line

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

interface CliArgs {
  spec?: string;
  product?: string;
  listChecks: boolean;
}

function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = { listChecks: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--list-checks") {
      args.listChecks = true;
      continue;
    }
    const eq = token.indexOf("=");
    const flag = eq === -1 ? token : token.slice(0, eq);
    if (flag !== "--spec" && flag !== "--product") throw new Error(`unknown argument ${JSON.stringify(token)}`);
    const value = eq === -1 ? argv[++i] : token.slice(eq + 1);
    if (value === undefined || value === "") throw new Error(`${flag} needs a value`);
    if (flag === "--spec") args.spec = value;
    else args.product = value;
  }
  return args;
}

/**
 * The `validate:spec` command. Returns the exit code: 0 when no check fails (warnings do not
 * fail), 1 when at least one error is found, 2 when the spec cannot be read or parsed at all
 * or the arguments are wrong.
 */
export function runCli(argv: string[], io: CliIo): number {
  let args: CliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    io.err(`error: ${(err as Error).message}\n`);
    return 2;
  }

  if (args.listChecks) {
    for (const [id, [level, text]] of Object.entries(CHECKS)) {
      io.out(`${id.padEnd(3)}  ${level.padEnd(7)}  ${text}\n`);
    }
    return 0;
  }
  if (!args.spec) {
    io.err("error: --spec <path> is required\n");
    return 2;
  }

  let text: string;
  try {
    text = readFileSync(args.spec, "utf8");
  } catch (err) {
    io.err(`error: cannot read ${args.spec}: ${(err as Error).message}\n`);
    return 2;
  }

  let spec: unknown;
  try {
    spec = loadSpecText(text);
  } catch (err) {
    const message = (err as Error).message.replace(/\s*\n\s*/g, " ");
    io.out(formatReport([{ check: "F1", level: "error", where: args.spec, message }], args.spec) + "\n");
    return 2;
  }

  const findings = validateSpec(spec, { product: args.product });
  io.out(formatReport(findings, args.spec) + "\n");
  return errorsOf(findings).length > 0 ? 1 : 0;
}
