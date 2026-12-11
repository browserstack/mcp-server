import { apiClient } from "../../lib/apiClient.js";
import { fetchTokenTransport } from "../../lib/central-oauth.js";
import { mintCentralToken } from "../ask-browserstack/central-oauth.js";
import { atlasBaseUrl, authTokenUrl } from "../ask-browserstack/config.js";

/**
 * The user's false-positive learnings, kept in their Atlas memory (FP memory v2, ATA-1564).
 *
 * A learning is one pattern in the user's words: which elements, why the rule is wrong about
 * them, and the look-alikes that ARE real ("Not FP: …"). The accessibility API keeps the
 * entries that apply a learning to a rule on a site, linked by learning id. It cannot write
 * Atlas (Atlas takes a service's Basic credential on resolve only), so this server writes the
 * learning with the user's own minted token and joins the two when it reads.
 *
 * Learnings are per user: Atlas files them under the token's user, and only that user writes
 * them. With group memory, teammates on the same account read them (readTeamLearnings), so a
 * report shows a teammate's decision in their own words.
 */

/** The Atlas product and agent an FP learning is filed under; keeps them out of chat memory. */
export const FP_PRODUCT = "a11y";
export const FP_AGENT = "fp-review";
export const TITLE_MAX = 40;
export const TEXT_MAX = 200;

/** A read made while answering with issues must not hold them back for long. */
const ATLAS_TIMEOUT_MS = 8_000;

export interface Auth {
  username: string;
  password: string;
}

export interface FpLearning {
  id: string;
  title: string;
  text: string;
}

/** What Atlas answered to a write: the item, or its status and reason. */
export interface AtlasWrite {
  ok: boolean;
  status: number;
  item?: FpLearning;
  /** Atlas's own reason, e.g. "memory is full" or "looks like a credential". */
  message?: string;
  maxItems?: number;
}

/**
 * One minted token per request: each tool call builds its own `auth` object, so a token
 * memoised on it lives exactly as long as that call (remote MCP does not cache tokens across
 * calls, and one save or read makes several Atlas calls). A failed mint is not memoised.
 */
const tokens = new WeakMap<Auth, Promise<string>>();

async function headers(auth: Auth): Promise<Record<string, string>> {
  let token = tokens.get(auth);
  if (!token) {
    token = mintCentralToken(
      authTokenUrl(),
      { username: auth.username, accessKey: auth.password },
      // The Atlas read's own budget, not the 15s default: on a report the mint sits between
      // the accessibility read and the Atlas read, and a slow auth must not hold issues back.
      fetchTokenTransport(ATLAS_TIMEOUT_MS),
    );
    tokens.set(auth, token);
    token.catch(() => tokens.delete(auth));
  }
  return { Authorization: `Bearer ${await token}` };
}

function memoryUrl(path = ""): string {
  return `${atlasBaseUrl()}/api/memory${path}`;
}

function asLearning(item: Record<string, unknown>): FpLearning {
  return {
    id: String(item.id),
    title: String(item.title ?? ""),
    text: String(item.text ?? ""),
  };
}

function reason(body: unknown): string | undefined {
  const error = (body as { error?: unknown } | undefined)?.error;
  if (error && typeof error === "object") {
    const message = (error as { message?: unknown }).message;
    return typeof message === "string" ? message : undefined;
  }
  return typeof error === "string" ? error : undefined;
}

function maxItems(body: unknown): number | undefined {
  const details = (body as { error?: { details?: { max_items?: unknown } } })
    ?.error?.details;
  return typeof details?.max_items === "number" ? details.max_items : undefined;
}

/**
 * The user's FP learnings. Undefined when Atlas cannot be read (or memory is off for the
 * user): the caller then applies only what needs no learning.
 */
export async function listLearnings(
  auth: Auth,
): Promise<FpLearning[] | undefined> {
  try {
    const resp = await apiClient.get({
      url: memoryUrl(
        `/resolve?product=${FP_PRODUCT}&agent=${encodeURIComponent(FP_AGENT)}`,
      ),
      headers: await headers(auth),
      timeout: ATLAS_TIMEOUT_MS,
      raise_error: false,
    });
    if (!resp.ok || !Array.isArray(resp.data?.items)) return undefined;
    return (resp.data.items as Record<string, unknown>[])
      .filter((item) => item.product === FP_PRODUCT && item.agent === FP_AGENT)
      .map(asLearning);
  } catch {
    return undefined;
  }
}

/** `source` is Atlas's: stated when a person said it, learned when an agent decided alone. */
export async function createLearning(
  auth: Auth,
  learning: { title: string; text: string; source: "stated" | "learned" },
): Promise<AtlasWrite> {
  return write(() =>
    headers(auth).then((h) =>
      apiClient.post({
        url: memoryUrl(),
        headers: h,
        body: {
          product: FP_PRODUCT,
          agent: FP_AGENT,
          category: "usage",
          source: learning.source,
          title: learning.title,
          text: learning.text,
        },
        timeout: ATLAS_TIMEOUT_MS,
        raise_error: false,
      }),
    ),
  );
}

export async function updateLearning(
  auth: Auth,
  id: string,
  change: { title?: string; text?: string },
): Promise<AtlasWrite> {
  return write(() =>
    headers(auth).then((h) =>
      apiClient.patch({
        url: memoryUrl(`/${encodeURIComponent(id)}`),
        headers: h,
        body: { product: FP_PRODUCT, ...change },
        timeout: ATLAS_TIMEOUT_MS,
        raise_error: false,
      }),
    ),
  );
}

export async function deleteLearning(
  auth: Auth,
  id: string,
): Promise<AtlasWrite> {
  return write(() =>
    headers(auth).then((h) =>
      apiClient.delete({
        url: memoryUrl(`/${encodeURIComponent(id)}?product=${FP_PRODUCT}`),
        headers: h,
        timeout: ATLAS_TIMEOUT_MS,
        raise_error: false,
      }),
    ),
  );
}

/**
 * The Atlas memory agent for FP learnings (ATA-1564), behind one endpoint. A request with an
 * entry saves a learning the agent wrote with the user: Atlas decides where it goes (stored as
 * written, an existing one reused or merged, or none when the user's budget is full) and never
 * changes what it says. A request without one changes the user's learnings from their words.
 * Atlas's rules for FP learnings come from the a11y bundle (memory.yaml), never from here.
 * Where it does not answer, the save falls back to writing the learning as written. Sites are
 * the accessibility API's: Atlas never extends or changes the sites an entry holds on.
 */
export const AGENT_PATH = "/place";
/** Placing may call a model (with retries): longer than a plain write. */
const AGENT_TIMEOUT_MS = 30_000;
export const NOTES_MAX = 600;

/** How the user's entries (in the accessibility API) use one of their learnings. */
export interface LearningUsage {
  learningId: string;
  rules: string[];
  verdicts: string[];
  usedOnSites: string[];
  entries: number;
  /** The read was cut short: this learning may be used on more sites, by more entries. */
  countsAreAtLeast?: true;
}

export interface PlaceRequest {
  learning: { title: string; text: string };
  notes: string;
  source: "stated" | "learned";
  entry: Record<string, unknown>;
  usage: LearningUsage[];
  /**
   * Group memory: teammates' learnings on this rule and these sites, with who saved them (the
   * accessibility API knows names; Atlas does not). Atlas reads their text by id (same account
   * only) and answers ask, naming them in conflictsWith, when this learning says the opposite
   * about the same elements. Read-only: they are never reused, merged or changed.
   */
  teammates?: { id: string; savedBy?: string }[];
  /** Of those, the ones the user chose to go against: not asked about again. */
  overrides?: string[];
}

export type Placement =
  | {
      kind: "placed";
      action: "add" | "reuse" | "merge";
      item: FpLearning;
      reason?: string;
    }
  | { kind: "none"; reason?: string }
  /** conflictsWith: teammates' learnings this one contradicts (group memory). */
  | { kind: "ask"; question: string; conflictsWith?: string[] }
  /** Atlas's store guard refused the text (credentials, ids, contact data). */
  | { kind: "refused"; message?: string }
  /** Not deployed, failing or unreachable: the caller falls back to a plain write. */
  | { kind: "unavailable"; status: number; message?: string };

export interface RevisionChange {
  op: "update" | "delete";
  id: string;
  title?: string;
  text?: string;
}

export type Revision =
  | {
      kind: "done";
      changes: RevisionChange[];
      question?: string;
      summary?: string;
    }
  | { kind: "refused"; message?: string }
  | { kind: "unavailable"; status: number; message?: string };

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];
}

async function agentCall(
  auth: Auth,
  path: string,
  body: Record<string, unknown>,
): Promise<{ status: number; data: any } | { status: 0; message: string }> {
  try {
    const resp = await apiClient.post({
      url: memoryUrl(path),
      headers: await headers(auth),
      body: { product: FP_PRODUCT, agent: FP_AGENT, ...body },
      timeout: AGENT_TIMEOUT_MS,
      raise_error: false,
    });
    return { status: resp.status, data: resp.data };
  } catch (error) {
    return {
      status: 0,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function placeLearning(
  auth: Auth,
  request: PlaceRequest,
): Promise<Placement> {
  const resp = await agentCall(
    auth,
    AGENT_PATH,
    request as unknown as Record<string, unknown>,
  );
  if (resp.status === 422 && "data" in resp)
    return { kind: "refused", message: reason(resp.data) };
  if (resp.status !== 200 || !("data" in resp))
    return {
      kind: "unavailable",
      status: resp.status,
      message: "message" in resp ? resp.message : reason(resp.data),
    };
  const data = (resp.data ?? {}) as Record<string, unknown>;
  const action = data.action;
  const item = data.item as Record<string, unknown> | undefined;
  if (
    (action === "add" || action === "reuse" || action === "merge") &&
    item &&
    typeof item.id === "string"
  )
    return {
      kind: "placed",
      action,
      item: asLearning(item),
      reason: typeof data.reason === "string" ? data.reason : undefined,
    };
  if (action === "none")
    return {
      kind: "none",
      reason: typeof data.reason === "string" ? data.reason : undefined,
    };
  if (action === "ask" && typeof data.question === "string") {
    const conflictsWith = strings(data.conflictsWith);
    return {
      kind: "ask",
      question: data.question,
      ...(conflictsWith.length ? { conflictsWith } : {}),
    };
  }
  return { kind: "unavailable", status: 200, message: "unexpected answer" };
}

/** A teammate's learning, as a group memory read returns it. */
export interface TeamLearning extends FpLearning {
  userId?: string;
}

/** The most teammates' learnings one call asks for (Atlas's own limit); more are read in batches. */
export const TEAM_READ_MAX = 50;

/**
 * Teammates' FP learnings by id (group memory), for a report or a save that shows or checks
 * them: Atlas's list by ids (GET /api/memory?ids=), which returns only learnings of the caller's
 * own account in this product and agent, and none while the account's memory is off. An id it
 * does not return was deleted or is not the account's. More than TEAM_READ_MAX ids are read in batches, so every id
 * asked about is answered. Undefined when Atlas cannot be read: the teammates' decisions then
 * apply by their exact elements only.
 */
export async function readTeamLearnings(
  auth: Auth,
  ids: string[],
): Promise<Map<string, TeamLearning> | undefined> {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return new Map();
  const batches: string[][] = [];
  for (let i = 0; i < wanted.length; i += TEAM_READ_MAX)
    batches.push(wanted.slice(i, i + TEAM_READ_MAX));
  const read = await Promise.all(
    batches.map((batch) => teamBatch(auth, batch)),
  );
  if (read.some((items) => items === undefined)) return undefined;
  return new Map(read.flatMap((items) => [...items!]));
}

async function teamBatch(
  auth: Auth,
  wanted: string[],
): Promise<Map<string, TeamLearning> | undefined> {
  try {
    const query = new URLSearchParams({
      product: FP_PRODUCT,
      agent: FP_AGENT,
      ids: wanted.join(","),
    });
    const resp = await apiClient.get({
      url: memoryUrl(`?${query}`),
      headers: await headers(auth),
      timeout: ATLAS_TIMEOUT_MS,
      raise_error: false,
    });
    if (!resp.ok || !Array.isArray(resp.data?.items)) return undefined;
    const asked = new Set(wanted);
    return new Map(
      (resp.data.items as Record<string, unknown>[])
        .filter((item) => asked.has(String(item.id)))
        .map((item) => [
          String(item.id),
          {
            ...asLearning(item),
            // Atlas names the learning's owner author.
            ...(item.author != null ? { userId: String(item.author) } : {}),
          },
        ]),
    );
  } catch {
    return undefined;
  }
}

export async function reviseLearnings(
  auth: Auth,
  request: {
    brief: string;
    learning?: { title: string; text: string };
    learningId?: string;
    usage: LearningUsage[];
  },
): Promise<Revision> {
  const resp = await agentCall(auth, AGENT_PATH, request);
  if (resp.status === 422 && "data" in resp)
    return { kind: "refused", message: reason(resp.data) };
  if (resp.status !== 200 || !("data" in resp))
    return {
      kind: "unavailable",
      status: resp.status,
      message: "message" in resp ? resp.message : reason(resp.data),
    };
  const data = (resp.data ?? {}) as Record<string, unknown>;
  const ops = new Set(["update", "delete"]);
  const changes = (Array.isArray(data.changes) ? data.changes : [])
    .filter(
      (c): c is Record<string, unknown> =>
        !!c &&
        typeof c === "object" &&
        typeof (c as Record<string, unknown>).op === "string" &&
        ops.has((c as Record<string, unknown>).op as string) &&
        typeof (c as Record<string, unknown>).id === "string",
    )
    .map((c) => ({
      op: c.op as RevisionChange["op"],
      id: String(c.id),
      ...(typeof c.title === "string" ? { title: c.title } : {}),
      ...(typeof c.text === "string" ? { text: c.text } : {}),
    }));
  return {
    kind: "done",
    changes,
    ...(typeof data.question === "string" && data.question
      ? { question: data.question }
      : {}),
    ...(typeof data.summary === "string" ? { summary: data.summary } : {}),
  };
}

async function write(
  call: () => Promise<{ ok: boolean; status: number; data: unknown }>,
): Promise<AtlasWrite> {
  try {
    const resp = await call();
    if (resp.ok) {
      const data = resp.data as Record<string, unknown> | undefined;
      return {
        ok: true,
        status: resp.status,
        item: data && "id" in data ? asLearning(data) : undefined,
      };
    }
    return {
      ok: false,
      status: resp.status,
      message: reason(resp.data),
      maxItems: maxItems(resp.data),
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
