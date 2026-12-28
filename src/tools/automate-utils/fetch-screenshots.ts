import { assertOkResponse, maybeCompressBase64 } from "../../lib/utils.js";
import { SessionType } from "../../lib/constants.js";
import { getBrowserStackAuth } from "../../lib/get-auth.js";
import { BrowserStackConfig } from "../../lib/types.js";
import { apiClient } from "../../lib/apiClient.js";
import globalConfig from "../../config.js";
import { sessionApiHost } from "../../lib/regional-host.js";
import { StringDecoder } from "node:string_decoder";
import JSZip from "jszip";
import {
  downloadTestCaseFile,
  failedFirst,
  findFrameworkBuild,
  getFrameworkTestCases,
  isBrowserStackUrl,
} from "../appautomate-utils/framework-builds.js";
import { resolveAppAutomateBuildId } from "../failurelogs-utils/resolve-app-build-id.js";
import { CallerError } from "../../lib/error.js";
import { encodePathSegment } from "../../lib/path-segment.js";
import {
  trustedRedirectGuard,
  isTrustedAssetUrl,
  isRedirectRefused,
} from "../../lib/trusted-hosts.js";

/** The session is unknown to the generic logs endpoint (404). */
export class SessionLogsNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionLogsNotFoundError";
  }
}

export const MAX_SCREENSHOT_BYTES = globalConfig.REMOTE_MCP
  ? 10 * 1024 * 1024
  : undefined;

/**
 * The most of a session log that is scanned for screenshot URLs. The log is read as a
 * stream and never held whole, so this bounds time rather than memory; a log past it is
 * not one a session that took screenshots produces.
 */
/** How many screenshots, counted from the end of the session, are returned. */
export const MAX_SCREENSHOTS = 5;

export const MAX_LOG_SCAN_BYTES = 512 * 1024 * 1024;

/**
 * The most of one line that is kept while waiting for its end. Every pattern matches at
 * the start of a line, so a line that runs on (a page source in a RESPONSE) adds nothing
 * past this and is not buffered.
 */
export const MAX_LINE_SCAN_CHARS = 8 * 1024;

async function extractScreenshotUrls(
  sessionId: string,
  sessionType: SessionType,
  config: BrowserStackConfig,
): Promise<ScreenshotEntry[]> {
  const authString = getBrowserStackAuth(config);
  const auth = Buffer.from(authString).toString("base64");

  const isAutomate = sessionType === SessionType.Automate;
  const host = sessionApiHost(sessionType);
  const baseUrl = `${host}/${isAutomate ? "automate" : "app-automate"}`;

  const url = `${baseUrl}/sessions/${encodePathSegment(sessionId, "sessionId")}/logs`;
  // Streamed: a session's log can run to tens of megabytes, and only its lines matter.
  const response = await apiClient.get({
    url,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${auth}`,
    },
    responseType: "stream",
    raise_error: false,
  });

  if (!response.ok) {
    discardStream(response.data);
    if (response.status === 404) {
      throw new SessionLogsNotFoundError("Invalid session ID for Session");
    }
    await assertOkResponse(response, "Session");
  }

  const body: unknown = response.data;
  const scanner = new ScreenshotUrlScanner();
  if (isReadable(body)) {
    await scanLines(body, scanner);
  } else {
    // A body already in memory, which a mocked client or a non-stream answer gives.
    const text = typeof body === "string" ? body : JSON.stringify(body);
    for (const line of text.split("\n")) scanner.push(line);
  }
  return trustedEntries(scanner);
}

/**
 * The scanner's screenshots, or an error when it matched screenshot lines but trusts none
 * of their hosts. That is this server's allowlist or patterns lagging behind the logs, not
 * a session without screenshots, so it must not pass for an empty result.
 */
function trustedEntries(scanner: ScreenshotUrlScanner): ScreenshotEntry[] {
  const entries = scanner.entries();
  if (entries.length === 0 && scanner.sawScreenshots()) {
    throw new Error(
      "This session's screenshots are on a host this server does not recognise. Open the session in the BrowserStack dashboard to view them.",
    );
  }
  return entries;
}

export function isReadable(
  body: unknown,
): body is AsyncIterable<Buffer | string> {
  return (
    typeof body === "object" &&
    body !== null &&
    typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function"
  );
}

export function discardStream(body: unknown): void {
  const stream = body as { destroy?: () => void } | undefined;
  if (typeof stream?.destroy === "function") stream.destroy();
}

export interface LineSink {
  push(line: string): void;
}

export interface ScanOptions {
  maxBytes?: number;
  /** The most of one line kept; the rest of a longer line is dropped. */
  maxLineChars?: number;
  /** What the scan is for, as in "too large … to <purpose> here". */
  purpose?: string;
}

/**
 * Feed a log to the sink one line at a time, holding at most one partial line. Stops,
 * and says so, past `maxBytes`.
 */
export async function scanLines(
  body: AsyncIterable<Buffer | string>,
  sink: LineSink,
  {
    maxBytes = MAX_LOG_SCAN_BYTES,
    maxLineChars = MAX_LINE_SCAN_CHARS,
    purpose = "find screenshots",
  }: ScanOptions = {},
): Promise<void> {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let overflowing = false;
  let total = 0;
  for await (const chunk of body) {
    total += chunk.length;
    if (total > maxBytes) {
      discardStream(body);
      throw new CallerError(
        `The logs for this session are too large (over ${Math.round(maxBytes / 1024 / 1024)} MB) to ${purpose} here. Open the session in the BrowserStack dashboard to view them.`,
      );
    }
    const text =
      typeof chunk === "string" ? chunk : decoder.write(chunk as Buffer);
    let from = 0;
    for (;;) {
      const nl = text.indexOf("\n", from);
      if (nl === -1) break;
      sink.push(
        overflowing
          ? pending
          : (pending + text.slice(from, nl)).slice(0, maxLineChars),
      );
      pending = "";
      overflowing = false;
      from = nl + 1;
    }
    if (!overflowing && from < text.length) {
      pending += text.slice(from);
      if (pending.length > maxLineChars) {
        pending = pending.slice(0, maxLineChars);
        overflowing = true;
      }
    }
  }
  pending += decoder.end();
  if (pending) sink.push(pending.slice(0, maxLineChars));
}

const LOG_PREFIX = String.raw`^\d{4}-\d{1,2}-\d{1,2} \d{1,2}:\d{1,2}:\d{1,2}:\d{1,3} `;
const LINE_TYPE_PATTERN = new RegExp(`${LOG_PREFIX}([A-Z_]+) `);
const SCREENSHOT_REQUEST_PATTERN = new RegExp(
  String.raw`${LOG_PREFIX}REQUEST \[[^\]]+\] GET /session/[^/\s]+/screenshot(\s|$)`,
);
const RESPONSE_VALUE_PATTERN = new RegExp(
  String.raw`${LOG_PREFIX}RESPONSE \{"value"\s*:\s*"(https://[^"]+)"`,
);
const DEBUG_SCREENSHOT_PATTERN = new RegExp(
  String.raw`${LOG_PREFIX}DEBUG (https://\S+)$`,
);
const LOG_TIMESTAMP =
  /^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{1,2}):(\d{1,2}):\d{1,3} /;

/** A log line's time as `YYYY-MM-DD HH:MM:SS`; the logs do not zero-pad their fields. */
function logTime(line: string): string | undefined {
  const match = LOG_TIMESTAMP.exec(line);
  if (!match) return undefined;
  const [, year, ...rest] = match;
  const [month, day, hour, minute, second] = rest.map((part) =>
    part.padStart(2, "0"),
  );
  return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
}

/** A screenshot URL and the time of the log line it was found on. */
export type ScreenshotEntry = { url: string; takenAt?: string };

/**
 * Collects screenshot URLs from a log one line at a time: a visual-log DEBUG line, or the
 * RESPONSE to a `GET /screenshot` request. Between that request and its response the
 * log carries other line types, which are passed over; another REQUEST first means the
 * response never came.
 */
export class ScreenshotUrlScanner {
  private readonly found: ScreenshotEntry[] = [];
  private awaitingResponse = false;

  push(rawLine: string): void {
    const line = rawLine.trimEnd();

    const debugMatch = line.match(DEBUG_SCREENSHOT_PATTERN);
    if (debugMatch) {
      this.found.push({ url: debugMatch[1], takenAt: logTime(line) });
      return;
    }
    if (SCREENSHOT_REQUEST_PATTERN.test(line)) {
      this.awaitingResponse = true;
      return;
    }
    if (!this.awaitingResponse) return;

    const lineType = line.match(LINE_TYPE_PATTERN)?.[1];
    if (lineType === "REQUEST") {
      this.awaitingResponse = false;
    } else if (lineType === "RESPONSE") {
      this.awaitingResponse = false;
      const valueMatch = line.match(RESPONSE_VALUE_PATTERN);
      if (valueMatch)
        this.found.push({ url: valueMatch[1], takenAt: logTime(line) });
    }
  }

  urls(): string[] {
    return this.entries().map((entry) => entry.url);
  }

  /** Trusted screenshot URLs in log order, each kept at its first sighting. */
  entries(): ScreenshotEntry[] {
    const seen = new Set<string>();
    return this.found.filter((entry) => {
      if (seen.has(entry.url) || !isTrustedAssetUrl(entry.url)) return false;
      seen.add(entry.url);
      return true;
    });
  }

  /** Whether any line carried a screenshot URL, trusted or not. */
  sawScreenshots(): boolean {
    return this.found.length > 0;
  }
}

export function parseScreenshotUrls(text: string): string[] {
  const scanner = new ScreenshotUrlScanner();
  for (const line of text.split("\n")) scanner.push(line);
  return scanner.urls();
}

function detectImageMimeType(buffer: Buffer): string {
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  return "image/png";
}

export type Screenshot = {
  url: string;
  base64: string;
  mimeType: string;
  /** Log time of the screenshot, when the log gives one. */
  takenAt?: string;
  /** 1-based position among all of the session's screenshots. */
  position?: number;
  /** How many screenshots the session has in all. */
  total?: number;
};

// Returns null for a screenshot over MAX_SCREENSHOT_BYTES, or one whose download
// tried to redirect off the trusted hosts, so the rest still load.
async function fetchAndCompress(url: string): Promise<Screenshot | null> {
  let response;
  try {
    response = await apiClient.get({
      url,
      responseType: "arraybuffer",
      maxContentLength: MAX_SCREENSHOT_BYTES,
      maxRedirects: 5,
      beforeRedirect: trustedRedirectGuard("screenshot"),
      raise_error: false,
    });
  } catch (error) {
    if (isRedirectRefused(error)) {
      return null;
    }
    throw error;
  }
  if (response.status === 413) {
    return null;
  }
  if (!response.ok) {
    throw new Error(
      `Failed to download screenshot: ${response.status} ${response.statusText}`,
    );
  }
  // Axios returns response.data as a Buffer for binary data
  const buffer = Buffer.from(response.data);
  const base64 = await maybeCompressBase64(buffer.toString("base64"));
  // Detect AFTER compression: sharp re-encodes anything over 1 MB to PNG, so
  // reading the original bytes would label a large JPEG with the wrong type.
  return {
    url,
    base64,
    mimeType: detectImageMimeType(Buffer.from(base64, "base64")),
  };
}

// Each entry's log time and position are carried onto its image.
type LabelledEntry = ScreenshotEntry & { position: number; total: number };

//Converts screenshot URLs to base64 encoded images
async function convertUrlsToBase64(
  entries: LabelledEntry[],
): Promise<Screenshot[]> {
  const urls = entries.map((entry) => entry.url);
  let results: Array<Screenshot | null>;
  // Hosted pods are memory-constrained: process one image at a time. Local runs
  // keep the concurrent path.
  if (globalConfig.REMOTE_MCP) {
    results = [];
    for (const url of urls) {
      results.push(await fetchAndCompress(url));
    }
  } else {
    results = await Promise.all(urls.map(fetchAndCompress));
  }

  const screenshots: Screenshot[] = [];
  results.forEach((shot, index) => {
    if (!shot) return;
    const { takenAt, position, total } = entries[index];
    screenshots.push({
      ...shot,
      ...(takenAt && { takenAt }),
      position,
      total,
    });
  });
  if (urls.length > 0 && screenshots.length === 0) {
    throw new CallerError(
      "The screenshots in this session are too large (over 10 MB each) to fetch here. Open the session in the BrowserStack dashboard to view them.",
    );
  }
  return screenshots;
}

//Fetches and converts screenshot URLs to base64 encoded images
export async function fetchAutomationScreenshots(
  sessionId: string,
  sessionType: SessionType = SessionType.Automate,
  config: BrowserStackConfig,
) {
  let entries: ScreenshotEntry[];
  try {
    entries = await extractScreenshotUrls(sessionId, sessionType, config);
  } catch (error) {
    // Only a 404 can mean a framework session; anything else keeps its own error.
    if (
      sessionType !== SessionType.AppAutomate ||
      !(error instanceof SessionLogsNotFoundError)
    ) {
      throw error;
    }
    const framework = await frameworkScreenshots(sessionId, config);
    if (!framework) throw error;
    return framework;
  }
  if (entries.length === 0) {
    return [];
  }

  // Take only the last few, oldest first, each with its place in the session.
  const total = entries.length;
  const last = entries
    .map((entry, index) => ({ ...entry, position: index + 1, total }))
    .slice(-MAX_SCREENSHOTS);
  return await convertUrlsToBase64(last);
}

// Limits for Maestro screenshot archives, so one call cannot exhaust a pod's memory.
export const MAX_ZIP_BYTES = 10 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 500;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 25 * 1024 * 1024;
const IMAGE_FILE = /\.(png|jpe?g)$/i;

/**
 * Inflate one archive entry, stopping as soon as it passes `maxBytes`. The size
 * in the archive header is not trusted: a crafted entry can claim to be small.
 */
export function readEntryCapped(
  entry: JSZip.JSZipObject,
  maxBytes: number,
): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const stream = entry.nodeStream("nodebuffer") as NodeJS.ReadableStream & {
      destroy?: () => void;
    };
    stream.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        chunks.length = 0;
        stream.pause();
        stream.destroy?.();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    stream.on("error", (error: Error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    stream.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });
  });
}

/**
 * Screenshots of a framework session (Maestro packs them per test as a zip), or
 * undefined when the session is not part of a framework build. Frameworks without
 * screenshots throw a message saying where the evidence is instead.
 */
async function frameworkScreenshots(
  sessionId: string,
  config: BrowserStackConfig,
): Promise<Screenshot[] | undefined> {
  // A failed lookup here means "not a framework session": the caller keeps the
  // original error instead of reporting this secondary failure.
  let build;
  let cases;
  try {
    const buildId = await resolveAppAutomateBuildId(sessionId, config);
    if (!buildId) return undefined;
    build = await findFrameworkBuild(buildId, config);
    if (!build) return undefined;
    cases = (await getFrameworkTestCases(build, sessionId, config)) ?? [];
  } catch {
    return undefined;
  }
  const withShots = failedFirst(cases).find((c) =>
    isBrowserStackUrl(c.fields.screenshots),
  );
  // The framework captured none: the run's own set-up, so the caller's in telemetry.
  if (!withShots) {
    throw new CallerError(
      `This ${build.framework.name} session has no screenshots. Use getFailureLogs ` +
        "for its test logs, or the video log type for its recording.",
    );
  }

  const file = await downloadTestCaseFile(
    withShots.fields.screenshots as string,
    config,
    { binary: true, maxBytes: MAX_ZIP_BYTES },
  );
  if (file.tooLarge) {
    throw new Error(
      "The screenshots for this session are over 10 MB. Open the session in the BrowserStack dashboard to view them.",
    );
  }
  const zip = await JSZip.loadAsync(Buffer.from(file.data));
  const entries = Object.values(zip.files);
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(
      "This session's screenshot archive has too many files to read here. Open the session in the BrowserStack dashboard to view them.",
    );
  }
  const images = entries
    .filter((entry) => !entry.dir && IMAGE_FILE.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    .slice(-5);

  const screenshots: Screenshot[] = [];
  let budget = MAX_TOTAL_IMAGE_BYTES;
  // One image at a time, newest last, so at most one inflated image is held.
  for (const entry of images) {
    if (budget <= 0) break;
    const buffer = await readEntryCapped(
      entry,
      Math.min(MAX_IMAGE_BYTES, budget),
    );
    if (!buffer) continue;
    budget -= buffer.length;
    const base64 = await maybeCompressBase64(buffer.toString("base64"));
    screenshots.push({
      url: `${withShots.fields.screenshots as string}#${entry.name}`,
      base64,
      mimeType: detectImageMimeType(Buffer.from(base64, "base64")),
    });
  }
  if (images.length > 0 && screenshots.length === 0) {
    throw new Error(
      "The screenshots in this session are too large (over 10 MB each) to fetch here. Open the session in the BrowserStack dashboard to view them.",
    );
  }
  return screenshots;
}
