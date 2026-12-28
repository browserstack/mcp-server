import { HttpError, isNotFoundError } from "../lib/error.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  fetchAutomationScreenshots,
  MAX_SCREENSHOTS,
} from "./automate-utils/fetch-screenshots.js";
import {
  DEFAULT_SESSION_LIST_LIMIT,
  listSessionIds,
  UnknownBuildError,
} from "./automate-utils/list-session-ids.js";
import {
  isTraBuildId,
  NoSessionsError,
  otherSessionType,
  resolveHashedBuildId,
} from "./automate-utils/resolve-hashed-build-id.js";
import { SessionType } from "../lib/constants.js";
import {
  findFrameworkBuild,
  frameworkSessions,
} from "./appautomate-utils/framework-builds.js";
import { trackMCP } from "../lib/instrumentation.js";
import logger from "../logger.js";
import { BrowserStackConfig } from "../lib/types.js";
import { markCallerFault } from "../lib/upstream-status.js";
import { wrapUntrusted } from "../lib/untrusted-content.js";

/** "Screenshot 10 of 12, taken at …", or nothing when the screenshot has no position. */
function screenshotLabel(screenshot: {
  position?: number;
  total?: number;
  takenAt?: string;
}): string | undefined {
  if (!screenshot.position || !screenshot.total) return undefined;
  const at = screenshot.takenAt ? `, taken at ${screenshot.takenAt}` : "";
  return `Screenshot ${screenshot.position} of ${screenshot.total}${at}`;
}

/**
 * What was returned out of the session's screenshots. Those left out are either older than
 * the last few or ones among the last few that could not be fetched, which says so.
 */
export function screenshotSummary(
  screenshots: { position?: number; total?: number }[],
): string {
  const total = screenshots[0]?.total;
  if (!total) {
    return `Retrieved ${screenshots.length} screenshot(s) from the end of the session.`;
  }
  const wanted = Math.min(MAX_SCREENSHOTS, total);
  const unfetched = wanted - screenshots.length;
  if (unfetched > 0) {
    return (
      `Retrieved ${screenshots.length} of the last ${wanted} screenshots in the session ` +
      `(${total} in all), oldest first. ${unfetched} could not be fetched: too large, or ` +
      `stored somewhere this server does not download from.`
    );
  }
  return total > screenshots.length
    ? `Retrieved the last ${screenshots.length} of ${total} screenshots in the session, oldest first.`
    : `Retrieved ${screenshots.length} screenshot(s) from the end of the session.`;
}

// Tool function that fetches and processes screenshots from BrowserStack Automate session
export async function fetchAutomationScreenshotsTool(
  args: {
    sessionId: string;
    sessionType: SessionType;
  },
  config: BrowserStackConfig,
): Promise<CallToolResult> {
  try {
    const screenshots = await fetchAutomationScreenshots(
      args.sessionId,
      args.sessionType,
      config,
    );

    // The session was run without visual logs: the caller's set-up, not a failure here.
    // The two ways this server could once produce an empty result on its own are closed:
    // the log is read in full since #545, and screenshot lines whose hosts it does not
    // trust now throw from the reader instead of arriving here as nothing.
    if (screenshots.length === 0) {
      markCallerFault();
      return {
        content: [
          {
            type: "text",
            text: "No screenshots found in the session logs. Run with browserstack.debug: true to capture visual-log screenshots.",
          },
        ],
        isError: true,
      };
    }

    const results = screenshots.flatMap((screenshot, index) => {
      const image = {
        type: "image" as const,
        data: screenshot.base64,
        mimeType: screenshot.mimeType,
        _meta: {
          url: screenshot.url,
          index: index + 1,
          ...(screenshot.takenAt && { takenAt: screenshot.takenAt }),
        },
      };
      const label = screenshotLabel(screenshot);
      return label ? [{ type: "text" as const, text: label }, image] : [image];
    });

    const summary = screenshotSummary(screenshots);

    return {
      content: [{ type: "text", text: summary }, ...results],
    };
  } catch (error) {
    logger.error("Error during fetching screenshots", error);
    const errorMessage =
      error instanceof Error ? error.message : "Unknown error";
    return {
      content: [
        {
          type: "text",
          text: `Error during fetching screenshots: ${errorMessage}`,
        },
      ],
      isError: true,
    };
  }
}

export async function listSessionIdsTool(
  args: {
    sessionType: SessionType;
    buildId: string;
    limit?: number;
    offset?: number;
    status?: string;
  },
  config: BrowserStackConfig,
): Promise<CallToolResult> {
  try {
    const inputId = args.buildId.trim();
    const notes: string[] = [];
    let sessionType = args.sessionType;
    let buildId = inputId;
    let sessions: Awaited<ReturnType<typeof listSessionIds>> | undefined;

    const switched = (actual: SessionType) => {
      if (actual !== args.sessionType) {
        notes.push(
          `This build ran on ${actual}, not ${args.sessionType}; use sessionType "${actual}" for its sessions.`,
        );
      }
      sessionType = actual;
    };

    const fromTraBuild = async () => {
      const resolved = await resolveHashedBuildId(
        inputId,
        config,
        args.sessionType,
      );
      buildId = resolved.hashedBuildId;
      switched(resolved.sessionType);
      notes.push(
        `Resolved TRA build ${inputId} to hashed build id ${buildId}.`,
      );
      return listSessionIds({ ...args, sessionType, buildId }, config);
    };

    if (isTraBuildId(inputId)) {
      sessions = await fromTraBuild();
    } else {
      for (const candidate of [
        args.sessionType,
        otherSessionType(args.sessionType),
      ]) {
        try {
          sessions = await listSessionIds(
            { ...args, sessionType: candidate, buildId },
            config,
          );
          switched(candidate);
          break;
        } catch (error) {
          if (!(error instanceof UnknownBuildError)) throw error;
        }
      }
      if (!sessions) {
        // An all-hex id can still be an older TRA build id.
        try {
          sessions = await fromTraBuild();
        } catch (resolveError) {
          if (resolveError instanceof NoSessionsError) throw resolveError;
          if (
            resolveError instanceof HttpError &&
            !isNotFoundError(resolveError)
          ) {
            throw resolveError;
          }
          logger.debug(
            "listSessions: id is not a TRA build either",
            resolveError,
          );
          throw new UnknownBuildError(
            `No Automate, App Automate or TRA build has id "${inputId}". Pass the id from ` +
              "the dashboard build link, or the TRA build id from listBuildId.",
          );
        }
      }
    }

    // Framework builds (Maestro, Espresso, XCUITest, Flutter) are empty on the
    // generic App Automate list; their own build endpoint has the sessions.
    if (sessions.length === 0 && sessionType === SessionType.AppAutomate) {
      const framework = await findFrameworkBuild(buildId, config);
      if (framework) {
        const wanted = args.status?.trim().toLowerCase();
        const offset = args.offset ?? 0;
        sessions = frameworkSessions(framework)
          .filter((s) => !wanted || (s.status ?? "").toLowerCase() === wanted)
          .slice(offset, offset + (args.limit ?? DEFAULT_SESSION_LIST_LIMIT));
        notes.push(
          `This build ran through the ${framework.framework.name} framework API; sessions are listed from it.`,
        );
      }
    }

    const content: CallToolResult["content"] = [
      {
        type: "text",
        text:
          sessions.length === 0
            ? "No sessions found for this hashed build ID."
            : wrapUntrusted("session list", JSON.stringify(sessions, null, 2)),
      },
    ];
    for (const note of notes) {
      content.push({ type: "text", text: note });
    }

    return { content };
  } catch (error) {
    logger.error("Error listing session IDs", error);
    throw error;
  }
}

//Registers the fetchAutomationScreenshots tool with the MCP server
export default function addAutomationTools(
  server: McpServer,
  config: BrowserStackConfig,
) {
  const tools: Record<string, any> = {};

  tools.fetchAutomationScreenshots = server.tool(
    "fetchAutomationScreenshots",
    "Fetch screenshots captured during an Automate/App Automate session.",
    {
      sessionId: z
        .string()
        .describe("Session id from listSessions or listTestIds."),
      sessionType: z
        .enum([SessionType.Automate, SessionType.AppAutomate])
        .describe("Product the session ran on."),
    },
    {
      title: "Fetch Automation Screenshots",
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
    async (args) => {
      try {
        trackMCP(
          "fetchAutomationScreenshots",
          server.server.getClientVersion()!,
          undefined,
          config,
        );
        return await fetchAutomationScreenshotsTool(args, config);
      } catch (error) {
        trackMCP(
          "fetchAutomationScreenshots",
          server.server.getClientVersion()!,
          error,
          config,
        );
        const errorMessage =
          error instanceof Error ? error.message : "Unknown error";
        return {
          content: [
            {
              type: "text",
              text: `Error during fetching automate screenshots: ${errorMessage}`,
            },
          ],
          isError: true,
        };
      }
    },
  );

  tools.listSessions = server.tool(
    "listSessions",
    "List a build's sessions: session IDs, status, OS, browser/device, dashboard URL. Takes an Automate or a TRA build id.",
    {
      sessionType: z
        .enum([SessionType.Automate, SessionType.AppAutomate])
        .describe("Product the build ran on; the other is also tried."),
      buildId: z
        .string()
        .describe("Automate hashed build id, or TRA id from listBuildId."),
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          `Max sessions to return. Defaults to ${DEFAULT_SESSION_LIST_LIMIT}.`,
        ),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Pagination offset for the REST session list."),
      status: z
        .string()
        .optional()
        .describe(
          "Optional session status filter (e.g. done, running, error). Applied client-side.",
        ),
    },
    {
      title: "List Sessions",
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
    async (args) => {
      try {
        trackMCP(
          "listSessions",
          server.server.getClientVersion()!,
          undefined,
          config,
        );
        return await listSessionIdsTool(args, config);
      } catch (error) {
        trackMCP(
          "listSessions",
          server.server.getClientVersion()!,
          error,
          config,
        );
        const errorMessage =
          error instanceof Error ? error.message : "Unknown error";
        return {
          content: [
            {
              type: "text",
              text: `Error listing session IDs: ${errorMessage}`,
            },
          ],
          isError: true,
        };
      }
    },
  );

  return tools;
}
