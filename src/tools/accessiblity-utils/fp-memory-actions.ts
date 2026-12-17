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
  type Placement,
  readTeamLearnings,
  reviseLearnings,
  TEXT_MAX,
  TITLE_MAX,
  updateLearning,
} from "./fp-atlas.js";
import {
  accessibilityAuthHeader,
  type FpGroup,
  isTeammates,
  MAX_HOSTS,
} from "./fp-memory.js";
import {
  FP_V1_APPLY_NOTE,
  V1_PAGE_SIZE,
  v2NotEnabled,
} from "./fp-memory-v1.js";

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
  version: "v1" | "v2" = "v2",
): Promise<{ status: number; body: any }> {
  const url = `${getRegionalHost("accessibilityApi")}/api/fp-memory/${version}${path}`;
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
async function learningUsage(auth: Auth): Promise<{
  usage?: Usage;
  /** Each learning's entry ids, kept out of usage: usage is sent to the memory agent. */
  entryIdsOf?: Map<string, string[]>;
  failed?: { status: number; body: any };
}> {
  const resp = await a11y("get", "/memory?limit=100&learned=true", auth);
  if (resp.status !== 200 || !Array.isArray(resp.body?.data?.groups))
    return { failed: resp };
  const data = resp.body.data;
  const groups: FpGroup[] = data.groups;
  const byId = new Map<string, LearningUsage>();
  const entryIdsOf = new Map<string, string[]>();
  for (const group of groups) {
    if (!group.learningId) continue;
    entryIdsOf.set(group.learningId, [
      ...(entryIdsOf.get(group.learningId) ?? []),
      ...(Array.isArray(group.entryIds) ? group.entryIds : []),
    ]);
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
  const partial =
    data.truncated === true || Object.keys(data.moreByRule ?? {}).length > 0;
  // Said on each item too: the array's own flag is lost when it is sent as JSON, and the
  // memory agent passes each item's fields to its model as given.
  const usage: Usage = [...byId.values()].map((u) =>
    partial ? { ...u, countsAreAtLeast: true } : u,
  );
  if (partial) usage.partial = true;
  return { usage, entryIdsOf };
}

/** Teammates' learnings on a rule and sites, for the memory agent to check a new one against. */
interface TeamContext {
  ids: string[];
  savedBy: Map<string, string[]>;
  /** Each teammate's entry id with its learning's id: an override may name either. */
  learningOf: Map<string, string>;
  /** The read was cut short: the memory agent checked only some of the teammates' learnings. */
  partial: boolean;
  /** The read failed: the memory agent checked against no teammate's learning. */
  unread?: boolean;
}

/** Said with a save or confirmation the memory agent checked against only some teammates. */
const TEAM_CHECK_PARTIAL =
  "Teammates saved more decisions on this rule than could be read, so the memory agent checked this learning against only some of their learnings: it may contradict one it did not see. Say so if the user asks whether it agrees with their team.";

/** Said when teammates' learnings could not be read: unlike group memory off, a check was skipped. */
const TEAM_CHECK_SKIPPED =
  "Teammates' learnings could not be read just now, so the memory agent did not check this learning against them (the accessibility API still checked this element against teammates' decisions on it). Say so if the user asks whether it agrees with their team.";

/**
 * Remove a learning added for a decision the accessibility API refused. Its note when that could
 * not be confirmed: the learning stays in the user's memory and counts toward its limit.
 */
async function removeAdded(
  auth: Auth,
  added: FpLearning | undefined,
): Promise<Record<string, string>> {
  if (!added) return {};
  const removed = await deleteLearning(auth, added.id);
  if (removed.ok || removed.status === 404) return {};
  return {
    learningNotRemoved: `The learning '${added.title}' (${added.id}) was added to the user's memory for this decision and could not be removed after the refusal, so it still counts toward their memory. If the decision is not saved after all, forget it with revise_fp_learnings.`,
  };
}

/** The accessibility API's own ceiling on overrides. */
const MAX_OVERRIDES = 20;

/**
 * overrides as sent: strings, trimmed, without blanks or repeats, at most MAX_OVERRIDES. Both
 * the accessibility API and the memory agent get this list. A string is the refusal's text.
 */
function checkedOverrides(value: unknown): string[] | string {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string"))
    return "overrides takes teammates' decision or learning ids, as strings.";
  const ids = [
    ...new Set(value.map((id: string) => id.trim()).filter(Boolean)),
  ];
  if (ids.length > MAX_OVERRIDES)
    return `overrides takes at most ${MAX_OVERRIDES} ids.`;
  return ids;
}

/**
 * Group memory: teammates' learnings on this rule and these sites, so the memory agent can say
 * when the user's learning contradicts one. Read from the team view, which (unlike a report's
 * read) does not keep only a few teammates per rule, and still leaves out what the user overrode.
 * Undefined without group memory. A failed read is marked unread (no teammates to check), so the
 * reply can say the check was skipped; the accessibility API still checks the element.
 */
async function teamContext(
  auth: Auth,
  ruleCode: string,
  hosts: string[],
): Promise<TeamContext | undefined> {
  const params = new URLSearchParams({
    ruleCodes: ruleCode,
    include: "team",
    limit: "100",
  });
  if (hosts.length) params.set("hosts", hosts.slice(0, MAX_HOSTS).join(","));
  const resp = await a11y("get", `/memory?${params}`, auth);
  const data = resp.body?.data;
  // Unread only when the API did not answer or failed (5xx): a 4xx (no access, say) means no
  // team view to check, as group memory off does, and must not warn about teammates.
  if (resp.status === NO_ANSWER || resp.status >= 500)
    return {
      ids: [],
      savedBy: new Map(),
      learningOf: new Map(),
      partial: false,
      unread: true,
    };
  if (resp.status !== 200 || data?.groupMemory !== true) return undefined;
  const savedBy = new Map<string, string[]>();
  const learningOf = new Map<string, string>();
  for (const group of (data.groups ?? []) as FpGroup[]) {
    if (!group.learningId || group.savedByYou || !isTeammates(group)) continue;
    savedBy.set(group.learningId, [
      ...new Set([
        ...(savedBy.get(group.learningId) ?? []),
        ...(group.savedBy ?? []),
      ]),
    ]);
    for (const entryId of Array.isArray(group.entryIds) ? group.entryIds : [])
      learningOf.set(String(entryId), group.learningId);
  }
  const partial =
    data.truncated === true ||
    Boolean(
      (data.moreByRule as Record<string, number> | undefined)?.[ruleCode],
    );
  return { ids: [...savedBy.keys()], savedBy, learningOf, partial };
}

/**
 * The teammates' learnings overrides names, directly or through one of their decisions (an entry
 * id from the accessibility API's 409): the memory agent's part.
 */
function teamOverrides(
  body: Record<string, unknown>,
  team?: TeamContext,
): string[] {
  if (!team || !Array.isArray(body.overrides)) return [];
  const ids = (body.overrides as string[]).flatMap((id) =>
    team.savedBy.has(id) ? [id] : (team.learningOf.get(id) ?? []),
  );
  return [...new Set(ids)];
}

/** What the memory agent gets about teammates: their learnings, and the ones overridden. */
function teamFields(
  body: Record<string, unknown>,
  team?: TeamContext,
): { teammates?: { id: string; savedBy?: string }[]; overrides?: string[] } {
  if (!team?.ids.length) return {};
  return {
    teammates: team.ids.map((id) => {
      const by = team.savedBy.get(id)?.join(", ");
      return by ? { id, savedBy: by } : { id };
    }),
    overrides: teamOverrides(body, team),
  };
}

/**
 * The memory agent found the learning contradicts teammates' learnings: the save waits for the
 * user, who may go against them (overrides). 409, as the accessibility API answers a conflict.
 */
function teamConflict(
  placement: Extract<Placement, { kind: "ask" }>,
  team: TeamContext | undefined,
  /** How to go ahead once the user agrees: a pending entry is confirmed again, not saved anew. */
  retry = "save again",
): InvokeResult | undefined {
  const ids = (placement.conflictsWith ?? []).filter((id) =>
    team?.savedBy.has(id),
  );
  if (!ids.length) return undefined;
  return refused(
    409,
    `Memory agent: ${placement.question} This learning contradicts teammates' learnings (conflicts). Nothing was saved. Tell the user who decided what, and ask whether to keep theirs. Only after they say so in this conversation, ${retry} with overrides naming those learning ids: the teammates' decisions are then hidden from them on this rule and these sites.`,
    {
      conflicts: ids.map((learningId) => ({
        learningId,
        // A string, as in the accessibility API's own 409.
        savedBy: team?.savedBy.get(learningId)?.join(", "),
      })),
    },
  );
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
  // A merge the memory agent applied in Atlas: it stays whatever happens to the save.
  let merged: Record<string, unknown> | undefined;
  // Set below from what was decided, never passed through as the agent sent them.
  for (const key of [
    "learningTitle",
    "learningId",
    "noLearning",
    "learningNotes",
  ])
    delete body[key];
  const overrides = checkedOverrides(body.overrides);
  if (typeof overrides === "string") return refused(422, overrides);
  if (overrides.length) body.overrides = overrides;
  else delete body.overrides;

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
    const entry = entryFor(body);
    const [{ usage, failed }, team] = await Promise.all([
      learningUsage(auth),
      teamContext(auth, String(entry.ruleCode), [
        String(entry.site),
        ...(entry.sites as string[]),
      ]),
    ]);
    if (!usage) return passThrough(failed!);
    let placement = await placeLearning(auth, {
      learning,
      notes,
      source: "stated",
      entry,
      usage,
      ...teamFields(body, team),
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
      return (
        teamConflict(placement, team) ??
        refused(
          422,
          `Memory agent: ${placement.question} Ask the user, then resubmit with their answer in learningNotes.`,
        )
      );
    if (placement.kind === "refused")
      return refused(
        422,
        `The learning was refused: ${placement.message ?? "invalid"}. Describe the pattern in words, without ids, URLs, selectors or personal data, and resubmit.`,
      );
    if (placement.kind === "placed") {
      if (team?.partial) warnings.push(TEAM_CHECK_PARTIAL);
      if (team?.unread) warnings.push(TEAM_CHECK_SKIPPED);
      learningId = placement.item.id;
      learningTitle = placement.item.title;
      if (placement.action === "add") created = placement.item;
      placed = {
        action: placement.action,
        id: placement.item.id,
        title: placement.item.title,
        text: placement.item.text,
      };
      if (placement.action === "merge") merged = { ...placed };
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
  if (!ok) {
    // No decision entry was saved, but a merge the memory agent applied stays in Atlas: say so,
    // and say when a learning added for it could not be removed.
    const extra = {
      ...(await removeAdded(auth, created)),
      ...(merged
        ? {
            learningMerged: {
              ...merged,
              note: `The memory agent updated the user's learning '${String(merged.title)}' (${String(merged.id)}) before this decision was refused, and that change stays. Tell the user; they can change it with revise_fp_learnings.`,
            },
          }
        : {}),
    };
    if (!Object.keys(extra).length) return answer(saved.status, saved.body);
    return answer(saved.status, {
      ...(saved.body ?? { success: false, error: [] }),
      data: { ...(saved.body?.data ?? {}), ...extra },
    });
  }
  if (!saved.body?.data) return answer(saved.status, saved.body);
  return answer(saved.status, {
    ...saved.body,
    data: {
      ...saved.body.data,
      ...(placed ? { learning: placed } : {}),
      warnings: [...(saved.body.data.warnings ?? []), ...warnings],
    },
  });
};

/**
 * team: teammates' learnings with group memory (null when Atlas could not read them); undefined
 * without it, when a teammate's learning is in their memory only.
 */
function withLearnings(
  groups: FpGroup[],
  learnings: FpLearning[] | undefined,
  team?: Map<string, FpLearning> | null,
): Record<string, unknown>[] {
  const byId = new Map((learnings ?? []).map((l) => [l.id, l]));
  return groups.map((group) => {
    // The caller's Atlas memory holds only their own learnings: never label a teammate's
    // group with the caller's text, even when the ids match.
    // Teammates' learnings are read for their decisions only, as on a report: another user's
    // pending entry is not one.
    const teams = isTeammates(group) ? team : undefined;
    const learning = !group.learningId
      ? undefined
      : group.savedByYou
        ? byId.get(group.learningId)
        : teams?.get(group.learningId);
    return {
      ...group,
      ...(learning ? { title: learning.title, learning: learning.text } : {}),
      ...(group.learningId && !learning
        ? {
            learningMissing: !group.savedByYou
              ? teams === undefined
                ? "a teammate's learning: it is in their memory, not readable here"
                : teams === null
                  ? "a teammate's learning that could not be read"
                  : "deleted: only its exact elements apply"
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

const LEARNINGS_FULL_ON_CONFIRM =
  "The user's learnings are full. Reuse one (learningId), or make room with revise_fp_learnings, then confirm again; or confirm without learning to keep it for its own element only.";

/**
 * The memory agent places the learning a person approved for a pending entry, as for a save: one
 * of their learnings reused or merged, or stored as written, and checked against teammates'
 * learnings (group memory). A failed read of the entry or of the person's usage is refused (a
 * retry for an unanswered or failed read), so the check against teammates' is never skipped.
 * Empty when the agent is not there: the learning is then stored as written. The entry's sites
 * never change here.
 */
async function placeForConfirm(
  auth: Auth,
  id: string,
  learning: { title: string; text: string },
  body: Record<string, unknown>,
): Promise<{
  refusal?: InvokeResult;
  item?: FpLearning;
  action?: string;
  teamPartial?: boolean;
  teamUnread?: boolean;
}> {
  const read = await a11y("get", `/feedback/${encodeURIComponent(id)}`, auth);
  const saved = read.body?.data as Record<string, unknown> | undefined;
  if (read.status !== 200 || !saved) return { refusal: passThrough(read) };
  const entry = entryFor({
    ...saved,
    userStatement: text(body.userStatement) || saved.userStatement,
  });
  const [{ usage, failed }, team] = await Promise.all([
    learningUsage(auth),
    teamContext(
      auth,
      String(entry.ruleCode),
      [String(entry.site), ...(entry.sites as string[])].filter(Boolean),
    ),
  ]);
  if (!usage) return { refusal: passThrough(failed!) };
  const placement = await placeLearning(auth, {
    learning,
    notes: text(body.learningNotes).slice(0, NOTES_MAX),
    source: "stated",
    entry,
    usage,
    ...teamFields(body, team),
  });
  if (placement.kind === "ask")
    return {
      refusal:
        teamConflict(
          placement,
          team,
          `confirm ${id} again (the same pending entry; a new save does not confirm it)`,
        ) ??
        refused(
          422,
          `Memory agent: ${placement.question} Ask the person, then confirm again with their answer in learningNotes.`,
        ),
    };
  if (placement.kind === "refused")
    return {
      refusal: refused(
        422,
        `The learning was refused: ${placement.message ?? "invalid"}. Describe the pattern in words, without ids, URLs, selectors or personal data, and confirm again.`,
      ),
    };
  if (placement.kind === "none")
    return { refusal: refused(409, LEARNINGS_FULL_ON_CONFIRM) };
  if (placement.kind !== "placed") return {};
  if (placement.action !== "add") {
    // A model's answer: link only one of the person's own learnings.
    const own = (await listLearnings(auth))?.some(
      (l) => l.id === placement.item.id,
    );
    if (!own) return {};
  }
  return {
    item: placement.item,
    action: placement.action,
    teamPartial: team?.partial,
    teamUnread: team?.unread,
  };
}

/**
 * A person confirms an entry an agent saved with no person present. Its learning (the pending
 * one, or the person's corrected one) is placed in the person's Atlas memory by the memory agent
 * (or stored as written when it cannot be) and linked, so the entry is theirs in full; without
 * one it applies to its own element only. With group memory, a confirmation that contradicts
 * teammates' decisions waits for the person (overrides), as a save does.
 */
export const confirm: LocalHandler = async (args, auth) => {
  const id = text(args.path_params?.id);
  const body = { ...(args.body ?? {}) } as Record<string, unknown>;
  const overrides = checkedOverrides(body.overrides);
  if (typeof overrides === "string") return refused(422, overrides);
  body.overrides = overrides;
  const warnings: string[] = [];
  let created: FpLearning | undefined;
  // What the memory agent (or the fallback) did with the learning: the reply's learning.
  let placed:
    | { action: string; id: string; title?: string; text?: string }
    | undefined;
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
  const link = (item: FpLearning, action: string, isNew: boolean) => {
    if (isNew) created = item;
    learningId = item.id;
    learningTitle = item.title;
    placed = { action, id: item.id, title: item.title };
  };
  // A merge the memory agent applied in Atlas: it stays whatever happens to the confirmation.
  let merged: { id: string; title?: string; text?: string } | undefined;
  const mergeNotice = (m: NonNullable<typeof merged>, what: string) =>
    `The memory agent updated the person's learning '${String(m.title)}' (${m.id}) ${what}; it now reads: ${String(m.text)}. Tell them; they can change it with revise_fp_learnings.`;
  let approved: { title: string; text: string } | undefined;
  if (body.learning !== undefined) {
    const learning = checkedLearning(body.learning);
    if (typeof learning === "string") return refused(422, learning);
    approved = learning;
    const fromAgent = await placeForConfirm(auth, id, learning, body);
    if (fromAgent.refusal) return fromAgent.refusal;
    if (fromAgent.item) {
      const action = fromAgent.action ?? "add";
      link(fromAgent.item, action, action === "add");
      placed = { ...placed!, text: fromAgent.item.text };
      if (action === "merge") merged = placed;
      if (action === "merge" && !NOT_FP.test(fromAgent.item.text))
        warnings.push(MERGED_WITHOUT_NOT_FP);
      if (fromAgent.teamPartial) warnings.push(TEAM_CHECK_PARTIAL);
      if (fromAgent.teamUnread) warnings.push(TEAM_CHECK_SKIPPED);
    } else {
      // The memory agent is not there, or its reply was lost after it stored the learning: link
      // an identical one if there is one, never a twin.
      const stored = await storeAsWritten(auth, learning);
      if (stored.refusal) return stored.refusal;
      if (!stored.item)
        return refused(
          stored.warning === FULL ? 409 : 503,
          stored.warning === FULL
            ? LEARNINGS_FULL_ON_CONFIRM
            : "The learning could not be saved to the user's BrowserStack AI memory. Confirm without learning to keep it for its own element only.",
        );
      link(stored.item, stored.reused ? "reuse" : "add", !stored.reused);
    }
  }
  const post = () =>
    a11y("post", `/feedback/${encodeURIComponent(id)}/confirm`, auth, {
      ...(text(body.userStatement)
        ? { userStatement: text(body.userStatement) }
        : {}),
      ...(learningId ? { learningId } : {}),
      ...(learningId && learningTitle ? { learningTitle } : {}),
      ...(overrides.length ? { overrides } : {}),
    });
  const mergedOnFailure = () => ({
    learning: { action: "merge", ...merged! },
    warnings: [
      mergeNotice(
        merged!,
        "before this confirmation failed, and that change stays",
      ),
      ...(warnings.includes(MERGED_WITHOUT_NOT_FP)
        ? [MERGED_WITHOUT_NOT_FP]
        : []),
    ],
  });
  let resp = await post();
  // The accessibility API re-checks the link (verdict, rule, site group) and may refuse a learning
  // the memory agent reused or merged: store the approved text as written and confirm once more,
  // as a save does. A merge already applied in Atlas stays, and the reply says so.
  if (
    resp.status === 422 &&
    approved &&
    (placed?.action === "reuse" || placed?.action === "merge")
  ) {
    const refusedLearning = placed;
    const stored = await storeAsWritten(auth, approved);
    // Refused here too: the merge still stays in Atlas, so the reply still says what it changed.
    if (stored.refusal) {
      if (!merged) return stored.refusal;
      const body = (stored.refusal.http_response?.body ?? {}) as Record<
        string,
        any
      >;
      return answer(stored.refusal.http_response?.status ?? 422, {
        ...body,
        data: { ...(body.data ?? {}), ...mergedOnFailure() },
      });
    }
    const at = warnings.indexOf(MERGED_WITHOUT_NOT_FP);
    if (at >= 0) warnings.splice(at, 1);
    if (refusedLearning.action === "merge")
      warnings.push(
        mergeNotice(
          refusedLearning,
          "before this decision was confirmed under another one",
        ),
      );
    // The approved text may be the very learning just refused: never link it again.
    if (stored.item && stored.item.id !== refusedLearning.id) {
      link(stored.item, stored.reused ? "reuse" : "add", !stored.reused);
    } else {
      warnings.push(
        stored.warning ??
          "The matching learning could not back this decision (it is used on other sites or another rule), so it is confirmed for its element only.",
      );
      learningId = undefined;
      learningTitle = undefined;
      placed = undefined;
    }
    resp = await post();
  }
  if (resp.status === NO_ANSWER) {
    // It may have been confirmed: keep the learning, and have the retry link it, never a twin.
    if (created)
      logger.warn(
        `False-positive memory: confirm of ${id} unknown, learning ${created.id} kept`,
      );
    return refused(
      503,
      `The accessibility API did not answer, so whether ${id} was confirmed is unknown. Confirm again${created ? ` with learningId ${created.id} (the learning was saved), not learning` : ""}.`,
      merged ? mergedOnFailure() : null,
    );
  }
  const ok = resp.status >= 200 && resp.status < 300;
  const notRemoved = ok ? {} : await removeAdded(auth, created);
  // A failed confirmation still says what the merge changed: the person's learning stays changed.
  if (!ok && (merged || Object.keys(notRemoved).length))
    return answer(resp.status, {
      ...(resp.body ?? { success: false, error: [] }),
      data: {
        ...(resp.body?.data ?? {}),
        ...(merged ? mergedOnFailure() : {}),
        ...notRemoved,
      },
    });
  if (!ok || !resp.body?.data || (!placed && !warnings.length))
    return answer(resp.status, resp.body);
  return answer(resp.status, {
    ...resp.body,
    data: {
      ...resp.body.data,
      ...(placed ? { learning: placed } : {}),
      ...(warnings.length
        ? { warnings: [...(resp.body.data.warnings ?? []), ...warnings] }
        : {}),
    },
  });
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
  const teamIds = groups
    .filter((g) => g.learningId && isTeammates(g))
    .map((g) => g.learningId as string);
  const [learnings, team] = await Promise.all([
    groups.some((g) => g.learningId && g.savedByYou)
      ? listLearnings(auth)
      : Promise.resolve([] as FpLearning[]),
    resp.body.data.groupMemory === true && teamIds.length
      ? readTeamLearnings(auth, teamIds)
      : Promise.resolve(undefined),
  ]);
  return answer(200, {
    ...resp.body,
    data: {
      ...resp.body.data,
      groups: withLearnings(
        groups,
        learnings,
        resp.body.data.groupMemory === true ? (team ?? null) : undefined,
      ),
    },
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

/**
 * Revoke an entry, and delete its learning when no other entry of the user uses it.
 * restoreTeammates: also show again the teammates' decisions it went against (group memory).
 */
export const revoke: LocalHandler = async (args, auth) => {
  const id = text(args.path_params?.id);
  const resp = await a11y(
    "post",
    `/feedback/${encodeURIComponent(id)}/revoke`,
    auth,
    {
      reason: args.body?.reason,
      restoreTeammates: args.body?.restoreTeammates === true || undefined,
    },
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
  if (usage?.some((u) => u.learningId === data.learningId))
    return answer(200, {
      ...resp.body,
      data: { ...data, learningDeleted: false },
    });
  if (!usage || usage.partial)
    // Unread usage cannot prove it unused, so it is kept; it still counts in the user's memory.
    return answer(200, {
      ...resp.body,
      data: {
        ...data,
        learningDeleted: false,
        learningKept: `The learning ${data.learningId} was kept: the user's saved decisions could not be ${usage ? "read in full" : "read"}, so whether another one still uses it is unknown. It still counts toward their memory; if the user wants it gone, list it with get_fp_learnings and forget it with revise_fp_learnings.`,
      },
    });
  const deleted = await deleteLearning(auth, data.learningId);
  return answer(200, {
    ...resp.body,
    data: { ...data, learningDeleted: deleted.ok || deleted.status === 404 },
  });
};

/** The user's learnings, each with the sites, rules and verdicts its entries apply it on. */
export const list: LocalHandler = async (_args, auth) => {
  const [learnings, { usage: read, failed }] = await Promise.all([
    listLearnings(auth),
    learningUsage(auth),
  ]);
  if (failed && v2NotEnabled(failed.status, failed.body))
    return answer(failed.status, failed.body);
  if (!learnings)
    return refused(
      503,
      "The user's learnings could not be read from their BrowserStack AI memory; memory may be off for them.",
    );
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
  const { usage, entryIdsOf, failed } = await learningUsage(auth);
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
      // Removing sites keeps the teammates' decisions these entries went against hidden.
      ...undoHint(done, entryIdsOf, usage.partial === true),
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
  const { usage, entryIdsOf, failed } = await learningUsage(auth);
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
  if (revision.kind === "unavailable" && revision.status === NO_ANSWER)
    // No answer: the memory agent may have applied the change (a forget included), so nothing
    // else is written until the learnings are read again.
    return refused(
      503,
      "The memory agent did not answer, so whether the change was applied is unknown. List the user's learnings with get_fp_learnings and compare before retrying: a learning that is gone was forgotten, and its entries still need detaching (retry the same change).",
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
  if (!revision.changes.length && !revision.question) {
    // Saved decisions without a learning (a confirmed_real one, say) are not the memory agent's.
    const named = [...new Set(brief.match(/\bfp_[A-Za-z0-9]+/g) ?? [])];
    return refused(
      502,
      named.length
        ? `The memory agent made no change, so the user's learnings are unchanged. To remove the saved decisions ${named.join(", ")}, revoke each with revoke_false_positive_feedback.`
        : "The memory agent made no change and asked nothing, so the user's learnings are unchanged. Retry, describing the change in the user's words. To change the sites a learning holds on, resend with learningId and addSites or removeSites. To remove a saved decision that is not a learning (confirmed_real, say), revoke it with revoke_false_positive_feedback.",
    );
  }
  // The memory agent has already applied these in the user's own Atlas memory (the token is
  // theirs). One on a learning not listed before was saved since, by another session: a
  // delete still has its entries detached (only the user's own entries are touched), and it
  // is named so the user hears of it.
  const ignored: string[] = [];
  const changes: Record<string, unknown>[] = [];
  const unfinished: string[] = [];
  for (const raw of revision.changes) {
    const change = { ...raw };
    if (!mine.has(change.id)) ignored.push(`${change.op} on ${change.id}`);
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
            ignored: `Changed by the memory agent, but not one of the learnings read before (saved since, likely in another session): ${ignored.join("; ")}. Tell the user.`,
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
      ...undoHint(changes, entryIdsOf, usage.partial === true),
    },
    error: null,
  });
};

/** Most entry ids named in revise's teammates note. */
const UNDO_IDS_SHOWN = 20;

/**
 * Forgetting a learning, or taking a site off it, keeps hidden any teammates' decisions its
 * entries went against (group memory): say so, and how to show them again, so the agent does
 * not tell the user they apply again.
 */
function undoHint(
  changes: Record<string, unknown>[],
  entryIdsOf: Map<string, string[]> | undefined,
  partial: boolean,
): { teammates?: string } {
  const deleted = changes.filter((c) => c.op === "delete");
  // A learning's entries on the other sites keep it: only the removed sites' entries are
  // concerned, and which those are is not known here, so they are found rather than listed.
  const removedSites = [
    ...new Set(
      changes
        .filter((c) => c.op === "removeSites")
        .flatMap((c) => (Array.isArray(c.sites) ? (c.sites as string[]) : [])),
    ),
  ];
  if (!deleted.length && !removedSites.length) return {};
  const ids = [
    ...new Set(deleted.flatMap((c) => entryIdsOf?.get(String(c.id)) ?? [])),
  ];
  const onSites = removedSites.length
    ? ` For the sites removed (${removedSites.join(", ")}), find the entries concerned with get_false_positive_memory (hosts set to them); do not revoke the learning's entries on its other sites.`
    : "";
  // A cut-short read may miss some (or all) of their entries: say so rather than stay silent.
  if (!ids.length && !partial && !onSites) return {};
  if (!deleted.length || (!ids.length && !partial))
    return {
      teammates: `With group memory, teammates' decisions these entries went against stay hidden from the user. Do not say they apply again. If the user wants them back, revoke the entries concerned with revoke_false_positive_feedback and restoreTeammates: true (an entry already revoked accepts it too).${onSites}`,
    };
  const shown = ids.slice(0, UNDO_IDS_SHOWN).join(", ");
  const more =
    ids.length > UNDO_IDS_SHOWN
      ? ` (and ${ids.length - UNDO_IDS_SHOWN} more)`
      : "";
  const which = ids.length
    ? `: ${shown}${more}${partial ? ". This list may be incomplete; find the rest with get_false_positive_memory" : ""}`
    : "; find them with get_false_positive_memory";
  return {
    teammates: `With group memory, teammates' decisions these entries went against stay hidden from the user. Do not say they apply again. If the user wants them back, revoke the entries concerned with revoke_false_positive_feedback and restoreTeammates: true (an entry already revoked accepts it too)${which}.${onSites}`,
  };
}

const NOT_FP_CLAUSE = /\s*not\s*fp\s*:\s*(.*)$/i;
/** The least a v1 root cause may say; its predicate may be shorter. */
const V1_TEXT_MIN = 20;

/**
 * A save on an account with v1 only. A v1 entry holds the pattern itself, not a learning, so the
 * learning's text becomes its predicate and root cause and its 'Not FP' clause the counter
 * examples: the fields the agent compares issues with on the next report. What v1 cannot hold
 * is refused and said, never saved as something else.
 */
async function submitV1(
  args: GroupedArguments,
  auth: Auth,
): Promise<InvokeResult> {
  const body = (args.body ?? {}) as Record<string, unknown>;
  if (text(body.verdict) === "confirmed_real")
    return refused(
      422,
      "Nothing was saved: this account's false-positive memory keeps false positives only, not issues confirmed as real. Tell the user, and keep the issue in the report.",
    );
  if (text(body.source) === "agent_only")
    return refused(
      422,
      "Nothing was saved: this account's false-positive memory applies an entry at once, with no review, so it is saved only once a person confirms it.",
    );
  const learning = checkedLearning(body.learning);
  if (typeof learning === "string") return refused(422, learning);
  const pattern = learning.text.replace(NOT_FP_CLAUSE, "").trim();
  if (pattern.length < V1_TEXT_MIN)
    return refused(
      422,
      `learning.text must say, in at least ${V1_TEXT_MIN} characters before any 'Not FP:', which elements and why the rule is wrong about how they are built.`,
    );
  const notFp = NOT_FP_CLAUSE.exec(learning.text)?.[1]?.trim() ?? "";
  const warnings: string[] = [];
  const others = (Array.isArray(body.sites) ? body.sites : [])
    .map((s) => text(s))
    .filter(Boolean);
  if (text(body.siteScope) === "listed_sites" && others.length)
    warnings.push(
      `Saved for pageUrl's site only: an entry on this account holds one site. If the user wants it on ${others.join(", ")} too, save it again with a pageUrl on each.`,
    );
  const resp = await a11y(
    "post",
    "/feedback",
    auth,
    {
      ruleCode: body.ruleCode,
      pageUrl: body.pageUrl,
      component: body.component,
      htmlSnippet: body.htmlSnippet,
      verdict: body.verdict,
      scope: body.scope,
      // learningNotes stay out: they are for the user's own memory, and teammates may see this.
      rootCause: pattern,
      pattern: { predicate: pattern },
      ...(notFp && !/^none\b/i.test(notFp) ? { counterExamples: [notFp] } : {}),
      userStatement: body.userStatement,
      global: text(body.siteScope) === "all_my_sites",
      product: body.product,
      reportReference: body.reportReference,
    },
    "v1",
  );
  if (resp.status === NO_ANSWER)
    return refused(
      503,
      "The accessibility API did not answer, so whether the decision was saved is unknown. Resubmit: if it was saved, a 409 says so.",
    );
  if (resp.status !== 201 || !resp.body?.data)
    return answer(resp.status, resp.body);
  return answer(201, {
    ...resp.body,
    data: {
      ...resp.body.data,
      warnings: [...(resp.body.data.warnings ?? []), ...warnings],
    },
  });
}

/** The v1 memory. The API decides whose entries the caller sees, so include=team changes nothing. */
async function readV1(
  args: GroupedArguments,
  auth: Auth,
): Promise<InvokeResult> {
  const query = (args.query ?? {}) as Record<string, unknown>;
  const params = new URLSearchParams({ limit: String(V1_PAGE_SIZE) });
  const rules = Array.isArray(query.ruleCodes)
    ? query.ruleCodes.join(",")
    : text(query.ruleCodes);
  if (rules) params.set("ruleCodes", rules);
  const hosts = hostsOf(query)?.split(",") ?? [];
  // v1 reads one site or all of them; each entry names its site.
  if (hosts.length === 1) params.set("site", hosts[0]);
  const resp = await a11y("get", `/memory?${params}`, auth, undefined, "v1");
  if (resp.status !== 200 || !Array.isArray(resp.body?.data?.rules))
    return passThrough(resp);
  const { nextCursor, ...data } = resp.body.data;
  return answer(200, {
    ...resp.body,
    data: {
      ...data,
      howToApply: FP_V1_APPLY_NOTE,
      ...(hosts.length > 1
        ? {
            note: "Entries of every site are listed: use those of the sites you asked for and the global ones.",
          }
        : {}),
      ...(nextCursor
        ? {
            truncated: `Only the newest ${V1_PAGE_SIZE} entries are listed: read one rule and one site at a time (ruleCodes, hosts) for the rest.`,
          }
        : {}),
    },
  });
}

async function revokeV1(
  args: GroupedArguments,
  auth: Auth,
): Promise<InvokeResult> {
  const id = text(args.path_params?.id);
  const resp = await a11y(
    "post",
    `/feedback/${encodeURIComponent(id)}/revoke`,
    auth,
    undefined,
    "v1",
  );
  return resp.status === NO_ANSWER
    ? refused(
        503,
        `The accessibility API did not answer, so whether ${id} was revoked is unknown. Revoke it again: a 404 then means it was.`,
      )
    : answer(resp.status, resp.body);
}

/** No learnings and no pending entries on a v1 account: say what to use instead. */
const noLearningsV1: LocalHandler = async () =>
  refused(
    403,
    "This account's false-positive memory has no separate learnings and no entries pending review; nothing was changed. Its saved decisions are entries: read them with get_false_positive_memory, and to change or forget one, revoke it with revoke_false_positive_feedback and save it again if needed.",
  );

/**
 * v2 first, and v1 only when v2 is not released to the account. Every v2 handler meets that
 * answer before it writes anything, so nothing is done twice. An account with neither is told
 * so once, in words that stop a retry.
 */
function orV1(v2: LocalHandler, v1: LocalHandler): LocalHandler {
  const off = (result: InvokeResult) =>
    v2NotEnabled(result.http_response.status, result.http_response.body);
  return async (args, auth) => {
    const result = await v2(args, auth);
    if (!off(result)) return result;
    const fallback = await v1(args, auth);
    return off(fallback)
      ? refused(
          403,
          "False-positive memory is not enabled for this account, so nothing was saved, read or changed. Tell the user it is not available to them yet, and do not retry.",
        )
      : fallback;
  };
}

/** web_accessibility capabilities this server runs itself, by name. */
export const FP_LOCAL_HANDLERS: Record<string, LocalHandler> = {
  submit_false_positive_feedback: orV1(submit, submitV1),
  confirm_false_positive_feedback: orV1(confirm, noLearningsV1),
  get_false_positive_memory: orV1(read, readV1),
  revoke_false_positive_feedback: orV1(revoke, revokeV1),
  get_fp_learnings: orV1(list, noLearningsV1),
  revise_fp_learnings: orV1(revise, noLearningsV1),
};
