import { CallerError } from "../../../lib/error.js";
import {
  markCallerFault,
  markUpstreamFault,
} from "../../../lib/upstream-status.js";

/** The hub refused the account or its plan: parallels in use, a trial, credentials. */
const ACCOUNT_REFUSAL =
  /parallel|queue|plan\b|trial|upgrade|unauthori[sz]ed|authorization|credentials|access key|username/i;

/** The hub rejected what was asked for: the app, the device, a capability. */
const REQUEST_REFUSAL =
  /invalid|not found|unsupported|not supported|does not exist|capabilit/i;

const MAX_REASON_CHARS = 300;

export const SESSION_START_FALLBACK =
  "Failed to initialize the WebDriver or a timeout occurred. Please try again.";

/**
 * What the hub said when it would not start the session, in one line. webdriverio puts its
 * own heading first; the hub's sentence follows it.
 */
export function sessionStartReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const reason = message
    .replace(/^Failed to create session\.?/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return reason.length > MAX_REASON_CHARS
    ? `${reason.slice(0, MAX_REASON_CHARS)}…`
    : reason;
}

/**
 * The error to throw when the device session did not start, carrying the hub's reason and
 * attributed for telemetry: the account's (blocked), the request's, or the product's. A
 * failure with no reason keeps the old wording and stays unattributed.
 */
export function sessionStartError(error: unknown): Error {
  const reason = sessionStartReason(error);
  if (!reason) return new Error(SESSION_START_FALLBACK);

  if (ACCOUNT_REFUSAL.test(reason)) {
    const refused = new CallerError(
      `BrowserStack refused to start the device session: ${reason}`,
    );
    markCallerFault("blocked");
    return refused;
  }
  if (REQUEST_REFUSAL.test(reason)) {
    return new CallerError(
      `BrowserStack could not start the device session with these inputs: ${reason}`,
    );
  }
  markUpstreamFault();
  return new Error(
    `BrowserStack could not start the device session (${reason}). Please try again.`,
  );
}
