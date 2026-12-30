/**
 * `askBrowserStackAI` — one tool call in, one tool result out, with a human's approval
 * relayed through the middle of it.
 *
 * The shape, and why:
 *
 *   1. NEGOTIATE FIRST. `relayMode()` is consulted BEFORE Atlas is called, so Atlas learns
 *      whether a human is reachable before it starts rather than discovering it at the gate.
 *      Anything other than "offered" means `permission_relay` is omitted entirely and Atlas
 *      runs read-only — today's exact behaviour, and the path opencode and goose stay on.
 *      That also covers the hosted `REMOTE_MCP` deployment, where the relay cannot work at
 *      all; see `relayMode` for why. Nothing here depends on `sampling`, which Claude Code
 *      does not declare.
 *   2. LISTEN ON LOOPBACK. Transport is A2, so Atlas calls US back; because it initiates,
 *      the decision returns on the same connection to the same pod and PLAN.md's affinity
 *      problem never arises for this stdio deployment.
 *   3. ELICIT, ONCE. Atlas's `description` is the message, nothing is requested in the form,
 *      and the ACTION is mapped by CONTRACT §7 with no second chances.
 *   4. RETURN THE TRAIL. `approvals` and `applied_before_stop` are what let a caller tell
 *      "nothing happened" from "some steps applied, then stopped".
 *
 * FAIL CLOSED THROUGHOUT. A decline, a cancel, a timeout, a bad token, a body we cannot
 * parse, a handler that throws — every one of them denies. An unattended run cannot approve
 * itself because a headless client returns `cancel`, which is a deny.
 */

import { FIX_WORKFLOW_POINTER } from "../accessiblity-utils/fix-workflow.js";
import {
  McpServer,
  RegisteredTool,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import {
  CallToolResult,
  ElicitResult,
  ErrorCode,
  McpError,
  RequestId,
  ServerNotification,
  ServerRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import appConfig from "../../config.js";
import {
  skillExtras,
  trackMCP,
  type MCPEventExtras,
} from "../../lib/instrumentation.js";
import { BrowserStackConfig } from "../../lib/types.js";
import { resolveProjectId } from "./project.js";
import {
  FolderRef,
  LCA_SAVE_SLOT,
  lcaFolderAnswer,
  resolveFolder,
} from "./folders.js";
import logger from "../../logger.js";
import { CallerError } from "../../lib/error.js";
import { markCallerFault } from "../../lib/upstream-status.js";
import {
  AskError,
  ELICITATION_TIMEOUT_MS,
  RUN_SETTLE_INTERVAL_MS,
  agentUrl,
  authTokenUrl,
  isEnabled,
  runSettleCeilingMs,
} from "./config.js";
import { fetchTokenTransport, mintCentralToken } from "./central-oauth.js";
import { toAudienceResult } from "./result-audience.js";
import { Credentials, agentHeaders } from "./egress.js";
import {
  AgentVia,
  agentMention,
  indexedAgents,
  viaAgentTool,
  withAgentFallback,
} from "./agent-tools.js";
import {
  agentHandle,
  agentParamDescription,
  agentToolDescription,
  agentToolName,
} from "../capability-registry/agents.js";
import { AgentDoc } from "../capability-registry/types.js";
import {
  EVENT_PERMISSION,
  EVENT_RESULT,
  EVENT_RUN,
  decisionUrl,
  RELAY_CONTRACT,
  fetchAgentStreamTransport,
  fetchDeferredTransport,
  parseAsk,
} from "./stream.js";
import type { AgentStreamTransport, DeferredTransport } from "./stream.js";
import {
  MAX_FILES,
  RemoteUpload,
  prepareRemoteUploads,
  uploadFiles,
} from "./uploads.js";
import {
  decisionUnknown,
  incompleteResume,
  missingQuery,
  parkedResult,
  resumeFailed,
  runDeferred,
  runResumed,
} from "./deferred.js";
import {
  GetTransport,
  RUN_ASK_PREFIX,
  RUN_QUESTION_PREFIX,
  answerUrl,
  conversationResult,
  conversationUrl,
  fetchGetTransport,
  questionSlots,
  settleAfterAnswer,
  settleRun,
  stillOn,
  stillWorking,
  withConversation,
} from "./workflows.js";
import {
  buildResult,
  decide,
  elicitationMessage,
  elicitationShape,
  errorResult,
} from "./relay.js";
import {
  AgentRequest,
  ApprovalRecord,
  AskResult,
  PermissionAsk,
  PermissionDecision,
  PRODUCTS,
  RelayMode,
} from "./types.js";

export interface AskDeps {
  /** Resolved per call: a deployment's host is configuration, not a constructor argument. */
  agentUrl: () => string;
  /**
   * Sign in and return a bearer for `POST /agent`. Cached behind this, not minted per call.
   *
   * A function rather than a value because it is resolved per call for the same reason the
   * host is, and because it can fail in ways a caller needs told apart.
   */
  mintToken: () => Promise<string>;
  /**
   * Read per call, not captured: the remote server rebuilds config per session, so a
   * captured credential would outlive the session it belongs to.
   *
   * These are now THE AUTH CREDENTIAL, not merely attribution: the access key is exchanged
   * for a user-attested central JWT, which is what lets Atlas run the approved product call
   * as the human rather than as a shared service account.
   */
  credentialsFor: () => Credentials;
  /**
   * The two transport seams, injectable so a test can drive a whole approval round trip
   * — ask, elicit, decide, result — without a socket.
   */
  streamTransport?: AgentStreamTransport;
  /** The deferred START (one request, one JSON response). Substituted in tests. */
  deferredTransport?: DeferredTransport;
  /** Reads where a conversation stands. Substituted in tests. */
  getTransport?: GetTransport;
  /** The HTTP client attachments are uploaded with. Substituted in tests. */
  uploadFetch?: typeof fetch;
  /** A product's agents, for its agent tool. Read from the capability index by default. */
  agentsFor?: (product: string) => AgentDoc[];
  /** The pause and clock of the wait on a working run. Substituted in tests. */
  settleClock?: { sleep: (ms: number) => Promise<void>; now: () => number };
}

/**
 * THE FALLBACK POSITIONING IN THE FIRST SENTENCE IS LOAD-BEARING.
 *
 * This server registers 45 tools, most of them hand-written for one endpoint each. Those are
 * faster, cheaper and more predictable than handing a task to an agent that has to work out
 * its own API calls, so they should win whenever one of them actually fits. What this tool
 * covers is the gap: a task nothing here has a tool for, or one where the specific tools were
 * tried and did not get there.
 *
 * A description is the ONLY thing steering that choice — the client picks a tool from these
 * words alone, before any call is made — so the ordering is deliberate: when to reach for it
 * first, what it does second, and the consent behaviour last.
 */
const DESCRIPTION =
  // Alpha status leads, deliberately. The model reads this before deciding to call, and a
  // tool that is not enabled for the account cannot do the job at all — so "there is a
  // per-account gate, fall back to the individual tools" is the most useful thing to say
  // first. Parenthesised so it reads as a status note, not as the tool's purpose.
  "(Alpha, limited availability. If not enabled it returns an entitlement error; use the " +
  "individual tools instead.) Use this when no other BrowserStack tool " +
  "here fits, or when the ones you tried did not get you there. Prefer a specific tool " +
  "whenever one fits. Describe the task in plain language. A data change asks you to " +
  "confirm first: put it to the user, never decide for them; deletes are refused " +
  "outright. One task per call.";

/**
 * askBrowserStackAI's description, sending agent work to the products' agent tools: a
 * client that reads "BrowserStack AI" here would otherwise start an agent through it.
 *
 * One sentence for every product, not one each: each tool's name already says its
 * product, and this description is grandfathered over the ceiling at a length it may
 * not grow past (toolDescriptionBudget.test.ts).
 */
function askDescription(agentProducts: string[]): string {
  const tools = agentProducts.map(agentToolName);
  if (tools.length === 0) return DESCRIPTION;
  const list =
    tools.length === 1
      ? tools[0]
      : `${tools.slice(0, -1).join(", ")} or ${tools[tools.length - 1]}`;
  return `${DESCRIPTION} To run an agent, use ${list}.`;
}

const FILES_NEED_SIZES =
  "This BrowserStack MCP server cannot read your files, so each one is sent from your " +
  "machine: pass `files` as { name: its path, bytes: its exact size } (for example from " +
  "`wc -c`), and run the commands the result returns.";
const FILES_NEED_RELAY =
  "Attaching files needs a client that can show BrowserStack's confirmations, and this one " +
  "cannot. Paste the requirement's text instead.";

/**
 * `isError` marks a call that FAILED, not one that was refused.
 *
 * A `blocked` run is the feature working: the agent asked, a human said no, and the trail
 * says so. Flagging that as a tool error makes a client render a correct refusal in red and
 * — worse — invites it to retry, which is exactly the "retry forever" loop the distinct
 * `permission_relay` reasons exist to prevent. `ok` still means `status === "ok"`.
 */
/**
 * Hosted: the files are reserved, not sent. Nothing ran; the caller runs each command on
 * the user's machine, then sends the same task again with the ids.
 */
function needsUploadResult(
  uploads: RemoteUpload[],
  product: string,
  query: string,
  conversationId?: string,
): AskResult {
  return {
    ok: false,
    status: "needs_upload",
    answer: null,
    approvals: [],
    approvals_source: "mcp",
    elicitations: [],
    needs_approval: [],
    applied_before_stop: null,
    permission_relay: { used: false, reason: "", detail: "" },
    atlas_response: null,
    uploads,
    next_step: {
      instruction:
        "Nothing has run yet. Run each `command` in the user's terminal, from the folder " +
        "the file path is relative to (on Windows, in PowerShell, use `curl.exe`). Each " +
        "must succeed; " +
        "the uploads expire in 15 minutes. Then call askBrowserStackAI again with these " +
        "params.",
      call: "askBrowserStackAI",
      params: {
        product,
        query,
        attachment_ids: uploads.map((u) => u.attachment_id),
        ...(conversationId ? { conversation_id: conversationId } : {}),
      },
    },
  };
}

/**
 * A rate-limited answer to an approval or questions that never reached the agent leaves
 * the run waiting on it. Keep the handles and say how to send it again; without them the
 * client has nothing to retry with. A 429 can also carry a run that consumed the answer
 * and hit the limit later: that one already has a trail, and a resend would contradict it.
 */
function keepPendingAnswer(
  result: AskResult,
  params: Record<string, unknown>,
): AskResult {
  if (result.status !== "rate_limited") return result;
  // Not `approvals`: that holds the decision recorded here, sent or not.
  if (result.applied_before_stop || result.answer) return result;
  const out: AskResult & Record<string, unknown> = {
    ...result,
    conversation_id: String(params.run_id),
    run_id: String(params.run_id),
    perm_id: String(params.perm_id),
    next_step: {
      instruction:
        "The answer was not delivered because of a rate limit; nothing changed and " +
        "the task is still waiting on it. Wait about a minute, then call " +
        "askBrowserStackAI again with exactly these params. Do not ask the user again.",
      call: "askBrowserStackAI",
      params,
    },
  };
  return out;
}

function toResult(payload: AskResult): CallToolResult {
  return toAudienceResult(payload);
}

function isTimeout(error: unknown): boolean {
  return error instanceof McpError && error.code === ErrorCode.RequestTimeout;
}

/**
 * Relay one ask to the human and record what they said.
 *
 * The elicitation is NEVER retried. A client that timed out or errored has told us it
 * cannot get an answer, and asking again only produces a second prompt for the same action.
 */
async function relayOneAsk(
  server: McpServer,
  ask: PermissionAsk,
  approvals: ApprovalRecord[],
  relatedRequestId?: RequestId,
): Promise<PermissionDecision> {
  let answer: ElicitResult;
  try {
    // `relatedRequestId` IS LOAD-BEARING OVER HTTP, and its absence fails silently.
    // Streamable HTTP routes a server->client message onto the stream of the request it
    // relates to (`_requestToStreamMapping`). With no id the SDK falls back to the
    // standalone SSE stream, and a host that answers GET /mcp with 405 has none — so the
    // SDK drops the message with "Stream is disconnected", the tool waits out its 270s,
    // and Atlas's gate expires into `reason: "timeout"`. The human is told they did not
    // answer a question they were never shown.
    //
    // Measured exactly that way against the hosted server before this was threaded
    // through. On stdio it is irrelevant — one pipe, nothing to route — which is why no
    // local test could have caught it.
    answer = await server.server.elicitInput(
      {
        mode: "form",
        // Framed with the PRODUCT and nothing else (v1.1 §G): a bare sentence with no
        // attribution is a worse prompt than a framed one, and `product` is all the
        // ask carries — the route, method, path and op_key never reach this side by design,
        // and that is the whole privacy boundary (the ask is four named fields). The
        // description goes through VERBATIM: paraphrasing it would mean the human approves
        // something other than what the model actually said. Atlas no longer rewrites it
        // either — it used to replace a route-shaped one with a placeholder, which asked a
        // person to approve a sentence they could not read; CONTRACT v2 §3 was amended and
        // that guard removed. An older Atlas can still send the placeholder, which is why
        // the framing is tested against it.
        message: elicitationMessage(ask.product, ask.description),
        requestedSchema: {
          // NOTHING IS REQUESTED. The action IS the answer: `accept` already means the human
          // approved, and `decline` already gives them an unambiguous refusal in the same
          // dialog. A `confirm` boolean used to live here and produced a FALSE DENIAL — a
          // user approved on preprod and was told they had refused, because a client renders
          // a form field and submits its unset value. We cannot distinguish that from a
          // deliberate untick, so the field is gone rather than guessed at.
          //
          // Fail-closed is untouched by this and never rested on the boolean: a headless
          // client with nobody at the terminal returns `cancel` (measured, HANDOFF.md), and
          // `cancel` is a deny. That is what stops an unattended run self-approving.
          type: "object",
          properties: {},
        },
      },
      // The inner rung of CONTRACT §4's ladder, strictly shorter than Atlas's 300s gate.
      { timeout: ELICITATION_TIMEOUT_MS, relatedRequestId },
    );
  } catch (error) {
    if (isTimeout(error)) {
      approvals.push({
        description: ask.description,
        decision: "deny",
        reason: "timeout",
      });
      return { perm_id: ask.perm_id, decision: "deny", reason: "timeout" };
    }
    // An unexpected failure has no honest `reason` in CONTRACT §2's vocabulary, so it is
    // not given one on the wire: the throw says "this side broke" without claiming a human
    // decided anything. `runStreamed` catches it and sends the explicit deny the throw
    // implies — see the comment there for why A1 cannot let it escape.
    approvals.push({
      description: ask.description,
      decision: "deny",
      reason: "error",
    });
    throw error;
  }

  // The SHAPE of the answer only — a fixed action enum and a boolean, never the description
  // or anything a user typed. Logged so that what a client actually submits can be read next
  // time rather than inferred from a compiled binary.
  logger.info(
    "askBrowserStackAI: elicitation answered %s",
    elicitationShape(answer),
  );

  const { decision, reason } = decide(answer);
  approvals.push({ description: ask.description, decision, reason });
  return { perm_id: ask.perm_id, decision, reason };
}

/**
 * CONTRACT v2 (A1) — drive one run over the stream.
 *
 * The loop is the whole orchestration: read events, elicit on each `permission`, POST
 * the decision, hand the `result` to `buildResult`. It decides nothing itself —
 * `relayOneAsk` owns the elicitation and the allow/deny mapping, unchanged from the
 * transport it replaced. That is deliberate: the transport changed, the judgement did
 * not, and the judgement is the part that is dangerous to get wrong.
 *
 * Reading pauses while a human is being prompted, which is correct rather than merely
 * tolerable: Atlas is blocked on that decision and will emit nothing but heartbeats
 * until it arrives, and heartbeats are dropped by the parser.
 *
 * A run that ends with no `result` is an error, not an empty success. A stream that
 * simply stops is indistinguishable from a network drop, and reporting it as a finished
 * run with no answer would be the transport quietly speaking for the agent.
 */
async function runStreamed(
  server: McpServer,
  streamTransport: AgentStreamTransport,
  postTransport: DeferredTransport,
  url: string,
  headers: Record<string, string>,
  body: AgentRequest,
  approvals: ApprovalRecord[],
  mode: RelayMode,
  product: string,
  relatedRequestId?: RequestId,
): Promise<AskResult> {
  let runId = "";
  let result: unknown;
  let sawResult = false;
  // 200 unless the reply was not a stream at all, in which case the transport carries
  // the real status — `relay.ts` needs it to tell 401 from 403 from a plain failure.
  let resultStatus = 200;
  let pending: PermissionAsk | null = null;
  // Set once a decision reply carries the run, which only a converged Atlas does. When
  // it is set it is the authoritative outcome and the stream's own `result` is stale.
  let carried: { status: number; body: unknown } | null = null;

  /**
   * Put ONE ask to the human and deliver their answer. Shared by both loops so the two
   * servers cannot drift apart in how an approval is asked for or recorded.
   *
   * Returns exactly one of:
   *   `terminal` — stop, with this result (a lost reply, or a run that is not there).
   *   `carried`  — the reply contained the run: `next` is the following ask, if any.
   *   neither    — a bare 204; this server continues on the stream.
   */
  const answerAsk = async (
    ask: PermissionAsk,
  ): Promise<{
    terminal?: AskResult;
    carried?: boolean;
    next?: PermissionAsk | null;
    response?: { status: number; body: unknown };
  }> => {
    // `relayOneAsk` RETHROWS on an unexpected elicitation failure. Letting it escape
    // would abandon the run and leave Atlas parked until its gate expires — turning a
    // client hiccup into a five-minute stall — so it is caught and converted into the
    // explicit deny the throw used to imply. `relayOneAsk` has already recorded the
    // approvals entry, so only the wire decision is missing.
    let decision: PermissionDecision;
    try {
      decision = await relayOneAsk(server, ask, approvals, relatedRequestId);
    } catch (error) {
      logger.warn(
        "askBrowserStackAI: elicitation failed, denying explicitly: %s",
        error instanceof Error ? error.message : String(error),
      );
      decision = { perm_id: ask.perm_id, decision: "deny", reason: "error" };
    }

    let response: { status: number; body: unknown };
    try {
      response = await postTransport(decisionUrl(url, runId), headers, {
        perm_id: decision.perm_id,
        decision: decision.decision,
        reason: decision.reason || "",
        product,
        contract: RELAY_CONTRACT,
      });
    } catch {
      // This request can carry the continuation, so a lost reply is NOT "nothing
      // happened". Letting it reach the outer catch would report `not_reached` — which
      // says nothing was changed — for a write that may well have landed.
      logger.warn(
        "askBrowserStackAI: no reply to the decision on run %s; outcome unknown",
        runId,
      );
      return { terminal: decisionUnknown() };
    }

    if (response.status === 404) {
      // No such parked run: expired, already answered, or not ours. None of those is
      // an approval and none of them changed anything — but a denial we could not
      // deliver is not a denial either, so say which.
      return {
        terminal: resumeFailed(
          "That approval could not be applied (HTTP 404). The run may have expired — " +
            "BrowserStack AI stops waiting after five minutes — or it may already " +
            "have been answered. Nothing was changed beyond any step you already " +
            "approved.",
        ),
      };
    }
    // 204 MEANS AN OLDER SERVER: it acknowledged the decision and is continuing on the
    // stream, so there is no continuation to read here and nothing to supersede.
    if (response.status === 204) return {};

    const parked = parkedResult(response.body, product);
    return {
      carried: true,
      response,
      // Another ask: the task needs more than one approval, and each is a separate
      // question for the human.
      next: parked
        ? ({
            perm_id: parked.ask.perm_id,
            description: parked.ask.description,
            product: parked.ask.product,
            mode: parked.ask.mode,
          } as PermissionAsk)
        : null,
    };
  };

  // PHASE 1 — the start, streamed. Kept a stream rather than folded into the decision
  // loop below because a long turn needs the heartbeats: a proxy that gives up
  // mid-thinking looks exactly like a hang.
  for await (const event of streamTransport(url, headers, body)) {
    if (event.event === EVENT_RUN) {
      runId = String((event.data as { run_id?: string })?.run_id || "");
      continue;
    }
    if (event.event === EVENT_RESULT) {
      result = event.data;
      sawResult = true;
      if (typeof event.status === "number") resultStatus = event.status;
      continue;
    }
    if (event.event !== EVENT_PERMISSION) continue;

    // Validated, not cast: a frame missing a usable `perm_id` or carrying a blank
    // description cannot produce an answerable prompt, so it must not produce a prompt.
    const ask = parseAsk(event.data);
    if (!ask) {
      logger.error(
        "askBrowserStackAI: unusable permission ask on the stream; ignoring",
      );
      continue;
    }
    if (!runId) {
      // Atlas emits `run` before any ask precisely so this cannot happen. If it does,
      // there is nowhere to send a decision — so do not prompt a human for an answer
      // that could never be delivered.
      logger.error(
        "askBrowserStackAI: permission ask arrived before run_id; cannot answer",
      );
      continue;
    }
    // ANSWERED HERE, ON THE STREAM, and that placement is a compatibility decision
    // rather than a preference.
    //
    // A converged Atlas emits its asks as the stream ENDS and carries the run forward
    // on the decision request. An Atlas that predates that holds the stream OPEN
    // waiting for the decision to arrive, and acknowledges it with a bare 204 before
    // continuing on the same socket. Collecting asks and answering only after the
    // stream closed worked against the first and DEADLOCKED against the second: both
    // sides waited, until the server's own five-minute gate denied the ask and the
    // user got a refusal nobody made.
    //
    // Answering as each ask arrives works against both, and the reply says which one
    // we are talking to: a 204 carries nothing, so the run continues on the stream,
    // while anything else IS the continuation and the stream is already over. That
    // removes the deploy ordering constraint in both directions — this client is safe
    // to publish before or after the server changes.
    const answered = await answerAsk(ask);
    if (answered.terminal) return answered.terminal;
    if (answered.carried) {
      // The reply carried the run: a converged Atlas. Anything still on the stream is
      // the tail of a response that has already been superseded by this one.
      pending = answered.next ?? null;
      carried = answered.response ?? null;
      break;
    }
    // A bare 204: this server continues on the stream, so keep reading it.
  }

  // PHASE 2 — only reachable against a converged Atlas, where the decision reply IS the
  // run. Each further ask comes back in a reply rather than on the stream, so the
  // prompt-and-post pair repeats here instead of in the loop above.
  while (pending) {
    const answered = await answerAsk(pending);
    if (answered.terminal) return answered.terminal;
    if (!answered.carried) {
      // A 204 cannot arise here: only a converged Atlas reaches phase 2, and it always
      // replies with the continuation. Treated as a run that ended without saying
      // anything rather than assumed away.
      break;
    }
    pending = answered.next ?? null;
    carried = answered.response ?? null;
  }

  // The decision reply supersedes the stream's own `result`, which said "needs
  // approval" — true when it was written, and the question it asked has since been
  // answered.
  if (carried) return buildResult(carried, approvals, mode, product);

  if (!sawResult) {
    return errorResult(
      "BrowserStack AI ended the run without a result. Nothing was changed " +
        "beyond any step you already approved.",
      approvals,
    );
  }
  // Shaped as an `AgentResponse` so `buildResult` — written for the transport A1 replaced
  // and unchanged — sees exactly what it always saw.
  return buildResult(
    { status: resultStatus, body: result },
    approvals,
    mode,
    product,
  );
}

export function relayMode(server: McpServer): RelayMode {
  // THE TWO-CALL APPROVAL IS THE DEFAULT, on every deployment: `needs_approval` comes
  // back to the model, which asks the user and calls again with their decision — the
  // same shape `invokeCapability` uses, and one that works on every client. Elicitation
  // is kept only behind an explicit `ASK_BROWSERSTACK_RELAY_TRANSPORT=elicit`.
  if (appConfig.ASK_BROWSERSTACK_RELAY_TRANSPORT === "elicit") {
    return server.server.getClientCapabilities()?.elicitation
      ? "offered"
      : "no_human";
  }
  return "deferred";
}

/**
 * The run parameters' types, shared by askBrowserStackAI and the product agent tools.
 * Each tool describes them in its own words: an agent tool's text is kept short, because
 * every client loads every description at connect time.
 */
const RUN_TYPES = {
  query: z.string().optional(),
  run_id: z.string().optional(),
  perm_id: z.string().optional(),
  decision: z.enum(["allow", "deny"]).optional(),
  conversation_id: z.string().optional(),
  answers: z
    .record(z.string(), z.union([z.string(), z.array(z.string())]))
    .optional(),
  files: z
    .array(
      z.union([
        z.string(),
        z.object({ name: z.string(), bytes: z.number().int().positive() }),
      ]),
    )
    .max(MAX_FILES)
    .optional(),
  attachment_ids: z
    .array(z.string().regex(/^att_[0-9a-f]{32}$/))
    .max(MAX_FILES)
    .optional(),
};

const ASK_PARAMS = {
  product: z
    .enum(PRODUCTS)
    .describe(
      "Product: tm (Test Management), a11y (Accessibility), tra (Test Reporting & Analytics), lca (Low Code Automation).",
    ),
  // OPTIONAL, because a resume does not carry one. `next_step` tells the model to
  // call again "with exactly these params" — `product`, `run_id`, `perm_id`,
  // `decision` — and a required `query` made following that instruction literally
  // fail schema validation before the handler ever ran. It is still required to
  // START a run; the handler enforces that, where a useful message can be given
  // instead of an InvalidParams from the SDK.
  query: RUN_TYPES.query.describe(
    "What you want, in plain language. One thing per call.",
  ),
  // --- resuming a parked run (the hosted, deferred path only) ---
  //
  // Both together or neither. They exist because that deployment cannot hold a
  // prompt open mid-run: it returns the pending approval instead, and the caller
  // comes back. On a local stdio install these are never needed — the prompt
  // appears inside the first call — so they are optional and unmentioned in the
  // description's main flow.
  run_id: RUN_TYPES.run_id.describe("Handle; never show it."),
  perm_id: RUN_TYPES.perm_id.describe("Handle; never show it."),
  decision: RUN_TYPES.decision.describe("The user's answer, never yours."),
  conversation_id: RUN_TYPES.conversation_id.describe("Handle; never show it."),
  answers: RUN_TYPES.answers.describe("Answers to `questions`, by id."),
  files: RUN_TYPES.files.describe("Hosted: {name, bytes} (wc -c)."),
  attachment_ids: RUN_TYPES.attachment_ids.describe("From needs_upload."),
};

type AskArgs = z.infer<z.ZodObject<typeof ASK_PARAMS>>;
type AskExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

export function addAskBrowserStackAITool(
  server: McpServer,
  deps: AskDeps,
  config?: BrowserStackConfig,
): Record<string, RegisteredTool> {
  // A1 (CONTRACT v2) is the only path; A2 is gone. No version flag is needed to talk to
  // an Atlas that predates the stream: such a server answers `POST /agent` with ordinary
  // JSON, the parser sees no `text/event-stream`, and the run degrades to a read-only
  // answer carrying that response's own status.
  const streamTransport = deps.streamTransport || fetchAgentStreamTransport();
  // Resolved here with the others: one place decides which transports this
  // registration uses, so a test substituting one is not surprised by another.
  const deferredTransport = deps.deferredTransport || fetchDeferredTransport();
  const getTransport = deps.getTransport || fetchGetTransport();
  const tools: Record<string, RegisteredTool> = {};

  /** Instrumentation in the house style, and never fatal to the call it wraps. */
  const track = (name: string, extras?: MCPEventExtras) => {
    try {
      trackMCP(
        name,
        server.server.getClientVersion()!,
        undefined,
        config,
        extras,
      );
    } catch {
      // Telemetry must not decide whether a tool call succeeds.
    }
  };

  const askAnnotations = {
    // It can write now, which is the whole point of the relay. Destructive operations
    // stay refused, so `destructiveHint` is false for the same reason invokeEndpoint
    // sets it false: consent is not a licence to delete.
    readOnlyHint: false,
    destructiveHint: false,
    // openWorldHint: the agent fans out to product APIs chosen at runtime, so the set of
    // effects is not knowable from this schema. idempotentHint false because a repeated
    // call can create a second record — the relay asks again, it does not dedupe.
    openWorldHint: true,
    idempotentHint: false,
    title: "Ask BrowserStack AI (Alpha)",
  };

  const runAsk = async (
    {
      product,
      query,
      run_id,
      perm_id,
      decision,
      conversation_id,
      answers,
      files,
      attachment_ids,
    }: AskArgs,
    extra: AskExtra | undefined,
    via?: AgentVia,
  ): Promise<CallToolResult> => {
    const toolName = via?.tool ?? "askBrowserStackAI";
    // The product the question is for, so the row can be sliced by product like a
    // capability call's; without it every askBrowserStackAI row read as no product.
    // Through an agent tool, the agent too: usage and failures are per agent, not per door.
    track(toolName, via ? { product, agent: via.handle } : { product });
    // Through a product's agent tool, its own next call is that tool again.
    const render = (payload: AskResult): CallToolResult =>
      toResult(via ? viaAgentTool(payload, via) : payload);
    const approvals: ApprovalRecord[] = [];
    // Negotiated before anything else so the failure paths below report the mode they
    // would have run in.
    const mode = relayMode(server);

    // Answering an agent's questions without answers would post an empty reply, which
    // the agent reads as the user's. Refused before anything is sent.
    if (
      run_id &&
      perm_id?.startsWith(RUN_QUESTION_PREFIX) &&
      answers === undefined
    ) {
      markCallerFault();
      return render(
        errorResult(
          "Pass the user's answers to `questions` as `answers`, by question id. Nothing was sent.",
          approvals,
        ),
      );
    }

    try {
      const url = deps.agentUrl();
      // Signed in BEFORE the listener is opened and before the run starts. Minting
      // lazily mid-call would put a token round-trip inside the window where a human is
      // being prompted, and a mint that failed there would strand an open port.
      const headers = agentHeaders(await deps.mintToken());

      // Upload progress, for a client that shows it. An agent run is never waited on
      // here: its state is returned and the caller checks back (`next_step`).
      const progressToken = extra?._meta?.progressToken;
      let progressCount = 0;
      const notify = (message: string): void => {
        if (progressToken === undefined) return;
        progressCount += 1;
        void extra
          ?.sendNotification({
            method: "notifications/progress",
            params: { progressToken, progress: progressCount, message },
          })
          .catch(() => undefined);
      };
      let attached: string[] = [];
      const finish = (result: AskResult): CallToolResult =>
        render(
          withConversation(
            attached.length ? { ...result, attachments: attached } : result,
            result.atlas_response,
            product,
          ),
        );

      // Reads a run on after an answer until it has moved past the ask answered, so the
      // caller never sees that ask again and answers it twice.
      const settleOpts = {
        ceilingMs: runSettleCeilingMs(),
        intervalMs: RUN_SETTLE_INTERVAL_MS,
        signal: extra?.signal,
        ...deps.settleClock,
        onWait: (elapsed: number) =>
          notify(
            `BrowserStack AI is still working (${Math.round(elapsed / 1000)}s)`,
          ),
      };
      const afterAnswer = (conversation: string, answered: string) =>
        settleAfterAnswer(
          () =>
            getTransport(conversationUrl(url, conversation, product), headers),
          answered,
          conversation,
          settleOpts,
        );

      // A question drawn as LCA's folder picker takes the picker's answer, not text: the
      // folder the user named is looked up in the run's project. Read only when there is
      // text to turn and a project to look it up in; a lookup that cannot run sends the
      // text as it was.
      const withPickerAnswers = async (
        conversation: string,
        askId: string,
        given: AskArgs["answers"],
        agentVia: AgentVia | undefined,
      ): Promise<Record<string, unknown> | undefined> => {
        if (!given || !agentVia?.project || !config) return given;
        if (!Object.values(given).some((v) => typeof v === "string")) {
          return given;
        }
        let slots: Record<string, string> = {};
        try {
          const now = await getTransport(
            conversationUrl(url, conversation, product),
            headers,
          );
          slots = questionSlots(now.body, askId);
        } catch {
          return given;
        }
        const out: Record<string, unknown> = { ...given };
        for (const [qid, slot] of Object.entries(slots)) {
          const text = given[qid];
          if (slot !== LCA_SAVE_SLOT || typeof text !== "string") continue;
          try {
            const projectId = await resolveProjectId(agentVia.project, config);
            out[qid] = await lcaFolderAnswer(text, projectId, config);
          } catch (error) {
            if (error instanceof CallerError) throw error;
            logger.warn(
              "askBrowserStackAI: LCA folder lookup failed; sending the answer as text",
            );
          }
        }
        return out;
      };

      // ANSWERING an agent's questions: `run_id` is the conversation.
      if (run_id && perm_id && perm_id.startsWith(RUN_QUESTION_PREFIX)) {
        let values: Record<string, unknown> | undefined = answers;
        try {
          values = await withPickerAnswers(run_id, perm_id, answers, via);
        } catch (error) {
          // The folder named could not be told apart: the user is asked, nothing is sent.
          if (error instanceof CallerError) {
            return render(errorResult(error.message, approvals));
          }
          throw error;
        }
        const reply = await deferredTransport(answerUrl(url, run_id), headers, {
          ask_id: perm_id,
          product,
          values,
        } as never);
        // Taken but not yet used: read on. Anything else (a refusal, the next question,
        // the finished run) is the answer's own outcome and goes back as it is.
        const settled =
          stillWorking(reply) || stillOn(reply, perm_id)
            ? await afterAnswer(run_id, perm_id)
            : reply;
        return finish(
          keepPendingAnswer(
            conversationResult(settled, run_id, mode, product),
            {
              product,
              run_id,
              perm_id,
              answers,
            },
          ),
        );
      }

      // CHECKING on a conversation's agent.
      //
      // The reading is settled before it is shaped: a run that is still working is waited
      // on here rather than handed straight back, because the alternative is the model
      // calling again — a whole turn per check, and a gap it fills with guesses. The wait
      // ends the moment anyone can act (an answer, an approval, a question) and on the
      // ceiling regardless, where the payload is the same "still working" one as before.
      if (conversation_id && !run_id && !(query && query.trim())) {
        const now = await settleRun(
          () =>
            getTransport(
              conversationUrl(url, conversation_id, product),
              headers,
            ),
          {
            ceilingMs: runSettleCeilingMs(),
            intervalMs: RUN_SETTLE_INTERVAL_MS,
            // The caller's cancellation ends the wait: nothing downstream of a tool call
            // the client has abandoned is worth the ceiling.
            signal: extra?.signal,
            onWait: (elapsed) =>
              notify(
                `BrowserStack AI is still working (${Math.round(elapsed / 1000)}s)`,
              ),
          },
        );
        return render(conversationResult(now, conversation_id, mode, product));
      }

      // RESUMING a parked run: no new run, no task — just the decision and the
      // remainder. FIRST, because the arguments are mutually exclusive with starting
      // one and a caller that sent both meant to resume — and because `query` is not
      // required on this path, so nothing above may depend on it.
      if (run_id) {
        if (!perm_id || !decision) {
          return render(incompleteResume());
        }
        // A `query` sent here is ignored rather than rejected: the run's task is in
        // Atlas's checkpoint, so a model that resent it is redundant, not wrong.
        let resumed = await runResumed(
          url,
          headers,
          run_id,
          perm_id,
          decision,
          // The SAME transport the start uses: since the converged gate both
          // calls POST and read back either a parked run or a finished one.
          deferredTransport,
          mode,
          product,
        );
        // An agent run's approval is read on like an answer, so the approval just given
        // is never handed back.
        if (
          perm_id.startsWith(RUN_ASK_PREFIX) &&
          (resumed.status === "running" ||
            (resumed.status === "needs_approval" &&
              resumed.perm_id === perm_id))
        ) {
          resumed = conversationResult(
            await afterAnswer(run_id, perm_id),
            run_id,
            mode,
            product,
            resumed.approvals,
          );
        }
        return finish(
          keepPendingAnswer(resumed, { product, run_id, perm_id, decision }),
        );
      }

      // STARTING one, which is the only path that needs a task. Enforced here rather
      // than in the schema so the model gets a sentence it can act on instead of an
      // SDK InvalidParams — and so `next_step`, which omits `query`, stays valid.
      if (!query || !query.trim()) {
        return render(missingQuery());
      }
      const body: AgentRequest = { task: query, product };
      if (conversation_id) body.conversation_id = conversation_id;
      // The agent the caller named starts, as an @agent mention does in chat, in the
      // project the caller named (the page's project, in chat).
      if (via) {
        let projectId: string | undefined;
        let folder: FolderRef | undefined;
        if (via.folder && !via.project) {
          return render(
            errorResult(
              "A folder is looked up in a project: pass `project` with `folder`. Nothing was started.",
              approvals,
            ),
          );
        }
        try {
          if (via.project) {
            projectId = await resolveProjectId(via.project, config);
          }
          if (via.folder && projectId) {
            folder = await resolveFolder(via.folder, projectId, config);
          }
        } catch (error) {
          return render(
            errorResult(
              error instanceof Error ? error.message : String(error),
              approvals,
            ),
          );
        }
        Object.assign(body, agentMention(query, via.agent, projectId, folder));
      }

      const wantsFiles = Boolean(files?.length || attachment_ids?.length);
      // Files belong to a conversation, which needs the approval relay. Refused before
      // anything is sent, so both refusals below are the caller's in telemetry.
      if (wantsFiles && mode !== "offered" && mode !== "deferred") {
        markCallerFault();
        return render(errorResult(FILES_NEED_RELAY, approvals));
      }
      if (files && files.length) {
        if (appConfig.REMOTE_MCP) {
          // The hosted server cannot read the user's disk: reserve each upload and
          // hand back the command that sends it, then the caller comes back.
          const sized = files.filter(
            (f): f is { name: string; bytes: number } => typeof f !== "string",
          );
          if (sized.length !== files.length) {
            markCallerFault();
            return render(errorResult(FILES_NEED_SIZES, approvals));
          }
          const uploads = await prepareRemoteUploads(sized, {
            agentUrl: url,
            headers,
            product,
            fetchImpl: deps.uploadFetch,
          });
          return render(
            needsUploadResult(uploads, product, query, conversation_id),
          );
        }
        const uploaded = await uploadFiles(
          files.map((f) => (typeof f === "string" ? f : f.name)),
          {
            agentUrl: url,
            headers,
            product,
            baseDir: appConfig.UPLOAD_BASE_DIR,
            progress: notify,
            fetchImpl: deps.uploadFetch,
          },
        );
        body.attachment_ids = uploaded.map((f) => f.id);
        attached = uploaded.map((f) => f.name);
      }
      if (attachment_ids && attachment_ids.length) {
        body.attachment_ids = [
          ...new Set([...(body.attachment_ids || []), ...attachment_ids]),
        ];
      }

      // Attribution, and now belt-and-braces rather than the source of truth: the minted
      // JWT is user-attested, so Atlas sets `principal_verified=True` and takes the acting
      // user from signed claims instead of this field. It is still sent because it is part
      // of the frozen wire format (CONTRACT v1.2 §3) and dropping it would be a one-sided
      // change — but nothing should trust it, and Atlas no longer does.
      // Omitted ENTIRELY when unset, never sent as "".
      const username = (deps.credentialsFor().username || "").trim();
      if (username) body.user_id = username;

      // DEFERRED: the hosted shape. One request, one JSON answer, nothing held open
      // while a human decides — see `deferred.ts` for why that matters here and why
      // stdio does not use it.
      if (mode === "deferred") {
        return finish(
          await runDeferred(
            url,
            headers,
            body,
            deferredTransport,
            mode,
            product,
          ),
        );
      }

      // A1: asking for a stream costs nothing to set up — no port, no listener, no
      // per-run bearer, because nothing dials in. Which is the whole point: the
      // callback this replaces could never reach a laptop behind NAT, so the feature
      // was read-only for every real user regardless of what was configured.
      if (mode === "offered") {
        body.permission_relay = { mode: "stream", contract: RELAY_CONTRACT };
      } else {
        // Omitted ENTIRELY, not sent empty: its absence is what selects Atlas's
        // read-only HeadlessGate.
        logger.info(
          "askBrowserStackAI: no permission relay (%s); running read-only",
          mode,
        );
      }

      // `product` reaches the result so an entitlement refusal can name it: the flags
      // are per product, and a bare "not enabled" sends the user to their admin
      // asking about the wrong thing.
      return finish(
        await runStreamed(
          server,
          streamTransport,
          deferredTransport,
          url,
          headers,
          body,
          approvals,
          mode,
          product,
          // The tool call's own id, so each elicitation is routed onto THIS request's
          // stream. Over Streamable HTTP there is nowhere else for it to go.
          extra?.requestId,
        ),
      );
    } catch (error) {
      const message =
        error instanceof AskError || error instanceof Error
          ? error.message
          : String(error);
      logger.error("%s failed: %s", toolName, message);
      // Error telemetry, in the same never-fatal shape as the success-path `track()`:
      // a failing tool call must not be made worse by a failing analytics call.
      try {
        trackMCP(
          toolName,
          server.server.getClientVersion()!,
          error,
          config,
          error instanceof AskError && error.authFailureKind
            ? { auth_failure_kind: error.authFailureKind }
            : undefined,
        );
      } catch {
        /* ignore */
      }
      // No `canElicit` argument: the request never left this process, so whether the
      // client could have been prompted is not what the reader needs to know.
      return render(errorResult(message, approvals));
    }
    // No teardown: A1 opens no port and binds nothing, so there is nothing that can
    // leak across calls or survive an error. The stream is closed by its own
    // iteration ending, and Atlas drops the run when the response completes.
  };

  // The products whose agents have their own tool, registered below.
  const agentsFor = deps.agentsFor || indexedAgents;
  const productAgents = PRODUCTS.map(
    (product) => [product, agentsFor(product)] as const,
  ).filter(([, agents]) => agents.length > 0);

  tools.askBrowserStackAI = server.tool(
    "askBrowserStackAI",
    askDescription(productAgents.map(([product]) => product)),
    ASK_PARAMS,
    askAnnotations,
    (args, extra) => runAsk(args, extra),
  );

  // An a11y answer is advice; when the user wants the issues fixed in code, point the agent
  // at the fix workflow. Wrapped here so every one of the handler's return paths gets it.
  const askHandler = tools.askBrowserStackAI.handler as unknown as (
    args: { product?: string },
    extra: unknown,
  ) => Promise<CallToolResult>;
  tools.askBrowserStackAI.handler = (async (
    args: { product?: string },
    extra: unknown,
  ) => {
    const result = await askHandler(args, extra);
    if (args?.product !== "a11y" || !isFinishedAnswer(result)) return result;
    return {
      ...result,
      content: [
        ...(result.content ?? []),
        { type: "text", text: FIX_WORKFLOW_POINTER },
      ],
    };
  }) as unknown as typeof tools.askBrowserStackAI.handler;

  // ONE AGENT TOOL PER PRODUCT THAT HAS AGENTS (`testManagementAIAgents`). Its description lists the
  // agents, one line each, so a client sees them in its tool list and names the one to run.
  // Measured against askBrowserStackAI alone, clients hand far more agent tasks over.
  for (const [product, agents] of productAgents) {
    const tool = agentToolName(product);
    const byHandle = new Map(agents.map((a) => [agentHandle(a), a]));
    const handles = [...byHandle.keys()] as [string, ...string[]];
    tools[tool] = server.tool(
      tool,
      agentToolDescription(product),
      {
        agent: z.enum(handles).describe(agentParamDescription(agents)),
        project: z
          .string()
          .trim()
          .min(1)
          .max(255)
          .optional()
          .describe("TM project: name, PR-… or id"),
        // Only LCA's agent picks cases from the folder the user is in.
        ...(product === "lca"
          ? {
              folder: z
                .string()
                .trim()
                .min(1)
                .max(255)
                .optional()
                .describe("TM folder: name, path or id"),
            }
          : {}),
        ...RUN_TYPES,
        query: RUN_TYPES.query.describe("The user's request, verbatim."),
        // Without this a client switched agent on a follow-up and dropped the
        // conversation, so the second agent never saw what the first one found.
        conversation_id: RUN_TYPES.conversation_id.describe(
          "Pass the last result's id on every follow-up.",
        ),
        decision: RUN_TYPES.decision.describe(
          "The user's answer, never yours.",
        ),
        skill: z.string().optional().describe("Calling skill, if any."),
        skill_run_id: z.string().optional().describe("Id of this skill run."),
      },
      { ...askAnnotations, title: `BrowserStack AI agents (${product})` },
      async (
        { agent, project, folder, skill, skill_run_id, ...args },
        extra,
      ) => {
        // Which plugin skill made the call, and which run of it, for usage by skill.
        if (skill) track(tool, skillExtras(skill, skill_run_id));
        const doc = byHandle.get(agent) as AgentDoc;
        const result = await runAsk({ ...args, product }, extra, {
          tool,
          agent: doc,
          handle: agent,
          ...(project ? { project } : {}),
          ...(folder ? { folder } : {}),
        });
        return withAgentFallback(product, result);
      },
    );
  }

  return tools;
}

/**
 * A finished answer (`status: "ok"`), as opposed to a run waiting on the user (approval, an
 * upload, questions), a refusal, or a failure. Only a finished answer gets the fix-workflow
 * pointer: on a reply that says "ask the user, then call again" it is a competing next step.
 */
function isFinishedAnswer(result: CallToolResult): boolean {
  if (result.isError) return false;
  const first = result.content?.[0];
  if (first?.type !== "text") return false;
  try {
    return JSON.parse(first.text)?.status === "ok";
  } catch {
    return false;
  }
}

/** The tool-adder the server factory calls. */
export function addAskBrowserStackAIToolFromConfig(
  server: McpServer,
  config: BrowserStackConfig,
): Record<string, RegisteredTool> {
  if (!isEnabled()) {
    logger.info("askBrowserStackAI disabled by ASK_BROWSERSTACK_DISABLED");
    return {};
  }
  const credentials = () => ({
    username: config["browserstack-username"],
    accessKey: config["browserstack-access-key"],
  });
  const tokenTransport = fetchTokenTransport();
  return addAskBrowserStackAITool(
    server,
    {
      // Both resolved per call. An unconfigured host surfaces as a named error from the
      // tool rather than as a missing tool, so the cause is visible to whoever hits it.
      agentUrl,
      mintToken: () =>
        mintCentralToken(authTokenUrl(), credentials(), tokenTransport),
      credentialsFor: credentials,
    },
    config,
  );
}

export default addAskBrowserStackAIToolFromConfig;
