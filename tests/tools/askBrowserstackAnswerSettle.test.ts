import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";

import { addAskBrowserStackAITool } from "../../src/tools/ask-browserstack/register.js";
import {
  settleAfterAnswer,
  waitingOn,
} from "../../src/tools/ask-browserstack/workflows.js";

vi.mock("../../src/lib/instrumentation.js", () => ({ trackMCP: vi.fn() }));
vi.mock("../../src/logger.js", () => ({
  default: { error: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

/**
 * After an answer, the call reads the run on until it has moved past the ask answered,
 * so the caller is never handed that ask again (and never answers it twice).
 */
const RUN = "run-" + "a".repeat(32);
const ASK = "wfq-" + "c".repeat(32);
const NEXT = "wfq-" + "d".repeat(32);
const GATE = "wf-" + "e".repeat(32);
const PERM = "perm-" + "f".repeat(32);

type Reading = { status: number; body: unknown };

const question = (askId: string, id = "save_tests"): Reading => ({
  status: 200,
  body: {
    status: "needs_input",
    conversation_id: RUN,
    questions: [
      {
        ask_id: askId,
        questions: [{ id, prompt: "Where do you want to save these tests?" }],
      },
    ],
  },
});
const gate = (permId: string): Reading => ({
  status: 200,
  body: {
    status: "needs_approval",
    run_id: RUN,
    conversation_id: RUN,
    asks: [{ perm_id: permId, description: "Save 1 automated test" }],
  },
});
const running: Reading = {
  status: 200,
  body: { status: "running", conversation_id: RUN },
};
const done: Reading = {
  status: 200,
  body: { status: "ok", answer: "Saved 1 test.", conversation_id: RUN },
};

async function connect(posted: Reading, reads: Reading[]) {
  let t = 0;
  const gets: string[] = [];
  const server = new McpServer({ name: "t", version: "0" });
  addAskBrowserStackAITool(server, {
    agentUrl: () => "https://atlas.example.test/agent",
    mintToken: async () => "t",
    credentialsFor: () => ({ username: "", accessKey: "" }),
    deferredTransport: async () => posted as never,
    getTransport: async (url: string) => {
      gets.push(url);
      return (reads.length > 1 ? reads.shift() : reads[0]) as never;
    },
    settleClock: {
      sleep: async (ms) => {
        t += ms;
      },
      now: () => t,
    },
  });
  const client = new Client({ name: "c", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  const call = async (args: Record<string, unknown>) => {
    const res: any = await client.callTool({
      name: "askBrowserStackAI",
      arguments: { product: "lca", ...args },
    });
    const [shown, internal] = res.content;
    const rest = internal
      ? JSON.parse(internal.text.split("\n").slice(1).join("\n"))
      : {};
    return { ...JSON.parse(shown.text), ...rest };
  };
  return { call, gets };
}

describe("answering an agent's questions", () => {
  const answer = {
    run_id: RUN,
    perm_id: ASK,
    answers: { save_tests: "All tests" },
  };

  it("waits through the question just answered and returns the next one", async () => {
    const { call, gets } = await connect(running, [
      question(ASK),
      question(NEXT, "q2"),
    ]);
    const out = await call(answer);
    expect(out.status).toBe("needs_input");
    expect(out.next_step.params.perm_id).toBe(NEXT);
    expect(gets).toHaveLength(2);
  });

  it("reports the run as running, never the answered question, when it does not move on", async () => {
    const { call, gets } = await connect(running, [question(ASK)]);
    const out = await call(answer);
    expect(out.status).toBe("running");
    expect(JSON.stringify(out)).not.toContain(ASK);
    expect(out.next_step.params).toMatchObject({ conversation_id: RUN });
    expect(gets.length).toBeGreaterThan(1);
  });

  it("reads on when the answer's own reply still shows the question", async () => {
    const { call } = await connect(question(ASK), [done]);
    const out = await call(answer);
    expect(out.status).toBe("ok");
  });

  it("does not read on when the reply already moved on", async () => {
    const { call, gets } = await connect(question(NEXT, "q2"), [done]);
    const out = await call(answer);
    expect(out.next_step.params.perm_id).toBe(NEXT);
    expect(gets).toHaveLength(0);
  });

  it("passes a refusal back as it is", async () => {
    const refused = {
      status: 409,
      body: { status: "error", error: "that agent run is no longer waiting" },
    };
    const { call, gets } = await connect(refused, [done]);
    const out = await call(answer);
    expect(out.status).toBe("error");
    expect(gets).toHaveLength(0);
  });
});

describe("approving an agent run's step", () => {
  it("waits through the approval just given", async () => {
    const { call, gets } = await connect(running, [gate(GATE), done]);
    const out = await call({ run_id: RUN, perm_id: GATE, decision: "allow" });
    expect(out.status).toBe("ok");
    expect(gets).toHaveLength(2);
    expect(out.approvals[0]).toMatchObject({ decision: "allow" });
  });

  it("leaves an ordinary approval as before", async () => {
    const { call, gets } = await connect(running, [done]);
    const out = await call({ run_id: RUN, perm_id: PERM, decision: "allow" });
    expect(out.status).toBe("running");
    expect(gets).toHaveLength(0);
  });
});

describe("waitingOn", () => {
  it("names the ask a reading waits on", () => {
    expect(waitingOn(question(ASK).body)).toBe(ASK);
    expect(waitingOn(gate(GATE).body)).toBe(GATE);
    expect(waitingOn(running.body)).toBe("");
  });
});

describe("settleAfterAnswer", () => {
  it("stops at the ceiling", async () => {
    let t = 0;
    const read = vi.fn(async () => question(ASK));
    const out = await settleAfterAnswer(read, ASK, RUN, {
      ceilingMs: 9_000,
      intervalMs: 3_000,
      sleep: async (ms) => {
        t += ms;
      },
      now: () => t,
    });
    expect(read).toHaveBeenCalledTimes(4);
    expect(out.body).toMatchObject({ status: "running", conversation_id: RUN });
  });

  it("reads once when the wait is off", async () => {
    const read = vi.fn(async () => question(ASK));
    const out = await settleAfterAnswer(read, ASK, RUN, {
      ceilingMs: 0,
      intervalMs: 3_000,
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(out.body).toMatchObject({ status: "running" });
  });
});
