/**
 * Build-time MCP transformer: an `x-agents` OpenAPI spec -> an MCP capability index.
 *
 * For every operation with `mcp` in its `x-agents.enabled-for`, this emits one capability in
 * the capability-index shape the server loads (`capability/<product>.capability-index.json`;
 * the contract is `src/tools/capability-registry/types.ts`). It runs at build time, never at
 * runtime — at runtime the server loads the pre-built index and interprets no `x-agents`.
 *
 * The SHARED resolution (enablement, name, description, rate limits, host, entities) lives in
 * `./x-agents.ts`. This module owns the MCP-specific projection: turning OpenAPI parameters /
 * requestBody / responses into `WireParam` / `returns` / `responses` and assembling the
 * product envelope.
 *
 * Emitted per capability: `name`, `method`, `path`, `mode`, `entity`, `path_params`, `query`,
 * `body` (a field one level inside a body field keeps its `example`, `description` and
 * constraints;
 * `accepts_null` is set only on the names `x-agents.accepts-null` lists, never inferred from a
 * nullable type), `intent` (from `x-agents.intent`, when authored), `guidance` (from
 * `x-agents.guidance` when authored — a list, or lines split into `shared` / `local` /
 * `remote` — else the resolved MCP description as its one line), `returns` + `responses`
 * (from the 2xx schema), `host` (for a non-default host), and an additive `rate_limit` block.
 *
 * `rate_limit` is ADDITIVE and not part of `types.ts`: the `Capability` contract declares no
 * such field, so the loader ignores it. The resolved numbers (shape `{endpoint, product,
 * global}`) ride along for a future enforcer and change nothing today.
 *
 * Emitted per product, from the ROOT `x-agents` block: `title`, `summary` (`x-agents.summary`,
 * else the spec's `info.description`), `routing_terms` (`routing-terms`), `auth`, `base_url` /
 * `hosts`, and per entity `description`, `aliases`, `title`, `id_convention`
 * (`id-convention`), `parents`, `relations` and `key_facts` (`key-facts`). Each entity also
 * gets `capabilities`, derived: the names of the capabilities that name it.
 *
 * `paginated` (and `max_page_size`, the page-size parameter's `maximum`) is set on an operation
 * that takes the page-size parameter named in root `x-agents.paging.size` and whose success
 * response has a field at `x-agents.paging.cursor`.
 *
 * NOT emitted: the rest of the hand-authored enrichment a shipped index carries (a curated
 * `returns`, `narrowable`, `fallbacks`, …). Those have no `x-agents` key yet, so
 * they are out of scope for a spec-to-index transform.
 */
import { SUPPORTED_SCHEMA_VERSION } from "../../src/tools/capability-registry/types.js";
import type {
  Capability,
  EntityDoc,
  ProductIndex,
  WireField,
  WireParam,
} from "../../src/tools/capability-registry/types.js";
import * as xa from "./x-agents.js";
import { byCodePoint, isDict, isNonEmptyStr, pyTruthy } from "./x-agents.js";

type Dict = Record<string, unknown>;

/**
 * OpenAPI JSON-Schema constraint keys carried onto a WireParam (a subset of `types.ts`
 * `WireConstraints` — the ones derivable from a spec and useful to a caller). Order matters:
 * it fixes the emitted key order for byte-parity.
 */
const CONSTRAINT_KEYS = [
  "minimum",
  "maximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minItems",
  "maxItems",
  "uniqueItems",
  "default",
] as const;

const BODY_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** A spec this transformer cannot project (e.g. an unresolvable internal `$ref`). */
export class TransformError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransformError";
  }
}

// ---------------------------------------------------------------- $ref resolution

/**
 * Follow an internal `$ref` one hop, with a cycle guard. Only `#/` refs are supported — a
 * bundled spec has no external refs. Returns the node unchanged when it is not a ref.
 */
function resolveRef(spec: Dict, node: unknown, seen: ReadonlySet<string> = new Set()): unknown {
  if (!isDict(node) || !("$ref" in node)) return node;
  const ref = node["$ref"];
  if (typeof ref !== "string" || !ref.startsWith("#/")) {
    throw new TransformError(`cannot resolve non-local $ref ${JSON.stringify(ref)}`);
  }
  if (seen.has(ref)) return {}; // cycle: stop
  let target: unknown = spec;
  for (let part of ref.slice(2).split("/")) {
    part = part.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isDict(target) || !(part in target)) {
      throw new TransformError(`$ref ${JSON.stringify(ref)} does not resolve`);
    }
    target = target[part];
  }
  return resolveRef(spec, target, new Set([...seen, ref]));
}

/**
 * Resolve a schema's `$ref` and merge its `allOf` members into one object, so `properties` /
 * `required` can be read in one place. Shallow on purpose.
 */
function flattenSchema(spec: Dict, schemaIn: unknown, seen: ReadonlySet<string> = new Set()): Dict {
  const schema = resolveRef(spec, schemaIn, seen);
  if (!isDict(schema)) return {};
  if (!("allOf" in schema)) return schema;
  const mergedProps: Dict = {};
  const required: string[] = [];
  const allOf = Array.isArray(schema["allOf"]) ? schema["allOf"] : [];
  for (const member of allOf) {
    const m = flattenSchema(spec, member, seen);
    if (isDict(m["properties"])) Object.assign(mergedProps, m["properties"]);
    if (Array.isArray(m["required"])) required.push(...(m["required"] as string[]));
  }
  // Keep any properties/required declared alongside the allOf.
  if (isDict(schema["properties"])) Object.assign(mergedProps, schema["properties"]);
  if (Array.isArray(schema["required"])) required.push(...(schema["required"] as string[]));
  const uniqueRequired = [...new Set(required)].sort(byCodePoint);
  return { type: "object", properties: mergedProps, required: uniqueRequired };
}

// ---------------------------------------------------------------- params

function paramType(schema: Dict): string {
  const t = schema["type"];
  if (Array.isArray(t)) {
    const first = t.find((x) => x !== "null");
    return typeof first === "string" ? first : "string";
  }
  return typeof t === "string" ? t : "string";
}

/**
 * `_non_empty` from the reference: a non-empty string, OR any non-string that is not
 * null/undefined (numbers, booleans, arrays, objects all qualify).
 */
function nonEmpty(v: unknown): boolean {
  if (typeof v === "string") return v.trim() !== "";
  return v !== null && v !== undefined;
}

/** Pick the JSON media object from an OpenAPI `content` map, matching the reference's `or`. */
function jsonMedia(content: Dict): unknown {
  const aj = content["application/json"];
  if (pyTruthy(aj)) return aj;
  for (const [k, v] of Object.entries(content)) {
    if (k.toLowerCase().includes("json")) return v;
  }
  return undefined;
}

/** Build one `WireParam` from a resolved parameter / property schema. */
function wireParam(
  spec: Dict,
  name: string,
  schemaIn: unknown,
  required: boolean,
  description?: unknown,
  example?: unknown,
): WireParam {
  const schema = isDict(schemaIn) ? flattenSchema(spec, schemaIn) : {};
  const wp: Record<string, unknown> = { name, type: paramType(schema) };
  if (required) wp["required"] = true;
  if (Array.isArray(schema["enum"]) && schema["enum"].length > 0) wp["values"] = schema["enum"];
  const ex = example !== undefined && example !== null ? example : schema["example"];
  if (ex !== undefined && ex !== null) wp["example"] = ex;
  if (nonEmpty(description)) {
    wp["description"] = typeof description === "string" ? description.trim() : description;
  } else if (isNonEmptyStr(schema["description"])) {
    wp["description"] = (schema["description"] as string).trim();
  }
  for (const k of CONSTRAINT_KEYS) {
    if (k in schema && schema[k] !== null && schema[k] !== undefined) wp[k] = schema[k];
  }
  // One level of array-item / object fields, matching WireField. `paramType` rather than
  // `schema.type`, so an object declared as `type: [object, "null"]` keeps its fields.
  const item = isDict(schema["items"]) ? flattenSchema(spec, schema["items"]) : undefined;
  const sub = pyTruthy(item)
    ? (item as Dict)
    : paramType(schema) === "object"
      ? schema
      : undefined;
  if (sub && isDict(sub["properties"])) {
    const req = new Set(Array.isArray(sub["required"]) ? (sub["required"] as string[]) : []);
    const fields: WireField[] = [];
    for (const [fname, fschema] of Object.entries(sub["properties"] as Dict)) {
      const fs = flattenSchema(spec, fschema);
      const f: Record<string, unknown> = { name: fname, type: paramType(fs) };
      if (req.has(fname)) f["required"] = true;
      if (Array.isArray(fs["enum"]) && fs["enum"].length > 0) f["values"] = fs["enum"];
      // What a caller needs to fill the field in: shipped indexes carry both on nested fields.
      if (fs["example"] !== undefined && fs["example"] !== null) f["example"] = fs["example"];
      if (isNonEmptyStr(fs["description"])) f["description"] = (fs["description"] as string).trim();
      // The same constraints a top-level parameter carries. The server checks them on a nested
      // value before the call leaves, exactly as it does one level up.
      for (const k of CONSTRAINT_KEYS) {
        if (k in fs && fs[k] !== null && fs[k] !== undefined) f[k] = fs[k];
      }
      fields.push(f as unknown as WireField);
    }
    if (fields.length > 0) wp["fields"] = fields;
  }
  return wp as unknown as WireParam;
}

/**
 * `[path_params, query]` as WireParam lists. Operation parameters override path-item ones that
 * share a `(name, location)`; first-seen order is preserved (path-item first), last value wins.
 */
function collectParams(spec: Dict, op: Dict, pathItem: Dict): [WireParam[], WireParam[]] {
  const byKey = new Map<string, Dict>();
  const order: string[] = [];
  const sources = [
    Array.isArray(pathItem["parameters"]) ? pathItem["parameters"] : [],
    Array.isArray(op["parameters"]) ? op["parameters"] : [],
  ];
  for (const src of sources) {
    for (const raw of src) {
      const prm = resolveRef(spec, raw);
      if (!isDict(prm) || (prm["in"] !== "path" && prm["in"] !== "query")) continue;
      const name = prm["name"];
      if (typeof name !== "string" || name === "") continue;
      const key = `${prm["in"]}\u0000${name}`;
      if (!byKey.has(key)) order.push(key);
      byKey.set(key, prm);
    }
  }
  const pathParams: WireParam[] = [];
  const query: WireParam[] = [];
  for (const key of order) {
    const prm = byKey.get(key)!;
    const wp = wireParam(
      spec,
      prm["name"] as string,
      pyTruthy(prm["schema"]) ? prm["schema"] : {},
      Boolean(prm["required"]) || prm["in"] === "path",
      prm["description"],
      prm["example"],
    );
    (prm["in"] === "path" ? pathParams : query).push(wp);
  }
  return [pathParams, query];
}

/** The request body as a WireParam list, from the JSON request body schema. */
function collectBody(spec: Dict, op: Dict): WireParam[] {
  const rb = op["requestBody"] ? resolveRef(spec, op["requestBody"]) : undefined;
  if (!isDict(rb)) return [];
  const content = isDict(rb["content"]) ? (rb["content"] as Dict) : {};
  const media = jsonMedia(content);
  if (!isDict(media)) return [];
  const schema = flattenSchema(spec, pyTruthy(media["schema"]) ? media["schema"] : {});
  const props = schema["properties"];
  if (!isDict(props)) return [];
  const required = new Set(Array.isArray(schema["required"]) ? (schema["required"] as string[]) : []);
  return Object.entries(props).map(([name, pschema]) =>
    wireParam(spec, name, pschema, required.has(name)),
  );
}

/**
 * Mark the parameters named by `x-agents.accepts-null` with `accepts_null: true`.
 *
 * A name is looked up among the body fields, then the query parameters; `field.child` names a
 * field one level inside a body field. A name that matches nothing fails the build: the key is
 * an explicit opt-in, so a misspelt entry would otherwise leave the API's null unreachable
 * without a word.
 */
export function applyAcceptsNull(where: string, names: string[], query: WireParam[], body: WireParam[]): void {
  for (const entry of names) {
    const parts = entry.split(".");
    const fail = (why: string): never => {
      throw new TransformError(`operation ${where}: x-agents.accepts-null names ${JSON.stringify(entry)}, ${why}`);
    };
    if (parts.length > 2 || parts.some((part) => part === "")) {
      fail("but an entry is a parameter name or `field.child` (one level)");
    }
    const [head, child] = parts;
    const param =
      body.find((p) => p.name === head) ?? (child === undefined ? query.find((p) => p.name === head) : undefined);
    if (!param) fail(child === undefined ? "which is not a body field or query parameter" : "whose first part is not a body field");
    if (child === undefined) {
      (param as unknown as Dict)["accepts_null"] = true;
      continue;
    }
    const field = (param!.fields ?? []).find((f) => f.name === child);
    if (!field) fail(`but ${JSON.stringify(head)} has no field ${JSON.stringify(child)}`);
    (field as unknown as Dict)["accepts_null"] = true;
  }
}

// ---------------------------------------------------------------- responses & schema table

/**
 * Return a copy of `node` with every internal `#/components/schemas/X` `$ref` rewritten to the
 * index's `{$schema: "X"}`, pulling X (and its transitive deps) into `schemasOut` in the same
 * rewritten form. This is what makes the emitted schema loadable: the loader resolves
 * `$schema` / `$response` against the product's own tables and leaves a raw OpenAPI `$ref`
 * dangling. A dependency is inserted into `schemasOut` before the schema that references it,
 * matching the reference's insertion order.
 */
function rewriteRefs(spec: Dict, node: unknown, schemasOut: Dict, seen: Set<string>): unknown {
  if (Array.isArray(node)) return node.map((x) => rewriteRefs(spec, x, schemasOut, seen));
  if (!isDict(node)) return node;
  const ref = node["$ref"];
  if (typeof ref === "string" && ref.startsWith("#/components/schemas/")) {
    const name = ref.split("/").pop()!;
    if (!(name in schemasOut) && !seen.has(name)) {
      seen.add(name); // mark before recursing so a self-reference terminates
      schemasOut[name] = rewriteRefs(spec, resolveRef(spec, { $ref: ref }), schemasOut, seen);
    }
    return { $schema: name };
  }
  const out: Dict = {};
  for (const [k, v] of Object.entries(node)) out[k] = rewriteRefs(spec, v, schemasOut, seen);
  return out;
}

/**
 * `[status, rawSchemaNode]` for the first declared 2xx response with a JSON schema, or
 * `[status, undefined]` / `[undefined, undefined]`. The schema is returned un-rewritten.
 */
function successSchema(spec: Dict, op: Dict): [string | undefined, Dict | undefined] {
  const responses = op["responses"];
  if (!isDict(responses)) return [undefined, undefined];
  for (const status of ["200", "201", "202", "204"]) {
    if (!(status in responses)) continue;
    const resp = resolveRef(spec, responses[status]);
    if (!isDict(resp)) return [status, undefined];
    const content = isDict(resp["content"]) ? (resp["content"] as Dict) : {};
    const media = jsonMedia(content);
    if (isDict(media) && isDict(media["schema"])) return [status, media["schema"] as Dict];
    return [status, undefined];
  }
  return [undefined, undefined];
}

/**
 * Every property name reachable from a (rewritten) schema node, at any depth, following
 * `$schema` references through the product `schemas` table with a cycle guard. Mirrors the
 * contract checker's resolver, so `returns` agrees with the 2xx schema by construction.
 */
function deepFieldNames(
  schemas: Dict,
  node: unknown,
  seen: ReadonlySet<string> = new Set(),
): string[] {
  const out: string[] = [];
  if (!isDict(node)) return out;
  if ("$schema" in node) {
    const key = node["$schema"] as string;
    if (seen.has(key)) return out;
    return deepFieldNames(schemas, schemas[key] ?? {}, new Set([...seen, key]));
  }
  const props = isDict(node["properties"]) ? (node["properties"] as Dict) : {};
  for (const [name, sub] of Object.entries(props)) {
    out.push(name);
    out.push(...deepFieldNames(schemas, sub, seen));
  }
  for (const key of ["items", "schema"]) {
    if (key in node) out.push(...deepFieldNames(schemas, node[key], seen));
  }
  const allOf = Array.isArray(node["allOf"]) ? node["allOf"] : [];
  for (const member of allOf) out.push(...deepFieldNames(schemas, member, seen));
  return out;
}

/**
 * `[responses, returns]`. The 2xx carries its ref-rewritten schema; error statuses are
 * description-only. `returns` is the de-duplicated all-depth field-name list of the rewritten
 * 2xx schema.
 */
function responsesBlock(
  spec: Dict,
  op: Dict,
  status: string | undefined,
  schema: Dict | undefined,
  schemasOut: Dict,
): [Dict, string[]] {
  const out: Dict = {};
  const returns: string[] = [];
  const declared = isDict(op["responses"]) ? (op["responses"] as Dict) : {};
  // Python's `if status and schema` treats an empty schema dict as false, so a 2xx declaring
  // `schema: {}` emits no entry at all. `pyTruthy` reproduces that; `schema &&` would not.
  if (status && pyTruthy(schema)) {
    const rewritten = rewriteRefs(spec, schema, schemasOut, new Set());
    const entry: Dict = { schema: rewritten };
    const desc = resolveRef(spec, declared[status]);
    if (isDict(desc) && isNonEmptyStr(desc["description"])) {
      entry["description"] = (desc["description"] as string).trim();
    }
    out[status] = entry;
    const seenNames = new Set<string>();
    for (const n of deepFieldNames(schemasOut, rewritten)) {
      if (!seenNames.has(n)) {
        seenNames.add(n);
        returns.push(n);
      }
    }
  }
  for (const [code, raw] of Object.entries(declared)) {
    if (code === status || !(code.startsWith("4") || code.startsWith("5"))) continue;
    const resp = resolveRef(spec, raw);
    if (isDict(resp) && isNonEmptyStr(resp["description"])) {
      out[code] = { description: (resp["description"] as string).trim() };
    }
  }
  return [out, returns];
}

// ---------------------------------------------------------------- shared with the validator

/**
 * The parameters this module binds for one operation. The validator calls the same function,
 * so a spec that validates is a spec this module can project: there is one resolution of
 * `$ref`, `allOf` and nested fields, not two.
 */
export function operationParams(
  spec: Dict,
  method: string,
  op: Dict,
  pathItem: Dict,
): { pathParams: WireParam[]; query: WireParam[]; body: WireParam[] } {
  const [pathParams, query] = collectParams(spec, op, pathItem);
  const body = BODY_METHODS.has(method.toUpperCase()) ? collectBody(spec, op) : [];
  return { pathParams, query, body };
}

/**
 * The page-size parameter of an operation that `paging` pages, else `undefined`: the operation
 * takes the product's size parameter AND its success response has a field at the cursor path.
 */
export function pageSizeParam(
  spec: Dict,
  op: Dict,
  query: WireParam[],
  paging: xa.PagingConvention,
): WireParam | undefined {
  const sizeParam = query.find((p) => p.name === paging.size);
  if (!sizeParam) return undefined;
  const [, schema] = successSchema(spec, op);
  return schemaHasPath(spec, schema, paging.cursor) ? sizeParam : undefined;
}

// ---------------------------------------------------------------- paging

/** True when `schema` (any `$ref` / `allOf` followed) declares a property at every step of `path`. */
function schemaHasPath(spec: Dict, schema: unknown, path: string[]): boolean {
  let node: unknown = schema;
  for (const segment of path) {
    const props = flattenSchema(spec, node)["properties"];
    if (!isDict(props) || !(segment in props)) return false;
    node = props[segment];
  }
  return true;
}

// ---------------------------------------------------------------- rate limit projection

function rateLimitBlock(resolved: xa.ResolvedOperation): Dict | undefined {
  const rl = resolved.rateLimit;
  const out: Dict = {};
  if (Object.keys(rl.endpoint).length > 0) out["endpoint"] = rl.endpoint;
  if (Object.keys(rl.product).length > 0) out["product"] = rl.product;
  if (rl.global !== null) out["global"] = rl.global;
  return Object.keys(out).length > 0 ? out : undefined;
}

// ---------------------------------------------------------------- capability + product

/** One capability-index entry for an mcp-enabled operation. */
function buildCapability(
  spec: Dict,
  resolved: xa.ResolvedOperation,
  pathItem: Dict,
  schemasOut: Dict,
  paging: xa.PagingConvention | undefined,
): Capability {
  // `mode` and `entity` are REQUIRED on `Capability` in types.ts (the consumer contract). The
  // reference omits them when unset; here we fail loud instead, so the transform never emits an
  // index the server's type would reject. A validated spec always declares both for an
  // mcp-enabled operation, so this only fires on an unvalidated spec.
  const where = `${resolved.method} ${resolved.path}`;
  if (!resolved.mode) {
    throw new TransformError(
      `operation ${where} is mcp-enabled but has no valid x-agents.mode (read|write|destructive)`,
    );
  }
  if (!resolved.entity) {
    throw new TransformError(`operation ${where} is mcp-enabled but has no x-agents.entity`);
  }

  const cap: Record<string, unknown> = {};
  if (resolved.capabilityName) cap["name"] = resolved.capabilityName;
  cap["method"] = resolved.method;
  cap["path"] = resolved.path;
  cap["mode"] = resolved.mode;
  cap["entity"] = resolved.entity;

  // A non-default host names the product host that serves this one capability.
  if (resolved.hostName && resolved.hostName !== "default") cap["host"] = resolved.hostName;

  const { pathParams, query, body } = operationParams(spec, resolved.method, resolved.operation, pathItem);
  applyAcceptsNull(where, resolved.acceptsNull, query, body);
  if (pathParams.length > 0) cap["path_params"] = pathParams;
  if (query.length > 0) cap["query"] = query;
  if (body.length > 0) cap["body"] = body;

  if (resolved.intent) cap["intent"] = resolved.intent;
  // Authored `x-agents` guidance wins. Without it the resolved description is the one line of
  // guidance, as before `guidance` could be authored.
  if (resolved.guidance) cap["guidance"] = resolved.guidance;
  else if (resolved.description) cap["guidance"] = [resolved.description];

  const [status, schema] = successSchema(spec, resolved.operation);
  const [responses, returns] = responsesBlock(spec, resolved.operation, status, schema, schemasOut);
  if (Object.keys(responses).length > 0) cap["responses"] = responses;
  if (returns.length > 0) cap["returns"] = returns;
  else cap["shape"] = "discovered";

  // Paginated: the operation takes the product's page-size parameter AND its success response
  // carries the product's next-page cursor (root `x-agents.paging`). Both come from the spec,
  // so nothing is inferred from names the product did not state.
  if (paging) {
    const sizeParam = pageSizeParam(spec, resolved.operation, query, paging);
    if (sizeParam) {
      cap["paginated"] = true;
      if (typeof sizeParam.maximum === "number") cap["max_page_size"] = sizeParam.maximum;
    }
  }

  const rl = rateLimitBlock(resolved);
  if (rl) cap["rate_limit"] = rl;
  return cap as unknown as Capability;
}

/** `base_url` and `hosts` for the product (one `us` URL per host name). */
function hostFields(root: Dict | undefined, usedHosts: Set<string>): Dict {
  const out: Dict = {};
  const hosts = isDict(root) ? root["hosts"] : undefined;
  if (!isDict(hosts)) return out;
  const def = hosts["default"];
  if (isDict(def) && isNonEmptyStr(def["us"])) out["base_url"] = def["us"];
  const named: Dict = {};
  for (const name of [...usedHosts].sort(byCodePoint)) {
    if (name === "default") continue;
    const regions = hosts[name];
    if (isDict(regions)) {
      let url: unknown = regions["us"];
      if (!isNonEmptyStr(url)) url = Object.values(regions).find((v) => isNonEmptyStr(v));
      if (isNonEmptyStr(url)) named[name] = url;
    }
  }
  if (Object.keys(named).length > 0) out["hosts"] = named;
  return out;
}

/** The non-empty strings of a list, trimmed. `[]` for anything that is not a list. */
function textList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => isNonEmptyStr(x)).map((x) => x.trim());
}

/**
 * The entity records for every entity an emitted capability uses, keyed by entity name.
 *
 * From root `x-agents.entities.<name>`: `description` and `aliases`, plus the authored
 * enrichment when it is there — `title`, `id-convention` (-> `id_convention`), `parents`,
 * `relations` (each `{entity, via}`) and `key-facts` (-> `key_facts`).
 *
 * `capabilities` is DERIVED, never authored: the name of every emitted capability whose
 * `entity` is this one, in the order the capabilities are emitted. `describeEntity` hands the
 * record back as it is, so this list is what a caller sees it can do with the entity. Built
 * here it is complete by construction and cannot drift from the capabilities themselves.
 */
function entitiesBlock(
  root: Dict | undefined,
  usedEntities: Set<string>,
  capabilities: Capability[],
): Record<string, EntityDoc> {
  const table = xa.rootEntities(root);
  const out: Record<string, EntityDoc> = {};
  for (const name of [...usedEntities].sort(byCodePoint)) {
    const doc = table[name];
    const rec: Record<string, unknown> = { entity: name };
    if (isDict(doc)) {
      if (isNonEmptyStr(doc["title"])) rec["title"] = (doc["title"] as string).trim();
      if (isNonEmptyStr(doc["description"])) rec["description"] = (doc["description"] as string).trim();
      const aliases = textList(doc["aliases"]);
      if (aliases.length > 0) rec["aliases"] = aliases;
      if (isNonEmptyStr(doc["id-convention"])) {
        rec["id_convention"] = (doc["id-convention"] as string).trim();
      }
      const parents = textList(doc["parents"]);
      if (parents.length > 0) rec["parents"] = parents;
      if (Array.isArray(doc["relations"])) {
        const relations: { entity?: string; via?: string }[] = [];
        for (const raw of doc["relations"] as unknown[]) {
          if (!isDict(raw)) continue;
          const rel: { entity?: string; via?: string } = {};
          if (isNonEmptyStr(raw["entity"])) rel.entity = raw["entity"].trim();
          if (isNonEmptyStr(raw["via"])) rel.via = raw["via"].trim();
          if (rel.entity || rel.via) relations.push(rel);
        }
        if (relations.length > 0) rec["relations"] = relations;
      }
      const keyFacts = textList(doc["key-facts"]);
      if (keyFacts.length > 0) rec["key_facts"] = keyFacts;
    }
    const owned = capabilities.filter((c) => c.entity === name && isNonEmptyStr(c.name)).map((c) => c.name);
    if (owned.length > 0) rec["capabilities"] = owned;
    out[name] = rec as unknown as EntityDoc;
  }
  return out;
}

/** The `AuthScheme` keys of the registry contract, in the order they are emitted. */
const AUTH_KEYS = ["type", "in", "name", "scheme", "template", "token_url", "scopes"] as const;

/**
 * Root `x-agents.auth` as the index's `auth`: how calls to this product sign in. The block is
 * written in the registry's own `AuthScheme` shape, so its known keys are carried as they are.
 * `undefined` when unset or without a `type`, which leaves the server's default in force.
 */
function authBlock(root: Dict | undefined): Dict | undefined {
  const auth = isDict(root) ? root["auth"] : undefined;
  if (!isDict(auth) || !isNonEmptyStr(auth["type"])) return undefined;
  const out: Dict = {};
  for (const k of AUTH_KEYS) {
    if (k in auth && auth[k] !== null && auth[k] !== undefined) out[k] = auth[k];
  }
  return out;
}

export interface BuildOptions {
  product?: string;
  buildId?: string;
  version?: string;
}

export interface CapabilityIndexEnvelope {
  schema_version: number;
  version: string;
  build_id: string;
  [product: string]: unknown;
}

/** Build the full capability-index envelope for the mcp-enabled operations of `spec`. */
export function buildIndex(spec: unknown, opts: BuildOptions = {}): CapabilityIndexEnvelope {
  const { product, buildId, version = "0.1-xagents" } = opts;
  const root = xa.rootBlock(spec);
  const productKey = product ?? (isDict(root) ? root["product"] : undefined);
  if (!isNonEmptyStr(productKey)) {
    throw new TransformError("no product key: pass --product or set root x-agents.product");
  }

  const specDict: Dict = isDict(spec) ? spec : {};
  const pathItems = new Map<string, Dict>();
  for (const { method, path, item } of xa.iterOperations(spec)) {
    pathItems.set(`${method}\u0000${path}`, item);
  }

  const capabilities: Capability[] = [];
  const usedEntities = new Set<string>();
  const usedHosts = new Set<string>();
  const schemasOut: Dict = {};
  const paging = xa.pagingRule(root);
  if (paging === null) {
    throw new TransformError(
      "root x-agents.paging is malformed: it needs `size` (the page-size query parameter) and `cursor` (a JSON path into the response, e.g. /info/next)",
    );
  }
  for (const resolved of xa.resolvedOperations(spec, "mcp", true)) {
    const pathItem = pathItems.get(`${resolved.method}\u0000${resolved.path}`) ?? {};
    const cap = buildCapability(specDict, resolved, pathItem, schemasOut, paging);
    capabilities.push(cap);
    if (resolved.entity) usedEntities.add(resolved.entity);
    usedHosts.add(resolved.hostName);
  }

  capabilities.sort((a, b) =>
    byCodePoint(a.name && a.name !== "" ? a.name : a.path, b.name && b.name !== "" ? b.name : b.path),
  );

  const productObj: Record<string, unknown> = {};
  if (isDict(root) && isNonEmptyStr(root["title"])) productObj["title"] = root["title"];
  const info = isDict(spec) ? spec["info"] : undefined;
  // `summary` is REQUIRED on `ProductIndex` in types.ts. Root `x-agents.summary` is the text
  // written for agents; without it the spec's `info.description` stands in.
  const summary =
    isDict(root) && isNonEmptyStr(root["summary"])
      ? root["summary"]
      : isDict(info) && isNonEmptyStr(info["description"])
        ? info["description"]
        : undefined;
  if (summary === undefined) {
    throw new TransformError(
      `product ${JSON.stringify(productKey)} has no summary: set root x-agents.summary or the spec's info.description`,
    );
  }
  productObj["summary"] = summary.trim();
  const routingTerms = textList(isDict(root) ? root["routing-terms"] : undefined);
  if (routingTerms.length > 0) productObj["routing_terms"] = routingTerms;
  const auth = authBlock(root);
  if (auth) productObj["auth"] = auth;
  Object.assign(productObj, hostFields(root, usedHosts));
  productObj["capabilities"] = capabilities;
  productObj["entities"] = entitiesBlock(root, usedEntities, capabilities);
  if (Object.keys(schemasOut).length > 0) productObj["schemas"] = schemasOut;

  const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  return {
    schema_version: SUPPORTED_SCHEMA_VERSION,
    version,
    build_id: buildId ?? `xagents_${now}`,
    [productKey]: productObj as unknown as ProductIndex,
  };
}

/**
 * Lines describing per-region host info the current index schema cannot carry (any host with a
 * non-`us` region URL). Reported, not dropped silently.
 */
export function regionalHostReport(spec: unknown): string[] {
  const root = xa.rootBlock(spec);
  const hosts = isDict(root) ? root["hosts"] : undefined;
  const lines: string[] = [];
  if (!isDict(hosts)) return lines;
  for (const [name, regions] of Object.entries(hosts)) {
    if (!isDict(regions)) continue;
    const extra = Object.keys(regions).filter((r) => r !== "us");
    if (extra.length > 0) {
      lines.push(
        `host ${JSON.stringify(name)}: index carries only us=${JSON.stringify(regions["us"])}; ` +
          `dropped regions ${extra.sort(byCodePoint).join(", ")}`,
      );
    }
  }
  return lines;
}
