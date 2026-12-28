import { getBrowserStackAuth } from "../../lib/get-auth.js";
import { wrapUntrusted } from "../../lib/untrusted-content.js";
import {
  HarEntry,
  HarFile,
  filterLinesByKeywords,
  LogsNotFoundError,
  MAX_LOG_BYTES,
  validateLogResponse,
} from "./utils.js";
import { BrowserStackConfig } from "../../lib/types.js";
import { apiClient } from "../../lib/apiClient.js";
import { getRegionalHost } from "../../lib/regional-host.js";
import { encodePathSegment } from "../../lib/path-segment.js";

// NETWORK LOGS
export async function retrieveNetworkFailures(
  sessionId: string,
  config: BrowserStackConfig,
  options: { throwOnNotFound?: boolean } = {},
): Promise<string> {
  const url = `${getRegionalHost("automateApi")}/automate/sessions/${encodePathSegment(sessionId, "sessionId")}/networklogs`;
  const authString = getBrowserStackAuth(config);
  const auth = Buffer.from(authString).toString("base64");

  const response = await apiClient.get({
    url,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${auth}`,
    },
    maxContentLength: MAX_LOG_BYTES,
    raise_error: false,
  });

  const validationError = validateLogResponse(response, "network logs");
  if (validationError) {
    if (response.status === 404 && options.throwOnNotFound) {
      throw new LogsNotFoundError(validationError.message!);
    }
    return validationError.message!;
  }

  return summarizeNetworkFailures(response.data);
}

/** The failed requests in a session's HAR: no response, status 0 or ≥ 400, or an error. */
export function summarizeNetworkFailures(
  networklogs: HarFile | undefined,
): string {
  const entries = networklogs?.log?.entries;
  if (!Array.isArray(entries)) {
    return "No network logs found for this session";
  }
  const failureEntries: HarEntry[] = entries.filter((entry: HarEntry) => {
    if (!entry) return false;
    const res = entry.response;
    return (
      !res || res.status === 0 || res.status >= 400 || res._error !== undefined
    );
  });

  return failureEntries.length > 0
    ? `Network Failures (${failureEntries.length} found):\n${wrapUntrusted(
        "network logs",
        JSON.stringify(
          failureEntries.map((entry: any) => ({
            startedDateTime: entry.startedDateTime,
            request: {
              method: entry.request?.method,
              url: entry.request?.url,
              queryString: entry.request?.queryString,
            },
            response: {
              status: entry.response?.status,
              statusText: entry.response?.statusText,
              _error:
                entry.response?._error ??
                (entry.response ? undefined : "no response recorded"),
            },
            serverIPAddress: entry.serverIPAddress,
            time: entry.time,
          })),
          null,
          2,
        ),
      )}`
    : "No network failures found";
}

// SESSION LOGS
export async function retrieveSessionFailures(
  sessionId: string,
  config: BrowserStackConfig,
): Promise<string> {
  const url = `${getRegionalHost("automateApi")}/automate/sessions/${encodePathSegment(sessionId, "sessionId")}/logs`;
  const authString = getBrowserStackAuth(config);
  const auth = Buffer.from(authString).toString("base64");

  const response = await apiClient.get({
    url,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${auth}`,
    },
    maxContentLength: MAX_LOG_BYTES,
    raise_error: false,
  });

  const validationError = validateLogResponse(response, "session logs");
  if (validationError) return validationError.message!;

  const logText =
    typeof response.data === "string"
      ? response.data
      : JSON.stringify(response.data);
  const logs = filterSessionFailures(logText);
  return logs.length > 0
    ? `Session Failures (${logs.length} found):\n${wrapUntrusted("session logs", JSON.stringify(logs, null, 2))}`
    : "No session failures found";
}

// CONSOLE LOGS
export async function retrieveConsoleFailures(
  sessionId: string,
  config: BrowserStackConfig,
): Promise<string> {
  const url = `${getRegionalHost("automateApi")}/automate/sessions/${encodePathSegment(sessionId, "sessionId")}/consolelogs`;
  const authString = getBrowserStackAuth(config);
  const auth = Buffer.from(authString).toString("base64");

  const response = await apiClient.get({
    url,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${auth}`,
    },
    maxContentLength: MAX_LOG_BYTES,
    raise_error: false,
  });

  const validationError = validateLogResponse(response, "console logs");
  if (validationError) return validationError.message!;

  const logText =
    typeof response.data === "string"
      ? response.data
      : JSON.stringify(response.data);
  const logs = filterConsoleFailures(logText);
  return logs.length > 0
    ? `Console Failures (${logs.length} found):\n${wrapUntrusted("console logs", JSON.stringify(logs, null, 2))}`
    : "No console failures found";
}

// FILTER: session logs
export function filterSessionFailures(logText: string): string[] {
  const keywords = [
    "error",
    "fail",
    "exception",
    "fatal",
    "unable to",
    "not found",
    '"success":false',
    '"success": false',
    '"msg":',
    "console.error",
    "stderr",
  ];
  return filterLinesByKeywords(logText, keywords);
}

// FILTER: console logs
export function filterConsoleFailures(logText: string): string[] {
  const keywords = [
    "failed to load resource",
    "uncaught",
    "typeerror",
    "referenceerror",
    "scanner is not ready",
    "status of 4",
    "status of 5",
    "not found",
    "undefined",
    "error:",
  ];
  return filterLinesByKeywords(logText, keywords);
}
