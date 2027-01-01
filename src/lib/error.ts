import { AxiosError } from "axios";
import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  BLOCKED_STATUSES,
  markCallerFault,
  recordRegionProbeFailure,
} from "./upstream-status.js";
import { wrapUntrusted } from "./untrusted-content.js";

const MAX_ERROR_TEXT = 500;
const BODY_FIELDS = ["message", "error", "errors"] as const;

function clip(text: string): string {
  return text.length > MAX_ERROR_TEXT ? text.slice(0, MAX_ERROR_TEXT) : text;
}

const HTML_DOCUMENT = /^\s*<(!doctype|html)\b/i;

function stringify(value: unknown): string {
  if (typeof value === "string") {
    return HTML_DOCUMENT.test(value) ? "" : value.trim();
  }
  if (value === undefined || value === null) return "";
  try {
    const json = JSON.stringify(value);
    return json === "{}" || json === "[]" ? "" : (json ?? "");
  } catch {
    return "";
  }
}

/**
 * Text taken from an API error body: the first non-empty `message`, `error`
 * or `errors` field when any of them is present, otherwise the whole body.
 * Returns undefined when the body carries no usable text.
 */
function bodyText(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) {
    const text = stringify(data);
    return text ? clip(text) : undefined;
  }
  const record = data as Record<string, unknown>;
  const named = BODY_FIELDS.filter((key) => key in record);
  if (named.length > 0) {
    for (const key of named) {
      const text = stringify(record[key]);
      if (text) return clip(text);
    }
    return undefined;
  }
  const text = stringify(record);
  return text ? clip(text) : undefined;
}

/**
 * Returns the most specific human-readable text for an error raised by an
 * API call, capped at 500 characters. For an AxiosError with a response body
 * it prefers the body's `message`, `error` or `errors` field, serialising
 * objects, and uses the whole body when none of those fields exist. An empty,
 * whitespace-only or HTML-document body falls back to the error's own message.
 *
 * The backend response body is untrusted content, so it is returned wrapped
 * with {@link wrapUntrusted}, the same as other backend-supplied output. It is
 * capped first so the wrapper's closing marker is never truncated. The
 * server-authored fallbacks (`err.message`, `defaultText`) are returned plain.
 *
 * A non-Axios Error is server-authored and returned plain, except an
 * {@link HttpError} flagged `fenced`: its message already embeds a segment
 * wrapped at its source, so it is returned unchanged rather than clipped, and
 * its closing marker is never truncated.
 * @param err - The error object to describe
 * @param defaultText - The fallback error message
 */
export function errorText(err: unknown, defaultText: string): string {
  if (err instanceof AxiosError) {
    const text = bodyText(err.response?.data);
    if (text) return wrapUntrusted("API response", text);
    return clip(err.message || defaultText);
  }
  if (err instanceof Error) {
    const message = err.message || defaultText;
    // An HttpError flagged `fenced` embeds a segment wrapped at its source;
    // return it unchanged so we never clip through its closing marker. Every
    // other Error here, HttpError included, is server-authored and clipped plain.
    if (err instanceof HttpError && err.fenced) return message;
    return clip(message);
  }
  return defaultText;
}

/**
 * The message a tool handler is about to show the agent, made safe to display.
 *
 * The shared `handleMCPError` helpers catch errors rethrown far from their
 * origin (an accessibility util that embeds a backend body in a plain `Error`, a
 * Percy review failure that appends the response text), so by default a message
 * is treated as if it could carry a backend body and is wrapped — capped first
 * so the wrapper's closing marker is never truncated.
 *
 * Two kinds of message are returned unchanged instead:
 * - a {@link CallerError}: our own, authored in full to tell the agent how to
 *   recover, so it must not be wrapped (the preamble would tell the agent to
 *   ignore the very guidance it needs) nor clipped (it can run past the cap).
 *   A CallerError that carries backend text fences that segment where it is
 *   thrown, keeping the recovery guidance outside the block.
 * - an {@link HttpError} flagged `fenced`: its message already embeds a segment
 *   wrapped at its source.
 *
 * Trust is read from the error's type, never inferred from the message text.
 * @param error - The caught error (used to recognise our own error types)
 * @param message - The human-readable message to display
 */
export function fenceErrorMessage(error: unknown, message: string): string {
  if (error instanceof CallerError) return message;
  if (error instanceof HttpError && error.fenced) return message;
  return wrapUntrusted("service response", clip(message));
}

/**
 * Formats an AxiosError into a CallToolResult with an appropriate message.
 * @param err - The error object to format
 * @param defaultText - The fallback error message
 */
export function formatAxiosError(
  err: unknown,
  defaultText: string,
): CallToolResult {
  return {
    content: [{ type: "text", text: errorText(err, defaultText) }],
    isError: true,
  };
}

/**
 * The caller's input or account set-up was rejected: a missing or unsupported argument,
 * an id that names nothing, a file that is not there. Telemetry attributes the call to
 * the caller, and keeps doing so when a catch block rewraps the error. `name` stays
 * "Error" so the text shown to the user is unchanged.
 */
export class CallerError extends Error {
  constructor(message: string) {
    super(message);
    markCallerFault();
  }
}

/** One host the Test Management region probe tried, and how it answered. */
export interface RegionProbeResult {
  host: string;
  /** The HTTP status, or 0 when the host never answered. */
  status: number;
  /** With status 0: the network error's code, such as ECONNRESET. */
  code?: string;
}

/**
 * TLS errors that mean the certificate presented is not one Node trusts: on BrowserStack's
 * hosts, a proxy or security tool on the caller's network re-signing the traffic.
 */
export const TLS_INTERCEPTION_CODES: ReadonlySet<string> = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

/** Whether every host tried failed the TLS certificate check. */
export function everyHostRejectedCertificate(
  results: ReadonlyArray<RegionProbeResult>,
): boolean {
  return (
    results.length > 0 &&
    results.every(
      (r) => r.status === 0 && TLS_INTERCEPTION_CODES.has(r.code ?? ""),
    )
  );
}

/**
 * The Test Management region probe found no host that accepted the account. The
 * message is what the user sees (unchanged); `results` keeps each host's answer so
 * telemetry can tell a refused account (every host answered 401/402/403/429) from a
 * probe that failed (some host timed out or answered 5xx — possibly the account's own).
 */
export class RegionProbeError extends Error {
  constructor(
    message: string,
    readonly results: ReadonlyArray<RegionProbeResult>,
  ) {
    super(message);
    this.name = "RegionProbeError";
    recordRegionProbeFailure(
      this.usStatus,
      this.everyHostBlocked,
      everyHostRejectedCertificate(results),
    );
  }

  /** What the first (US) host answered; 0 when the connection was never answered. */
  get usStatus(): number {
    return this.results[0]?.status ?? 0;
  }

  /**
   * Whether every host tried refused the account outright. The other regions always
   * answer 401 to an account that is not theirs, so only when the account's own host
   * did too is the failure the account's: a timeout or 5xx from any host is the probe.
   */
  get everyHostBlocked(): boolean {
    return (
      this.results.length > 0 &&
      this.results.every((r) => BLOCKED_STATUSES.has(r.status))
    );
  }
}

/** A failed HTTP request, keeping the status for callers to branch on. */
export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /**
     * True when `message` embeds a segment already fenced with {@link wrapUntrusted}
     * at its source. {@link errorText} then returns the message unchanged instead of
     * clipping it, so the closing marker is never truncated. Server-authored
     * messages (`Failed to …: <status> <statusText>`) leave this false.
     */
    readonly fenced: boolean = false,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function isNotFoundError(error: unknown): boolean {
  if (error instanceof HttpError) return error.status === 404;
  return error instanceof AxiosError && error.response?.status === 404;
}
