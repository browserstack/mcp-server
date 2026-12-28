import { getBrowserStackAuth } from "../../lib/get-auth.js";
import {
  filterLinesByKeywords,
  HarEntry,
  HarFile,
  MAX_LOG_BYTES,
  validateLogResponse,
} from "./utils.js";
import { summarizeNetworkFailures } from "./automate.js";
import { BrowserStackConfig } from "../../lib/types.js";
import { apiClient } from "../../lib/apiClient.js";
import { wrapUntrusted } from "../../lib/untrusted-content.js";
import { getRegionalHost } from "../../lib/regional-host.js";
import { encodePathSegment } from "../../lib/path-segment.js";

/** The session has no such log here (404). Opt-in, so the caller can try elsewhere. */
export class LogsNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LogsNotFoundError";
  }
}

export interface AppLogOptions {
  /** Throw LogsNotFoundError on 404 instead of returning the "not available" text. */
  throwOnNotFound?: boolean;
}

// DEVICE LOGS
export async function retrieveDeviceLogs(
  sessionId: string,
  buildId: string,
  config: BrowserStackConfig,
  options: AppLogOptions = {},
): Promise<string> {
  const url = `${getRegionalHost("appAutomateApi")}/app-automate/builds/${encodePathSegment(buildId, "buildId")}/sessions/${encodePathSegment(sessionId, "sessionId")}/devicelogs`;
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

  const validationError = validateLogResponse(response, "device logs");
  if (validationError) {
    if (response.status === 404 && options.throwOnNotFound) {
      throw new LogsNotFoundError(validationError.message!);
    }
    return validationError.message!;
  }

  const logText =
    typeof response.data === "string"
      ? response.data
      : JSON.stringify(response.data);
  const logs = filterDeviceFailures(logText);
  return logs.length > 0
    ? `Device Failures (${logs.length} found):\n${wrapUntrusted("device logs", JSON.stringify(logs, null, 2))}`
    : "No device failures found";
}

// NETWORK LOGS
const SLOW_REQUEST_MS = 5_000;
const MAX_SLOW_REQUESTS = 10;

/**
 * The session's network log (a HAR, served as text): its failed requests, as for Automate,
 * then its slowest requests over SLOW_REQUEST_MS, which a failed wait often waited on.
 */
export async function retrieveAppNetworkLogs(
  sessionId: string,
  buildId: string,
  config: BrowserStackConfig,
  options: AppLogOptions = {},
): Promise<string> {
  const url = `${getRegionalHost("appAutomateApi")}/app-automate/builds/${encodePathSegment(buildId, "buildId")}/sessions/${encodePathSegment(sessionId, "sessionId")}/networklogs`;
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

  const har = parseHar(response.data);
  // An empty HAR is what a session run without the networkLogs capability returns.
  if (!har || har.log.entries.length === 0) {
    return "No network logs found for this session. Run it with the networkLogs capability to record them.";
  }
  const failures = summarizeNetworkFailures(har);
  const slow = slowRequests(har.log.entries);
  return slow ? `${failures}\n\n${slow}` : failures;
}

function parseHar(data: unknown): HarFile | undefined {
  let parsed = data;
  if (typeof data === "string") {
    if (!data.trim()) return undefined;
    try {
      parsed = JSON.parse(data);
    } catch {
      return undefined;
    }
  }
  const entries = (parsed as HarFile | undefined)?.log?.entries;
  return Array.isArray(entries) ? (parsed as HarFile) : undefined;
}

function slowRequests(entries: HarEntry[]): string | undefined {
  const slow = entries
    .filter(
      (entry) =>
        typeof entry?.time === "number" && entry.time >= SLOW_REQUEST_MS,
    )
    .sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
  if (slow.length === 0) return undefined;
  const shown = slow.slice(0, MAX_SLOW_REQUESTS).map((entry) => ({
    startedDateTime: entry.startedDateTime,
    method: entry.request?.method,
    url: entry.request?.url,
    status: entry.response?.status,
    time: entry.time,
  }));
  const more =
    slow.length > shown.length
      ? `\n${slow.length - shown.length} more slow requests not shown.`
      : "";
  return `Slow Requests (${slow.length} took ${SLOW_REQUEST_MS / 1000} s or more, slowest first):\n${wrapUntrusted("network logs", JSON.stringify(shown, null, 2))}${more}`;
}

// APPIUM LOGS
export async function retrieveAppiumLogs(
  sessionId: string,
  buildId: string,
  config: BrowserStackConfig,
  options: AppLogOptions = {},
): Promise<string> {
  const url = `${getRegionalHost("appAutomateApi")}/app-automate/builds/${encodePathSegment(buildId, "buildId")}/sessions/${encodePathSegment(sessionId, "sessionId")}/appiumlogs`;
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

  const validationError = validateLogResponse(response, "Appium logs");
  if (validationError) {
    if (response.status === 404 && options.throwOnNotFound) {
      throw new LogsNotFoundError(validationError.message!);
    }
    return validationError.message!;
  }

  const logText =
    typeof response.data === "string"
      ? response.data
      : JSON.stringify(response.data);
  const { failures, totalLines, omitted } = summarizeAppiumFailures(logText);
  const repeated = describeRepeatedCommands(logText);
  const withRepeated = (text: string) =>
    repeated ? `${text}\n\n${repeated}` : text;
  if (failures.length === 0) return withRepeated("No Appium failures found");
  const omittedNote =
    omitted > 0
      ? `\n${omitted} more distinct failures omitted; open the session in the BrowserStack dashboard for the full log.`
      : "";
  return withRepeated(
    `Appium Failures (${failures.length} distinct, ${totalLines} lines; each with the command that was running):\n${wrapUntrusted("Appium logs", JSON.stringify(failures, null, 2))}${omittedNote}`,
  );
}

// CRASH LOGS
export async function retrieveCrashLogs(
  sessionId: string,
  buildId: string,
  config: BrowserStackConfig,
  options: AppLogOptions = {},
): Promise<string> {
  const url = `${getRegionalHost("appAutomateApi")}/app-automate/builds/${encodePathSegment(buildId, "buildId")}/sessions/${encodePathSegment(sessionId, "sessionId")}/crashlogs`;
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

  const validationError = validateLogResponse(response, "crash logs");
  if (validationError) {
    if (response.status === 404 && options.throwOnNotFound) {
      throw new LogsNotFoundError(validationError.message!);
    }
    return validationError.message!;
  }

  const logText =
    typeof response.data === "string"
      ? response.data
      : JSON.stringify(response.data);
  const logs = filterCrashFailures(logText);
  return logs.length > 0
    ? `Crash Failures (${logs.length} found):\n${wrapUntrusted("crash logs", JSON.stringify(logs, null, 2))}`
    : "No crash failures found";
}

// PAGE SOURCE
// The session's text logs keep each command and its full response. Appium logs cut every
// response at about 1,000 characters, so a page source is only readable from here.
export async function retrievePageSource(
  sessionId: string,
  buildId: string,
  config: BrowserStackConfig,
): Promise<string> {
  const url = `${getRegionalHost("appAutomateApi")}/app-automate/builds/${encodePathSegment(buildId, "buildId")}/sessions/${encodePathSegment(sessionId, "sessionId")}/logs`;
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

  const validationError = validateLogResponse(response, "text logs");
  if (validationError) return validationError.message!;

  const logText =
    typeof response.data === "string"
      ? response.data
      : JSON.stringify(response.data);
  const { captures, failure } = findPageSources(logText);
  if (captures.length === 0) return NO_PAGE_SOURCE;

  const last = captures[captures.length - 1];
  const xml =
    last.xml.length > MAX_PAGE_SOURCE_CHARS
      ? `${last.xml.slice(0, MAX_PAGE_SOURCE_CHARS)}\n… (cut at ${MAX_PAGE_SOURCE_CHARS} of ${last.xml.length} characters)`
      : last.xml;
  const header = [
    `Page source captured at ${last.at}` +
      (captures.length > 1
        ? ` (the last of ${captures.length} in this session).`
        : "."),
    ...(failure
      ? [`Last failed command before it: ${failure.command} → ${failure.error}`]
      : []),
  ].join("\n");
  return `${header}\n${wrapUntrusted("page source", xml)}`;
}

const NO_PAGE_SOURCE =
  "No page source in this session's text logs. App Automate records the page source " +
  "only when the test asks for it: call driver.getPageSource() when a test fails, for " +
  "example in an after-test hook, and it appears here for that session.";

const MAX_PAGE_SOURCE_CHARS = 60_000;
const MAX_COMMAND_TEXT = 300;
const TEXT_LOG_LINE = /^(\S+ \S+) (REQUEST|RESPONSE) (.*)$/;
const TEXT_LOG_REQUEST = /^\[[^\]]*\] (GET|POST|DELETE) (\S+)\s*(.*)$/;
const SOURCE_PATH = /^\/session\/[^/]+\/source$/;
const EXECUTE_PATH = /^\/session\/[^/]+\/execute(\/sync)?$/;
const FIND_PATH = /^\/session\/[^/]+\/element(s)?$/;

export interface PageSourceCapture {
  at: string;
  xml: string;
}

/**
 * Every page source the test requested (`getPageSource()`, or `mobile: source`), in log
 * order, and the last command that failed before the final one. Only element lookups show
 * their arguments: another command's body can hold text typed into the app.
 */
export function findPageSources(logText: string): {
  captures: PageSourceCapture[];
  failure?: { command: string; error: string };
} {
  const captures: PageSourceCapture[] = [];
  let failure: { command: string; error: string } | undefined;
  let failureBeforeLast: typeof failure;
  let pendingSource: string | undefined;
  let lastCommand: string | undefined;

  for (const rawLine of logText.split(/\r?\n/)) {
    const line = TEXT_LOG_LINE.exec(rawLine.trim());
    if (!line) continue;
    const [, at, kind, rest] = line;

    if (kind === "REQUEST") {
      const request = TEXT_LOG_REQUEST.exec(rest);
      if (!request) continue;
      const [, method, path, body] = request;
      const isSource =
        (method === "GET" && SOURCE_PATH.test(path)) ||
        (method === "POST" &&
          EXECUTE_PATH.test(path) &&
          body.includes("mobile: source"));
      pendingSource = isSource ? at : undefined;
      const command = FIND_PATH.test(path)
        ? `${method} ${path} ${body}`
        : `${method} ${path}`;
      lastCommand =
        command.length > MAX_COMMAND_TEXT
          ? `${command.slice(0, MAX_COMMAND_TEXT)}…`
          : command;
      continue;
    }

    let value: unknown;
    try {
      value = (JSON.parse(rest) as { value?: unknown }).value;
    } catch {
      pendingSource = undefined;
      continue;
    }
    if (pendingSource && typeof value === "string" && value.startsWith("<")) {
      captures.push({ at: pendingSource, xml: value });
      failureBeforeLast = failure;
    } else if (
      value &&
      typeof value === "object" &&
      typeof (value as { error?: unknown }).error === "string" &&
      lastCommand
    ) {
      failure = {
        command: lastCommand,
        error: (value as { error: string }).error,
      };
    }
    pendingSource = undefined;
  }

  return {
    captures,
    ...(failureBeforeLast && { failure: failureBeforeLast }),
  };
}

// FILTER HELPERS
export function filterDeviceFailures(logText: string): string[] {
  const keywords = [
    "error",
    "exception",
    "fatal",
    "anr",
    "not responding",
    "process crashed",
    "crash",
    "force close",
    "signal",
    "java.lang.",
    "unable to",
  ];
  return filterLinesByKeywords(logText, keywords);
}

export interface AppiumFailure {
  error: string;
  count: number;
  first_seen?: string;
  last_seen?: string;
  command?: string;
  previous_command?: string;
}

const APPIUM_KEYWORDS = [
  "error",
  "fail",
  "exception",
  "not found",
  "no such element",
  "unable to",
  "appium exited",
  "command failed",
  "invalid selector",
];
const APPIUM_TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}[:.]\d{3})\s*-\s*/;
const APPIUM_TAGS = /^(\[[^\]]*\]\s*)+/;
const APPIUM_CALL = /Calling \w+\.(\w+)\(\) with args: (.*)$/;
const APPIUM_HTTP_REQUEST = /\[HTTP\] --> (GET|POST|PUT|PATCH|DELETE) (\S+)/;
const APPIUM_HTTP_BODY = /\[HTTP\] (\{.*\})\s*$/;
const MAX_APPIUM_FAILURES = 50;
const MAX_APPIUM_TEXT = 600;
const APPIUM_FAILURES_BUDGET = 30_000;

// Commands whose first argument is text typed into the app, such as a password.
const TYPING_COMMANDS = new Set([
  "setValue",
  "replaceValue",
  "setValueImmediate",
  "keys",
]);
const TYPING_PATH = /\/(value|keys|actions)$/;
const JSON_VALUE = String.raw`("(?:[^"\\]|\\.)*"|\[[^\]]*\])`;
const TYPED_TEXT = new RegExp(
  String.raw`"(text|keys)"\s*:\s*` + JSON_VALUE,
  "g",
);
const TYPED_VALUE = new RegExp(String.raw`"(value)"\s*:\s*` + JSON_VALUE, "g");
const REDACTED = "[redacted]";

function redactTypedFields(json: string, valuesAreTyped: boolean): string {
  const redacted = json.replace(TYPED_TEXT, `"$1":"${REDACTED}"`);
  return valuesAreTyped
    ? redacted.replace(TYPED_VALUE, `"$1":"${REDACTED}"`)
    : redacted;
}

function redactCallArgs(method: string, args: string): string {
  if (!TYPING_COMMANDS.has(method))
    return redactTypedFields(args, method === "performActions");
  try {
    const parsed = JSON.parse(args);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return JSON.stringify([REDACTED, ...parsed.slice(1)]);
    }
    return REDACTED;
  } catch {
    return REDACTED;
  }
}

function cap(text: string): string {
  return text.length > MAX_APPIUM_TEXT
    ? `${text.slice(0, MAX_APPIUM_TEXT)}…`
    : text;
}

/**
 * Distinct Appium failures, each with the command (and locator) that was running and the
 * command before it. Repeats of the same error under the same command are counted, not listed.
 */
export function summarizeAppiumFailures(logText: string): {
  failures: AppiumFailure[];
  totalLines: number;
  omitted: number;
} {
  const groups = new Map<string, AppiumFailure>();
  let totalLines = 0;
  let command: string | undefined;
  let previousCommand: string | undefined;
  // The HTTP request, its body and the "Calling ..." line that follow describe one command.
  let fromRequest = false;

  const startCommand = (next: string) => {
    if (command && command !== next) previousCommand = command;
    command = next;
  };

  for (const rawLine of logText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const timestamp = line.match(APPIUM_TIMESTAMP)?.[1];
    const body = line.replace(APPIUM_TIMESTAMP, "");

    const request = body.match(APPIUM_HTTP_REQUEST);
    if (request) {
      startCommand(`${request[1]} ${request[2]}`);
      fromRequest = true;
      continue;
    }
    const requestBody = body.match(APPIUM_HTTP_BODY);
    if (requestBody && fromRequest) {
      const json = redactTypedFields(
        requestBody[1],
        TYPING_PATH.test(command ?? ""),
      );
      command = cap(`${command} ${json}`);
      continue;
    }
    const call = body.match(APPIUM_CALL);
    if (call) {
      const next = cap(`${call[1]}(${redactCallArgs(call[1], call[2])})`);
      if (fromRequest) command = next;
      else startCommand(next);
      fromRequest = false;
      continue;
    }

    const message = body.replace(APPIUM_TAGS, "").trim();
    if (/^at\s/.test(message)) continue;
    const lower = message.toLowerCase();
    if (!APPIUM_KEYWORDS.some((keyword) => lower.includes(keyword))) continue;

    totalLines++;
    const error = cap(message);
    const key = `${error}\u0000${command ?? ""}`;
    const existing = groups.get(key);
    if (existing) {
      existing.count++;
      if (timestamp) existing.last_seen = timestamp;
      continue;
    }
    groups.set(key, {
      error,
      count: 1,
      ...(timestamp && { first_seen: timestamp }),
      ...(command && { command }),
      ...(previousCommand && { previous_command: previousCommand }),
    });
  }

  const all = [...groups.values()];
  const failures: AppiumFailure[] = [];
  let size = 0;
  for (const failure of all) {
    size += JSON.stringify(failure).length;
    if (failures.length >= MAX_APPIUM_FAILURES || size > APPIUM_FAILURES_BUDGET)
      break;
    failures.push(failure);
  }
  return { failures, totalLines, omitted: all.length - failures.length };
}

export interface RepeatedCommand {
  command: string;
  attempts: number;
  seconds: number;
  first_seen?: string;
  last_seen?: string;
  last_status?: number;
}

const APPIUM_HTTP_RESPONSE = /\[HTTP\] <-- \S+ \S+ (\d{3})\b/;
// A repeat of the same command continues one wait when it follows within this time and
// with at most this many other commands in between (a wait that re-checks visibility).
const POLL_GAP_MS = 5_000;
const POLL_MAX_INTERLEAVED = 2;
const MIN_POLL_ATTEMPTS = 3;
const MAX_REPEATED_COMMANDS = 10;

function appiumTimeMs(timestamp: string): number | undefined {
  const match =
    /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})[:.](\d{3})$/.exec(
      timestamp,
    );
  if (!match) return undefined;
  const [, y, mo, d, h, mi, s, ms] = match.map(Number);
  return Date.UTC(y, mo - 1, d, h, mi, s, ms);
}

/**
 * Commands the client sent again and again, such as the finds behind a wait that polls:
 * each with how many times it was sent, over how long, and the last status it got. The
 * failure summary shows only the error, so a 35-second wait otherwise reads as a hang.
 */
export function summarizeRepeatedCommands(logText: string): {
  repeated: RepeatedCommand[];
  omitted: number;
} {
  type Run = RepeatedCommand & {
    firstMs?: number;
    lastMs?: number;
    lastIndex: number;
  };
  const open = new Map<string, Run>();
  const done: Run[] = [];
  let requestIndex = 0;
  let current: { label: string; timestamp?: string } | undefined;
  let currentRun: Run | undefined;
  let fromRequest = false;

  const close = (run: Run) => {
    if (run.attempts >= MIN_POLL_ATTEMPTS) done.push(run);
  };
  const record = () => {
    if (!current) return;
    const { label, timestamp } = current;
    const ms = timestamp ? appiumTimeMs(timestamp) : undefined;
    const run = open.get(label);
    const continues =
      run &&
      requestIndex - run.lastIndex <= POLL_MAX_INTERLEAVED + 1 &&
      (ms === undefined ||
        run.lastMs === undefined ||
        ms - run.lastMs <= POLL_GAP_MS);
    if (run && continues) {
      run.attempts++;
      run.lastIndex = requestIndex;
      if (timestamp) run.last_seen = timestamp;
      if (ms !== undefined) run.lastMs = ms;
      currentRun = run;
    } else {
      if (run) close(run);
      const fresh: Run = {
        command: label,
        attempts: 1,
        seconds: 0,
        lastIndex: requestIndex,
        ...(timestamp && { first_seen: timestamp, last_seen: timestamp }),
        ...(ms !== undefined && { firstMs: ms, lastMs: ms }),
      };
      open.set(label, fresh);
      currentRun = fresh;
    }
    current = undefined;
  };

  for (const rawLine of logText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const timestamp = line.match(APPIUM_TIMESTAMP)?.[1];
    const body = line.replace(APPIUM_TIMESTAMP, "");

    const request = body.match(APPIUM_HTTP_REQUEST);
    if (request) {
      record();
      requestIndex++;
      current = { label: `${request[1]} ${request[2]}`, timestamp };
      fromRequest = true;
      continue;
    }
    const requestBody = body.match(APPIUM_HTTP_BODY);
    if (requestBody && fromRequest && current) {
      const json = redactTypedFields(
        requestBody[1],
        TYPING_PATH.test(current.label),
      );
      current.label = cap(`${current.label} ${json}`);
      continue;
    }
    const call = body.match(APPIUM_CALL);
    if (call && fromRequest && current) {
      current.label = cap(`${call[1]}(${redactCallArgs(call[1], call[2])})`);
      fromRequest = false;
      continue;
    }
    const response = body.match(APPIUM_HTTP_RESPONSE);
    if (response) {
      record();
      if (currentRun) currentRun.last_status = Number(response[1]);
    }
  }
  record();
  for (const run of open.values()) close(run);

  const repeated = done
    .map(
      (run): RepeatedCommand => ({
        command: run.command,
        attempts: run.attempts,
        seconds:
          run.firstMs !== undefined && run.lastMs !== undefined
            ? Math.round((run.lastMs - run.firstMs) / 100) / 10
            : 0,
        ...(run.first_seen && { first_seen: run.first_seen }),
        ...(run.last_seen && { last_seen: run.last_seen }),
        ...(run.last_status !== undefined && { last_status: run.last_status }),
      }),
    )
    .sort((a, b) => b.seconds - a.seconds || b.attempts - a.attempts);
  return {
    repeated: repeated.slice(0, MAX_REPEATED_COMMANDS),
    omitted: Math.max(0, repeated.length - MAX_REPEATED_COMMANDS),
  };
}

function describeRepeatedCommands(logText: string): string | undefined {
  const { repeated, omitted } = summarizeRepeatedCommands(logText);
  if (repeated.length === 0) return undefined;
  const more =
    omitted > 0 ? `\n${omitted} more repeated commands omitted.` : "";
  return `Repeated Commands (${repeated.length}; a command sent again and again, as a wait does while it polls, longest first):\n${wrapUntrusted("Appium logs", JSON.stringify(repeated, null, 2))}${more}`;
}

export function filterCrashFailures(logText: string): string[] {
  const keywords = [
    "fatal exception",
    "crash",
    "signal",
    "java.lang.",
    "caused by:",
    "native crash",
    "anr",
    "abort message",
    "application has stopped unexpectedly",
  ];
  return filterLinesByKeywords(logText, keywords);
}
