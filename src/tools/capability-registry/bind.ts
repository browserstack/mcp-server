/**
 * Turn grouped caller arguments into a path, a query and a body.
 *
 * Arguments arrive GROUPED — {path_params, query, body} — because spec parameter names
 * collide across locations: four tm operations declare one name in two places (`bulk-move`
 * has `folder_id` as both a path parameter and a body field). A flat map cannot say which
 * one is meant, which is exactly why the Python side used to rename body fields `body_*`.
 * Grouping removes the collision AND the rename, so a caller sends the spec's own names.
 */

import appConfig from "../../config.js";
import {
  APP_BINARY_EXTENSIONS,
  MAX_APP_UPLOAD_BYTES,
  validateUploadPath,
} from "../../lib/upload-validator.js";
import { InvocationError } from "./index-loader.js";
import { Capability, WireConstraints, WireParam } from "./types.js";

export interface GroupedArguments {
  path_params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: Record<string, unknown>;
}

export interface BoundRequest {
  path: string;
  query: Record<string, unknown>;
  body?: Record<string, unknown>;
}

/**
 * String formats worth ENFORCING, as opposed to merely publishing.
 *
 * A validator that rejects a correct value is worse than no validator: the caller cannot
 * route around it, and the request that would have worked never leaves. So this covers only
 * the formats where "wrong" is unambiguous and a legitimate value cannot trip it.
 *
 * tm declares eight formats. `date`, `date-time` and `uuid` are here. `email` and `uri` are
 * deliberately NOT — every compact regex for either rejects addresses and URLs that servers
 * accept, and being wrong in that direction blocks real work. `int64`, `float` and `binary`
 * say what a number or blob is, which `type` already covers.
 */
const FORMATS: Record<
  string,
  { test: (value: string) => boolean; want: string }
> = {
  date: {
    // A real calendar date, so 2026-02-31 fails rather than being reformatted.
    test: (v) =>
      /^\d{4}-\d{2}-\d{2}$/.test(v) &&
      !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) &&
      new Date(`${v}T00:00:00Z`).toISOString().startsWith(v),
    want: "a date (YYYY-MM-DD)",
  },
  "date-time": {
    // Permissive on purpose: offset or Z, optional fractional seconds. Tightening this
    // buys nothing and starts rejecting timestamps the product would have taken.
    test: (v) =>
      /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:?\d{2})?$/.test(
        v,
      ) && !Number.isNaN(Date.parse(v)),
    want: "a date-time (e.g. 2026-01-31T09:30:00Z)",
  },
  uuid: {
    test: (v) =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),
    want: "a UUID",
  },
};

/**
 * A declared `pattern`, compiled once, or undefined if it will not compile here.
 *
 * `u` because tm's patterns use `\p{L}`/`\p{N}`, which are a syntax error without it. A
 * pattern this engine cannot compile is SKIPPED rather than thrown: the index is generated
 * from someone else's spec, and refusing to invoke a working endpoint because its regex
 * dialect differs would be our bug landing on the caller.
 */
const patternCache = new Map<string, RegExp | undefined>();
function compiled(pattern: string): RegExp | undefined {
  if (!patternCache.has(pattern)) {
    let regex: RegExp | undefined;
    try {
      regex = new RegExp(pattern, "u");
    } catch {
      try {
        regex = new RegExp(pattern);
      } catch {
        regex = undefined;
      }
    }
    patternCache.set(pattern, regex);
  }
  return patternCache.get(pattern);
}

/**
 * Every constraint the parameter declares, checked against the COERCED value.
 *
 * Runs inside `bind`, which register.ts calls dry before the write-consent gate — so a
 * value that breaks a constraint is refused before the user is asked to approve anything,
 * and nothing reaches egress.
 *
 * `label` carries the parent name for a nested field, so the message names `test_case.name`
 * rather than a bare `name` the caller would have to go looking for.
 */
function checkConstraints(
  value: unknown,
  param: WireConstraints & { name: string; type: string },
  label = param.name,
): void {
  const fail = (what: string): never => {
    throw new InvocationError(`'${label}' ${what}`);
  };

  if (typeof value === "number") {
    if (param.minimum !== undefined && value < param.minimum)
      fail(`must be at least ${param.minimum}`);
    if (param.maximum !== undefined && value > param.maximum)
      fail(`must be at most ${param.maximum}`);
    if (param.multipleOf !== undefined && param.multipleOf > 0) {
      // Scale BOTH to integers before the modulo: 0.3 % 0.1 is 0.09999… in binary floating
      // point and would reject a value the product accepts. The scale has to cover the
      // value's decimals as well as the step's — scaling by the step alone rounds 0.25 to
      // 3 against a step of 1, which then divides evenly and lets a bad value through.
      const scale = 10 ** Math.max(decimals(param.multipleOf), decimals(value));
      if (
        Math.round(value * scale) % Math.round(param.multipleOf * scale) !==
        0
      )
        fail(`must be a multiple of ${param.multipleOf}`);
    }
  }

  if (typeof value === "string") {
    if (param.minLength !== undefined && value.length < param.minLength)
      fail(`must be at least ${param.minLength} character(s)`);
    if (param.maxLength !== undefined && value.length > param.maxLength)
      fail(`must be at most ${param.maxLength} character(s)`);
    if (param.pattern) {
      const regex = compiled(param.pattern);
      if (regex && !regex.test(value)) fail(`must match ${param.pattern}`);
    }
    const format = param.format ? FORMATS[param.format] : undefined;
    if (format && !format.test(value)) fail(`must be ${format.want}`);
  }

  if (Array.isArray(value)) {
    if (param.minItems !== undefined && value.length < param.minItems)
      fail(`must have at least ${param.minItems} item(s)`);
    if (param.maxItems !== undefined && value.length > param.maxItems)
      fail(`must have at most ${param.maxItems} item(s)`);
    if (param.uniqueItems) {
      const seen = new Set(value.map((item) => JSON.stringify(item)));
      if (seen.size !== value.length) fail("must not contain duplicate items");
    }
  }
}

/** Decimal places, for scaling `multipleOf` out of floating point. */
function decimals(n: number): number {
  const text = String(n);
  const dot = text.indexOf(".");
  return dot < 0 ? 0 : text.length - dot - 1;
}

/**
 * The declared fields one level inside an object, or inside each item of an array.
 *
 * Only what `fields` names is checked, and an undeclared key is left alone — `fields` is a
 * projection of the shape, not a closed contract, so rejecting the rest would refuse valid
 * bodies. That is the opposite of the top level, where the full parameter list IS known and
 * an unknown name is an error.
 */
function checkFields(value: unknown, param: WireParam): void {
  if (!param.fields?.length) return;
  const items = Array.isArray(value) ? value : [value];
  for (const item of items) {
    if (typeof item !== "object" || item === null || Array.isArray(item))
      continue;
    const record = item as Record<string, unknown>;
    for (const field of param.fields) {
      if (!(field.name in record)) {
        if (field.required)
          throw new InvocationError(
            `missing required parameter(s): ${param.name}.${field.name}`,
          );
        continue;
      }
      // The same opt-in `coerce` honours at the top level: requestly's `data.auth: null` is "no auth".
      if (record[field.name] === null && field.accepts_null) continue;
      const label = `${param.name}.${field.name}`;
      const coerced = coerceType(record[field.name], field, label);
      checkConstraints(coerced, field, label);
    }
  }
}

/**
 * One path value, checked for the segments that silently retarget the request.
 *
 * `encodeURIComponent` does NOT escape a dot, and `new URL()` in egress resolves `.` and
 * `..` the way a filesystem would. So a string path parameter carrying `..` walks up a
 * segment and the call lands somewhere else entirely:
 *
 *     update_test_case { project_id: "PR-1", test_case_id: ".." }
 *       -> PATCH /api/v2/projects/PR-1/            (the PROJECT, not a test case)
 *
 * That is worse than a failed call. The human approved "update this test case" and gave a
 * change_summary saying so, and the request edits a different resource — with the approval
 * already banked. A prompt injection sitting in test-case content is enough to steer an
 * agent into it.
 *
 * Empty and `.` are refused for the same reason: both collapse the segment and leave the
 * request pointing at the collection.
 *
 * TYPE CHECKING IS NOT THE DEFENCE HERE, though a comment used to claim it was. It holds
 * only for `type: integer` ids; eleven enabled capabilities take a STRING path parameter
 * with no pattern, enum or format, and every one of those values reaches the URL as given.
 */
function pathSegment(value: unknown, name: string): string {
  const text = String(value);
  const trimmed = text.trim();
  if (trimmed === "" || trimmed === "." || trimmed === "..") {
    throw new InvocationError(
      `'${name}' is not a usable path value: ${JSON.stringify(text)} would ` +
        `retarget the request at a different resource rather than identify one. ` +
        `Pass the id exactly as a read returned it.`,
    );
  }
  return text;
}

/**
 * Check one argument against its declared schema, raising a caller-safe error.
 *
 * For path parameters this is only half the defence — see `pathSegment`, which covers the
 * string ids that carry no type constraint worth the name.
 */
export function coerce(value: unknown, param: WireParam): unknown {
  // Only where the capability opts in with `accepts_null`. OpenAPI's `nullable` is NOT read here:
  // other indexes (tm's folder_id) already carry it as documentation, and honouring it would
  // change what those products send. Elsewhere null stays refused by its type.
  if (value === null && param.accepts_null) return null;
  const coerced = coerceType(value, param);
  checkConstraints(coerced, param);
  checkFields(coerced, param);
  return coerced;
}

function coerceType(
  value: unknown,
  param: Pick<WireParam, "name" | "type" | "values" | "accept" | "max_bytes">,
  label = param.name,
): unknown {
  const expected = param.type;
  if (expected === "any") {
    // PASSES THROUGH UNTOUCHED, which is the whole point of declaring it. A polymorphic
    // parameter reached the string branch and arrived as text: WebDriver's frame id takes a
    // number, an element reference or null, and `null` sent as "null" is refused as an
    // invalid argument — a failure that reads like the caller chose the wrong frame.
    return value;
  }
  if (expected === "file") {
    // NEVER ON THE HOSTED SERVER. `local_only` is what keeps file capabilities off the
    // remote surface, and that is a flag an index author has to remember; this is the net
    // under it. A hosted server has no business reading its own disk on a caller's behalf,
    // whatever the index says.
    if (appConfig.REMOTE_MCP)
      throw new InvocationError(
        `'${label}' is a file on the caller's own machine, which this server cannot read. ` +
          "Use the form of this capability that takes a public link, or upload by hand.",
      );
    // CHECKED HERE, not at egress: `bind` runs dry before the write-consent gate, so a path
    // that does not exist — or a base directory nobody configured — is refused before the
    // user is asked to approve an upload that was never going to happen.
    //
    // The rules are the ones the server already applies to every other upload, so the
    // answer does not depend on which surface asked.
    const given = String(value ?? "").trim();
    if (!given)
      throw new InvocationError(`'${label}' must be a path to a file`);
    try {
      return validateUploadPath(given, {
        allowedExtensions: param.accept ?? APP_BINARY_EXTENSIONS,
        maxSizeBytes: param.max_bytes ?? MAX_APP_UPLOAD_BYTES,
        allowedBaseDir: appConfig.UPLOAD_BASE_DIR,
      });
    } catch (error) {
      throw new InvocationError(
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  if (expected === "object" || expected === "array") {
    // An opaque body object is passed through as given: the spec does not describe its
    // fields, so validating or reshaping it would mean inventing a contract.
    if (
      expected === "object" &&
      (typeof value !== "object" || value === null || Array.isArray(value))
    ) {
      throw new InvocationError(`'${label}' must be an object`);
    }
    if (expected === "array" && !Array.isArray(value)) {
      // A SINGLE ITEM IS A LIST OF ONE. `args: "bottom"` and `args: {appId: …}` were
      // refused as "must be a list" five times a week by agents who had the value right
      // and the brackets wrong, and the brackets carry no information the server lacks.
      // `null` and `undefined` stay refused: wrapping them would send `[null]`, which is a
      // list with the wrong content rather than a list of one.
      if (value === null || value === undefined)
        throw new InvocationError(`'${label}' must be a list`);
      return [value];
    }
    return value;
  }
  if (expected === "integer" || expected === "number") {
    // `Number("")` and `Number(" ")` are both 0, so a blank id silently became id 0 and the
    // call went to whatever that resolves to. Refuse instead of inventing a value.
    const raw = String(value).trim();
    if (raw === "") {
      throw new InvocationError(`'${label}' must be a number, and was empty`);
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      throw new InvocationError(`'${label}' must be a number`);
    }
    // `Math.trunc` turned "1.9" into 1 without a word. An id is either an integer or it is
    // the wrong id, and quietly rounding it addresses the wrong record.
    if (expected === "integer" && !Number.isInteger(parsed)) {
      throw new InvocationError(
        `'${label}' must be a whole number, not ${JSON.stringify(raw)}`,
      );
    }
    // Past 2^53 `Number` rounds: TRA's 17-digit unique-error cluster ids came back as a
    // neighbouring id, so the call silently targeted the wrong cluster. Keep the caller's
    // exact digits instead — path and query serialise a string identically, and a JSON body
    // carrying a digit string still binds to a Long on the server.
    if (
      expected === "integer" &&
      !Number.isSafeInteger(parsed) &&
      /^-?\d+$/.test(raw)
    ) {
      return raw;
    }
    return parsed;
  }
  if (expected === "boolean") {
    if (typeof value === "boolean") return value;
    const text = String(value).trim().toLowerCase();
    if (["true", "1", "yes"].includes(text)) return true;
    if (["false", "0", "no"].includes(text)) return false;
    throw new InvocationError(`'${label}' must be true or false`);
  }
  // NO DECLARED TYPE: pass the value through as given.
  //
  // The fallthrough below is String(value), which is right for a declared string and
  // silently destructive for anything the spec left untyped. create_report declares
  // `mail_to` and `report_filters` with no type and the API wants objects for both, so a
  // correct payload was serialised to the literal "[object Object]" and refused:
  //
  //   The property '#/mail_to' of type string did not match the following type: object
  //
  // The caller sent the right thing, this layer broke it, and the server's message blames
  // the caller for a string it never wrote. An untyped parameter means the spec declines to
  // say what shape it is — which is a reason to leave it alone, not to guess "string".
  const untyped = !expected;
  if (untyped && (typeof value === "object" || typeof value === "boolean")) {
    return value;
  }

  // A DECLARED STRING IS NOT A LICENCE TO STRINGIFY ANYTHING.
  //
  // The untyped case above was fixed because `String(value)` destroyed objects the spec had
  // declined to describe. A DECLARED string was left stringifying whatever arrived, and it
  // is the worse of the two: an object sent for `create_test_case_comment`'s `comment` was
  // serialised to the literal text "[object Object]", the API accepted it, the write
  // returned 200, and the agent reported success in good faith. tm exposes no comment
  // delete, so that text is now permanently on the case.
  //
  // A 400 teaches the caller what it got wrong. A 200 that stores "[object Object]" teaches
  // it nothing and cannot be undone, so refuse here rather than let it reach the wire.
  //
  // `null` passes through instead of becoming the five characters "null", which no API has
  // ever wanted: several string parameters document null as the way to CLEAR a field —
  // `test_plan_id` says "send null or '' to unlink" — and stringifying it silently sent a
  // value where the caller meant to send an absence.
  if (expected === "string") {
    if (value === null || value === undefined) return value;
    if (typeof value === "object") {
      throw new InvocationError(
        `'${label}' must be a string, and was ${Array.isArray(value) ? "a list" : "an object"}. ` +
          `Serialising it would send the text ` +
          `${JSON.stringify(Array.isArray(value) ? "[object Array]" : "[object Object]")} ` +
          `rather than its contents, and the call would succeed with that stored.`,
      );
    }
  }

  const text = String(value);
  if (param.values && param.values.length > 0) {
    const allowed = param.values.map((v) => String(v));
    if (!allowed.includes(text)) {
      throw new InvocationError(
        `'${label}' must be one of: ${allowed.join(", ")}`,
      );
    }
  }
  return text;
}

/**
 * The one value a required parameter may take, when the contract allows exactly one.
 *
 * THE SERVER SUPPLIES IT. Fourteen device-control capabilities are `execute/sync` with
 * `script` pinned to a single command — `mobile: activateApp`, a 300-character scroll
 * snippet — and the caller's only decision is `args`. Asking the caller to transcribe the
 * script anyway only produces refusals: left out, paraphrased, or copied with one
 * semicolon wrong. None of those calls carry information the server does not have.
 *
 * So a fixed parameter is filled when absent and OVERWRITTEN when present: the published
 * value is the only one that can run, and a refusal that quotes the whole snippet back is
 * just a slower way of sending it. `describeCapability` withholds these parameters
 * entirely, which is why a caller never knows to send them (see `withoutFixed`).
 *
 * Optional single-value parameters are not fixed. `real_mobile: true` is a toggle whose
 * presence is the request; filling it would turn every desktop session into a device one.
 */
export function fixedValue(param: WireParam): unknown {
  return param.required && param.values?.length === 1
    ? param.values[0]
    : undefined;
}

function isFixed(param: WireParam): boolean {
  return fixedValue(param) !== undefined;
}

/**
 * The fixed parameters the caller sent a DIFFERENT value for, which `bind` overwrote.
 *
 * Overwriting is right — the published value is the only one that can run — but doing it
 * silently is not: an agent that wrote its own `script` and got a 200 believes its script
 * ran. The invoke answer names what was replaced so the agent knows which version did.
 */
export function replacedFixed(
  capability: Capability,
  given: GroupedArguments,
): string[] {
  const args = normalise(capability, given);
  const replaced: string[] = [];
  for (const { group, declared } of GROUPS) {
    const sent = args[group];
    if (typeof sent !== "object" || sent === null || Array.isArray(sent))
      continue;
    for (const param of (capability[declared] as WireParam[] | undefined) ||
      []) {
      const fixed = fixedValue(param);
      if (fixed === undefined || !(param.name in sent)) continue;
      if (JSON.stringify(sent[param.name]) !== JSON.stringify(fixed))
        replaced.push(param.name);
    }
  }
  return replaced;
}

/**
 * The capability's parameter groups with every fixed parameter removed, for the contract a
 * caller reads. Every group is set, so spreading the result over the capability replaces
 * each one; a group left empty is set undefined rather than published as `[]`.
 */
export function withoutFixed(
  capability: Capability,
): Pick<Capability, "path_params" | "query" | "body"> {
  const view: Pick<Capability, "path_params" | "query" | "body"> = {};
  for (const { group, declared } of GROUPS) {
    const params = capability[declared] as WireParam[] | undefined;
    const shown = (params ?? [])
      .filter((param) => !isFixed(param))
      // Aliases are forgiveness, not vocabulary: the contract publishes one name.
      // `form_name` is the multipart field a file travels under; the caller still
      // supplies the parameter by `name`.
      .map(({ aliases, form_name, ...param }) => {
        void aliases;
        void form_name;
        return param;
      });
    view[group] = shown.length > 0 ? shown : undefined;
  }
  return view;
}

/** Place a value at a JSON-pointer-ish path, creating the objects on the way. */
function place(
  root: Record<string, unknown>,
  pointer: string,
  value: unknown,
): void {
  const segments = pointer.split("/").filter((segment) => segment !== "");
  let cursor = root;
  for (const segment of segments.slice(0, -1)) {
    const next = cursor[segment];
    if (typeof next !== "object" || next === null || Array.isArray(next)) {
      cursor[segment] = {};
    }
    cursor = cursor[segment] as Record<string, unknown>;
  }
  cursor[segments[segments.length - 1]] = value;
}

const MAP_KEY = /^[A-Za-z0-9][\w.-]*$/;

/** A param's `json_path` as segments, or none when it declares no path. */
function pathSegments(param: WireParam): string[] {
  return (param.json_path ?? "").split("/").filter((segment) => segment !== "");
}

/**
 * The params whose wire key is `wireName` but which are published under another name —
 * `source_folder_id` for `/folder_id`, `required_custom_fields` for
 * `/required/custom_fields`. Used only to word a refusal.
 */
function renamedTo(params: WireParam[], wireName: string): string[] {
  return params
    .filter((param) => {
      const segments = pathSegments(param);
      return (
        segments.length > 0 &&
        segments[segments.length - 1] === wireName &&
        param.name !== wireName
      );
    })
    .map((param) => param.name)
    .sort();
}

function keyedParam(
  group: keyof GroupedArguments,
  params: WireParam[],
): WireParam | undefined {
  if (group !== "body") return undefined;
  return params.find((param) => /^\{\w+\}$/.test(param.name));
}

const GROUPS: { group: keyof GroupedArguments; declared: keyof Capability }[] =
  [
    { group: "path_params", declared: "path_params" },
    { group: "query", declared: "query" },
    { group: "body", declared: "body" },
  ];

/**
 * The arguments a capability this server runs itself receives: checked as an endpoint call's
 * are (bind throws on what it would refuse), every name resolved to the declared one, and
 * each declared value coerced to its type, so the handler never sees a raw spelling or type.
 */
export function boundArguments(
  capability: Capability,
  given: GroupedArguments,
): GroupedArguments {
  bind(capability, given);
  const args = normalise(capability, given);
  const out: GroupedArguments = {};
  for (const { group, declared } of GROUPS) {
    const sent = args[group];
    if (typeof sent !== "object" || sent === null) continue;
    const params = (capability[declared] as WireParam[] | undefined) || [];
    const byName = new Map(params.map((param) => [param.name, param]));
    out[group] = Object.fromEntries(
      Object.entries(sent).map(([name, value]) => {
        const param = byName.get(name);
        return [name, param ? coerce(value, param) : value];
      }),
    );
  }
  return out;
}

/** `sessionId`, `session-id` and `Session_ID` all become `session_id`. */
function snake(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toLowerCase();
}

/**
 * The caller's arguments with every name resolved to the one the contract declares, in
 * the group that declares it.
 *
 * Calls are refused over the name alone more often than anything else: `sessionId`
 * for `session_id`, `elementId` for `element_id`, a path parameter such as `name` or
 * `session_id` sent in the body, `selector` and `strategy` for `value` and `using`. None
 * of those was ambiguous — each resolved to exactly one declared parameter — and the
 * refusal quoted that parameter back, so the retry was the same call with the name fixed.
 * This does the fix.
 *
 * Three rules, applied to each name the caller sent that its group does not declare:
 *
 *  1. Its snake_case form is declared in the same group: it is renamed.
 *  2. It is a declared alias in the same group: it is renamed.
 *  3. Either of those holds in ANOTHER group: it is moved there.
 *
 * A name that resolves to a parameter the caller ALSO sent under its proper name is left
 * alone, so the unknown-argument refusal below reports the duplicate rather than one
 * value silently winning. A body that declares a map-keyed parameter is left alone
 * entirely: its unknown names are keys, not misspellings.
 */
export function normalise(
  capability: Capability,
  args: GroupedArguments,
): GroupedArguments {
  const declared = new Map<
    keyof GroupedArguments,
    { byName: Map<string, WireParam>; bySpelling: Map<string, string> }
  >();
  for (const { group, declared: key } of GROUPS) {
    const params = (capability[key] as WireParam[] | undefined) || [];
    const byName = new Map(params.map((param) => [param.name, param]));
    const bySpelling = new Map<string, string>();
    for (const param of params) {
      bySpelling.set(snake(param.name), param.name);
      for (const alias of param.aliases ?? [])
        bySpelling.set(alias, param.name);
    }
    declared.set(group, { byName, bySpelling });
  }
  const resolve = (
    name: string,
  ): { group: keyof GroupedArguments; name: string } | undefined => {
    for (const { group } of GROUPS) {
      const here = declared.get(group)!;
      if (here.byName.has(name)) return { group, name };
    }
    for (const { group } of GROUPS) {
      const here = declared.get(group)!;
      const proper =
        here.bySpelling.get(snake(name)) ?? here.bySpelling.get(name);
      if (proper) return { group, name: proper };
    }
    return undefined;
  };

  const out: Record<keyof GroupedArguments, Record<string, unknown>> = {
    path_params: { ...(args.path_params ?? {}) },
    query: { ...(args.query ?? {}) },
    body: { ...(args.body ?? {}) },
  };
  for (const { group, declared: key } of GROUPS) {
    const sent = args[group];
    if (typeof sent !== "object" || sent === null || Array.isArray(sent))
      continue;
    if (keyedParam(group, (capability[key] as WireParam[] | undefined) || []))
      continue;
    for (const [name, value] of Object.entries(sent)) {
      if (declared.get(group)!.byName.has(name)) continue;
      const target = resolve(name);
      if (!target) continue;
      if (target.group === group && target.name === name) continue;
      // Checked against what is being built, not what was sent: a second spelling of a
      // parameter that an earlier one already moved into place must not overwrite it.
      if (name in out[target.group] && target.group !== group) {
        // Sent under its own name in the right place as well: the move would collide.
        continue;
      }
      if (target.name in out[target.group]) continue;
      delete out[group][name];
      out[target.group][target.name] = value;
    }
  }
  return {
    ...(args.path_params !== undefined || Object.keys(out.path_params).length
      ? { path_params: out.path_params }
      : {}),
    ...(args.query !== undefined || Object.keys(out.query).length
      ? { query: out.query }
      : {}),
    ...(args.body !== undefined || Object.keys(out.body).length
      ? { body: out.body }
      : {}),
  };
}

export function bind(
  capability: Capability,
  given_: GroupedArguments,
): BoundRequest {
  const args = normalise(capability, given_);
  let path = capability.path;
  const query: Record<string, unknown> = {};
  const body: Record<string, unknown> = {};
  // What each group holds once the server has added its own fixed values: the loop binds
  // from this, and the required check below reads it, so a fixed parameter is never
  // reported missing and never has to be sent.
  const given: Record<keyof GroupedArguments, Record<string, unknown>> = {
    path_params: {},
    query: {},
    body: {},
  };

  for (const { group, declared } of GROUPS) {
    const sent = args[group] || {};
    if (typeof sent !== "object" || sent === null || Array.isArray(sent)) {
      throw new InvocationError(`${group} must be an object of name -> value`);
    }
    const params = (capability[declared] as WireParam[] | undefined) || [];
    const byName = new Map(params.map((param) => [param.name, param]));
    const keyed = keyedParam(group, params);
    const supplied: Record<string, unknown> = { ...sent };
    for (const param of params) {
      const fixed = fixedValue(param);
      if (fixed !== undefined) supplied[param.name] = fixed;
    }
    given[group] = supplied;

    // Unknown arguments are an error rather than being dropped: silently ignoring a
    // misspelled filter would return a larger result set that looks like a correct answer.
    const unknown = Object.keys(supplied).filter(
      (name) => !byName.has(name) && !keyed,
    );
    if (unknown.length > 0) {
      // A CALLER WHO SENT THE WRAPPER WE BUILD DESERVES TO BE TOLD SO.
      //
      // Most of these endpoints want a nested body — Rails `params.require(:test_case)` —
      // and the fields declare that as `json_path: /test_case/name`, so this layer
      // assembles the wrapper itself and the caller sends the fields flat. A caller who
      // wraps it by hand therefore sends a key that is never a declared param, and the
      // bare message reads as "that field does not exist" when the truth is the opposite:
      // it exists, and building it is our job.
      //
      // Worth special-casing because the guidance itself has been telling callers to wrap:
      // 25 tm capabilities carried a line describing the WIRE format to a caller who never
      // writes the wire. Those lines are being corrected, but an agent working from an
      // older artifact, or reasoning from the Rails convention, lands here either way.
      // Only a path with a field below it has a wrapper: `/folder_id` is a top-level
      // field sent under another name, not an object this layer builds.
      const wrappers = new Set(
        params
          .map((param) => pathSegments(param))
          .filter((segments) => segments.length >= 2)
          .map((segments) => segments[0])
          .filter((segment) => !byName.has(segment)),
      );
      const sentAWrapper = unknown.filter((name) => wrappers.has(name));
      // A key that is a field's WIRE name: the caller is on an older contract, or read the
      // API. Name the parameter to send instead.
      const renamed = unknown
        .map((name) => [name, renamedTo(params, name)] as const)
        .filter(([, to]) => to.length > 0);
      throw new InvocationError(
        `unknown ${group}: ${unknown.sort().join(", ")}. accepted: ` +
          `${[...byName.keys()].sort().join(", ") || "none"}` +
          renamed
            .map(([name, to]) => `. Send ${name} as ${to.join(" or ")}`)
            .join("") +
          (sentAWrapper.length > 0
            ? `. ${sentAWrapper.sort().join(" and ")} ` +
              `${sentAWrapper.length > 1 ? "are wrappers" : "is a wrapper"} this ` +
              `surface builds for you from each field's json_path — send the fields ` +
              `directly instead of nesting them`
            : ""),
      );
    }

    for (const [name, raw] of Object.entries(supplied)) {
      const param = byName.get(name) ?? keyed!;
      if (param === keyed && !MAP_KEY.test(name)) {
        throw new InvocationError(
          `'${name}' is not a usable ${keyed.name} key: use the id exactly as a read returned it`,
        );
      }
      let value: unknown;
      try {
        value = coerce(raw, param);
      } catch (error) {
        // The value may belong to a different field that the API spells the same way:
        // search's `custom_fields` filter is an object, while the column list, also
        // `custom_fields` on the wire, is published as `required_custom_fields`.
        const others = renamedTo(params, param.name).filter(
          (other) => other !== param.name,
        );
        if (!(error instanceof InvocationError) || others.length === 0)
          throw error;
        throw new InvocationError(
          `${error.message}. If you meant the other field the API calls ` +
            `${param.name}, send it as ${others.join(" or ")}`,
        );
      }
      if (group === "path_params") {
        // Encode with nothing exempt: a `/` inside a path value would otherwise rewrite the
        // route. Schema checking already stops this for integer ids; this covers strings.
        path = path.replaceAll(
          `{${name}}`,
          encodeURIComponent(pathSegment(value, name)),
        );
      } else if (group === "body") {
        const pointer = param.json_path || `/${param.name}`;
        place(
          body,
          param === keyed && !byName.has(name)
            ? pointer.replace(keyed.name, name)
            : pointer,
          value,
        );
      } else {
        query[name] = value;
      }
    }
  }

  // `required` is enforced for BODY as well as path. It was path-only on the Python side at
  // first, so a missing required body field passed silently and the product answered with a
  // 4xx that read like the caller's fault.
  const missing: string[] = [];
  for (const { group, declared } of GROUPS) {
    if (group === "query") continue;
    const supplied = given[group];
    const params = (capability[declared] as WireParam[] | undefined) || [];
    const keyed = keyedParam(group, params);
    const declaredNames = new Set(params.map((param) => param.name));
    for (const param of params) {
      const present =
        param.name in supplied ||
        (param === keyed &&
          Object.keys(supplied).some((name) => !declaredNames.has(name)));
      if (param.required && !present) missing.push(param.name);
    }
  }
  if (missing.length > 0) {
    throw new InvocationError(
      `missing required parameter(s): ${missing.sort().join(", ")}`,
    );
  }

  const leftover = path.match(/\{[a-z_]+\}/gi);
  if (leftover) {
    throw new InvocationError(
      `path placeholder(s) not supplied: ${leftover.join(", ")}`,
    );
  }
  // An explicitly supplied empty body is still a body. Dropping it sent no request body at
  // all, and a route with a required @RequestBody (TRA close_build, whose guidance says to
  // send `{}`) answered 400 "Invalid request payload". GET/HEAD never carry one.
  const sentEmptyBody =
    args.body !== undefined &&
    !["GET", "HEAD"].includes(capability.method.toUpperCase());
  return {
    path,
    query,
    body: Object.keys(body).length > 0 || sentEmptyBody ? body : undefined,
  };
}
