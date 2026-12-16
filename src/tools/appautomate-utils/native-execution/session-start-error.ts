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

// webdriverio wraps whatever the hub said: a heading first, then the command it ran, its
// method and sometimes its arguments. None of that is for the user.
const WDIO_HEADING = /^WebDriverError:\s*/i;
const WDIO_TRAILER =
  /\s*when running "[^"]*" with method "[^"]*"( and args .*)?$/is;
/** webdriverio's own wording when the hub never answered, or could not be reached. */
const WDIO_NO_ANSWER =
  /^Request timed out! Consider increasing the "connectionRetryTimeout" option\.?$/i;
const WDIO_UNREACHABLE =
  /^Failed to fetch \[[A-Z]+\] \S+: please make sure .*$/is;

const MAX_REASON_CHARS = 300;

export const SESSION_START_FALLBACK =
  "Failed to initialize the WebDriver or a timeout occurred. Please try again.";

/**
 * What the hub said when it would not start the session, in one line, with webdriverio's
 * wrapping taken off. A request the hub never answered is said plainly, not as a
 * webdriverio setting the user cannot reach.
 */
export function sessionStartReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const reason = message
    .replace(WDIO_HEADING, "")
    .replace(WDIO_TRAILER, "")
    .replace(/\s+/g, " ")
    .trim();
  if (WDIO_NO_ANSWER.test(reason)) return "the hub did not answer";
  if (WDIO_UNREACHABLE.test(reason)) return "the hub could not be reached";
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
