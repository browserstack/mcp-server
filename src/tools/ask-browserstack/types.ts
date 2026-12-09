/**
 * CONTRACT v1, expressed as types.
 *
 * Everything in this file is one half of a wire format whose other half is being written
 * against `~/.claude/orchestration/shared/CONTRACT.md` by a different session, in a
 * different repo, at the same time. A field renamed here to read better is a field the
 * other half will never send. Nothing here changes without changing that document first.
 */

// Dropping a product means this list, the `product` describe text in register.ts, and any
// handoff in tool-handoff.ts that sends the model here with that product — the two a11y ones
// do — or those handoffs become instructions to make a call the schema rejects.
export const PRODUCTS = ["tm", "a11y", "tra", "lca"] as const;
export type Product = (typeof PRODUCTS)[number];

/** CONTRACT §2 — what Atlas emits on the run's stream when its gate needs a human. */
export interface PermissionAsk {
  /**
   * Atlas's own `perm-<32 hex>` uuid4, carried, never re-minted.
   *
   * Commit 737f6f57 replaced a per-Bridge sequential scheme with this one after ids
   * collided across pods and left a turn blocked until its 300s timeout. A second id
   * scheme on this side would reintroduce that bug on a new axis, so we echo theirs.
   */
  perm_id: string;
  product: string;
  /** "ask-always" | "ask-once" — Atlas's vocabulary, not re-interpreted here. */
  mode: string;
  /**
   * The model's `thought`: product language, route-free.
   *
   * The privacy boundary is that `op_key`, `method`, `path` and `host` stay inside Atlas's
   * private record. This field is the whole of what a human is shown.
   */
  description: string;
}

export type Decision = "allow" | "deny";

/**
 * CONTRACT §2/§7. Advisory ONLY — `decision` alone decides whether the action proceeds.
 * It exists so a result can distinguish "a human said no" from "no human was there".
 */
export type DecisionReason =
  | ""
  | "declined"
  | "cancelled"
  | "no_human"
  | "timeout"
  // v1.1 §C enumerated "error" — the relay broke before or during the ask, so no human ever
  // answered. This side never puts it ON THE WIRE: an unexpected relay failure answers HTTP
  // 500, which Atlas's fail-closed rule already reads as a deny and records as `error_relay`.
  // It appears only in `ApprovalRecord.reason`, where the caller can see what happened.
  | "error";

/** CONTRACT §2 — the body we POST to `/agent/{run_id}/permission` to answer one ask. */
export interface PermissionDecision {
  perm_id: string;
  decision: Decision;
  reason: DecisionReason;
}

/** CONTRACT §1 — the one new optional field on `POST /agent`. */
/**
 * The `permission_relay` block — one shape, because there is one transport.
 *
 * `{ mode: "stream" }` is A1 / CONTRACT v2: nothing to address and nothing to
 * authenticate inbound, because nothing dials in. A2's `{ callback_url, token }` was
 * removed on both halves (v2 §7.4) — it could only ever reach a co-located caller, and
 * an Atlas that still sees that shape now reports the relay as `disabled` rather than
 * trying it.
 *
 * `mode` stays optional rather than required so this stays a superset of the block an
 * older Atlas will simply ignore: the field's ABSENCE is what selects the read-only
 * gate, and that has to remain expressible.
 */
export interface PermissionRelay {
  mode?: string;
  /**
   * The wire this client speaks. Atlas reads an absent or lower value as a build that
   * CANNOT complete an approval and refuses to park rather than offering one.
   *
   * Declared, not inferred, because the two are identical on the way in: this client's
   * stdio path sends `{"mode": "stream"}` exactly as 1.5.1 does. Measured against
   * 1.5.1 talking to a converged Atlas — it answers a decision without `product`, gets
   * a 400, logs it to stderr and then reports `ok: true` for a run that did nothing.
   */
  contract?: number;
}

/**
 * CONTRACT §1 — the `POST /agent` body.
 *
 * `permission_relay` is OMITTED ENTIRELY, not sent empty or null, when the client cannot
 * elicit: its absence is what selects Atlas's read-only `HeadlessGate`, which is today's
 * byte-identical behaviour and the opencode/goose path.
 */
export interface AgentRequest {
  task: string;
  product: string;
  /**
   * Who the run is for (CONTRACT v1.2 §3).
   *
   * The shared delegation token authenticates the caller but not the principal
   * (`principal_verified=false`), so Atlas reads the acting user from here. Omitted entirely
   * when no username is configured — never sent as `""`.
   *
   * Note the asymmetry and do not try to close it: on this path a caller can CLAIM any
   * `user_id`. That is Atlas's documented design for the shared-token route; a signed
   * principal requires the central-JWT path, which is out of scope.
   */
  user_id?: string;
  permission_relay?: PermissionRelay;
  /** Continue this conversation instead of starting a new one. */
  conversation_id?: string;
  /** Uploaded files attached to this turn. */
  attachment_ids?: string[];
  /**
   * What the turn refers to. An `agent` mention starts that agent, as an `@agent` does in
   * chat; read by BrowserStack AI only on contract 3 and later.
   */
  context?: {
    mentions: AgentMention[];
    project_id?: string;
    folder_id?: string;
    entities?: { type: string; id: string; title?: string }[];
  };
}

/** An `@agent` mention: `id` is the agent's name in BrowserStack AI. */
export interface AgentMention {
  type: "agent";
  id: string;
  title?: string;
}

/** CONTRACT §5 — one entry in an approval trail, in the order the asks arrived. */
export interface ApprovalRecord {
  description: string;
  decision: Decision;
  reason: string;
  /**
   * Did this approved step's request actually land? (Atlas task 3 §1.)
   *
   * `true` only when the entry was `allow` AND its request then returned 2xx. Everything
   * else — a dead port, a 4xx, a 5xx, an async-dispatch refusal — resolves to `false`:
   * unknown fails toward not-applied, never the other way.
   *
   * ONLY ATLAS CAN KNOW THIS. The gate returns before any request is sent, which was the
   * whole of D2; the fact is written by the tool layer into the same record object the gate
   * keeps by reference, so it correlates by object identity rather than by position.
   *
   * ABSENT means not reported (an Atlas that predates this, or our own elicitation trail,
   * which has no way to know). Never render an absent value as a measured `false`.
   */
  applied?: boolean;
  /**
   * A human-readable phrase for this entry.
   *
   * Exists because `allow` + `applied: false` — approved, then the request failed — is a
   * genuinely different thing to tell a person than a refusal, and the two must not read
   * alike. Derived, never sent by anyone.
   */
  outcome?: string;
}

/**
 * Whether the approval channel was offered to Atlas at all, and if not, why not.
 *
 * Three different facts about this deployment and this client, each needing a different
 * thing from whoever reads the result — so they are three values rather than one boolean.
 */
export type RelayMode =
  /** `permission_relay` was sent and the run's stream carried the asks. */
  | "offered"
  /** The client declares no `elicitation` capability, so nobody could be prompted. */
  | "no_human"
  /**
   * The hosted server, relaying WITHOUT holding anything open.
   *
   * Elicitation is what makes this process stateful: a suspended `elicitation/create`
   * pins an McpServer in one pod's heap until the answer arrives, which is why the
   * hosted deployment needs sessions, ingress affinity and a session cap. `deferred`
   * removes the suspension instead of routing around it — Atlas returns at its first
   * ask, this tool hands that ask back, and the caller returns with the decision in a
   * second call. Nothing is held between the two, so any pod can serve either.
   *
   * The trade, stated because it is real: approval rides the CLIENT's own permission
   * prompt on that second call rather than an elicitation, so a client configured not
   * to prompt (`--permission-mode auto`) approves without a human. Elicitation fails
   * closed by construction; this fails closed only if the client asks.
   */
  | "deferred";

export const ASK_STATUSES = [
  "ok",
  "blocked",
  "error",
  "rate_limited",
  // Deferred only: the run reached an ask and is PARKED, not finished. Distinct from
  // `blocked` (a human said no) and from `error` (nothing is waiting) — this one is the
  // only status a caller is invited to come back from, and the only one carrying a
  // `run_id`.
  "needs_approval",
  // An agent is still working (poll with `conversation_id`), or it
  // is waiting on answers to `questions`.
  "running",
  "needs_input",
  // Hosted: the files named in `files` are reserved but not sent yet. The result carries
  // a command per file for the client to run, then it calls again with `attachment_ids`.
  "needs_upload",
] as const;
export type AskStatus = (typeof ASK_STATUSES)[number];

/** CONTRACT §5 — the single tool result. */
export interface AskResult {
  ok: boolean;
  status: AskStatus;
  answer: unknown;
  /**
   * THE AUTHORITATIVE approval trail: Atlas's whenever it supplied one, ours otherwise.
   *
   * Atlas's wins because it is the only side that can populate `applied`, and because it
   * records what happened to the STEP — an ask answered without a prompt appearing (a
   * 401'd probe, a shape rejection) is a denial there and nothing at all here.
   */
  approvals: ApprovalRecord[];
  /** Which side produced `approvals`, so a reader never has to infer it. */
  approvals_source: "atlas" | "mcp";
  /**
   * OUR trail: one entry per prompt this server actually put in front of a human.
   *
   * Kept beside `approvals` rather than folded into it, because where the two disagree the
   * disagreement is the signal. An entry Atlas records as a denial with nothing here means a
   * ask was answered without any prompt appearing — which is what an attacker probing
   * the loopback port looks like.
   */
  elicitations: ApprovalRecord[];
  needs_approval: unknown[];
  /**
   * Atlas's own verdict: this run stopped on a refusal AND something had already changed.
   *
   * READ, NEVER DERIVED. Atlas computes it because only Atlas knows `applied`, and it sends
   * the field whenever a relay gate ran — including `false`, including with an empty trail.
   *
   * `null` means NOT REPORTED, which is not the same as `false`: either no gate ran (so
   * Atlas has nothing to say about applications) or this Atlas predates the field. Treating
   * it as `false` would assert something nobody measured.
   */
  applied_before_stop: boolean | null;
  /**
   * Why a write may have been refused.
   *
   * `reason` is ATLAS'S OWN when it reported one (CONTRACT v1.1 §D: `"" | disabled |
   * host_not_allowed | malformed`), and ours — `no_human` (§7's last row) — when the client
   * could not be prompted at all, which Atlas never learns about because we omit the block.
   * Typed as a plain string rather than a union because an Atlas newer than this build may
   * name a reason this one has never heard of, and an unrecognised reason must degrade to a
   * sentence, not throw.
   */
  permission_relay: {
    used: boolean;
    reason: string;
    detail: string;
  };
  /**
   * Atlas's public payload, verbatim.
   *
   * The mapped fields above are the contract; this is the belt to their braces. The two
   * halves are being built in parallel, so a field named slightly differently on the other
   * side would otherwise silently become `null` here rather than reaching the caller.
   */
  atlas_response: unknown;
  /**
   * Deferred only: the parked run, and the ask waiting on it.
   *
   * Present exactly when `status === "needs_approval"`. Both are echoed back on the
   * caller's second call — `perm_id` alongside `run_id` so the answer names WHICH ask it
   * answers, which matters the moment a task needs more than one.
   */
  run_id?: string;
  perm_id?: string;
  /**
   * Deferred only: what the caller must do next, and with what.
   *
   * Carried as its own field rather than buried in prose because the model reads this
   * result and decides what to do from it. The first version explained the TRANSPORT
   * ("this deployment cannot hold a prompt open…") which is true and useless: it told
   * the model how the plumbing works, not that a person has to answer. Measured
   * consequence — the model read the ask, judged it matched the user's request, and
   * answered `allow` itself in the same turn without asking anyone.
   *
   * This cannot MAKE a model ask; nothing in the protocol can, which is the standing
   * argument for elicitation. It removes the excuse.
   */
  next_step?: {
    instruction: string;
    call: string;
    params: Record<string, unknown>;
  };
  /**
   * Why the call failed, when it did.
   *
   * Ours when egress never completed; otherwise Atlas's own `error` string, which its
   * `public()` includes ONLY when non-empty (v1.1 §B). Lifted out of `atlas_response` so a
   * caller reading the top level is told why rather than having to go looking.
   */
  error?: string;
  /** The files this call attached to the conversation, by name. */
  attachments?: string[];
  /** `needs_upload` only: what to run, per file, before calling again. */
  uploads?: { name: string; attachment_id: string; command: string }[];
}
