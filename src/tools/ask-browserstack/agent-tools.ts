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
}

/**
 * The request fields that start `agent`: the mention BrowserStack AI acts on, and the task
 * led by `@<name>` as a chat message is, so the model reads the same request either way.
 */
export function agentMention(
  query: string,
  agent: AgentDoc,
): Pick<AgentRequest, "task" | "context"> {
  const tag = `@${agent.name}`;
  const task = query.trimStart().startsWith(tag) ? query : `${tag} ${query}`;
  return {
    task,
    context: {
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
      params: { agent: via.handle, ...params },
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
    return agentsOf(registry.index.products[product]);
  } catch {
    return [];
  }
}

/**
 * A one-line pointer from a single-purpose tool to the product's agent tool, e.g.
 * " Why it failed: testReportingAIAgents.", or "" when that tool is not registered (Ask AI
 * off, or no agents indexed), so a description never names a missing tool. The tool's own
 * description still leads, so a plain "list the failed tests" stays on the tool.
 */
export function agentPointer(product: string, ask: string): string {
  if (!hasAgentTool(product)) return "";
  return ` ${ask}: ${agentToolName(product)}.`;
}

/**
 * An FYI appended to a single-purpose tool's result, naming the agent that does the fuller
 * job: `undefined` when the agent is not reachable, so a result never names a missing tool.
 *
 * In the result, not only the description: Claude Code loads tools by name and reads a
 * description only once it has already chosen the tool, so a pointer there arrives too late.
 * The result is read right where the client decides whether to write the answer itself.
 * It ends with the client's own way on, so it informs rather than redirects.
 */
export function agentResultNote(
  product: string,
  agentName: string,
  job: string,
): { type: "text"; text: string } | undefined {
  if (!askIsEnabled()) return undefined;
  const agent = indexedAgents(product).find((a) => a.name === agentName);
  if (!agent) return undefined;
  return {
    type: "text",
    // On its own line: clients join content blocks with no separator.
    text:
      `\nFYI: ${job}: call ${agentToolName(product)} with agent ` +
      `'${agentHandle(agent)}' and the user's request as \`query\`. ` +
      "To work from this data yourself, carry on.",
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
  return askIsEnabled() && indexedAgents(product).length > 0;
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
  return `Fallback: for ${job} use ${agentToolName(product)}; call this only if it errors or the user names ${legacy}. `;
}

/**
 * The legacy tool to fall back to when an agent fails, by agent handle. Only the agents
 * whose job the legacy tool also does: a failed dashboard or session run has no fetchRCA
 * answer to fall back to.
 */
const RCA_FALLBACK =
  "BrowserStack AI could not answer. For failed tests, fetchRCA returns the stored AI " +
  "root cause for up to 3 test ids from listTestIds.";
const AGENT_FALLBACKS: Record<string, string> = {
  analyse_test_failures: RCA_FALLBACK,
  analyse_low_code_test_failures: RCA_FALLBACK,
};

/**
 * The agent tool's result, plus the agent's fallback line when the run failed. A run
 * waiting on the user, refused by them, finished, or rate-limited (it may still hold an
 * answer to send again) is left alone: a second next step would compete with its own.
 */
export function withAgentFallback(
  handle: string,
  result: CallToolResult,
): CallToolResult {
  const fallback = AGENT_FALLBACKS[handle];
  if (!fallback || !agentRunFailed(result)) return result;
  return {
    ...result,
    // On its own line: clients join content blocks with no separator.
    content: [
      ...(result.content ?? []),
      { type: "text", text: `\n${fallback}` },
    ],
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
