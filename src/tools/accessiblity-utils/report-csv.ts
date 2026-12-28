import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parse } from "csv-parse";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { apiClient } from "../../lib/apiClient.js";
import appConfig from "../../config.js";
import logger from "../../logger.js";
import { createErrorResponse, createSuccessResponse } from "./shared.js";
import { recordOnCall } from "../../lib/call-context.js";
import { markUpstreamFault } from "../../lib/upstream-status.js";

/**
 * Reading a report's CSV export. It is parsed as it downloads and each row is cut down to what
 * the answers use, so the whole file is never in memory.
 */

export const DUPLICATE_COLUMN = "Duplicate Issue of";
export const NEEDS_REVIEW_COLUMN = "Needs review";
export const REVIEW_STATUS_COLUMN = "Needs Review Status";
export const BEST_PRACTICE_COLUMN = "Best practice";
export const ISSUE_LINK_COLUMN = "Issue link";
export const STATUS_COLUMN = "Issue status";
export const SOURCE_TEST_COLUMN = "Source test";
const SNIPPET_COLUMN = "HTML snippet";

/** Columns whose values repeat from row to row, so each distinct value is kept once. */
const REPEATED_COLUMNS = new Set([
  "Issue type",
  "Issue name",
  "Issue description",
  "How to fix this issue",
  "Severity",
  "Affected page",
  "Guideline(s)",
  NEEDS_REVIEW_COLUMN,
  REVIEW_STATUS_COLUMN,
  BEST_PRACTICE_COLUMN,
  STATUS_COLUMN,
  SOURCE_TEST_COLUMN,
]);

/** Every column an answer reads. Any other is dropped as the row is parsed. */
const READ_COLUMNS = new Set([
  ...REPEATED_COLUMNS,
  "Component",
  "CSS selector",
  SNIPPET_COLUMN,
  DUPLICATE_COLUMN,
  ISSUE_LINK_COLUMN,
]);

/**
 * The largest report the hosted server reads: its memory is shared between callers, and the
 * rows kept grow with the report. One past these is answered with its CSV link instead. A
 * local install has its own process and memory, and reads any size.
 */
export const HOSTED_MAX_REPORT_BYTES = 100 * 1024 * 1024;
export const HOSTED_MAX_REPORT_ROWS = 30_000;

/**
 * How many reports are read at once; more wait their turn, as their memory adds up. Parsing is
 * one thread's work, so reading two together would finish them little sooner.
 */
export const MAX_CONCURRENT_REPORTS = 1;

/**
 * How long the download may go quiet. The client's own timeout stops counting once a streamed
 * response starts, so without this a stalled download would hold its turn forever.
 */
export const DOWNLOAD_IDLE_MS = 30_000;

/**
 * On the hosted server, how long one read may take in all, and how long a caller waits for a
 * turn. A download that trickles in never goes quiet, and would keep every other caller waiting.
 * The wait is no shorter than a read, so one slow report alone does not turn the next away.
 */
export const HOSTED_MAX_READ_MS = 120_000;
export const HOSTED_MAX_WAIT_MS = HOSTED_MAX_READ_MS;

/** The largest report read: its bytes and rows. */
export type ReportLimits = { bytes: number; rows: number };

export function reportLimits(): ReportLimits {
  return appConfig.REMOTE_MCP
    ? { bytes: HOSTED_MAX_REPORT_BYTES, rows: HOSTED_MAX_REPORT_ROWS }
    : { bytes: Infinity, rows: Infinity };
}

/**
 * A report too large for the hosted server to read. Its message goes to telemetry, so it does
 * not carry the CSV link, which opens the report for anyone who has it.
 */
export class ReportTooLargeError extends Error {
  constructor(readonly limit: string) {
    super(`This report is too large to read here (over ${limit})`);
  }
}

/** Other callers' reports kept this one waiting for too long: worth trying again. */
export class ReportsBusyError extends Error {
  constructor() {
    super("Other reports are being read, and this one was not reached in time");
  }
}

/** What to answer in place of the issues of a report that was not read: where its CSV is. */
export function reportNotReadNote(
  error: ReportTooLargeError | ReportsBusyError,
  links: string[],
): string {
  const [csv, them] =
    links.length > 1 ? ["CSVs are", "them"] : ["CSV is", "it"];
  return `⚠️ ${error.message}, so this answer has no issues or counts from it: do not report it as having none. The full ${csv} valid for about 12 hours. Download ${them} and filter by severity, rule or page, or give the user the link: ${links.join(" and ")}${error instanceof ReportsBusyError ? "\nOr try again in a minute." : ""}`;
}

/** The answer for a report that was not read. Too large is a limit; busy is this server's failure. */
export function notReadResponse(
  error: ReportTooLargeError | ReportsBusyError,
  links: string[],
  before: string[],
): CallToolResult {
  const messages = [...before, reportNotReadNote(error, links)];
  if (error instanceof ReportTooLargeError)
    return createSuccessResponse(messages);
  // Telemetry copies an error answer's text unless given its own, and this one has the link.
  recordOnCall({ failure_class: "mcp", error_message: error.message });
  return createErrorResponse(messages.join("\n"));
}

export type LoadedReport = {
  parsed: Record<string, string>[];
  columns: string[];
  /** Rows whose HTML snippet, read before it is shortened, is from an error page. */
  errorPageRows: Set<Record<string, string>>;
};

/**
 * Snippets only an error page shows: BrowserStack's Local connection page (its links carry
 * ref=dashboard-privoxy-page), and Chrome's network error page. A page that fails to load
 * is still "scanned", as one of these. A link to the Local docs, or a class merely starting
 * with neterror, is not enough: a real page can have either.
 */
const ERROR_PAGE_SNIPPET =
  /dashboard-privoxy-page|id="main-frame-error"|chrome-error:\/\/|class="neterror[" ]/i;

/** Whether an issue's HTML snippet is from an error page scanned in place of a page that did not load. */
export function onErrorPage(snippet: string | undefined): boolean {
  return ERROR_PAGE_SNIPPET.test(snippet ?? "");
}

/**
 * How much of an issue's HTML snippet a page hands out. A snippet can be an element's whole
 * markup (thousands of characters for a container), which took most of a page by itself;
 * its opening tag, which says which element it is, comes first. FP memory's exact match hashes
 * this same part (fp-memory.ts SNIPPET_HASHED): change both together.
 */
const SNIPPET_CHARACTERS = 400;

function shortSnippet(text: string): string {
  if (text.length <= SNIPPET_CHARACTERS) return text;
  const short = `${text.slice(0, SNIPPET_CHARACTERS)}… (${text.length - SNIPPET_CHARACTERS} more characters in the CSV)`;
  // A slice keeps the string it was cut from in memory; written out and read back, it does not.
  return JSON.parse(JSON.stringify(short));
}

let reading = 0;
const waiting: (() => void)[] = [];

async function takeTurn(): Promise<void> {
  const asked = Date.now();
  if (reading < MAX_CONCURRENT_REPORTS) {
    reading++;
    return;
  }
  // The turn is handed over by endTurn, so `reading` already counts it.
  await new Promise<void>((resolve, reject) => {
    const turn = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = appConfig.REMOTE_MCP
      ? setTimeout(() => {
          waiting.splice(waiting.indexOf(turn), 1);
          logger.warn(
            `[AccessibilityReport] gave up waiting for a turn after ${HOSTED_MAX_WAIT_MS} ms, ${waiting.length} still waiting`,
          );
          reject(new ReportsBusyError());
        }, HOSTED_MAX_WAIT_MS)
      : undefined;
    waiting.push(turn);
  });
  logger.info(
    `[AccessibilityReport] waited ${Date.now() - asked} ms for a turn`,
  );
}

function endTurn(): void {
  const next = waiting.shift();
  if (next) next();
  else reading--;
}

/** Reads one report; what `inOneTurn` hands over, to read several without waiting again. */
export type ReadReport = (reportLink: string) => Promise<LoadedReport>;

/**
 * Runs `work` in one turn. Work that needs two reports reads them one after the other here:
 * a turn for each would have the second wait behind the first, and other callers' too.
 */
export async function inOneTurn<T>(
  work: (read: ReadReport) => Promise<T>,
): Promise<T> {
  await takeTurn();
  try {
    return await work((reportLink) => readReport(reportLink, reportLimits()));
  } finally {
    endTurn();
  }
}

/** Downloads and parses a report's CSV. */
export function loadReport(
  reportLink: string,
  limits = reportLimits(),
): Promise<LoadedReport> {
  return inOneTurn(() => readReport(reportLink, limits));
}

async function readReport(
  reportLink: string,
  { bytes: maxBytes, rows: maxRows }: ReportLimits,
): Promise<LoadedReport> {
  const started = Date.now();

  const res = await apiClient.get({
    url: reportLink,
    responseType: "stream",
    // Until the response starts; the timers below take over from there.
    timeout: HOSTED_MAX_READ_MS,
  });
  // A mocked client gives a string. A stream is used as it is: destroying one wrapped by
  // Readable.from waits for its next chunk, which a stalled download never sends.
  const body: Readable =
    res.data instanceof Readable ? res.data : Readable.from(res.data);
  if (!res.ok) {
    body.destroy();
    throw new Error(`Failed to download report: ${res.statusText}`);
  }

  const parsed: Record<string, string>[] = [];
  const errorPageRows = new Set<Record<string, string>>();
  let columns: string[] = [];
  let bytes = 0;
  const seen = new Map<string, string>();
  const once = (value: string): string => {
    const known = seen.get(value);
    if (known !== undefined) return known;
    seen.set(value, value);
    return value;
  };

  let stopped = false;
  const stop = (why: string) => {
    stopped = true;
    body.destroy(new Error(`The report's CSV download ${why}`));
  };
  const idle = setTimeout(
    () => stop(`stalled for ${DOWNLOAD_IDLE_MS / 1000}s`),
    DOWNLOAD_IDLE_MS,
  );
  const deadline = appConfig.REMOTE_MCP
    ? setTimeout(
        () => stop(`took over ${HOSTED_MAX_READ_MS / 1000}s`),
        Math.max(0, started + HOSTED_MAX_READ_MS - Date.now()),
      )
    : undefined;
  try {
    await pipeline(
      body,
      async function* (chunks: AsyncIterable<Buffer | string>) {
        for await (const chunk of chunks) {
          idle.refresh();
          bytes += Buffer.byteLength(chunk);
          if (bytes > maxBytes)
            throw new ReportTooLargeError(`${maxBytes / 1024 / 1024} MB`);
          yield chunk;
        }
      },
      parse({
        columns: (header: string[]) => {
          columns = header;
          return header.map((name) => (READ_COLUMNS.has(name) ? name : false));
        },
        skip_empty_lines: true,
        relax_column_count_less: true,
      }),
      async (rows: AsyncIterable<Record<string, string>>) => {
        for await (const row of rows) {
          if (parsed.length >= maxRows)
            throw new ReportTooLargeError(`${maxRows} rows`);
          const snippet = row[SNIPPET_COLUMN];
          if (snippet !== undefined) {
            if (onErrorPage(snippet)) errorPageRows.add(row);
            row[SNIPPET_COLUMN] = shortSnippet(snippet);
          }
          for (const name of REPEATED_COLUMNS) {
            if (row[name] !== undefined) row[name] = once(row[name]);
          }
          parsed.push(row);
        }
      },
    );
  } catch (err) {
    if (stopped) markUpstreamFault();
    logger.error(
      `[AccessibilityReport] CSV read failed after ${bytes} bytes, ${parsed.length} rows: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    throw err;
  } finally {
    clearTimeout(idle);
    clearTimeout(deadline);
  }
  logger.info(
    `[AccessibilityReport] CSV read: ${bytes} bytes, ${parsed.length} rows in ${Date.now() - started} ms`,
  );
  return { parsed, columns, errorPageRows };
}
