import appConfig from "../../config.js";
import logger from "../../logger.js";
import type { AuthFailureKind } from "../../lib/central-oauth.js";

/**
 * Where Atlas lives, and the timeout ladder.
 *
 * The host IS compiled in, matching every other tool here — `TM_BASE_URLS`, the
 * instrumentation endpoint — so an install needs no configuration to work. One env var
 * overrides it. See the warning on `DEFAULT_ATLAS_URL`: the compiled-in value is currently
 * STAGING and is a deliberate placeholder.
 */

/**
 * CONTRACT §4 — the timeout ladder, outermost first. EACH LAYER MUST EXCEED THE ONE INSIDE
 * IT, or a layer dies before the layer it is waiting on can answer:
 *
 *   MCP client -> tool call        longest, client-side, not ours
 *   POST /agent HTTP request       330s   <- here
 *   Atlas gate -> stream ask       300s   Atlas's `permission_relay_timeout`
 *   elicitInput                    270s   <- here
 *
 * 300s is the browser path's existing PERMISSION_TIMEOUT, which also auto-rejects.
 */
export const AGENT_TIMEOUT_MS = 330_000;
export const ELICITATION_TIMEOUT_MS = 270_000;

/**
 * CONTRACT §4a — how long a check-back waits on a run that is still working before it
 * hands the conversation id back to the model.
 *
 * A working run used to return at once, so the MODEL did the polling: one whole turn per
 * check, and between them it narrates, guesses and goes looking for work. Waiting here
 * instead collapses the common case to a single call and leaves it nothing to fill.
 *
 * IT NEVER WAITS FOR THE RUN TO FINISH. A run also stops to ask a human, so the wait ends
 * on the first state anyone can act on — an answer, an approval, a question — or on the
 * ceiling, whichever comes first. Waiting for "the result" would wait forever on a run
 * that is itself waiting for the user.
 *
 * Two ceilings, because the transports have opposite constraints:
 *
 *   stdio    nothing in the middle: no HTTP hop, no pod, no deploy to cut it short. A
 *            client call was measured surviving 670s+ with no progress notifications at
 *            all, so the host is not the limit — this number is a product choice about
 *            how long to go quiet, not a technical one.
 *   hosted   remote-mcp-server is sessions-off, so every request builds its own server
 *            and transport and holds them for the length of the call. The binding limit
 *            is terminationGracePeriodSeconds: 30 (chart default, no override, confirmed
 *            on the running deployment) — a wait longer than that is cut short by every
 *            rolling deploy. US prod does autoscale (HPA 2-4 on cpu/memory at 80%) and
 *            has a PDB, but a call blocked on I/O burns almost no CPU and little memory,
 *            so the autoscaler cannot see the load it creates; EU prod is pinned at 2
 *            pods in 256Mi with no headroom at all. This stays under the grace period
 *            until remote-mcp-server drains in-flight calls on shutdown.
 *
 * `BROWSERSTACK_RUN_SETTLE_MS` overrides both, and 0 disables the wait entirely. It is a
 * startup setting like the rest of this tool's configuration, so it is read once onto the
 * config singleton (rules/tool-design.md) instead of from `process.env` here — which also
 * gives the remote wrapper, which forwards only env it knows about, one place to look.
 */
export const RUN_SETTLE_STDIO_MS = 90_000;
export const RUN_SETTLE_HOSTED_MS = 20_000;

/** How often the wait re-reads the run. Also the progress-notification cadence. */
export const RUN_SETTLE_INTERVAL_MS = 3_000;

/** The ceiling for this process, honouring the override. 0 disables the wait entirely. */
export function runSettleCeilingMs(): number {
  const override = appConfig.BROWSERSTACK_RUN_SETTLE_MS;
  if (override !== undefined) return override;
  return appConfig.REMOTE_MCP ? RUN_SETTLE_HOSTED_MS : RUN_SETTLE_STDIO_MS;
}

/** Thrown for anything this tool refuses to attempt. Never carries a credential. */
export class AskError extends Error {
  constructor(
    message: string,
    /** Set when BrowserStack auth issued no token, so telemetry can say why. */
    readonly authFailureKind?: AuthFailureKind,
  ) {
    super(message);
  }
}

/**
 * Off by default is wrong for a shipped feature, but a kill switch is not.
 *
 * The only setting here still read from `process.env` per call, and deliberately: a kill
 * switch that needs a process restart is slowest exactly when it is needed fastest. The
 * other four are on the config singleton (rules/tool-design.md).
 */
export function isEnabled(): boolean {
  return (process.env.ASK_BROWSERSTACK_DISABLED || "").toLowerCase() !== "true";
}

/**
 * ============================================================================
 * PRODUCTION DEFAULTS
 * ============================================================================
 *
 * These hosts are PRODUCTION. They replace the interim staging placeholders that this
 * package shipped with while the relay was being built ("for now lets hardcode the
 * base_url to staging only then we will point this to prod url later") — that step is
 * now done.
 *
 * `https://workflows.browserstack.com` was verified, not guessed: its `/api/profiles`
 * answers `401 {"detail":"authentication required"}`, byte-identical to staging Atlas.
 * The production auth endpoint is `https://auth.browserstack.com/oauth2/v2/token`.
 *
 * WHY THIS MATTERS: this package publishes to npm as `@browserstack/mcp-server`, so an
 * install with no environment variables set now talks to PRODUCTION. That is correct for
 * a production deployment, but it removes the old safety property — a misconfigured or
 * test deployment that forgets `ASK_BROWSERSTACK_ATLAS_URL` no longer fails safe onto
 * staging, it reads and writes REAL customer data. Non-production deployments MUST set
 * that variable explicitly. The resolved host is logged at info on first use, naming
 * whether it came from the env var or from here, so a deployment pointing at the wrong
 * Atlas is visible in a log line rather than inferred later from confusing data.
 *
 * Staging hosts, for anyone setting the override:
 *   ASK_BROWSERSTACK_ATLAS_URL      = https://ai-platform-service.bsstag.com
 *   ASK_BROWSERSTACK_AUTH_TOKEN_URL = https://auth-preprod.bsstag.com/oauth2/v2/token
 *
 * The tests assert these literals precisely so that repointing has to be deliberate
 * rather than something that slips through.
 *
 * grep: DEFAULT-PROD-HOSTS
 */
export const DEFAULT_ATLAS_URL = "https://workflows.browserstack.com";
export const DEFAULT_AUTH_TOKEN_URL =
  "https://auth.browserstack.com/oauth2/v2/token";

/** An operator's override may carry a trailing slash; the constants above do not. */
function trimUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

/**
 * Announced ONCE per distinct resolution, not per tool call.
 *
 * The point is that a deployment talking to the wrong Atlas shows up in the log; repeating it
 * on every call would only make it easier to scroll past.
 */
const announced = new Set<string>();

/** For tests, and for anything that legitimately re-resolves. */
export function resetHostAnnouncements(): void {
  announced.clear();
}

function announce(what: string, url: string, source: "env" | "default"): void {
  const line = `${what}|${url}|${source}`;
  if (announced.has(line)) return;
  announced.add(line);
  logger.info("askBrowserStackAI: %s is %s (source: %s)", what, url, source);
}

/**
 * Resolve Atlas's base URL:
 *
 *   1. ASK_BROWSERSTACK_ATLAS_URL   explicit override
 *   2. the built-in staging default (see the warning above)
 *
 * Matching every other tool here, which ships its host in the code and treats the env var as
 * an override — `TM_BASE_URLS`, the instrumentation endpoint. There is no environment map and
 * no selector: one default, one override.
 */
export function atlasBaseUrl(): string {
  const explicit = appConfig.ASK_BROWSERSTACK_ATLAS_URL;
  const url =
    explicit && explicit.trim() ? trimUrl(explicit) : DEFAULT_ATLAS_URL;
  announce("Atlas", url, explicit && explicit.trim() ? "env" : "default");
  return url;
}

/** Resolved per call, never captured at construction. */
export function agentUrl(): string {
  return `${atlasBaseUrl()}/agent`;
}

/**
 * Where a central-OAuth JWT is minted (CONTRACT v1.2 §I, as amended by task 7).
 *
 * The shared `delegation.token` path is gone from Atlas, so a user-attested central JWT is
 * the only way in. Same two rungs as the host, and the same staging default.
 */
export function authTokenUrl(): string {
  const explicit = appConfig.ASK_BROWSERSTACK_AUTH_TOKEN_URL;
  const url =
    explicit && explicit.trim() ? trimUrl(explicit) : DEFAULT_AUTH_TOKEN_URL;
  announce(
    "auth token endpoint",
    url,
    explicit && explicit.trim() ? "env" : "default",
  );
  return url;
}
