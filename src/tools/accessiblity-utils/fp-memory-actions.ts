import { apiClient } from "../../lib/apiClient.js";
import { getRegionalHost } from "../../lib/regional-host.js";
import logger from "../../logger.js";
import type { GroupedArguments } from "../capability-registry/bind.js";
import type { InvokeResult } from "../capability-registry/resolve.js";
import {
  type Auth,
  createLearning,
  deleteLearning,
  type FpLearning,
  type LearningUsage,
  listLearnings,
  NOTES_MAX,
  placeLearning,
  reviseLearnings,
  TEXT_MAX,
  TITLE_MAX,
  updateLearning,
} from "./fp-atlas.js";
import {
  accessibilityAuthHeader,
  type FpGroup,
  MAX_HOSTS,
} from "./fp-memory.js";

/**
 * The FP memory capabilities of web_accessibility that this server runs itself (FP memory v2,
 * ATA-1564), because each one spans the two stores: the entry in the accessibility API and the
 * learning in the user's Atlas memory, which only this server can write (with the user's own
 * minted token). invokeCapability still validates them, asks for consent on writes and records
 * them; only the call itself is replaced. Each answers in the shape invoke() does.
 */

export type LocalHandler = (
  args: GroupedArguments,
  auth: Auth,
) => Promise<InvokeResult>;

const A11Y_TIMEOUT_MS = 15_000;
/**
 * Hosting domains whose subdomains belong to different owners: under one of these, the owner
 * is the label before it (acme.github.io).
 */
const SHARED_SUFFIXES = [
  "github.io",
  "gitlab.io",
  "vercel.app",
  "netlify.app",
  "pages.dev",
  "workers.dev",
  "web.app",
  "firebaseapp.com",
  "appspot.com",
  "herokuapp.com",
  "onrender.com",
  "fly.dev",
  "azurewebsites.net",
  "azurestaticapps.net",
  "cloudfront.net",
  "amplifyapp.com",
  "myshopify.com",
  "wixsite.com",
  "wordpress.com",
  "blogspot.com",
  "webflow.io",
  "squarespace.com",
];

/**
 * The company a host belongs to, approximately its registrable domain: the last two labels, or
 * three under a two-letter country code's second level (shop.acme.co.uk → acme.co.uk) or a
 * shared hosting domain (acme.github.io). An IP address is only itself.
 */
export function company(host: string): string {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (/^[\d.]+$/.test(name) || name.includes(":")) return name;
  const labels = name.split(".");
  const shared = SHARED_SUFFIXES.find((suffix) => name.endsWith(`.${suffix}`));
  if (shared) return labels.slice(-(shared.split(".").length + 1)).join(".");
  const tld = labels[labels.length - 1] ?? "";
  const second = labels[labels.length - 2] ?? "";
  const short = ["co", "com", "org", "net", "gov", "ac", "edu"];
  return labels
    .slice(tld.length === 2 && short.includes(second) ? -3 : -2)
    .join(".");
}

/** The other hosts one entry may list (the accessibility API's MAX_SITES). */
const SITES_MAX = 20;
const NOT_FP = /not\s*fp\s*:/i;
const FULL =
  "The user's false-positive learnings are full and none fits this one: the decision was saved for this element only, without a learning. Tell the user; they can free room with revise_fp_learnings.";
const NO_MEMORY =
  "The learning could not be stored in the user's BrowserStack AI memory (it may be off for them): the decision was saved for this element only, without a learning. Tell the user.";

function answer(status: number, body: unknown): InvokeResult {
  return {
    ok: status >= 200 && status < 300,
    completed: true,
    http_response: { status, body },
  };
}

function refused(status: number, error: string, data: unknown = null) {
  return answer(status, { success: false, data, error: [error] });
}

/** Status 0: no answer (a timeout or a network error), so whether a write landed is unknown. */
const NO_ANSWER = 0;

async function a11y(
  method: "get" | "post",
  path: string,
  auth: Auth,
  body?: Record<string, unknown>,
): Promise<{ status: number; body: any }> {
  const url = `${getRegionalHost("accessibilityApi")}/api/fp-memory/v2${path}`;
  const headers = { Authorization: accessibilityAuthHeader(auth) };
  try {
    const resp =
      method === "get"
        ? await apiClient.get({
            url,
            headers,
            timeout: A11Y_TIMEOUT_MS,
            raise_error: false,
          })
        : await apiClient.post({
            url,
            headers: { ...headers, "Content-Type": "application/json" },
            body: body ?? {},
            timeout: A11Y_TIMEOUT_MS,
            raise_error: false,
          });
    return { status: resp.status, body: resp.data };
  } catch {
    logger.warn(
      `False-positive memory: no answer from the accessibility API (${method} ${path.split("?")[0]})`,
    );
    return {
      status: NO_ANSWER,
      body: {
        success: false,
        data: null,
        error: [
          "The accessibility API did not answer (timeout or network error).",
        ],
      },
    };
  }
}

/** An answer for an accessibility API read that failed: its own status and body, or a retry. */
function passThrough(resp: { status: number; body: any }): InvokeResult {
  return resp.status === NO_ANSWER || resp.status >= 500
    ? refused(
        503,
        "The user's saved decisions could not be read (the accessibility API did not answer), so nothing was changed. Retry.",
      )
    : answer(resp.status, resp.body);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A learning as the agent writes it, checked against Atlas's limits before anything is sent. */
function checkedLearning(
  value: unknown,
): { title: string; text: string } | string {
  const learning = (value ?? {}) as Record<string, unknown>;
  const title = text(learning.title);
  const body = text(learning.text).replace(/\s+/g, " ");
  if (!title || title.length > TITLE_MAX)
    return `learning.title must be 1-${TITLE_MAX} characters: '<rule> · <topic>'`;
  if (!body || body.length > TEXT_MAX)
    return `learning.text must be 1-${TEXT_MAX} characters (got ${body.length}): which elements, why the rule is wrong about them, and 'Not FP:' the real look-alikes`;
  return { title, text: body };
}

type Usage = LearningUsage[] & { partial?: boolean };

/**
 * How the user's entries use each of their learnings, for the memory agent to compare with;
 * `failed` with the API's answer when it cannot be read. Only groups with a learning are read,
 * so entries saved without one never crowd them out. `partial` marks a read the API cut short:
 * what is listed is right, but more may exist.
 */
async function learningUsage(
  auth: Auth,
): Promise<{ usage?: Usage; failed?: { status: number; body: any } }> {
  const resp = await a11y("get", "/memory?limit=100&learned=true", auth);
  if (resp.status !== 200 || !Array.isArray(resp.body?.data?.groups))
    return { failed: resp };
  const data = resp.body.data;
  const groups: FpGroup[] = data.groups;
  const byId = new Map<string, LearningUsage>();
  for (const group of groups) {
    if (!group.learningId) continue;
    const usage = byId.get(group.learningId) ?? {
      learningId: group.learningId,
      rules: [],
      verdicts: [],
      usedOnSites: [],
      entries: 0,
    };
    usage.rules = [...new Set([...usage.rules, group.ruleCode])];
    usage.verdicts = [...new Set([...usage.verdicts, group.verdict])];
    usage.usedOnSites = [
      ...new Set([...usage.usedOnSites, ...(group.sites ?? [])]),
    ];
    usage.entries += Number(group.entryCount) || 0;
    byId.set(group.learningId, usage);
  }
  const usage: Usage = [...byId.values()];
  if (data.truncated === true || Object.keys(data.moreByRule ?? {}).length)
    usage.partial = true;
  return { usage };
}

/** The entry as the memory agent sees it: what the learning is being saved for. */
/** A host as the accessibility API stores it: lowercased, without port; a bare host is kept. */
function siteOf(value: string): string {
  try {
    return new URL(
      value.includes("://") ? value : `https://${value}`,
    ).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function entryFor(body: Record<string, unknown>): Record<string, unknown> {
  return {
    ruleCode: text(body.ruleCode),
    verdict: text(body.verdict),
    scope: text(body.scope),
    // Compared with the hosts the accessibility API reports a learning used on, so in its form.
    site: siteOf(text(body.pageUrl)),
    sites: Array.isArray(body.sites)
      ? body.sites.map((h) => siteOf(String(h))).filter(Boolean)
      : [],
    allMySites: text(body.siteScope) === "all_my_sites",
    userStatement: text(body.userStatement),
    component: text(body.component),
    htmlSnippet: text(body.htmlSnippet).slice(0, 300),
  };
}

const NO_LEARNING_NEEDS_SNIPPET =
  "The decision cannot keep its learning (the user's learnings are full or unavailable), so it is saved for its element only, and that needs htmlSnippet. Resubmit with the issue's HTML_snippet.";

const MERGED_WITHOUT_NOT_FP =
  "The merged learning has no 'Not FP:' clause: the real look-alikes it named may be lost. Check it with the user and fix it with revise_fp_learnings.";

/** Write the learning as the agent wrote it: the path before the memory agent, and its fallback. */
async function storeAsWritten(
  auth: Auth,
  learning: { title: string; text: string },
): Promise<{
  item?: FpLearning;
  reused?: boolean;
  warning?: string;
  refusal?: InvokeResult;
}> {
  // The memory agent may have stored it before its reply was lost: link that one, never a twin.
  // It is not this save's to delete if the entry is then refused.
  const same = (await listLearnings(auth))?.find(
    (l) => l.title === learning.title && l.text === learning.text,
  );
  if (same) return { item: same, reused: true };
  const write = await createLearning(auth, { ...learning, source: "stated" });
  if (write.ok && write.item) return { item: write.item };
  if (write.status === 409 && /full/i.test(write.message ?? ""))
    return { warning: FULL };
  if (write.status === 422)
    return {
      refusal: refused(
        422,
        `The learning was refused: ${write.message ?? "invalid"}. Describe the pattern in words, without ids, URLs, selectors or personal data, and resubmit.`,
      ),
    };
  return { warning: NO_MEMORY };
}

/**
 * Save an entry. The agent wrote the learning with the user; the Atlas memory agent decides
 * where it goes (stored as written, an existing learning reused or merged, or none when the
 * user's learnings are full) and never changes what it says. Then the entry is saved, linked
 * to it. A learning added for an entry the accessibility API then refuses is deleted again.
 */
export const submit: LocalHandler = async (args, auth) => {
  const body = { ...(args.body ?? {}) } as Record<string, unknown>;
  const verdict = text(body.verdict);
  const notes = text(body.learningNotes).slice(0, NOTES_MAX);
  const warnings: string[] = [];
  let created: FpLearning | undefined;
  let learningId: string | undefined;
  let learningTitle: string | undefined;
  let placed: Record<string, unknown> | undefined;
  // Set below from what was decided, never passed through as the agent sent them.
  for (const key of [
    "learningTitle",
    "learningId",
    "noLearning",
    "learningNotes",
  ])
    delete body[key];

  if (verdict === "confirmed_real") {
    // The user said it is real: there is no pattern to keep, so no learning is spent on it.
    delete body.learning;
  } else if (body.learning === undefined) {
    return refused(
      422,
      "learning is required ({title, text}, written with the user) unless verdict is confirmed_real.",
    );
  } else if (text(body.source) === "agent_only") {
    // No person is present: the learning stays with the entry, pending, and moves to the
    // Atlas memory of the person who confirms it (confirm below).
    const learning = checkedLearning(body.learning);
    if (typeof learning === "string") return refused(422, learning);
    body.learning = learning;
  } else {
    const learning = checkedLearning(body.learning);
    if (typeof learning === "string") return refused(422, learning);
    delete body.learning;
    if (!NOT_FP.test(learning.text))
      warnings.push(
        "The learning has no 'Not FP:' clause naming similar elements that ARE real issues (write 'Not FP: none' if there are none); fix it with revise_fp_learnings if the user named any.",
      );
    const { usage, failed } = await learningUsage(auth);
    if (!usage) return passThrough(failed!);
    let placement = await placeLearning(auth, {
      learning,
      notes,
      source: "stated",
      entry: entryFor(body),
      usage,
    });
    // Atlas's answer is a model's: link only one of the user's own FP learnings (the
    // accessibility API then re-checks verdict, rule and site group). Anything else falls back
    // to storing as written. The entry's sites are the caller's: Atlas never changes them.
    if (placement.kind === "placed" && placement.action !== "add") {
      const id = placement.item.id;
      const own = (await listLearnings(auth))?.some((l) => l.id === id);
      if (!own)
        placement = {
          kind: "unavailable",
          status: 200,
          message: "chose a learning that is not the user's",
        };
    }
    if (placement.kind === "ask")
      return refused(
        422,
        `Memory agent: ${placement.question} Ask the user, then resubmit with their answer in learningNotes.`,
      );
    if (placement.kind === "refused")
      return refused(
        422,
        `The learning was refused: ${placement.message ?? "invalid"}. Describe the pattern in words, without ids, URLs, selectors or personal data, and resubmit.`,
      );
    if (placement.kind === "placed") {
      learningId = placement.item.id;
      learningTitle = placement.item.title;
      if (placement.action === "add") created = placement.item;
      placed = {
        action: placement.action,
        id: placement.item.id,
        title: placement.item.title,
        text: placement.item.text,
      };
      if (placement.action === "merge" && !NOT_FP.test(placement.item.text))
        warnings.push(MERGED_WITHOUT_NOT_FP);
    } else if (placement.kind === "none") {
      warnings.push(FULL);
    } else {
      // The memory agent is not there (yet): store the learning as written.
      const stored = await storeAsWritten(auth, learning);
      if (stored.refusal) return stored.refusal;
      if (stored.warning) warnings.push(stored.warning);
      if (stored.item) {
        if (!stored.reused) created = stored.item;
        learningId = stored.item.id;
        learningTitle = stored.item.title;
        placed = {
          action: stored.reused ? "reuse" : "add",
          id: stored.item.id,
          title: stored.item.title,
        };
      }
    }
    if (!learningId) {
      if (!text(body.htmlSnippet))
        return refused(422, NO_LEARNING_NEEDS_SNIPPET);
      body.noLearning = true;
    }
  }

  const post = async () => {
    const resp = await a11y("post", "/feedback", auth, {
      ...body,
      ...(learningId ? { learningId } : {}),
      ...(learningTitle ? { learningTitle } : {}),
    });
    // No answer: the save may or may not have landed, so keep any learning (a retry links it
    // again, and a repeated decision is answered as already saved).
    if (resp.status !== NO_ANSWER) return resp;
    if (learningId)
      logger.warn(
        `False-positive memory: save unknown, learning ${learningId} kept for the retry`,
      );
    return undefined;
  };
  let saved = await post();
  // The accessibility API re-checks every link (verdict, rule, site group) and may refuse the
  // learning the memory agent reused or merged; fall back once to the agent's own text, as
  // written. A merge already applied in Atlas stays: it only added to that learning.
  if (
    saved?.status === 422 &&
    (placed?.action === "reuse" || placed?.action === "merge") &&
    typeof body.learning === "undefined"
  ) {
    const own = checkedLearning(args.body?.learning);
    const stored =
      typeof own === "string" ? undefined : await storeAsWritten(auth, own);
    // The agent's own text may be the very learning just refused: never link it again.
    const usable =
      stored?.item && stored.item.id !== learningId ? stored.item : undefined;
    const retry = Boolean(usable || stored?.item || stored?.warning);
    if (retry && !usable && !text(body.htmlSnippet))
      return refused(422, NO_LEARNING_NEEDS_SNIPPET);
    if (retry) {
      // The refused learning is no longer linked: its merge warning no longer applies.
      const at = warnings.indexOf(MERGED_WITHOUT_NOT_FP);
      if (at >= 0) warnings.splice(at, 1);
      // The merge stays in Atlas (it only adds to that learning): say so, as nothing else will.
      if (placed?.action === "merge")
        warnings.push(
          `The memory agent updated the user's learning '${String(placed.title)}' (${String(placed.id)}) before this decision was saved under another one; it now reads: ${String(placed.text)}. Tell the user; they can change it with revise_fp_learnings.`,
        );
      if (usable) {
        if (!stored?.reused) created = usable;
        learningId = usable.id;
        learningTitle = usable.title;
        placed = {
          action: stored?.reused ? "reuse" : "add",
          id: usable.id,
          title: usable.title,
        };
      } else {
        // Memory is full or unavailable, or the only match is the learning just refused (used
        // on other sites or another rule): save the decision without a learning.
        warnings.push(
          stored?.warning ??
            "The matching learning could not back this decision (it is used on other sites or another rule), so it is saved for its element only.",
        );
        learningId = undefined;
        learningTitle = undefined;
        placed = undefined;
        body.noLearning = true;
      }
      saved = await post();
    }
  }
  if (!saved)
    return refused(
      503,
      "The accessibility API did not answer, so whether the decision was saved is unknown. Resubmit: if it was saved, the reply says so (alreadySaved).",
    );
  const ok = saved.status >= 200 && saved.status < 300;
  if (!ok && created) await deleteLearning(auth, created.id);
  if (!ok || !saved.body?.data) return answer(saved.status, saved.body);
  return answer(saved.status, {
    ...saved.body,
    data: {
      ...saved.body.data,
      ...(placed ? { learning: placed } : {}),
      warnings: [...(saved.body.data.warnings ?? []), ...warnings],
    },
  });
};

function withLearnings(
  groups: FpGroup[],
  learnings: FpLearning[] | undefined,
): Record<string, unknown>[] {
  const byId = new Map((learnings ?? []).map((l) => [l.id, l]));
  return groups.map((group) => {
    // The caller's Atlas memory holds only their own learnings: never label a teammate's
    // group with the caller's text, even when the ids match.
    const learning =
      group.learningId && group.savedByYou
        ? byId.get(group.learningId)
        : undefined;
    return {
      ...group,
      ...(learning ? { title: learning.title, learning: learning.text } : {}),
      ...(group.learningId && !learning
        ? {
            learningMissing: !group.savedByYou
              ? "a teammate's learning: it is in their memory, not readable here"
              : learnings
                ? "deleted: only its exact elements apply"
                : "could not be read",
          }
        : {}),
    };
  });
}

function hostsOf(query: Record<string, unknown>): string | undefined {
  const raw = [query.hosts, query.site]
    .flatMap((v) =>
      Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [],
    )
    .map((v) => String(v).trim())
    .filter(Boolean);
  return raw.length ? raw.slice(0, MAX_HOSTS).join(",") : undefined;
}

/**
 * A person confirms an entry an agent saved with no person present. Its learning (the pending
 * one, or the person's corrected one) is written to the person's Atlas memory and linked, so
 * the entry is theirs in full; without one it applies to its own element only.
 */
export const confirm: LocalHandler = async (args, auth) => {
  const id = text(args.path_params?.id);
  const body = (args.body ?? {}) as Record<string, unknown>;
  let created: FpLearning | undefined;
  let learningId = text(body.learningId) || undefined;
  // Sent with the id: the accessibility API checks that a learning backing another rule names it.
  let learningTitle: string | undefined;
  if (body.learning !== undefined && learningId)
    return refused(
      422,
      "Send learning (the one the person approved) or learningId (one of their learnings), not both.",
    );
  if (learningId) {
    const learnings = await listLearnings(auth);
    if (!learnings)
      return refused(
        503,
        "The person's learnings could not be read, so learningId cannot be checked. Retry.",
      );
    learningTitle = learnings.find((l) => l.id === learningId)?.title;
    if (!learningTitle)
      return refused(
        422,
        `learningId ${learningId} is not one of the person's false-positive learnings; list them with get_fp_learnings.`,
      );
  }
  if (body.learning !== undefined) {
    const learning = checkedLearning(body.learning);
    if (typeof learning === "string") return refused(422, learning);
    const write = await createLearning(auth, { ...learning, source: "stated" });
    if (!write.ok || !write.item)
      return refused(
        write.status === 409 ? 409 : 503,
        write.status === 409
          ? `The user's learnings are full. Reuse one (learningId), or make room with revise_fp_learnings, then confirm again; or confirm without learning to keep it for its own element only.`
          : `The learning could not be saved to the user's BrowserStack AI memory (${write.message ?? `HTTP ${write.status}`}). Confirm without learning to keep it for its own element only.`,
      );
    created = write.item;
    learningId = created.id;
    learningTitle = created.title;
  }
  const resp = await a11y(
    "post",
    `/feedback/${encodeURIComponent(id)}/confirm`,
    auth,
    {
      ...(text(body.userStatement)
        ? { userStatement: text(body.userStatement) }
        : {}),
      ...(learningId ? { learningId } : {}),
      ...(learningId && learningTitle ? { learningTitle } : {}),
    },
  );
  if (resp.status === NO_ANSWER) {
    // It may have been confirmed: keep the learning, and have the retry link it, never a twin.
    if (created)
      logger.warn(
        `False-positive memory: confirm of ${id} unknown, learning ${created.id} kept`,
      );
    return refused(
      503,
      `The accessibility API did not answer, so whether ${id} was confirmed is unknown. Confirm again${created ? ` with learningId ${created.id} (the learning was saved), not learning` : ""}.`,
    );
  }
  if ((resp.status < 200 || resp.status >= 300) && created)
    await deleteLearning(auth, created.id);
  return answer(resp.status, resp.body);
};

/** Read the memory with each learning's own words. */
export const read: LocalHandler = async (args, auth) => {
  const query = (args.query ?? {}) as Record<string, unknown>;
  const params = new URLSearchParams();
  const rules = Array.isArray(query.ruleCodes)
    ? query.ruleCodes.join(",")
    : text(query.ruleCodes);
  if (rules) params.set("ruleCodes", rules);
  const hosts = hostsOf(query);
  if (hosts) params.set("hosts", hosts);
  if (text(query.include) === "team") params.set("include", "team");
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  const resp = await a11y("get", `/memory?${params}`, auth);
  if (resp.status !== 200 || !Array.isArray(resp.body?.data?.groups))
    return passThrough(resp);
  const groups = resp.body.data.groups as FpGroup[];
  const learnings = groups.some((g) => g.learningId)
    ? await listLearnings(auth)
    : [];
  return answer(200, {
    ...resp.body,
    data: { ...resp.body.data, groups: withLearnings(groups, learnings) },
  });
};

/** The API detaches a bounded batch per call; enough calls for the most entries a user can hold. */
const MAX_DETACH_CALLS = 10;

/**
 * Detach a deleted learning's entries, a batch per call, until none use it. An entry left
 * linked is harmless meanwhile: a read treats a learning Atlas no longer has as element-only.
 */
async function detachAll(
  auth: Auth,
  learningId: string,
): Promise<{ entries: number; error?: unknown }> {
  let entries = 0;
  for (let call = 0; call < MAX_DETACH_CALLS; call++) {
    const resp = await a11y(
      "post",
      `/learnings/${encodeURIComponent(learningId)}/detach`,
      auth,
    );
    if (resp.status !== 200)
      return { entries, error: resp.body?.error ?? `HTTP ${resp.status}` };
    entries += Number(resp.body?.data?.detachedEntries) || 0;
    // An API without remainingEntries detached them all in one call.
    if (!(Number(resp.body?.data?.remainingEntries) > 0)) return { entries };
  }
  return {
    entries,
    error: `entries still use it after ${MAX_DETACH_CALLS} batches`,
  };
}

/** Revoke an entry, and delete its learning when no other entry of the user uses it. */
export const revoke: LocalHandler = async (args, auth) => {
  const id = text(args.path_params?.id);
  const resp = await a11y(
    "post",
    `/feedback/${encodeURIComponent(id)}/revoke`,
    auth,
    { reason: args.body?.reason },
  );
  if (resp.status === NO_ANSWER)
    return refused(
      503,
      `The accessibility API did not answer, so whether ${id} was revoked is unknown. Revoke it again: an entry already revoked says so.`,
    );
  const data = resp.body?.data;
  if (resp.status !== 200 || !data?.learningOrphaned || !data.learningId)
    return answer(resp.status, resp.body);
  // Another save may have linked it since the revoke: delete it only if still unused.
  const { usage } = await learningUsage(auth);
  if (
    !usage ||
    usage.partial ||
    usage.some((u) => u.learningId === data.learningId)
  )
    return answer(200, {
      ...resp.body,
      data: { ...data, learningDeleted: false },
    });
  const deleted = await deleteLearning(auth, data.learningId);
  return answer(200, {
    ...resp.body,
    data: { ...data, learningDeleted: deleted.ok || deleted.status === 404 },
  });
};

/** The user's learnings, each with the sites, rules and verdicts its entries apply it on. */
export const list: LocalHandler = async (_args, auth) => {
  const learnings = await listLearnings(auth);
  if (!learnings)
    return refused(
      503,
      "The user's learnings could not be read from their BrowserStack AI memory; memory may be off for them.",
    );
  const { usage: read } = await learningUsage(auth);
  const usage = new Map((read ?? []).map((u) => [u.learningId, u]));
  const items = learnings.map((learning) => {
    if (!read) return { ...learning };
    const used = usage.get(learning.id);
    return {
      ...learning,
      usedOnSites: used?.usedOnSites ?? [],
      rules: used?.rules ?? [],
      verdicts: used?.verdicts ?? [],
      entries: used?.entries ?? 0,
    };
  });
  return answer(200, {
    success: true,
    data: {
      items,
      ...(read
        ? read.partial
          ? {
              usagePartial:
                "The user has more saved decisions than one read returns: the entries and sites shown are at least these, possibly more.",
            }
          : {}
        : {
            usageUnknown:
              "Where each learning is used could not be read from the user's saved decisions; do not edit a learning for a site until you know it is used there.",
          }),
    },
    error: null,
  });
};

/** Apply a change of sites to the entries that use a learning (the accessibility API owns them). */
async function changeSites(
  auth: Auth,
  id: string,
  change: { add?: string[]; remove?: string[] },
): Promise<Record<string, unknown>> {
  const resp = await a11y(
    "post",
    `/learnings/${encodeURIComponent(id)}/sites`,
    auth,
    { add: change.add ?? [], remove: change.remove ?? [] },
  );
  return resp.status === 200
    ? (resp.body?.data ?? {})
    : { error: resp.body?.error ?? `HTTP ${resp.status}` };
}

/**
 * addSites / removeSites as sent: hosts as the accessibility API stores them, without blanks or
 * repeats, at most SITES_MAX. A string is the refusal's text.
 */
function hostList(value: unknown, name: string): string[] | string {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((h) => typeof h !== "string"))
    return `${name} takes hosts, as strings (e.g. shop.example.com).`;
  const bad = value.filter((h: string) => h.trim() && !siteOf(h.trim()));
  if (bad.length) return `${name} has ${bad.join(", ")}, which is not a host.`;
  const hosts = [
    ...new Set(value.map((h: string) => siteOf(h.trim())).filter(Boolean)),
  ];
  if (hosts.length > SITES_MAX)
    return `${name} takes at most ${SITES_MAX} hosts.`;
  return hosts;
}

/**
 * A change of the sites one learning holds on, named by the agent (it has the conversation and
 * the learnings with the sites each is used on). Applied to the user's own entries in the
 * accessibility API; no model is involved. Hosts are added only within the same company as the
 * sites the learning is already used on.
 */
async function reviseSites(
  auth: Auth,
  learningId: string | undefined,
  add: string[],
  remove: string[],
): Promise<InvokeResult> {
  if (!learningId)
    return refused(
      422,
      "addSites and removeSites need learningId: the learning whose sites change (list them with get_fp_learnings).",
    );
  const both = add.filter((h) => remove.includes(h));
  if (both.length)
    return refused(
      422,
      `${both.join(", ")} is in both addSites and removeSites.`,
    );
  const { usage, failed } = await learningUsage(auth);
  if (!usage) return passThrough(failed!);
  const used = usage.find((u) => u.learningId === learningId);
  if (!used && usage.partial)
    return refused(
      409,
      `The user's saved decisions were read only in part and ${learningId} is not among them, so its sites could not be checked; nothing was changed.`,
    );
  if (!used)
    return refused(
      404,
      `${learningId} is not used by any of the user's saved decisions; list their learnings with get_fp_learnings.`,
    );
  const ignored: string[] = [];
  const companies = new Set(
    used.usedOnSites.filter((h) => h !== "all my sites").map(company),
  );
  const added = add.filter((h) => companies.has(company(h)));
  if (added.length < add.length)
    ignored.push(
      `addSites of ${add.filter((h) => !added.includes(h)).join(", ")} on ${learningId} (another company's sites)`,
    );
  const changes: Record<string, unknown>[] = [];
  const unfinished: string[] = [];
  for (const [op, sites] of [
    ["addSites", added],
    ["removeSites", remove],
  ] as const) {
    if (!sites.length) continue;
    const entries = await changeSites(auth, learningId, {
      [op === "addSites" ? "add" : "remove"]: sites,
    });
    if (entries.error) unfinished.push(`${op} on ${learningId}`);
    changes.push({ op, id: learningId, sites, entries });
  }
  const done = changes.filter((c) => !(c.entries as { error?: unknown }).error);
  if (unfinished.length)
    logger.warn(
      `False-positive memory: site change half-applied: ${unfinished.join("; ")}`,
    );
  return answer(200, {
    success: unfinished.length === 0,
    data: {
      changes,
      ...(ignored.length
        ? {
            ignored: `Not applied in the user's saved decisions: ${ignored.join("; ")}.`,
          }
        : {}),
      ...(unfinished.length
        ? {
            unfinished: `Not finished in the user's saved decisions: ${unfinished.join("; ")}. Tell the user, and retry these.`,
          }
        : {}),
      summary: done.length
        ? `Changed the sites of ${learningId}: ${done.map((c) => `${c.op === "addSites" ? "added" : "removed"} ${(c.sites as string[]).join(", ")}`).join("; ")}.`
        : "No site was changed.",
    },
    error: null,
  });
}

/**
 * Widen, narrow, correct, merge or forget the user's learnings. A change of sites (addSites,
 * removeSites, with learningId) is applied to the user's entries in the accessibility API
 * directly. A change of what learnings say goes to the Atlas memory agent, which picks the
 * learnings and the change from the user's words (and uses the agent's new text verbatim when it
 * sends one); this server then detaches a forgotten learning's entries.
 */
export const revise: LocalHandler = async (args, auth) => {
  const body = (args.body ?? {}) as Record<string, unknown>;
  const brief = text(body.brief);
  if (brief.length < 10)
    return refused(
      422,
      "brief is required: what the user wants changed about their learnings, and why, in their words.",
    );
  let learning: { title: string; text: string } | undefined;
  if (body.learning !== undefined) {
    const checked = checkedLearning(body.learning);
    if (typeof checked === "string") return refused(422, checked);
    learning = checked;
  }
  const learningId = text(body.learningId) || undefined;
  const addSites = hostList(body.addSites, "addSites");
  if (typeof addSites === "string") return refused(422, addSites);
  const removeSites = hostList(body.removeSites, "removeSites");
  if (typeof removeSites === "string") return refused(422, removeSites);
  // Dispatched on what was sent, not on what survived normalization: blanks alone are no change.
  const sent = (v: unknown) =>
    Array.isArray(v) && v.some((h) => typeof h === "string" && h.trim());
  if (sent(body.addSites) || sent(body.removeSites)) {
    if (learning)
      return refused(
        422,
        "Change a learning's text and its sites in separate calls: send learning without addSites/removeSites.",
      );
    return reviseSites(auth, learningId, addSites, removeSites);
  }
  const { usage, failed } = await learningUsage(auth);
  if (!usage) return passThrough(failed!);
  // Read before the memory agent runs: a learning it forgets is gone from Atlas afterwards,
  // and its entries still need detaching.
  const listed = await listLearnings(auth);
  if (!listed)
    return refused(
      503,
      "The user's learnings could not be read from their BrowserStack AI memory, so nothing was changed. Retry.",
    );
  const mine = new Set(listed.map((l) => l.id));
  const revision = await reviseLearnings(auth, {
    brief,
    ...(learning ? { learning } : {}),
    ...(learningId ? { learningId } : {}),
    usage,
  });
  if (revision.kind === "refused")
    return refused(
      422,
      `The change was refused: ${revision.message ?? "invalid"}. Describe the pattern in words, without ids, URLs, selectors or personal data.`,
    );
  if (revision.kind === "unavailable") {
    // Until the memory agent is there, a rewrite the agent wrote itself is applied as given.
    if (!learningId || !learning)
      return refused(
        503,
        "Revising learnings from a description is not available yet. To rewrite one, resend with learningId and the new learning (title and text).",
      );
    if (!mine.has(learningId))
      return refused(
        422,
        `${learningId} is not one of the user's false-positive learnings; list them with get_fp_learnings.`,
      );
    const write = await updateLearning(auth, learningId, learning);
    if (!write.ok)
      return refused(
        write.status || 503,
        write.status === 404
          ? `${learningId} is not one of the user's learnings`
          : `The learning was not updated: ${write.message ?? `HTTP ${write.status}`}`,
      );
    return answer(200, {
      success: true,
      data: {
        changes: [{ op: "update", id: learningId, ...learning }],
        summary: "Rewrote the learning as given.",
      },
      error: null,
    });
  }
  if (!revision.changes.length && !revision.question)
    return refused(
      502,
      "The memory agent made no change and asked nothing, so the user's learnings are unchanged. Retry, describing the change in the user's words. To change the sites a learning holds on, resend with learningId and addSites or removeSites.",
    );
  // As on save, the memory agent's answer is a model's: act only on the user's own FP learnings.
  const ignored: string[] = [];
  const changes: Record<string, unknown>[] = [];
  const unfinished: string[] = [];
  for (const raw of revision.changes) {
    const change = { ...raw };
    if (!mine.has(change.id)) {
      ignored.push(
        `${change.op} on ${change.id} (not one of the user's learnings)`,
      );
      continue;
    }
    if (change.op === "delete") {
      // The learning is already gone from Atlas; its entries still need detaching.
      const detached = await detachAll(auth, change.id);
      if (detached.error !== undefined) {
        unfinished.push(`detaching the entries of ${change.id}`);
        changes.push({
          ...change,
          ...(detached.entries ? { detachedEntries: detached.entries } : {}),
          detachError: detached.error,
        });
      } else changes.push({ ...change, detachedEntries: detached.entries });
    } else changes.push({ ...change });
  }
  if (unfinished.length)
    logger.warn(
      `False-positive memory: revise half-applied: ${unfinished.join("; ")}`,
    );
  return answer(200, {
    success: unfinished.length === 0,
    data: {
      changes,
      ...(ignored.length
        ? {
            ignored: `Not applied in the user's saved decisions: ${ignored.join("; ")}.`,
          }
        : {}),
      ...(unfinished.length
        ? {
            unfinished: `Not finished in the user's saved decisions: ${unfinished.join("; ")}. Tell the user, and retry these.`,
          }
        : {}),
      ...(revision.summary ? { summary: revision.summary } : {}),
      ...(revision.question ? { question: revision.question } : {}),
      ...(changes.some((c) => c.op === "delete")
        ? {
            note: "Entries that used a forgotten learning now apply to their own element only; revoke them too if they no longer hold.",
          }
        : {}),
    },
    error: null,
  });
};

/** web_accessibility capabilities this server runs itself, by name. */
export const FP_LOCAL_HANDLERS: Record<string, LocalHandler> = {
  submit_false_positive_feedback: submit,
  confirm_false_positive_feedback: confirm,
  get_false_positive_memory: read,
  revoke_false_positive_feedback: revoke,
  get_fp_learnings: list,
  revise_fp_learnings: revise,
};
