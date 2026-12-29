/**
 * Shared `x-agents` parser + resolver for the build-time capability transformer.
 *
 * A product exposes its APIs to the MCP server (and other agents) by adding an `x-agents`
 * block to its own OpenAPI 3 spec — one block at the root and one on each operation it
 * exposes. At build time — never at runtime — this reads those blocks and resolves, per
 * operation, which description, intent and guidance an agent gets, which rate limits apply,
 * which host serves it, and what the MCP capability name is. `mcp-transform.ts` then projects the resolved view
 * into the capability-index shape the server loads.
 *
 * This module RESOLVES `x-agents`; it does not VALIDATE it. It is a faithful TypeScript port
 * of the reference resolver, kept dependency-light: the only third-party import is a YAML
 * parser, so a CI step can run the transformer with nothing else installed.
 *
 * Python-parity notes (why the helpers below look the way they do):
 *  - Python truthiness differs from JS: `{}`, `[]` and `""` are falsy in Python. The `or`
 *    fallbacks in the reference rely on that, so this port uses explicit `pyTruthy`/`isNonEmptyStr`
 *    checks rather than `||`/`??`, which would behave differently on empty containers.
 *  - Every `sorted()` in the reference is a Unicode code-point sort; `byCodePoint` reproduces it
 *    (never `localeCompare`).
 */
import yaml from "js-yaml";
import { readFileSync } from "node:fs";

/** HTTP methods that mark an operation inside an OpenAPI path item. */
export const METHODS = [
  "get",
  "head",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "trace",
] as const;

/** The agents an operation may be enabled for. */
export const AGENTS = ["mcp", "atlas"] as const;

/** Valid MCP `mode` values. */
export const MCP_MODES = ["read", "write", "destructive"] as const;

/** Per-key rate-limit fields that may appear on an operation block. */
const OP_RATE_KEYS = ["per_user", "per_group"] as const;

type Dict = Record<string, unknown>;

/** A code-point comparator, matching Python's `sorted()` on strings. */
export function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isDict(v: unknown): v is Dict {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `isinstance(v, str) and v.strip() != ""`. */
export function isNonEmptyStr(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "";
}

/** `isinstance(v, int) and not isinstance(v, bool) and v > 0`. */
export function isPosInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

/**
 * Python truthiness for the `or`-chains the reference uses: `None`/`False`/`0`/`""` and the
 * empty list/dict are all falsy. Everything else is truthy.
 */
export function pyTruthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false) return false;
  if (v === 0 || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (isDict(v)) return Object.keys(v).length > 0;
  return true;
}

// ---------------------------------------------------------------- YAML loading

/**
 * Parse spec text. YAML is a superset of JSON, so one loader covers `.yaml` and `.json`.
 *
 * js-yaml throws `YAMLException` on a repeated map key by default, which is the behaviour the
 * reference's unique-key loader enforces: silently keeping the last of two repeated keys
 * would let the build bake a value the author did not write. CORE_SCHEMA keeps scalar typing
 * (ints, bools) close to JSON, matching the reference SafeLoader.
 */
export function loadSpecText(text: string): unknown {
  return yaml.load(text, { schema: yaml.CORE_SCHEMA });
}

export function loadSpecFile(path: string): unknown {
  return loadSpecText(readFileSync(path, "utf8"));
}

// ---------------------------------------------------------------- spec walking

/** The root `x-agents` map, or `undefined` when the spec has none. */
export function rootBlock(spec: unknown): Dict | undefined {
  if (!isDict(spec)) return undefined;
  const root = spec["x-agents"];
  return isDict(root) ? root : undefined;
}

export interface OperationTuple {
  method: string;
  path: string;
  op: Dict;
  item: Dict;
}

/**
 * Yield `(METHOD, path, operation, path_item)` for every operation in the spec. METHOD is
 * upper-case. A path item that is an external `$ref` is skipped: a build works from a bundled
 * (self-contained) spec, so there is nothing to resolve.
 */
export function iterOperations(spec: unknown): OperationTuple[] {
  const out: OperationTuple[] = [];
  if (!isDict(spec)) return out;
  const paths = spec["paths"];
  if (!isDict(paths)) return out;
  for (const [path, item] of Object.entries(paths)) {
    if (!isDict(item) || "$ref" in item) continue;
    for (const [method, op] of Object.entries(item)) {
      if ((METHODS as readonly string[]).includes(method.toLowerCase()) && isDict(op)) {
        out.push({ method: method.toUpperCase(), path, op, item });
      }
    }
  }
  return out;
}

/** An operation's `x-agents` map, or `undefined` when it has none / it is malformed. */
export function operationXagents(op: unknown): Dict | undefined {
  const xa = isDict(op) ? op["x-agents"] : undefined;
  return isDict(xa) ? xa : undefined;
}

/**
 * The agents an operation is enabled for: the known names in `enabled-for`. `[]` when unset,
 * empty or malformed — which means "exposed to no agent".
 */
export function enabledFor(xa: Dict | undefined): string[] {
  const value = isDict(xa) ? xa["enabled-for"] : undefined;
  if (!Array.isArray(value)) return [];
  return (AGENTS as readonly string[]).filter((a) => value.includes(a));
}

// ---------------------------------------------------------------- naming

/**
 * Snake_case an `operationId`: a word boundary before EVERY uppercase letter, so a one-word
 * acronym stays whole (`getSharedStepsById` -> `get_shared_steps_by_id`) while an ALL-CAPS
 * run splits (`getSharedStepsByID` -> `get_shared_steps_by_i_d`). `closeTestRunV2` ->
 * `close_test_run_v2`, `importDatasetCsv` -> `import_dataset_csv`.
 */
export function toCapabilityName(operationId: string): string {
  let s = operationId.replace(/[A-Z]/g, (m) => "_" + m);
  s = s.replace(/-/g, "_").replace(/ /g, "_");
  s = s.replace(/_+/g, "_");
  return s.replace(/^_+|_+$/g, "").toLowerCase();
}

/** The MCP capability name: `x-agents.name` when set, else snake_case(operationId). */
export function capabilityName(xa: Dict | undefined, op: Dict): string | undefined {
  if (isDict(xa) && isNonEmptyStr(xa["name"])) return xa["name"];
  const oid = isDict(op) ? op["operationId"] : undefined;
  return isNonEmptyStr(oid) ? toCapabilityName(oid) : undefined;
}

// ---------------------------------------------------------------- descriptions

/**
 * The text an agent sees, first match wins: its own key, the shared `description`, then the
 * operation's own `description`.
 */
export function descriptionFor(
  xa: Dict | undefined,
  op: Dict,
  agent: string,
): string | undefined {
  if (isDict(xa)) {
    for (const k of [`${agent}-description`, "description"]) {
      if (isNonEmptyStr(xa[k])) return xa[k] as string;
    }
  }
  const own = isDict(op) ? op["description"] : undefined;
  return isNonEmptyStr(own) ? own : undefined;
}

// ---------------------------------------------------------------- intent & guidance

/**
 * `x-agents.intent`: what the capability does, in one sentence — the text a capability search
 * matches on. An MCP key, like `entity`, `mode` and `name`. There is no fallback, so it is
 * `undefined` when the key is unset.
 */
export function intentFor(xa: Dict | undefined): string | undefined {
  return isDict(xa) && isNonEmptyStr(xa["intent"]) ? (xa["intent"] as string).trim() : undefined;
}

/**
 * Guidance in the capability-index shape (`Guidance` in the registry's types.ts): a plain list
 * of lines, or lines split by the surface they are true on.
 */
export type ResolvedGuidance =
  | string[]
  | { shared?: string[]; local?: string[]; remote?: string[] };

/** The surfaces of the object form, in the order they are emitted. */
const GUIDANCE_SURFACES = ["shared", "local", "remote"] as const;

/** One string, or a list of strings -> its non-empty lines, trimmed. Anything else -> `[]`. */
function guidanceLinesOf(v: unknown): string[] {
  if (isNonEmptyStr(v)) return [v.trim()];
  if (!Array.isArray(v)) return [];
  return v.filter((line): line is string => isNonEmptyStr(line)).map((line) => line.trim());
}

/**
 * `x-agents.guidance`: how to call the capability. An MCP key. The value may be
 *   - one string (a single line),
 *   - a list of strings, or
 *   - an object with any of `shared` / `local` / `remote`, each one string or a list of
 *     strings. `local` holds lines that are true only where the server runs beside the user,
 *     `remote` lines that are true only where it does not; `shared` is true on both.
 *
 * Returns `undefined` when the key is unset or holds no usable line, so the caller can fall
 * back to the description. An object with only `shared` lines collapses to the plain list,
 * which means the same thing and is the form almost every index uses.
 */
export function guidanceFor(xa: Dict | undefined): ResolvedGuidance | undefined {
  const value = isDict(xa) ? xa["guidance"] : undefined;
  if (isDict(value)) {
    const out: { shared?: string[]; local?: string[]; remote?: string[] } = {};
    for (const surface of GUIDANCE_SURFACES) {
      const lines = guidanceLinesOf(value[surface]);
      if (lines.length > 0) out[surface] = lines;
    }
    const surfaces = Object.keys(out);
    if (surfaces.length === 0) return undefined;
    if (surfaces.length === 1 && out.shared) return out.shared;
    return out;
  }
  const lines = guidanceLinesOf(value);
  return lines.length > 0 ? lines : undefined;
}

/**
 * `x-agents.accepts-null`: the query parameters and request-body fields that take an explicit
 * JSON `null` because null MEANS something to the API (for example "move to the top level").
 * An MCP key. Each entry is a parameter name, or `field.child` for a field one level inside a
 * body field. One string or a list of strings; `[]` when unset.
 *
 * This is an opt-in on purpose. A schema that is merely nullable does not set it: the
 * registry keeps `accepts_null` separate from nullability, and refuses null everywhere else.
 */
export function acceptsNullFor(xa: Dict | undefined): string[] {
  const value = isDict(xa) ? xa["accepts-null"] : undefined;
  if (isNonEmptyStr(value)) return [value.trim()];
  if (!Array.isArray(value)) return [];
  return value.filter((name): name is string => isNonEmptyStr(name)).map((name) => name.trim());
}

// ---------------------------------------------------------------- rate limits

/**
 * Overlay the given blocks per key, earliest block winning, keeping only `allowed` keys whose
 * value is a positive integer. A later block fills a key an earlier one left unset.
 */
function mergeRateKeys(blocks: unknown[], allowed: readonly string[]): Dict {
  const out: Dict = {};
  for (const block of blocks) {
    if (!isDict(block)) continue;
    for (const k of allowed) {
      if (!(k in out) && isPosInt(block[k])) out[k] = block[k];
    }
  }
  return out;
}

export interface ResolvedRateLimit {
  endpoint: Dict;
  product: Dict;
  global: number | null;
}

/**
 * Resolve the rate limits that apply to one operation for one agent.
 *
 * `endpoint` is the per-key overlay of `{agent}-rate-limit` over `rate-limit` on the
 * operation; when it declares neither, it falls back to the product-wide per-endpoint cap.
 * `product` is the per-key overlay of root `{agent}-rate-limit` over root `rate-limit`
 * (per_user / per_group). `global` is root `rate-limit.global`.
 */
export function resolveRateLimit(
  xaIn: Dict | undefined,
  rootIn: Dict | undefined,
  agent: string,
): ResolvedRateLimit {
  const xa: Dict = isDict(xaIn) ? xaIn : {};
  const root: Dict = isDict(rootIn) ? rootIn : {};
  const agentKey = `${agent}-rate-limit`;

  let endpoint = mergeRateKeys([xa[agentKey], xa["rate-limit"]], OP_RATE_KEYS);
  if (Object.keys(endpoint).length === 0) {
    const rootAgent = isDict(root[agentKey]) ? (root[agentKey] as Dict) : {};
    const rootBase = isDict(root["rate-limit"]) ? (root["rate-limit"] as Dict) : {};
    for (const block of [rootAgent, rootBase]) {
      if (isPosInt(block["per_endpoint"])) {
        endpoint = { per_endpoint: block["per_endpoint"] };
        break;
      }
    }
  }

  const product = mergeRateKeys([root[agentKey], root["rate-limit"]], [
    "per_user",
    "per_group",
  ]);

  const rootBase = isDict(root["rate-limit"]) ? (root["rate-limit"] as Dict) : {};
  const globalCap = isPosInt(rootBase["global"]) ? (rootBase["global"] as number) : null;

  return { endpoint, product, global: globalCap };
}

// ---------------------------------------------------------------- hosts

/**
 * The host an operation uses: `[name, regionMap]`. `name` is the operation's `host` when set,
 * else `"default"`. `regionMap` is that host's `{region: url}` map from root `x-agents.hosts`,
 * or `undefined` when the name is not defined there.
 */
export function resolveHost(
  xa: Dict | undefined,
  root: Dict | undefined,
): [string, Dict | undefined] {
  const name = isDict(xa) && isNonEmptyStr(xa["host"]) ? (xa["host"] as string) : "default";
  const hosts = isDict(root) ? root["hosts"] : undefined;
  const regionMap =
    isDict(hosts) && isDict(hosts[name]) ? (hosts[name] as Dict) : undefined;
  return [name, regionMap];
}

/**
 * The root entity table, or `{}`: `entity -> {description, aliases, title, id-convention,
 * parents, relations, key-facts}`. Only `description` is expected; the rest is optional.
 */
export function rootEntities(root: Dict | undefined): Dict {
  const ents = isDict(root) ? root["entities"] : undefined;
  return isDict(ents) ? ents : {};
}

// ---------------------------------------------------------------- paging

/** How a product pages, stated once in root `x-agents.paging`. */
export interface PagingConvention {
  /** The query parameter that sets the page size, e.g. `limit`. */
  size: string;
  /** Where the next-page cursor sits in a success response, as path segments (`/info/next`). */
  cursor: string[];
}

/**
 * Root `x-agents.paging`, or `undefined` when the product declares none:
 *
 *   paging:
 *     size: limit          # the query parameter that sets the page size
 *     cursor: /info/next   # JSON path in the response to the next-page cursor
 *
 * The product names its own convention once, so no operation is annotated and nothing is
 * guessed from parameter names. `cursor` is written like the index's `json_path`: segments
 * joined by `/`, with a leading `/`.
 *
 * Returns `null` when the key is present but unusable, so the caller can fail the build: a
 * misspelt rule would otherwise mark nothing as paginated without a word.
 */
export function pagingRule(root: Dict | undefined): PagingConvention | undefined | null {
  if (!isDict(root) || !("paging" in root)) return undefined;
  const paging = root["paging"];
  if (!isDict(paging) || !isNonEmptyStr(paging["size"]) || !isNonEmptyStr(paging["cursor"])) return null;
  const cursor = paging["cursor"].trim();
  if (!cursor.startsWith("/")) return null;
  const segments = cursor.slice(1).split("/").map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  if (segments.some((part) => part === "")) return null;
  return { size: paging["size"].trim(), cursor: segments };
}

// ---------------------------------------------------------------- one-shot resolution

export interface ResolvedOperation {
  method: string;
  path: string;
  operationId: string | undefined;
  enabledFor: string[];
  agent: string;
  enabled: boolean;
  entity: string | undefined;
  mode: string | undefined;
  capabilityName: string | undefined;
  description: string | undefined;
  intent: string | undefined;
  guidance: ResolvedGuidance | undefined;
  acceptsNull: string[];
  rateLimit: ResolvedRateLimit;
  hostName: string;
  hostRegions: Dict | undefined;
  operation: Dict;
  xa: Dict;
}

/** Resolve one operation for one agent. */
export function resolveOperation(
  method: string,
  path: string,
  op: Dict,
  root: Dict | undefined,
  agent: string,
): ResolvedOperation {
  const xa = operationXagents(op) ?? {};
  const agents = enabledFor(xa);
  const mode = xa["mode"];
  const [hostName, hostRegions] = resolveHost(xa, root);
  return {
    method: method.toUpperCase(),
    path,
    operationId: typeof op["operationId"] === "string" ? op["operationId"] : undefined,
    enabledFor: agents,
    agent,
    enabled: agents.includes(agent),
    entity: isNonEmptyStr(xa["entity"]) ? (xa["entity"] as string) : undefined,
    mode:
      typeof mode === "string" && (MCP_MODES as readonly string[]).includes(mode)
        ? mode
        : undefined,
    capabilityName: capabilityName(xa, op),
    description: descriptionFor(xa, op, agent),
    intent: intentFor(xa),
    guidance: guidanceFor(xa),
    acceptsNull: acceptsNullFor(xa),
    rateLimit: resolveRateLimit(xa, root, agent),
    hostName,
    hostRegions,
    operation: op,
    xa,
  };
}

/**
 * Every operation in `spec` resolved for `agent`. `onlyEnabled` (the default) keeps just the
 * operations that agent is enabled for. Preserves `iterOperations` (spec) order.
 */
export function resolvedOperations(
  spec: unknown,
  agent: string,
  onlyEnabled = true,
): ResolvedOperation[] {
  const root = rootBlock(spec);
  const out: ResolvedOperation[] = [];
  for (const { method, path, op } of iterOperations(spec)) {
    const resolved = resolveOperation(method, path, op, root, agent);
    if (onlyEnabled && !resolved.enabled) continue;
    out.push(resolved);
  }
  return out;
}
