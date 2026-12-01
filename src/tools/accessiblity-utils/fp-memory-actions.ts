import { apiClient } from "../../lib/apiClient.js";
import { getRegionalHost } from "../../lib/regional-host.js";
import type { GroupedArguments } from "../capability-registry/bind.js";
import type { InvokeResult } from "../capability-registry/resolve.js";
import {
  type Auth,
  createLearning,
  deleteLearning,
  type FpLearning,
  listLearnings,
  TEXT_MAX,
  TITLE_MAX,
  updateLearning,
} from "./fp-atlas.js";
import {
  accessibilityAuthHeader,
  type FpGroup,
  LEARNINGS_CAPABILITY,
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
const NOT_FP = /not\s*fp\s*:/i;
const NO_ROOM =
  "Resubmit with noLearning: true to keep the user's decision for this element only, without a learning.";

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

async function a11y(
  method: "get" | "post",
  path: string,
  auth: Auth,
  body?: Record<string, unknown>,
): Promise<{ status: number; body: any }> {
  const url = `${getRegionalHost("accessibilityApi")}/api/fp-memory/v2${path}`;
  const headers = { Authorization: accessibilityAuthHeader(auth) };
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

/**
 * Save an entry: write its learning to the user's Atlas memory (or reuse one), then the entry
 * linked to it. A learning written for an entry the accessibility API then refuses is deleted
 * again, so a refused save leaves nothing behind.
 */
export const submit: LocalHandler = async (args, auth) => {
  const body = { ...(args.body ?? {}) } as Record<string, unknown>;
  const verdict = text(body.verdict);
  const warnings: string[] = [];
  let created: FpLearning | undefined;
  let learningId = text(body.learningId) || undefined;
  let learningTitle: string | undefined;
  // Set below from what was checked, never passed through as the agent sent them.
  delete body.learningTitle;
  delete body.learningId;

  if (verdict === "confirmed_real") {
    // The user said it is real: there is no pattern to keep, so no learning is spent on it.
    delete body.learning;
    learningId = undefined;
  } else if (body.learning !== undefined && learningId) {
    return refused(
      422,
      "Send learning (a new one) or learningId (an existing one), not both.",
    );
  } else if (
    body.learning !== undefined &&
    text(body.source) === "agent_only"
  ) {
    // No person is present: the learning stays with the entry, pending, and moves to the
    // Atlas memory of the person who confirms it (confirm below).
    const learning = checkedLearning(body.learning);
    if (typeof learning === "string") return refused(422, learning);
    body.learning = learning;
  } else if (body.learning !== undefined) {
    const learning = checkedLearning(body.learning);
    if (typeof learning === "string") return refused(422, learning);
    if (!NOT_FP.test(learning.text))
      warnings.push(
        "The learning has no 'Not FP:' clause naming similar elements that ARE real issues (write 'Not FP: none' if there are none); update it with update_fp_learning if the user named any.",
      );
    const write = await createLearning(auth, { ...learning, source: "stated" });
    if (!write.ok || !write.item) {
      if (write.status === 409 && /full/i.test(write.message ?? "")) {
        const learnings = (await listLearnings(auth)) ?? [];
        return refused(
          409,
          `The user's learnings are full (${write.maxItems ?? learnings.length}). Reuse one that describes the same pattern (learningId), merge two with update_fp_learning, or delete the least useful with delete_fp_learning, then resubmit. If none fits and the user does not want to lose one: ${NO_ROOM}`,
          { learnings: learnings.map(({ id, title }) => ({ id, title })) },
        );
      }
      if (write.status === 422)
        return refused(
          422,
          `The learning was refused: ${write.message ?? "invalid"}. Describe the pattern in words, without ids, URLs, selectors or personal data, and resubmit.`,
        );
      return refused(
        503,
        `The learning could not be saved to the user's BrowserStack AI memory (${write.status ? `HTTP ${write.status}` : write.message}); memory may be off for them. ${NO_ROOM}`,
      );
    }
    created = write.item;
    learningId = created.id;
    learningTitle = created.title;
    delete body.learning;
  } else if (learningId) {
    const learnings = await listLearnings(auth);
    const found = learnings?.find((l) => l.id === learningId);
    if (learnings && !found)
      return refused(
        422,
        `learningId ${learningId} is not one of the user's false-positive learnings; list them with ${LEARNINGS_CAPABILITY}.`,
      );
    learningTitle = found?.title;
  }

  const saved = await a11y("post", "/feedback", auth, {
    ...body,
    ...(learningId ? { learningId } : {}),
    ...(learningTitle ? { learningTitle } : {}),
  });
  const ok = saved.status >= 200 && saved.status < 300;
  if (!ok && created) await deleteLearning(auth, created.id);
  if (!ok || !saved.body?.data) return answer(saved.status, saved.body);
  return answer(saved.status, {
    ...saved.body,
    data: {
      ...saved.body.data,
      ...(created
        ? { learning: { id: created.id, title: created.title } }
        : {}),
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
    const learning = group.learningId ? byId.get(group.learningId) : undefined;
    return {
      ...group,
      ...(learning ? { title: learning.title, learning: learning.text } : {}),
      ...(group.learningId && !learning
        ? {
            learningMissing: learnings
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
  if (body.learning !== undefined && !learningId) {
    const learning = checkedLearning(body.learning);
    if (typeof learning === "string") return refused(422, learning);
    const write = await createLearning(auth, { ...learning, source: "stated" });
    if (!write.ok || !write.item)
      return refused(
        write.status === 409 ? 409 : 503,
        write.status === 409
          ? `The user's learnings are full. Reuse one (learningId), or make room with update_fp_learning / delete_fp_learning, then confirm again; or confirm without learning to keep it for its own element only.`
          : `The learning could not be saved to the user's BrowserStack AI memory (${write.message ?? `HTTP ${write.status}`}). Confirm without learning to keep it for its own element only.`,
      );
    created = write.item;
    learningId = created.id;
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
    },
  );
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
    return answer(resp.status, resp.body);
  const groups = resp.body.data.groups as FpGroup[];
  const learnings = groups.some((g) => g.learningId)
    ? await listLearnings(auth)
    : [];
  return answer(200, {
    ...resp.body,
    data: { ...resp.body.data, groups: withLearnings(groups, learnings) },
  });
};

/** Revoke an entry, and delete its learning when no other entry of the user uses it. */
export const revoke: LocalHandler = async (args, auth) => {
  const id = text(args.path_params?.id);
  const resp = await a11y(
    "post",
    `/feedback/${encodeURIComponent(id)}/revoke`,
    auth,
    { reason: args.body?.reason },
  );
  const data = resp.body?.data;
  if (resp.status !== 200 || !data?.learningOrphaned || !data.learningId)
    return answer(resp.status, resp.body);
  const deleted = await deleteLearning(auth, data.learningId);
  return answer(200, {
    ...resp.body,
    data: { ...data, learningDeleted: deleted.ok || deleted.status === 404 },
  });
};

/** The user's learnings, each with the sites and rules its entries apply it on. */
export const list: LocalHandler = async (_args, auth) => {
  const learnings = await listLearnings(auth);
  if (!learnings)
    return refused(
      503,
      "The user's learnings could not be read from their BrowserStack AI memory; memory may be off for them.",
    );
  const resp = await a11y("get", "/memory?limit=100", auth);
  const groups: FpGroup[] = Array.isArray(resp.body?.data?.groups)
    ? resp.body.data.groups
    : [];
  const items = learnings.map((learning) => {
    const mine = groups.filter((g) => g.learningId === learning.id);
    return {
      ...learning,
      usedOnSites: [...new Set(mine.flatMap((g) => g.sites ?? []))],
      rules: [...new Set(mine.map((g) => g.ruleCode))],
      entries: mine.reduce((n, g) => n + (Number(g.entryCount) || 0), 0),
    };
  });
  return answer(200, { success: true, data: { items }, error: null });
};

/** Rewrite a learning; every entry linked to it follows the new text. */
export const update: LocalHandler = async (args, auth) => {
  const id = text(args.path_params?.id);
  const change: { title?: string; text?: string } = {};
  const title = text(args.body?.title);
  const body = text(args.body?.text).replace(/\s+/g, " ");
  if (title) {
    if (title.length > TITLE_MAX)
      return refused(422, `title must be at most ${TITLE_MAX} characters`);
    change.title = title;
  }
  if (body) {
    if (body.length > TEXT_MAX)
      return refused(
        422,
        `text must be at most ${TEXT_MAX} characters (got ${body.length})`,
      );
    change.text = body;
  }
  if (!change.title && !change.text)
    return refused(422, "Send title, text or both.");
  const before = change.text
    ? (await listLearnings(auth))?.find((l) => l.id === id)
    : undefined;
  const write = await updateLearning(auth, id, change);
  if (!write.ok)
    return refused(
      write.status || 503,
      write.status === 404
        ? `${id} is not one of the user's learnings`
        : `The learning was not updated: ${write.message ?? `HTTP ${write.status}`}`,
    );
  const dropped =
    before &&
    NOT_FP.test(before.text) &&
    change.text &&
    !NOT_FP.test(change.text);
  return answer(200, {
    success: true,
    data: {
      item: write.item,
      ...(dropped
        ? {
            warnings: [
              "The update dropped the 'Not FP:' clause: the real look-alikes it named are no longer protected. Put it back unless the user said they are false positives too.",
            ],
          }
        : {}),
    },
    error: null,
  });
};

/** Delete a learning; its entries stay, matching their own element only, until revoked. */
export const remove: LocalHandler = async (args, auth) => {
  const id = text(args.path_params?.id);
  const deleted = await deleteLearning(auth, id);
  if (!deleted.ok && deleted.status !== 404)
    return refused(
      deleted.status || 503,
      `The learning was not deleted: ${deleted.message ?? `HTTP ${deleted.status}`}`,
    );
  const detached = await a11y(
    "post",
    `/learnings/${encodeURIComponent(id)}/detach`,
    auth,
  );
  return answer(200, {
    success: true,
    data: {
      deleted: deleted.ok ? id : null,
      detachedEntries: detached.body?.data?.detachedEntries ?? 0,
      note: "Entries that used it now apply to their own element only; revoke them too if they no longer hold.",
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
  update_fp_learning: update,
  delete_fp_learning: remove,
};
