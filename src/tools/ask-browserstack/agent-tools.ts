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

import { agentsOf } from "../capability-registry/agents.js";
import { indexPaths } from "../capability-registry/config.js";
import { sharedRegistry } from "../capability-registry/shared-registry.js";
import { AgentDoc } from "../capability-registry/types.js";
import { AgentRequest, AskResult } from "./types.js";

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
