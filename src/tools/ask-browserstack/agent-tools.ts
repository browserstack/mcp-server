/**
 * A product's agent tool (`testManagementAIAgents`): askBrowserStackAI with the product fixed and the
 * agent named by the caller.
 *
 * It is a second door to the same handler, so approvals, check-backs, questions and uploads
 * behave exactly as they do there. Two things differ: a new turn carries the agent as an
 * `@agent` mention, so BrowserStack AI starts that agent instead of choosing one from the
 * wording; and every `next_step` names this tool, with the agent, instead of
 * askBrowserStackAI.
 */

import {
  agentHandle,
  agentToolName,
  agentsOf,
} from "../capability-registry/agents.js";
import { indexPaths } from "../capability-registry/config.js";
import { sharedRegistry } from "../capability-registry/shared-registry.js";
import { AgentDoc } from "../capability-registry/types.js";
import { recordOnCall } from "../../lib/call-context.js";
import { currentRegion } from "../../lib/regional-host.js";
import { isEnabled as askIsEnabled } from "./config.js";
import { AgentRequest, AskResult } from "./types.js";
import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export interface AgentVia {
  /** The tool the call came through, e.g. `testManagementAIAgents`. */
  tool: string;
  /** The agent the caller named. */
  agent: AgentDoc;
  /** What the tool takes as `agent` for it, carried back on every `next_step`. */
  handle: string;
  /** The project the caller named (`PR-…`, a name or its numeric id). */
  project?: string;
  /** The Test Management folder the caller named, for a new turn. */
  folder?: string;
}

/**
 * The request fields that start `agent`: the mention BrowserStack AI acts on, and the task
 * led by `@<name>` as a chat message is, so the model reads the same request either way.
 * `projectId` (numeric) is the project the run works in, as the page's project is in chat.
 */
export function agentMention(
  query: string,
  agent: AgentDoc,
  projectId?: string,
  folder?: { id: string; title: string },
): Pick<AgentRequest, "task" | "context"> {
  const tag = `@${agent.name}`;
  const task = query.trimStart().startsWith(tag) ? query : `${tag} ${query}`;
  return {
    task,
    context: {
      ...(projectId ? { project_id: projectId } : {}),
      // The folder the user is in, as chat's page sends it: the flat id and the
      // project → folder hierarchy, whose leaf the agent reads.
      ...(projectId && folder
        ? {
            folder_id: folder.id,
            entities: [
              { type: "project", id: projectId },
              {
                type: "folder",
                id: folder.id,
                ...(folder.title ? { title: folder.title } : {}),
              },
            ],
          }
        : {}),
      mentions: [
        {
          type: "agent",
          id: agent.name,
          ...(agent.title ? { title: agent.title } : {}),
        },
      ],
    },
  };
}

/**
 * The result as the agent tool returns it: a `next_step` that calls askBrowserStackAI is
 * pointed at this tool instead, with `agent` (required there) and without `product` (the
 * tool fixes it). Anything else is returned as it came.
 */
export function viaAgentTool(payload: AskResult, via: AgentVia): AskResult {
  const step = payload.next_step;
  if (!step || step.call !== "askBrowserStackAI") return payload;
  const params: Record<string, unknown> = { ...step.params };
  delete params.product;
  return {
    ...payload,
    next_step: {
      instruction: step.instruction.replace(/askBrowserStackAI/g, via.tool),
      call: via.tool,
      // The project rides along, so a later answer can be read in it (the folder a
      // save goes to is looked up there).
      params: {
        agent: via.handle,
        ...(via.project ? { project: via.project } : {}),
        ...params,
      },
    },
  };
}

/**
 * The product's agents, from the capability index. None when the index cannot be read:
 * then there is no agent tool, and askBrowserStackAI still routes on the wording.
 */
export function indexedAgents(product: string): AgentDoc[] {
  try {
    const { registry } = sharedRegistry(indexPaths(), { announce: false });
    // An agent-only product (no capabilities published here, e.g. lca) is kept out of
    // `index.products` so listProducts and searchCapability never offer it.
    return agentsOf(
      registry.index.products[product] ?? registry.agentProducts[product],
    );
  } catch {
    return [];
  }
}

/**
 * A one-line pointer from a single-purpose tool to the product's agent tool, e.g.
 * " Why it failed: testFailureAnalysisAIAgent.", or "" when that tool is not registered (Ask AI
 * off, or no agents indexed), so a description never names a missing tool. The tool's own
 * description still leads, so a plain "list the failed tests" stays on the tool.
 */
export function agentPointer(product: string, ask: string): string {
  if (!hasAgentTool(product)) return "";
  return ` ${ask}: ${agentToolName(product)}.`;
}

/** Which agent a result note names, and what it adds over the tool's own data. */
export interface AgentNote {
  /** The user's question this note is for, e.g. "why this session failed". */
  question: string;
  /** The agent's index name, e.g. "tfa-debug-session". */
  agent: string;
  /** What the agent does beyond this result, from its own index description. */
  adds: string;
  /** A second agent for a narrower case, e.g. Low Code Automation builds. */
  alt?: { agent: string; when: string };
}

/**
 * A line appended to a single-purpose tool's result, naming the agent that answers the
 * question the data was probably fetched for. `undefined` when the agent is not reachable,
 * so a result never names a tool the caller cannot use.
 *
 * WHY IN THE RESULT. Claude Code loads tools by name and reads a description only after it
 * has chosen the tool, so a pointer there arrives too late. The result is read exactly where
 * the client decides whether to write the answer itself.
 *
 * WHY THIS SHAPE. Every note is built here, so the wording stays one routing signal:
 *   1. a condition on the USER's question: a request for the data itself does not meet it,
 *      so plain "get me the logs" stays on the tool and nothing is pushed;
 *   2. the agent and what it adds over this data, taken from its index description so it
 *      claims nothing the agent does not do;
 *   3. how to call it, in the agent tool's own words ("verbatim, as `query`").
 * Only on tools an eval showed being used to do an agent's job; nowhere else.
 */
export function agentResultNote(
  product: string,
  note: AgentNote,
): { type: "text"; text: string } | undefined {
  if (!agentToolServes()) return undefined;
  const agents = indexedAgents(product);
  const handleOf = (name: string) => {
    const agent = agents.find((a) => a.name === name);
    return agent ? agentHandle(agent) : undefined;
  };
  const handle = handleOf(note.agent);
  if (!handle) return undefined;
  const altHandle = note.alt && handleOf(note.alt.agent);
  const alt =
    note.alt && altHandle
      ? ` For ${note.alt.when}, use agent '${altHandle}'.`
      : "";
  // Every caller adds the note it is given, so the row can say the result carried one.
  recordOnCall({ agent_note: true });
  return {
    type: "text",
    // On its own line: clients join content blocks with no separator.
    text:
      `\nIf the user asked ${note.question}: ${agentToolName(product)} with agent ` +
      `'${handle}' ${note.adds}.${alt} Pass the user's request, verbatim, as \`query\`.`,
  };
}

/**
 * How to get RCA for a TRA build, in the agent-first order fetchRCA's own description gives:
 * the agent tool when it is registered, fetchRCA only if it errors; otherwise fetchRCA.
 */
export function rcaRoute(): string {
  return hasAgentTool("tra")
    ? `${agentToolName("tra")} (fetchRCA only if it errors)`
    : "listTestIds, then fetchRCA";
}

function hasAgentTool(product: string): boolean {
  return agentToolServes() && indexedAgents(product).length > 0;
}

/**
 * Whether this account can use the agent tools at all. They refuse accounts outside the US,
 * so pointing one there would cost the client a call that can only fail.
 */
function agentToolServes(): boolean {
  const region = currentRegion();
  return askIsEnabled() && (region === undefined || region === "us");
}

/**
 * The lead of a legacy tool that overlaps the product's agent tool (fetchRCA): for `job`, the
 * agent goes first, and `legacy` only when the user names it or the agent errors. Not "can't
 * answer": clients read that as "still running" or "not detailed enough" and called both. It
 * leads because a client matching "Generate RCA" to a tool called fetchRCA never read a rule
 * at the end. "" when the agent tool is not registered, so the legacy tool keeps its plain
 * description. A caller that names the tool directly (a CI pipeline) is not affected.
 */
export function agentFirst(
  product: string,
  job: string,
  legacy: string,
): string {
  if (!hasAgentTool(product)) return "";
  return `Fallback: for ${job} use ${agentToolName(product)} unless it errors or ${legacy} is named. `;
}

/**
 * What a client can use instead when a product's agent cannot run for this request (not
 * enabled for the account, outside the US, or failed). Short: the client picks the tools.
 */
const AGENT_FALLBACKS: Record<string, string> = {
  tra:
    "BrowserStack AI is not available for this request. getFailureLogs, listTestIds, " +
    "fetchRCA and fetchBuildInsights return the build and test data directly; use them instead.",
};

/** The product's fallback line, on its own line, or undefined when it has none. */
export function agentFallback(product: string): string | undefined {
  const line = AGENT_FALLBACKS[product];
  return line && `\n${line}`;
}

/**
 * The agent tool's result, plus the product's fallback line when the run failed. A run
 * waiting on the user, refused by them, finished, or rate-limited (it may still hold an
 * answer to send again) is left alone: a second next step would compete with its own.
 */
export function withAgentFallback(
  product: string,
  result: CallToolResult,
): CallToolResult {
  const fallback = agentFallback(product);
  if (!fallback || !agentRunFailed(result)) return result;
  recordOnCall({ agent_fallback: true });
  return {
    ...result,
    // On its own line: clients join content blocks with no separator.
    content: [...(result.content ?? []), { type: "text", text: fallback }],
  };
}

/**
 * The result's own status decides, not `isError`: a rate-limited run is marked `isError`
 * too, and may be waiting for the same call again. `isError` counts only when there is no
 * status to read (a call that failed before BrowserStack AI answered).
 */
function agentRunFailed(result: CallToolResult): boolean {
  const first = result.content?.[0];
  if (first?.type === "text") {
    try {
      const status = JSON.parse(first.text)?.status;
      if (typeof status === "string") return status === "error";
    } catch {
      // Not a status block: fall through to isError.
    }
  }
  return result.isError === true;
}
