import type { ApiResponse } from "../../lib/apiClient.js";
import appConfig from "../../config.js";

export const MAX_LOG_BYTES = appConfig.REMOTE_MCP ? 5 * 1024 * 1024 : undefined;

export interface LogResponse {
  logs?: any[];
  message?: string;
}

export interface HarFile {
  log: {
    entries: HarEntry[];
  };
}

export interface HarEntry {
  startedDateTime: string;
  request: {
    method: string;
    url: string;
    queryString?: { name: string; value: string }[];
  };
  response: {
    status: number;
    statusText?: string;
    _error?: string;
  };
  serverIPAddress?: string;
  time?: number;
}

/** The session has no such log here (404). Opt-in, so the caller can try elsewhere. */
export class LogsNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LogsNotFoundError";
  }
}

export function validateLogResponse(
  response: Response | ApiResponse,
  logType: string,
): LogResponse | null {
  if (!response.ok) {
    if (response.status === 413) {
      return {
        message: `The ${logType} for this session are too large (over 5 MB) to analyze here. Open the session in the BrowserStack dashboard to view them.`,
      };
    }
    if (response.status === 404) {
      return { message: `No ${logType} available for this session` };
    }
    if (response.status === 401 || response.status === 403) {
      return {
        message: `Unable to access ${logType} - please check your credentials`,
      };
    }
    return { message: `Unable to fetch ${logType} at this time` };
  }
  return null;
}

export function filterLinesByKeywords(
  logText: string,
  keywords: string[],
): string[] {
  return logText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) =>
      keywords.some((keyword) => line.toLowerCase().includes(keyword)),
    );
}
