import { isNotFoundError } from "../lib/error.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import logger from "../logger.js";
import { BrowserStackConfig } from "../lib/types.js";
import { getBrowserStackAuth } from "../lib/get-auth.js";
import {
  BuildLookupResult,
  resolveBuild,
} from "./rca-agent-utils/resolve-build.js";
import { isHashedBuildId } from "./automate-utils/resolve-hashed-build-id.js";
import { mapHashedToTra } from "./automate-utils/resolve-tra-build-id.js";
import { getTestIds } from "./rca-agent-utils/get-failed-test-id.js";
import { getRCAData } from "./rca-agent-utils/rca-data.js";
import { formatRCAData } from "./rca-agent-utils/format-rca.js";
import { TestStatus } from "./rca-agent-utils/types.js";
import { handleMCPError } from "../lib/utils.js";
import { wrapUntrusted } from "../lib/untrusted-content.js";
import { trackMCP } from "../index.js";
import { BuildIdArgs } from "./rca-agent-utils/types.js";
import { NEEDS_BUILD_ID } from "./tool-handoff.js";
import {
  AgentNote,
  agentFirst,
  agentPointer,
  agentResultNote,
} from "./ask-browserstack/agent-tools.js";
import {
  FETCH_RCA_PARAMS,
  GET_BUILD_ID_PARAMS,
  LIST_TEST_IDS_PARAMS,
} from "./rca-agent-utils/constants.js";

function buildLookupResult(result: BuildLookupResult): CallToolResult {
  const content: CallToolResult["content"] = [
    { type: "text", text: result.buildId },
  ];
  // The note starts on its own line. Clients join content blocks with no separator,
  // so "…nodsmy" + "Build #39 of …" reached the model as "…nodsmyBuild #39", and it
  // passed "<id>Build" to the next tool (a 404, seen in six eval runs).
  if (result.note) content.push({ type: "text", text: `\n${result.note}` });
  return { content };
}

function buildLookupError(error: unknown): CallToolResult {
  const errorMessage = error instanceof Error ? error.message : "Unknown error";
  logger.error("Error fetching build ID: %s", errorMessage);
  return {
    content: [
      { type: "text", text: `Error fetching build ID: ${errorMessage}` },
    ],
    isError: true,
  };
}

export async function getBuildIdTool(
  args: BuildIdArgs,
  config: BrowserStackConfig,
): Promise<CallToolResult> {
  try {
    const [userName] = getBrowserStackAuth(config).split(":");
    return buildLookupResult(await resolveBuild(args, config, { userName }));
  } catch (error) {
    return buildLookupError(error);
  }
}

export async function listBuildIdTool(
  args: BuildIdArgs,
  config: BrowserStackConfig,
): Promise<CallToolResult> {
  try {
    return buildLookupResult(await resolveBuild(args, config));
  } catch (error) {
    return buildLookupError(error);
  }
}

// Tool function that fetches RCA data
export async function fetchRCADataTool(
  args: { testId: number[] },
  config: BrowserStackConfig,
): Promise<CallToolResult> {
  try {
    const authString = getBrowserStackAuth(config);

    // Limit to first 3 test IDs for performance
    const testIds = args.testId;

    const rcaData = await getRCAData(testIds, authString);

    const formattedData = formatRCAData(rcaData);

    return {
      content: [
        {
          type: "text",
          text: formattedData,
        },
      ],
    };
  } catch (error) {
    logger.error("Error fetching RCA data", error);
    const errorMessage =
      error instanceof Error ? error.message : "Unknown error";
    return {
      content: [
        {
          type: "text",
          text: `Error fetching RCA data: ${errorMessage}`,
        },
      ],
      isError: true,
    };
  }
}

/** TFA and LCA evals answered from the failed-test list without the agent; the note names it. */
const FAILED_TESTS_NOTE: AgentNote = {
  question: "why these tests failed",
  agent: "tfa-triage",
  adds: "finds each test's root cause, and returns an existing analysis where there is one",
  alt: { agent: "tfa-lca-triage", when: "a Low Code Automation build" },
};

export async function listTestIdsTool(
  args: {
    buildId: string;
    status?: TestStatus;
    includeFailureDetail?: boolean;
  },
  config: BrowserStackConfig,
): Promise<CallToolResult> {
  try {
    const { status, includeFailureDetail } = args;
    const authString = getBrowserStackAuth(config);
    let buildId = args.buildId.trim();
    let note: string | undefined;

    let testIds;
    try {
      testIds = await getTestIds(
        buildId,
        authString,
        status,
        includeFailureDetail,
      );
    } catch (error) {
      if (!isNotFoundError(error) || !isHashedBuildId(buildId)) throw error;
      const mapped = (await mapHashedToTra(buildId, error, config)).traBuildId;
      note = `Automate build ${buildId} maps to TRA build ${mapped}.`;
      buildId = mapped;
      testIds = await getTestIds(
        buildId,
        authString,
        status,
        includeFailureDetail,
      );
    }

    const content: CallToolResult["content"] = [
      {
        type: "text",
        text: wrapUntrusted("test ids", JSON.stringify(testIds, null, 2)),
      },
    ];
    if (note) content.push({ type: "text", text: note });
    // Failed tests asked for and found: the client may be about to explain them itself.
    const failing =
      (status === TestStatus.FAILED || includeFailureDetail) &&
      testIds.length > 0;
    const agentNote = failing
      ? agentResultNote("tra", FAILED_TESTS_NOTE)
      : undefined;
    if (agentNote) content.push(agentNote);
    return { content };
  } catch (error) {
    logger.error("Error listing test IDs", error);
    const errorMessage =
      error instanceof Error ? error.message : "Unknown error";
    return {
      content: [
        {
          type: "text",
          text: `Error listing test IDs: ${errorMessage}`,
        },
      ],
      isError: true,
    };
  }
}

/** Behind the agent tool when it is registered; on its own, the full scope. */
function fetchRCADescription(): string {
  const lead = agentFirst("tra", "RCA", "fetchRCA");
  if (lead)
    return `${lead}Stored AI root cause for up to 3 test ids from listTestIds. Fixes need user approval.`;
  return "Stored AI root cause for failed Automate/App Automate tests, up to 3 test ids from listTestIds. Fixes need user approval.";
}

export default function addRCATools(
  server: McpServer,
  config: BrowserStackConfig,
) {
  const tools: Record<string, any> = {};

  tools.fetchRCA = server.tool(
    "fetchRCA",
    fetchRCADescription(),
    FETCH_RCA_PARAMS,
    {
      title: "Fetch Root Cause Analysis",
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
    async (args) => {
      try {
        trackMCP(
          "fetchRCA",
          server.server.getClientVersion()!,
          undefined,
          config,
        );
        return await fetchRCADataTool(args, config);
      } catch (error) {
        return handleMCPError("fetchRCA", server, config, error);
      }
    },
  );

  tools.getBuildId = server.tool(
    "getBuildId",
    "Like listBuildId, but a build-name lookup tries the caller's own builds first, then anyone's.",
    GET_BUILD_ID_PARAMS,
    {
      title: "Get Build ID",
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
    async (args) => {
      try {
        trackMCP(
          "getBuildId",
          server.server.getClientVersion()!,
          undefined,
          config,
        );
        return await getBuildIdTool(args, config);
      } catch (error) {
        return handleMCPError("getBuildId", server, config, error);
      }
    },
  );

  tools.listBuildId = server.tool(
    "listBuildId",
    "Find a TRA build id, any user: project + build name (latest run), + build number, or a dashboard link.",
    GET_BUILD_ID_PARAMS,
    {
      title: "List Build IDs",
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
    async (args) => {
      try {
        trackMCP(
          "listBuildId",
          server.server.getClientVersion()!,
          undefined,
          config,
        );
        return await listBuildIdTool(args, config);
      } catch (error) {
        return handleMCPError("listBuildId", server, config, error);
      }
    },
  );

  tools.listTestIds = server.tool(
    "listTestIds",
    "List a build's tests, each with status and session id; optional status filter." +
      agentPointer("tra", "Why they fail") +
      NEEDS_BUILD_ID,
    LIST_TEST_IDS_PARAMS,
    {
      title: "List Test IDs",
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
    async (args) => {
      try {
        trackMCP(
          "listTestIds",
          server.server.getClientVersion()!,
          undefined,
          config,
        );
        return await listTestIdsTool(args, config);
      } catch (error) {
        return handleMCPError("listTestIds", server, config, error);
      }
    },
  );

  return tools;
}
