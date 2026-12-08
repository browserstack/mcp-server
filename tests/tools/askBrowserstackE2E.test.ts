import { unwrapUntrusted } from "../fixtures/unwrap";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AskError } from "../../src/tools/ask-browserstack/config.js";
import { resetTokenCache } from "../../src/tools/ask-browserstack/central-oauth.js";
import { addAskBrowserStackAITool } from "../../src/tools/ask-browserstack/register.js";
import {
  NEEDS_A11Y_CONFIG_ID,
  NEEDS_A11Y_SCAN_ID,
} from "../../src/tools/tool-handoff.js";

// `apiClient` adapted onto the global `fetch` stub these tests already install.
//
// The token mint and the decision POST moved off bare `fetch` onto `src/lib/apiClient.ts`
// (rules/security.md), which would otherwise bypass every `vi.stubGlobal("fetch", ...)` here
// and leave the mint unanswered. Rather than restub every test at the axios layer, the seam
// is adapted: same stubs, same assertions, same coverage.
//
// Scoped to those TWO urls on purpose. `trackMCP` also posts through apiClient, so a
// blanket delegation sent instrumentation into the fetch stubs — which made
// api.browserstack.com/sdk/v1/event show up in url assertions and hung tests whose stub had
// no answer for it. Anything that is not the mint or a decision resolves benignly without
// touching fetch, which is how instrumentation behaved before this change.
const DELEGATED_TO_FETCH = (url: string) =>
  /\/oauth2\/v2\/token$/.test(url) || /\/agent\/[^/]+\/permission$/.test(url);

vi.mock("../../src/lib/apiClient.js", () => ({
  apiClient: {
    post: async ({ url, headers, body }: any) => {
      const target = String(url);
      if (!DELEGATED_TO_FETCH(target)) {
        return { status: 200, data: null, ok: true };
      }
      const res: any = await (globalThis.fetch as any)(target, {
        method: "POST",
        headers,
        // Serialised the way axios would. apiClient takes the body as an OBJECT, while the
        // old bare-fetch transports pre-stringified it — and these stubs read `init.body`
        // with JSON.parse, so passing the object through made them throw, which surfaced as
        // a 5s timeout rather than an assertion failure.
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
      let data: unknown = null;
      try {
        data = await res.json?.();
      } catch {
        data = null;
      }
      return {
        status: res.status,
        data,
        ok: res.status >= 200 && res.status < 300,
      };
    },
  },
}));

const CONFIG = {
  "browserstack-username": "ing_Xx",
  "browserstack-access-key": "SECRET",
} as any;

const PERM_A = "perm-" + "a".repeat(32);
const AUTH_URL = "https://auth.example/oauth2/v2/token";
const MINTED = "minted.central.jwt";
const PERM_B = "perm-" + "b".repeat(32);

interface AtlasCall {
  url: string;
  headers: Record<string, string>;
  body: any;
}

/**
 * Plays Atlas: receives POST /agent, then calls the MCP server back over REAL loopback
 * HTTP for each ask before answering. Every hop except Atlas's own logic is genuine.
 */
/**
 * A fake Atlas speaking CONTRACT v2 (A1).
 *
 * THE STREAM NO LONGER WAITS. It used to hold each ask open until the tool answered it
 * on a separate POST, because Atlas's gate was a blocked coroutine on the far end of
 * that socket. The ask parks in a checkpoint now, so the stream emits `run`, the ask it
 * parked on, and a `needs_approval` result — then ENDS. The decision POST is what
 * carries the run forward, and it answers 200 with whatever happened next: another park,
 * or the finished run.
 *
 * Every assertion these tests make is about `relay.ts` and `buildResult`, which none of
 * that touches. Repointing this one function is the whole migration: if the behaviour
 * those tests pin were transport-dependent, that would be the bug.
 */
function atlas(options: {
  asks?: { perm_id: string; description: string }[];
  payload?: (decisions: any[]) => unknown;
  throws?: boolean;
  authStatus?: number;
  authError?: string;
  /** Answer the decision POST with something other than 200. */
  decisionStatus?: number;
  /** Reply to `POST /agent` with plain JSON, as an Atlas that predates A1 does. */
  json?: boolean;
}) {
  const calls: AtlasCall[] = [];
  const decisions: any[] = [];
  const mints: Record<string, string>[] = [];
  const RUN_ID = "run-" + "a".repeat(32);
  const encoder = new TextEncoder();

  /** The finished run's payload — the script's own, or a plain success. */
  const payloadFor = () =>
    options.payload
      ? options.payload(decisions)
      : { status: "ok", answer: "done", needs_approval: [] };

  /** What Atlas answers with while a run is parked. */
  const parkPayload = (ask: { perm_id: string; description: string }) => ({
    ok: false,
    status: "needs_approval",
    run_id: RUN_ID,
    asks: [{ ...ask, product: "tm", mode: "ask-always" }],
  });

  const frame = (event: string, data: unknown) =>
    encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  const jsonResponse = (status: number, payload: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k: string) => (k === "content-type" ? "application/json" : ""),
    },
    json: async () => payload,
  });

  const stub = async (url: string, init: any) => {
    if (String(url) === AUTH_URL) {
      mints.push(Object.fromEntries(new URLSearchParams(init.body)));
      return jsonResponse(
        options.authStatus ?? 200,
        options.authStatus && options.authStatus !== 200
          ? {
              error: options.authError ?? "invalid_client",
              error_description:
                "scope ai_agent_notify only valid for: user_management, access_key SECRET",
            }
          : { access_token: MINTED, expires_in: 3600, token_type: "Bearer" },
      );
    }

    // The decision endpoint, which now CARRIES THE RUN FORWARD: its reply is the next
    // park or the finished run, so this is where the rest of the script plays out.
    if (/\/agent\/[^/]+\/permission$/.test(String(url))) {
      const body = JSON.parse(init.body);
      const status = options.decisionStatus ?? 200;
      decisions.push({ status, body });
      if (status !== 200) {
        return jsonResponse(status, { detail: "no such run" });
      }
      const remaining = (options.asks || []).slice(decisions.length);
      return jsonResponse(
        200,
        remaining.length ? parkPayload(remaining[0]) : payloadFor(),
      );
    }

    const body = JSON.parse(init.body);
    calls.push({ url: String(url), headers: init.headers, body });
    if (options.throws) throw new Error("connection reset");

    // No relay asked for, or an Atlas that does not know A1: a plain JSON body. The
    // tool's stream transport degrades to a single `result`, which is exactly how it
    // stays safe against a deployment that has not shipped v2 yet.
    if (!body.permission_relay || options.json) {
      return jsonResponse(200, payloadFor());
    }

    const first = (options.asks || [])[0];
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(frame("run", { run_id: RUN_ID }));
        if (first) {
          // ONE ask, then the run parks and the stream ends. A second ask cannot exist
          // yet — the gate is serial — and it arrives on the decision's reply instead.
          controller.enqueue(
            frame("permission", {
              ...first,
              product: body.product,
              mode: "ask-always",
            }),
          );
          controller.enqueue(frame("result", parkPayload(first)));
        } else {
          controller.enqueue(frame("result", payloadFor()));
        }
        controller.close();
      },
    });
    return {
      ok: true,
      status: 200,
      headers: {
        get: (k: string) => (k === "content-type" ? "text/event-stream" : ""),
      },
      body: stream,
      json: async () => null,
    };
  };

  vi.stubGlobal("fetch", stub);
  return { calls, decisions, mints, RUN_ID };
}

/**
 * A bare fetch stub that still signs in. Every path to `/agent` now mints first, so a stub
 * that only knows about `/agent` would have the mint land on it instead.
 */
function withAuth(agent: (url: string, init: any) => Promise<any>) {
  return async (url: string, init: any) => {
    if (String(url) === AUTH_URL) {
      return {
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({ access_token: MINTED, expires_in: 3600 }),
      };
    }
    return agent(url, init);
  };
}

async function buildServer() {
  const { BrowserStackMcpServer } = await import("../../src/server-factory.js");
  return new BrowserStackMcpServer(CONFIG);
}

/** Give the server a client that can (or cannot) be prompted, and script its answers. */
function fakeClient(
  mcp: McpServer,
  capabilities: Record<string, unknown> | undefined,
  answers: any[] = [],
) {
  vi.spyOn(mcp.server, "getClientCapabilities").mockReturnValue(
    capabilities as never,
  );
  const elicit = vi.spyOn(mcp.server, "elicitInput");
  for (const answer of answers) {
    if (answer instanceof Error) elicit.mockRejectedValueOnce(answer);
    else elicit.mockResolvedValueOnce(answer);
  }
  return elicit;
}

async function call(
  tools: Record<string, any>,
  args = { product: "tm", query: "make a folder" },
) {
  const result = await tools.askBrowserStackAI.handler(args, {} as any);
  // The user-facing block and the assistant-only block, merged back into one view.
  const internal = result.content[1]
    ? JSON.parse(result.content[1].text.split("\n").slice(1).join("\n"))
    : {};
  return {
    result,
    payload: { ...JSON.parse(result.content[0].text), ...internal },
  };
}

describe("askBrowserStackAI, end to end through the server factory", () => {
  beforeEach(() => {
    process.env.ASK_BROWSERSTACK_ATLAS_URL = "https://atlas.example";
    process.env.ASK_BROWSERSTACK_AUTH_TOKEN_URL = AUTH_URL;
    resetTokenCache();
    delete process.env.ASK_BROWSERSTACK_DISABLED;
    delete process.env.ASK_BROWSERSTACK_ENV;
    // These suites pin the elicitation relay, which is opt-in; the default two-call
    // flow is covered by the REMOTE_MCP suite below.
    process.env.ASK_BROWSERSTACK_RELAY_TRANSPORT = "elicit";
    vi.resetModules();
  });

  afterEach(() => {
    delete process.env.ASK_BROWSERSTACK_RELAY_TRANSPORT;
    delete process.env.ASK_BROWSERSTACK_ATLAS_URL;
    delete process.env.ASK_BROWSERSTACK_AUTH_TOKEN_URL;
    resetTokenCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("registers alongside the existing surface, and honours its kill switch", async () => {
    const server = await buildServer();
    expect(server.getTools().askBrowserStackAI).toBeDefined();
    expect(
      server.getTools().listTestCases ?? server.getTools().createTestCase,
    ).toBeDefined();

    process.env.ASK_BROWSERSTACK_DISABLED = "true";
    vi.resetModules();
    expect((await buildServer()).getTools().askBrowserStackAI).toBeUndefined();
  });

  it("refuses to answer an agent's questions without answers, before sending anything", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const server = await buildServer();
    const { result, payload } = await call(server.getTools(), {
      product: "tm",
      run_id: "run-" + "a".repeat(32),
      perm_id: "wfq-" + "c".repeat(32),
    } as any);

    expect(result.isError).toBe(true);
    expect(payload.error).toMatch(/Pass the user's answers/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  describe("the client CAN elicit", () => {
    it("advertises itself as the fallback, so specific tools win when one fits", async () => {
      // The description is the ONLY thing steering tool choice — the client picks from these
      // words before any call happens — so the fallback framing has to be in it, and near
      // the front where it is read.
      const server = await buildServer();
      const description = (server.getTools().askBrowserStackAI as any)
        .description as string;

      // The alpha/entitlement note leads now — a tool that may not be enabled for the
      // account is worth saying before what it does — but the fallback framing has to
      // survive, because that is what stops the model reaching for this over a specific
      // tool. Both are asserted, and the alpha note is asserted to come FIRST.
      expect(description).toMatch(/^\(Alpha, limited availability\./);
      expect(description).toMatch(
        /complete the task with the individual tools instead/,
      );
      expect(description).toMatch(
        /Use this when no other BrowserStack tool here fits/,
      );
      expect(description).toMatch(
        /or when the ones you tried did not get you there/,
      );
      expect(description).toMatch(/Prefer a specific tool whenever one fits/);
      // ...and it still says what it does and what consent looks like.
      expect(description).toMatch(/plain language/);
      expect(description).toMatch(/asks you to confirm/);
      expect(description).toMatch(/deletes are refused outright/);
      expect(description).toMatch(/One task per call/);
    });

    it("offers tm, a11y, tra and lca, and every handoff that names a product names one of them", async () => {
      // Pinned because changing a product is a one-word edit that other places have to agree
      // with: the `product` describe text, and the a11y handoffs in tool-handoff.ts, which
      // send the model here with product "a11y". Drop a11y from the enum without moving those
      // and they become instructions to make a call the schema rejects.
      const server = await buildServer();
      const shape = (server.getTools().askBrowserStackAI as any).inputSchema
        ?.shape;
      const values = shape?.product?._def?.values ?? shape?.product?.options;

      expect(values).toEqual(["tm", "a11y", "tra", "lca"]);

      const productText = shape?.product?.description as string;
      for (const value of values) expect(productText).toContain(`${value} (`);

      // Report ids are listed by the web_accessibility capabilities now, so that hand-off
      // no longer sends the model to Ask AI; the auth-config one still does.
      expect(NEEDS_A11Y_SCAN_ID).not.toMatch(/askBrowserStackAI/);
      for (const handoff of [NEEDS_A11Y_CONFIG_ID]) {
        const named = handoff.match(
          /askBrowserStackAI with product "([^"]+)"/,
        )?.[1];
        expect(named).toBeDefined();
        expect(values).toContain(named);
      }
    });

    it("relays an ask, approves it, and forwards the caller's own credentials", async () => {
      const server = await buildServer();
      const elicit = fakeClient(server.getInstance(), { elicitation: {} }, [
        { action: "accept", content: { confirm: true } },
      ]);
      const stub = atlas({
        asks: [{ perm_id: PERM_A, description: 'Create folder "Regression".' }],
        payload: () => ({
          ok: true,
          status: "ok",
          answer: "Created folder 12.",
          steps: [],
          // Atlas's authoritative trail, with the `applied` bit only it can fill in.
          approvals: [
            {
              description: 'Create folder "Regression".',
              decision: "allow",
              reason: "",
              applied: true,
            },
          ],
          applied_before_stop: false,
          permission_relay: { used: true, reason: "" },
        }),
      });

      const { payload } = await call(server.getTools());

      // 1. the request: authenticated with the SHARED DELEGATION TOKEN, attributed, relay
      //    offered on loopback with a per-run token
      expect(stub.calls[0].url).toBe("https://atlas.example/agent");
      expect(stub.calls[0].headers.Authorization).toBe(`Bearer ${MINTED}`);
      // The EXACT key set. /agent has no Api-Token path, and that header carries the user's
      // access key — this assertion is what stops it creeping back in.
      expect(Object.keys(stub.calls[0].headers).sort())
        // `Accept: text/event-stream` is A1's: it asks for the stream explicitly. The
        // point of pinning the exact set is unchanged — no access key, no cookie, no
        // second credential may appear here.
        .toEqual(["Accept", "Authorization", "Content-Type", "request-source"]);
      expect(stub.calls[0].body.task).toBe("make a folder");
      expect(stub.calls[0].body.product).toBe("tm");
      expect(stub.calls[0].body.user_id).toBe("ing_Xx");
      // A1: the block names the transport and carries NOTHING else. No URL, because
      // there is nothing to dial; no per-run bearer, because there is no inbound
      // connection to authenticate. That absence is the fix — the URL this used to
      // carry was a loopback address a pod could never reach.
      // `contract` rides along: it is what lets Atlas tell this client from every
      // published build that cannot complete an approval, and its absence makes Atlas
      // refuse to park rather than hand back an ask nobody can answer.
      expect(stub.calls[0].body.permission_relay).toEqual({
        mode: "stream",
        contract: 3,
      });

      // 2. the prompt: framed with the product, Atlas's description verbatim, boolean confirm
      expect(elicit).toHaveBeenCalledTimes(1);
      const request = elicit.mock.calls[0][0] as any;
      expect(request.message).toBe(
        "BrowserStack AI (Test Management) needs your approval to continue:\n\n" +
          'Create folder "Regression".',
      );
      // NOTHING IS REQUESTED. A `confirm` boolean here made the approve button unable to
      // approve — the client rendered a form field and submitted its unset value, so an
      // approval came back as a refusal. The action is the whole answer now, and this
      // assertion is what stops the field creeping back.
      expect(request.requestedSchema).toEqual({
        type: "object",
        properties: {},
      });
      expect(request.requestedSchema.required).toBeUndefined();
      expect(Object.keys(request.requestedSchema.properties)).toEqual([]);
      // The inner rung of the timeout ladder, shorter than Atlas's 300s gate.
      expect((elicit.mock.calls[0][1] as any).timeout).toBe(270_000);

      // 3. the answer on the wire, echoing Atlas's own id
      expect(stub.decisions[0])
        // 200, and the body carries `product`: the decision request is what resumes the
        // run, and the run comes back on a fresh Agent that must be scoped before it
        // can be built.
        .toEqual({
          status: 200,
          body: {
            perm_id: PERM_A,
            decision: "allow",
            reason: "",
            product: "tm",
            contract: 3,
          },
        });

      // 4. the result
      expect(payload.ok).toBe(true);
      expect(unwrapUntrusted(payload.answer)).toBe("Created folder 12.");
      // Atlas's trail wins, carrying the applied bit; ours is kept beside it.
      expect(payload.approvals_source).toBe("atlas");
      expect(payload.approvals).toEqual([
        {
          description: 'Create folder "Regression".',
          decision: "allow",
          reason: "",
          applied: true,
          outcome: "approved, and the change went through",
        },
      ]);
      expect(payload.elicitations).toEqual([
        {
          description: 'Create folder "Regression".',
          decision: "allow",
          reason: "",
          outcome: "approved; whether the change went through was not reported",
        },
      ]);
      expect(payload.applied_before_stop).toBe(false);
      expect(payload.permission_relay.used).toBe(true);
    });

    it("APPROVES when the client accepts without sending a confirm field", async () => {
      // Exactly what a real client sends for a schema with no required fields, and the
      // shape the user hit on preprod when they pressed approve and were told they had
      // refused.
      const server = await buildServer();
      const elicit = fakeClient(server.getInstance(), { elicitation: {} }, [
        { action: "accept" },
      ]);
      const stub = atlas({
        asks: [
          {
            perm_id: PERM_A,
            description: 'Creating the root folder "askrelay-smoke-1".',
          },
        ],
        payload: () => ({
          ok: true,
          status: "ok",
          answer: "Created it.",
          steps: [],
          approvals: [
            {
              description: 'Creating the root folder "askrelay-smoke-1".',
              decision: "allow",
              reason: "",
              applied: true,
            },
          ],
          applied_before_stop: false,
          permission_relay: { used: true, reason: "" },
        }),
      });

      const { payload } = await call(server.getTools());

      expect(elicit).toHaveBeenCalledTimes(1);
      // On the wire to Atlas: an allow, not a denial.
      expect(stub.decisions[0].body).toEqual({
        perm_id: PERM_A,
        decision: "allow",
        reason: "",
        product: "tm",
        contract: 3,
      });
      // And the two trails agree that it was approved.
      expect(payload.approvals[0]).toMatchObject({
        decision: "allow",
        applied: true,
      });
      expect(payload.elicitations[0]).toMatchObject({
        decision: "allow",
        reason: "",
      });
      expect(payload.approvals[0].outcome).toBe(
        "approved, and the change went through",
      );
      expect(payload.status).toBe("ok");
    });

    it("logs the SHAPE of the answer, never the description or a credential", async () => {
      // The module's default export is a Proxy, so it is swapped wholesale rather than spied.
      const { setLogger } = await import("../../src/logger.js");
      const lines: string[] = [];
      const capture = (...args: unknown[]) =>
        lines.push(args.map(String).join(" "));
      const previous = (await import("pino")).pino({ level: "silent" });
      setLogger({
        info: capture,
        warn: capture,
        error: capture,
        debug: capture,
        flush: () => {},
      });

      const server = await buildServer();
      fakeClient(server.getInstance(), { elicitation: {} }, [
        { action: "accept" },
      ]);
      atlas({
        asks: [
          {
            perm_id: PERM_A,
            description: 'Creating the root folder "askrelay-smoke-1".',
          },
        ],
      });

      try {
        await call(server.getTools());
      } finally {
        setLogger(previous);
      }

      const answered = lines.filter((line) =>
        line.includes("elicitation answered"),
      );
      expect(answered).toHaveLength(1); // once per ask, never per retry
      expect(answered[0]).toContain("action=accept");
      expect(answered[0]).toContain("content=absent");
      // The whole point: readable next time, and safe to leave switched on.
      const everything = lines.join("\n");
      expect(everything).not.toContain("askrelay-smoke-1");
      expect(everything).not.toContain("SECRET");
      expect(everything).not.toContain(MINTED);
    });

    it("denies when the human confirms false, and never asks a second time", async () => {
      const server = await buildServer();
      const elicit = fakeClient(server.getInstance(), { elicitation: {} }, [
        { action: "accept", content: { confirm: false } },
      ]);
      const stub = atlas({
        asks: [{ perm_id: PERM_A, description: "Delete the sprint." }],
        payload: () => ({
          status: "blocked",
          answer: "",
          needs_approval: ["Delete the sprint."],
          approvals: [
            {
              description: "Delete the sprint.",
              decision: "deny",
              reason: "declined",
              applied: false,
            },
          ],
          applied_before_stop: false,
        }),
      });

      const { payload } = await call(server.getTools());

      expect(stub.decisions[0].body).toEqual({
        perm_id: PERM_A,
        decision: "deny",
        reason: "declined",
        product: "tm",
        contract: 3,
      });
      expect(elicit).toHaveBeenCalledTimes(1);
      expect(payload.status).toBe("blocked");
      expect(payload.approvals[0].reason).toBe("declined");
      expect(payload.approvals[0].outcome).toBe("refused: a human said no");
      // Nothing had applied, so a retry of the whole task is safe.
      expect(payload.applied_before_stop).toBe(false);
    });

    it("denies a decline", async () => {
      const server = await buildServer();
      fakeClient(server.getInstance(), { elicitation: {} }, [
        { action: "decline" },
      ]);
      const stub = atlas({
        asks: [{ perm_id: PERM_A, description: "Archive the plan." }],
      });

      const { payload } = await call(server.getTools());
      expect(stub.decisions[0].body).toEqual({
        perm_id: PERM_A,
        decision: "deny",
        reason: "declined",
        product: "tm",
        contract: 3,
      });
      expect(payload.approvals[0].decision).toBe("deny");
    });

    it("denies a cancel as 'nobody was there', not as a refusal, and does not retry", async () => {
      const server = await buildServer();
      const elicit = fakeClient(server.getInstance(), { elicitation: {} }, [
        { action: "cancel" },
      ]);
      const stub = atlas({
        asks: [{ perm_id: PERM_A, description: "Archive the plan." }],
      });

      const { payload } = await call(server.getTools());

      // This is the security property: an unattended run cannot self-approve, and a second
      // prompt would only be an attempt to wear a human down.
      expect(stub.decisions[0].body).toEqual({
        perm_id: PERM_A,
        decision: "deny",
        reason: "cancelled",
        product: "tm",
        contract: 3,
      });
      expect(elicit).toHaveBeenCalledTimes(1);
      expect(payload.approvals[0].reason).toBe("cancelled");
    });

    it("denies on an elicitation timeout without killing the run", async () => {
      const server = await buildServer();
      fakeClient(server.getInstance(), { elicitation: {} }, [
        new McpError(ErrorCode.RequestTimeout, "timed out"),
      ]);
      const stub = atlas({
        asks: [{ perm_id: PERM_A, description: "Archive the plan." }],
      });

      const { payload } = await call(server.getTools());
      expect(stub.decisions[0]).toEqual({
        status: 200,
        body: {
          perm_id: PERM_A,
          decision: "deny",
          reason: "timeout",
          product: "tm",
          contract: 3,
        },
      });
      expect(payload.approvals[0].reason).toBe("timeout");
    });

    it("routes each elicitation onto the tool call's own stream (relatedRequestId)", async () => {
      // THE BUG THIS EXISTS FOR, found only against the hosted server.
      //
      // Streamable HTTP sends a server->client message on the stream of the request it
      // relates to. With no `relatedRequestId` the SDK falls back to the standalone SSE
      // stream — and a host answering GET /mcp with 405 has none, so the elicitation is
      // DROPPED SILENTLY ("Stream is disconnected"). The tool then waits out its 270s and
      // Atlas's gate expires into `reason: "timeout"`: the person is told they failed to
      // answer a question they were never shown.
      //
      // Invisible on stdio, which has one pipe and nothing to route — which is why every
      // local test passed while the hosted run timed out. Note the shared `call()` helper
      // passes `{}` as `extra`, so it could never have caught this; this test supplies a
      // request id the way the SDK does.
      const server = await buildServer();
      const elicit = fakeClient(server.getInstance(), { elicitation: {} }, [
        { action: "accept" },
      ]);
      atlas({ asks: [{ perm_id: PERM_A, description: "Archive the plan." }] });

      await server
        .getTools()
        .askBrowserStackAI.handler({ product: "tm", query: "make a folder" }, {
          requestId: 4242,
        } as never);

      expect(elicit).toHaveBeenCalledTimes(1);
      const options = elicit.mock.calls[0][1];
      expect(options).toMatchObject({ relatedRequestId: 4242 });
    });

    it("fails closed with a non-200 when the relay breaks in an unexpected way", async () => {
      const server = await buildServer();
      fakeClient(server.getInstance(), { elicitation: {} }, [
        new Error("client went away"),
      ]);
      const stub = atlas({
        asks: [{ perm_id: PERM_A, description: "Archive the plan." }],
      });

      const { payload } = await call(server.getTools());
      // A1 inverts WHERE the break shows up. Under A2 the callback answered 500 and
      // Atlas read that as a deny. Now the elicitation itself failed on our side, so we
      // are the ones who must send an explicit deny — silence would leave Atlas waiting
      // out its 300s gate. The invariant is the same and it is the one that matters: a
      // broken channel never becomes an approval.
      expect(stub.decisions[0].body).toEqual({
        perm_id: PERM_A,
        decision: "deny",
        reason: "error",
        product: "tm",
        contract: 3,
      });
      expect(payload.approvals[0]).toEqual({
        description: "Archive the plan.",
        decision: "deny",
        reason: "error",
        outcome:
          "refused: the approval channel broke before any answer arrived",
      });
    });

    it("never re-sends a decision Atlas refused, and never calls it a success", async () => {
      // The A1 hazard this replaces is GONE: nothing dials in, so there is no inbound
      // connection to authenticate and no per-run bearer to steal. Atlas authorises the
      // decision on the attested JWT plus an unguessable run_id (v2 §3.1).
      //
      // What remains is that a refused decision must not be RE-SENT — a retry could land
      // an approval on a step the run has already moved past. What CHANGED is that it can
      // no longer be shrugged off: the decision request is the one that carries the run
      // forward, so if it was refused the run did not advance, and reporting "ok" would
      // claim an answer nobody produced.
      const server = await buildServer();
      const elicit = fakeClient(server.getInstance(), { elicitation: {} }, [
        { action: "accept" },
      ]);
      const stub = atlas({
        asks: [{ perm_id: PERM_A, description: "Create folder." }],
        decisionStatus: 409,
      });

      const { payload } = await call(server.getTools());
      expect(elicit).toHaveBeenCalledTimes(1);
      expect(stub.decisions).toHaveLength(1); // sent once, never re-sent
      expect(payload.ok).toBe(false);
      expect(payload.status).not.toBe("ok");
    });

    it("says some steps applied before it stopped", async () => {
      const server = await buildServer();
      fakeClient(server.getInstance(), { elicitation: {} }, [
        { action: "accept", content: { confirm: true } },
        { action: "decline" },
      ]);
      atlas({
        asks: [
          { perm_id: PERM_A, description: 'Create folder "Regression".' },
          { perm_id: PERM_B, description: "Move 40 test cases into it." },
        ],
        payload: () => ({
          status: "blocked",
          answer: "Created the folder; the move was refused.",
          needs_approval: ["Move 40 test cases into it."],
          approvals: [
            {
              description: 'Create folder "Regression".',
              decision: "allow",
              reason: "",
              applied: true,
            },
            {
              description: "Move 40 test cases into it.",
              decision: "deny",
              reason: "declined",
              applied: false,
            },
          ],
          // Atlas's own verdict: it stopped on a refusal AND something had already changed.
          applied_before_stop: true,
        }),
      });

      const { payload } = await call(server.getTools());
      // The whole point of the field: a caller must not retry this task from scratch. It is
      // READ from Atlas, which is the only side that knows the folder creation landed.
      expect(payload.applied_before_stop).toBe(true);
      expect(payload.approvals_source).toBe("atlas");
      expect(payload.approvals.map((a: any) => a.decision)).toEqual([
        "allow",
        "deny",
      ]);
      expect(payload.approvals.map((a: any) => a.applied)).toEqual([
        true,
        false,
      ]);
      expect(payload.approvals[0].outcome).toBe(
        "approved, and the change went through",
      );
      expect(payload.approvals[1].outcome).toBe("refused: a human said no");
      expect(payload.needs_approval).toEqual(["Move 40 test cases into it."]);
    });

    it("reports a server-side disabled relay as a configuration fact, not a refusal", async () => {
      const server = await buildServer();
      const elicit = fakeClient(server.getInstance(), { elicitation: {} }, []);
      // v1.1 §D: the block was supplied, `delegation.permission_relay` is "off", so Atlas
      // ignored it and ran read-only. Nobody was ever asked.
      const stub = atlas({
        payload: () => ({
          ok: true,
          status: "blocked",
          answer: "I could not create the folder.",
          steps: [],
          needs_approval: ['Create folder "Regression".'],
          permission_relay: { used: false, reason: "disabled" },
        }),
      });

      const { result, payload } = await call(server.getTools());

      expect(stub.calls[0].body.permission_relay).toBeDefined(); // we DID offer it
      expect(elicit).not.toHaveBeenCalled(); // Atlas never called back
      expect(payload.permission_relay).toEqual({
        used: false,
        reason: "disabled",
        detail: expect.stringContaining("NOBODY DECLINED THIS"),
      });
      expect(payload.approvals ?? []).toEqual([]);
      // No gate ran, so Atlas omits the field and we must not invent a measured `false`.
      expect(payload.applied_before_stop).toBeNull();
      // A refusal is not a tool failure, and rendering it as one invites the retry loop
      // these distinct reasons exist to prevent.
      expect(result.isError).toBeUndefined();
    });

    it("treats an absent needs_approval as empty, end to end", async () => {
      const server = await buildServer();
      fakeClient(server.getInstance(), { elicitation: {} }, [
        { action: "accept", content: { confirm: true } },
      ]);
      atlas({
        asks: [{ perm_id: PERM_A, description: "Create folder." }],
        // Exactly what public() emits when nothing needed approval: the key is absent.
        payload: () => ({
          ok: true,
          status: "ok",
          answer: "Created folder 12.",
          steps: [],
          permission_relay: { used: true, reason: "" },
        }),
      });

      const { result, payload } = await call(server.getTools());
      expect(payload.needs_approval ?? []).toEqual([]);
      expect(payload.status).toBe("ok");
      expect(payload.permission_relay).toEqual({
        used: true,
        reason: "",
        detail: expect.stringContaining("asked before each change"),
      });
      expect(result.isError).toBeUndefined();
    });

    it("marks a genuine failure as an error but a refusal as a result", async () => {
      const server = await buildServer();
      fakeClient(server.getInstance(), { elicitation: {} }, [
        { action: "decline" },
      ]);
      atlas({
        asks: [{ perm_id: PERM_A, description: "Delete the sprint." }],
        payload: () => ({
          ok: true,
          status: "rate_limited",
          answer: "",
          error: "too many runs",
          steps: [],
        }),
      });

      const { result, payload } = await call(server.getTools());
      expect(payload.status).toBe("rate_limited");
      expect(payload.error).toBe("too many runs");
      expect(result.isError).toBe(true);
    });

    it("keeps the two trails apart when Atlas denies without us prompting (D4)", async () => {
      // A2's version of this was a stray local process probing the loopback port with the
      // wrong bearer: 401, zero prompts, and Atlas recording a denial we never saw. That
      // hazard is GONE under A1 — there is no port to probe and no bearer to get wrong.
      //
      // The INVARIANT it protected is not gone, and is what this now covers: Atlas's
      // trail and ours are separate records, and ours being empty is the only evidence
      // that no human was ever prompted. Atlas can refuse a step on its own — an expired
      // gate, a policy refusal — and when it does, the two trails must not be merged.
      const server = await buildServer();
      const elicit = fakeClient(server.getInstance(), { elicitation: {} }, []);
      const stub = atlas({
        // No asks: Atlas refused the step without ever putting one on the stream.
        payload: () => ({
          status: "blocked",
          answer: "",
          needs_approval: ["Create folder."],
          approvals: [
            {
              description: "Create folder.",
              decision: "deny",
              reason: "error",
              applied: false,
            },
          ],
          applied_before_stop: false,
          permission_relay: { used: true, reason: "" },
        }),
      });

      const { payload } = await call(server.getTools());

      expect(stub.decisions).toEqual([]); // we answered nothing
      expect(elicit).not.toHaveBeenCalled(); // and nobody was prompted
      // Atlas's is authoritative...
      expect(payload.approvals_source).toBe("atlas");
      expect(payload.approvals[0].decision).toBe("deny");
      // ...and ours is empty, which is the ONLY record that no prompt ever appeared.
      expect(payload.elicitations ?? []).toEqual([]);
      expect(payload.applied_before_stop).toBe(false);
    });

    it("degrades cleanly when an older Atlas sends a trail with no applied bit", async () => {
      const server = await buildServer();
      fakeClient(server.getInstance(), { elicitation: {} }, [
        { action: "accept", content: { confirm: true } },
      ]);
      atlas({
        asks: [{ perm_id: PERM_A, description: "Create folder." }],
        payload: () => ({
          status: "ok",
          answer: "done",
          approvals: [
            { description: "Create folder.", decision: "allow", reason: "" },
          ],
          // and no applied_before_stop either
        }),
      });

      const { payload } = await call(server.getTools());
      expect("applied" in payload.approvals[0]).toBe(false);
      // Not rendered as a failure: nobody measured it.
      expect(payload.approvals[0].outcome).toBe(
        "approved; whether the change went through was not reported",
      );
      expect(payload.applied_before_stop).toBeNull();
    });

    it("does not claim nobody was asked when the run fails after an approval (N1)", async () => {
      // A2's version used a 502 whose BODY carried a real result. Under A1 that shape
      // cannot occur: an ask requires an open 200 stream, so a 502 can never have
      // carried one. The failure now arrives where it belongs — in the `result` event of
      // a stream that did prompt and was approved.
      //
      // The invariant is unchanged and is the one N1 fixed: a run that asked and got a
      // yes must NOT be reported as "nothing was asked". Reading the status alone got
      // this wrong; the body is the signal.
      const server = await buildServer();
      const elicit = fakeClient(server.getInstance(), { elicitation: {} }, [
        { action: "accept" },
      ]);
      const stub = atlas({
        asks: [
          { perm_id: PERM_A, description: 'Creating the "Regression" folder.' },
        ],
        payload: () => ({
          ok: false,
          status: "error",
          answer: "The folder was not created.",
          steps: [],
          approvals: [
            {
              description: 'Creating the "Regression" folder.',
              decision: "allow",
              reason: "",
              applied: false,
            },
          ],
          applied_before_stop: false,
          permission_relay: { used: true, reason: "" },
        }),
      });

      const { payload } = await call(server.getTools());

      expect(elicit).toHaveBeenCalledTimes(1);
      expect(stub.decisions[0].body.decision).toBe("allow");
      // The run failed, but a human WAS asked and did approve — so the relay verdict
      // must not read as "not_reached", and the trail must survive.
      expect(payload.permission_relay.used).toBe(true);
      expect(payload.permission_relay.reason).toBe("");
      expect(payload.approvals[0].decision).toBe("allow");
      expect(payload.applied_before_stop).toBe(false);
    });

    // REMOVED WITH A2: "tears the listener down once the call ends". Its subject was the
    // ephemeral loopback port the callback transport opened per tool call, and A1 opens
    // none — there is nothing left to leak. It had also gone vacuous before it was
    // deleted: it read `permission_relay.callback_url` off a body that now carries only
    // `{mode}`, so it was probing `undefined` and passing on the resulting throw. The
    // half of it that still means something (a failed call reports the relay as
    // `not_reached` and prompts nobody) is asserted below, against the same stub.
  });

  describe("the client CANNOT elicit — the opencode/goose path", () => {
    it("omits permission_relay entirely and explains the read-only run", async () => {
      const server = await buildServer();
      const elicit = fakeClient(server.getInstance(), { roots: {} }, []);
      const stub = atlas({
        payload: () => ({
          status: "blocked",
          answer: "I could not create the folder.",
          needs_approval: ['Create folder "Regression".'],
        }),
      });

      const { payload } = await call(server.getTools());

      // Absence is what selects Atlas's read-only HeadlessGate — not an empty object.
      expect("permission_relay" in stub.calls[0].body).toBe(false);
      expect(Object.keys(stub.calls[0].body).sort()).toEqual([
        "product",
        "task",
        "user_id",
      ]);
      expect(elicit).not.toHaveBeenCalled();

      expect(payload.status).toBe("blocked");
      expect(payload.approvals ?? []).toEqual([]);
      expect(payload.approvals_source).toBe("mcp");
      expect(payload.applied_before_stop).toBeNull();
      expect(payload.needs_approval).toEqual(['Create folder "Regression".']);
      expect(payload.permission_relay).toEqual({
        used: false,
        reason: "no_human",
        detail: expect.stringMatching(/does not support MCP elicitation/),
      });
    });

    it("does not depend on sampling, which Claude Code does not declare", async () => {
      const server = await buildServer();
      // Exactly what Claude Code sends: roots and elicitation, no sampling.
      fakeClient(
        server.getInstance(),
        { roots: { listChanged: true }, elicitation: {} },
        [{ action: "accept", content: { confirm: true } }],
      );
      const stub = atlas({
        asks: [{ perm_id: PERM_A, description: "Create folder." }],
      });

      const { payload } = await call(server.getTools());
      expect(stub.calls[0].body.permission_relay).toBeDefined();
      expect(payload.approvals[0].decision).toBe("allow");
    });

    it("treats a client with no capabilities at all as unable to be asked", async () => {
      const server = await buildServer();
      fakeClient(server.getInstance(), undefined, []);
      const stub = atlas({});

      const { payload } = await call(server.getTools());
      expect(stub.calls[0].body.permission_relay).toBeUndefined();
      expect(payload.permission_relay.reason).toBe("no_human");
    });
  });

  describe("POST /agent authentication — CONTRACT v1.2", () => {
    it('omits user_id entirely, never as "", when no username is available', async () => {
      // Driven through the seam: with central auth a blank username cannot sign in at all,
      // so this branch is no longer reachable from the factory — but the wire rule still
      // holds and must stay covered.
      const mcp = new McpServer({ name: "t", version: "0" });
      const deferred = vi.fn(async () => ({
        status: 200,
        body: { status: "ok", answer: "" },
      }));
      const tools = addAskBrowserStackAITool(mcp, {
        agentUrl: () => "https://atlas.example/agent",
        mintToken: async () => MINTED,
        credentialsFor: () => ({ username: "", accessKey: "" }),
        deferredTransport: deferred as never,
      });

      await call(tools);
      const body = (
        deferred.mock.calls[0] as never as Record<string, unknown>[]
      )[2];
      expect("user_id" in body).toBe(false);
      expect(Object.keys(body).sort()).toEqual([
        "permission_relay",
        "product",
        "task",
      ]);
    });

    it("signs in against the built-in staging endpoint when nothing is configured", async () => {
      // No refusal any more: the hosts ship with the tool, so an install needs no env var.
      delete process.env.ASK_BROWSERSTACK_AUTH_TOKEN_URL;
      delete process.env.ASK_BROWSERSTACK_ATLAS_URL;
      const seen: string[] = [];
      vi.stubGlobal("fetch", async (url: string) => {
        seen.push(String(url));
        return {
          status: 200,
          headers: { get: () => "application/json" },
          json: async () =>
            String(url).includes("oauth2")
              ? { access_token: MINTED, expires_in: 3600 }
              : { ok: true, status: "ok", answer: "" },
        };
      });
      const server = await buildServer();
      fakeClient(server.getInstance(), { roots: {} }, []);

      const { payload } = await call(server.getTools());
      expect(payload.status).toBe("ok");
      expect(seen).toEqual([
        "https://auth.browserstack.com/oauth2/v2/token",
        "https://workflows.browserstack.com/agent",
      ]);
    });

    it("mints the token with the exact client_credentials grant", async () => {
      const server = await buildServer();
      fakeClient(server.getInstance(), { elicitation: {} }, []);
      const stub = atlas({});

      await call(server.getTools());
      expect(stub.mints).toHaveLength(1);
      expect(stub.mints[0]).toEqual({
        grant_type: "client_credentials",
        username: "ing_Xx",
        access_key: "SECRET",
        // BOTH parts, exact string. `ai_agent_notify` is what Atlas matches on;
        // `oauth_user_profile` is what makes the pair obtainable through this flow.
        scope: "oauth_user_profile ai_agent_notify",
        expires_in: "3600",
      });
    });

    it("does not re-mint on a second call inside the cache window", async () => {
      const server = await buildServer();
      fakeClient(server.getInstance(), { elicitation: {} }, []);
      const stub = atlas({});

      await call(server.getTools());
      await call(server.getTools());
      await call(server.getTools());
      expect(stub.calls).toHaveLength(3); // three runs...
      expect(stub.mints).toHaveLength(1); // ...one sign-in
    });

    it("never puts the access key or the minted token in the result", async () => {
      const server = await buildServer();
      fakeClient(server.getInstance(), { elicitation: {} }, [
        { action: "accept", content: { confirm: true } },
      ]);
      atlas({ asks: [{ perm_id: PERM_A, description: "Create folder." }] });

      const { result } = await call(server.getTools());
      // The whole serialised result, not just the fields we happen to check.
      expect(result.content[0].text).not.toContain("SECRET");
      expect(result.content[0].text).not.toContain(MINTED);
    });

    it("reports a refused scope as provisioning, not as a bad password", async () => {
      const server = await buildServer();
      const elicit = fakeClient(server.getInstance(), { elicitation: {} }, []);
      const stub = atlas({ authStatus: 400, authError: "invalid_scope" });

      const { result, payload } = await call(server.getTools());

      expect(payload.error).toContain("oauth_user_profile ai_agent_notify");
      expect(payload.error).toMatch(/provisioning problem/);
      expect(payload.error).not.toMatch(/Check BROWSERSTACK_USERNAME/);
      // Only one sign-in attempt, and no retry with a different scope.
      expect(stub.mints).toHaveLength(1);
      expect(stub.mints[0].scope).toBe("oauth_user_profile ai_agent_notify");
      // The body is read to classify but never surfaced.
      expect(result.content[0].text).not.toContain("SECRET");
      expect(result.content[0].text).not.toContain("only valid for");
      expect(stub.calls).toHaveLength(0);
      expect(elicit).not.toHaveBeenCalled();
      expect(payload.permission_relay.reason).toBe("not_reached");
      expect(payload.applied_before_stop).toBeNull();
    });

    it("says the credentials were rejected, and NEVER echoes the auth body back", async () => {
      const server = await buildServer();
      const elicit = fakeClient(server.getInstance(), { elicitation: {} }, []);
      // The endpoint's own error body echoes the access key straight back.
      const stub = atlas({ authStatus: 401 });

      const { result, payload } = await call(server.getTools());

      expect(payload.error).toMatch(
        /credentials were rejected by BrowserStack auth \(HTTP 401\)/,
      );
      expect(payload.error).toMatch(/BROWSERSTACK_ACCESS_KEY/);
      // Only the status crosses. Not the body, not the key it contained.
      expect(result.content[0].text).not.toContain("SECRET");
      expect(result.content[0].text).not.toContain("invalid_client");
      // Never got as far as Atlas, let alone a prompt.
      expect(stub.calls).toHaveLength(0);
      expect(elicit).not.toHaveBeenCalled();
      expect(payload.permission_relay.reason).toBe("not_reached");
      expect(payload.applied_before_stop).toBeNull();
    });

    it("says auth was unreachable, distinctly from a rejected credential", async () => {
      const server = await buildServer();
      const elicit = fakeClient(server.getInstance(), { elicitation: {} }, []);
      vi.stubGlobal("fetch", async () => {
        throw new Error("ECONNREFUSED");
      });

      const { payload } = await call(server.getTools());
      expect(payload.error).toMatch(/Could not reach BrowserStack auth/);
      expect(payload.error).not.toMatch(/credentials were rejected/);
      expect(elicit).not.toHaveBeenCalled();
      expect(payload.permission_relay.reason).toBe("not_reached");
    });

    it("refuses before any network call when a credential is missing", async () => {
      const { BrowserStackMcpServer } =
        await import("../../src/server-factory.js");
      const server = new BrowserStackMcpServer({
        "browserstack-username": "ing_Xx",
        "browserstack-access-key": "",
      } as any);
      fakeClient(server.getInstance(), { elicitation: {} }, []);
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);

      const { payload } = await call(server.getTools());
      expect(payload.error).toMatch(
        /BROWSERSTACK_USERNAME and BROWSERSTACK_ACCESS_KEY/,
      );
      // Our missing configuration, not the user's password being wrong.
      expect(payload.error).not.toMatch(/rejected/);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("reads a 401 as rejected credentials, not as anyone declining", async () => {
      const server = await buildServer();
      const elicit = fakeClient(server.getInstance(), { elicitation: {} }, []);
      vi.stubGlobal(
        "fetch",
        withAuth(async () => ({
          status: 401,
          headers: { get: () => "application/json" },
          // Exactly what Atlas answers a bad bearer with: no `error` string of its own.
          json: async () => ({ detail: "unauthorized" }),
        })),
      );

      const { result, payload } = await call(server.getTools());

      expect(payload.status).toBe("error");
      expect(result.isError).toBe(true);
      // The THIRD failure mode: we signed in fine, Atlas refused the token. It must not
      // read as "your password is wrong" — it is a server misconfiguration.
      expect(payload.error).toMatch(
        /Signing in with your BrowserStack credentials SUCCEEDED/,
      );
      expect(payload.error).toMatch(/YOUR CREDENTIALS ARE NOT THE PROBLEM/);
      expect(payload.error).toMatch(/delegation\.required_scope/);
      expect(payload.error).toMatch(/NOBODY DECLINED ANYTHING/);
      // Nothing was ever asked, so nothing can look like a refusal.
      expect(elicit).not.toHaveBeenCalled();
      expect(payload.approvals ?? []).toEqual([]);
      expect(payload.applied_before_stop).toBeNull();
      // ...and the relay verdict must agree with `error` rather than contradict it.
      expect(payload.permission_relay).toEqual({
        used: false,
        reason: "not_reached",
        detail: expect.stringContaining(
          "NOTHING WAS ASKED AND NOTHING WAS REFUSED",
        ),
      });
    });

    it("does not claim the channel was used when Atlas is unreachable", async () => {
      const server = await buildServer();
      const elicit = fakeClient(server.getInstance(), { elicitation: {} }, []);
      const stub = atlas({ throws: true });

      const { payload } = await call(server.getTools());

      // We offered the channel and it was never exercised — zero prompts appeared.
      expect(stub.calls[0].body.permission_relay).toBeDefined();
      expect(elicit).not.toHaveBeenCalled();
      expect(payload.status).toBe("error");
      expect(payload.error).toMatch(/could not be reached/);
      expect(payload.permission_relay.used).toBe(false);
      expect(payload.permission_relay.reason).toBe("not_reached");
      expect(payload.approvals ?? []).toEqual([]);
    });

    it("reads a 403 as 'AI is not enabled for your account', naming the product", async () => {
      const server = await buildServer();
      const elicit = fakeClient(server.getInstance(), { elicitation: {} }, []);
      vi.stubGlobal(
        "fetch",
        withAuth(async () => ({
          status: 403,
          headers: { get: () => "application/json" },
          json: async () => ({
            detail: "agent is not enabled for this account",
          }),
        })),
      );

      const { result, payload } = await call(server.getTools(), {
        product: "tra",
        query: "why did the nightly build fail",
      });

      expect(payload.error).toContain(
        "Ask AI (Alpha) is not enabled for `tra` on this account.",
      );
      expect(payload.error).toMatch(
        /Authentication succeeded and nothing was run/,
      );
      expect(payload.permission_relay).toEqual({
        used: false,
        reason: "not_entitled",
        detail: expect.stringContaining("NOBODY DECLINED THIS AND NOTHING RAN"),
      });
      // Nothing ran, nobody was asked, and no gate reported anything.
      expect(elicit).not.toHaveBeenCalled();
      expect(payload.approvals ?? []).toEqual([]);
      expect(payload.applied_before_stop).toBeNull();
      expect(payload.status).toBe("error");
      expect(result.isError).toBe(true);
    });

    it("classifies a 403 the same way when Atlas rewords the body", async () => {
      // Keyed on the status, never the prose.
      const server = await buildServer();
      fakeClient(server.getInstance(), { elicitation: {} }, []);
      vi.stubGlobal(
        "fetch",
        withAuth(async () => ({
          status: 403,
          headers: { get: () => "application/json" },
          json: async () => ({
            detail: "some entirely new sentence",
            code: "whatever",
          }),
        })),
      );

      const { payload } = await call(server.getTools());
      expect(payload.permission_relay.reason).toBe("not_entitled");
      expect(payload.error).toMatch(/contact your BrowserStack account owner/);
    });

    it.each([
      [400, "task is required"],
      [503, "delegation is not enabled"],
    ])(
      "reads a %i pre-run refusal as nothing-asked, and says why",
      async (status, detail) => {
        const server = await buildServer();
        const elicit = fakeClient(
          server.getInstance(),
          { elicitation: {} },
          [],
        );
        // Exactly what Atlas answers with before the delegation layer: a bare detail.
        vi.stubGlobal(
          "fetch",
          withAuth(async () => ({
            status,
            headers: { get: () => "application/json" },
            json: async () => ({ detail }),
          })),
        );

        const { result, payload } = await call(server.getTools());

        expect(payload.status).toBe("error");
        expect(result.isError).toBe(true);
        expect(payload.error).toContain(`HTTP ${status}`);
        expect(payload.error).toContain(detail);
        expect(payload.permission_relay.reason).toBe("not_reached");
        expect(elicit).not.toHaveBeenCalled();
        expect(payload.approvals ?? []).toEqual([]);
      },
    );

    it("keeps a 401 and a permission denial from reading alike", async () => {
      const server = await buildServer();
      fakeClient(server.getInstance(), { elicitation: {} }, [
        { action: "decline" },
      ]);
      atlas({
        asks: [{ perm_id: PERM_A, description: "Delete the sprint." }],
        payload: () => ({
          ok: true,
          status: "blocked",
          answer: "",
          steps: [],
          needs_approval: ["Delete the sprint."],
          permission_relay: { used: true, reason: "" },
        }),
      });

      const { result, payload } = await call(server.getTools());
      // A denial: not an error, and the trail says who said no.
      expect(payload.status).toBe("blocked");
      expect(result.isError).toBeUndefined();
      expect(payload.error).toBeUndefined();
      expect(payload.approvals[0]).toMatchObject({
        decision: "deny",
        reason: "declined",
      });
    });

    it("an environment selector no longer changes anything", async () => {
      // The map and ASK_BROWSERSTACK_ENV are gone; a leftover selector must be inert rather
      // than quietly repointing the tool.
      process.env.ASK_BROWSERSTACK_ENV = "prod";
      process.env.ASK_BROWSERSTACK_ATLAS_URL_PROD =
        "https://should-be-ignored.example";
      try {
        const server = await buildServer();
        fakeClient(server.getInstance(), { roots: {} }, []);
        const stub = atlas({});

        await call(server.getTools());
        // Still the explicit override this suite sets, never the selector's host.
        expect(stub.calls[0].url).toBe("https://atlas.example/agent");
        expect(stub.calls[0].headers.Authorization).toBe(`Bearer ${MINTED}`);
      } finally {
        delete process.env.ASK_BROWSERSTACK_ENV;
        delete process.env.ASK_BROWSERSTACK_ATLAS_URL_PROD;
      }
    });
  });

  describe("REMOTE_MCP — the hosted deployment must not attempt the relay", () => {
    // `buildRemoteServer` lived here. It built a whole server with REMOTE_MCP set, for
    // the two tests that asserted the hosted deployment REFUSES — both gone with
    // `remote_mode`. What remains reaches into `addAskBrowserStackAITool` directly,
    // which is cheaper and asserts the transport rather than the refusal.

    beforeEach(() => {
      delete process.env.ASK_BROWSERSTACK_RELAY_TRANSPORT;
    });

    afterEach(() => {
      delete process.env.REMOTE_MCP;
      vi.resetModules();
    });

    // The two tests that stood here asserted the OPPOSITE behaviour: that the hosted
    // deployment refuses, omits `permission_relay` entirely and explains that mid-run
    // approval only works over stdio. That was true while relaying meant elicitation,
    // which needs one live McpServer per session. The hosted deployment defers now, so
    // it asks like any other — and `remote_mode` is gone with the sentence.

    it("sends the deferred block on the request/response transport", async () => {
      // The refusal above is about the HOST: a stateless host cannot deliver an
      // elicitation answer to the instance waiting for it. The fix is NOT to make the
      // host stateful and elicit anyway — that is what forced sessions, ingress affinity
      // and a session cap onto the hosted deployment. It is to stop suspending: Atlas
      // returns at its first ask, and the caller comes back with the decision.
      //
      // So remote mode selects `deferred`, and the request goes over the
      // REQUEST/RESPONSE transport rather than the stream — there is no stream to hold.
      vi.resetModules();
      process.env.REMOTE_MCP = "true";
      try {
        const { addAskBrowserStackAITool } =
          await import("../../src/tools/ask-browserstack/register.js");
        const { McpServer: RemoteMcpServer } =
          await import("@modelcontextprotocol/sdk/server/mcp.js");
        const streamed = vi.fn(() => ({
          async *[Symbol.asyncIterator]() {
            yield { event: "result", data: { status: "ok", answer: "" } };
          },
        }));
        const remote = new RemoteMcpServer({ name: "t", version: "0" });
        vi.spyOn(remote.server, "getClientCapabilities").mockReturnValue({
          elicitation: {},
        } as never);
        const deferred = vi.fn(async () => ({
          status: 200,
          body: {
            status: "needs_approval",
            run_id: "run-abc",
            asks: [
              {
                perm_id: "perm-" + "a".repeat(32),
                product: "tm",
                mode: "ask-always",
                description: "Creating the new project",
              },
            ],
          },
        }));
        const tools = addAskBrowserStackAITool(remote, {
          agentUrl: () => "https://atlas.example/agent",
          mintToken: async () => MINTED,
          credentialsFor: () => ({ username: "ing_Xx", accessKey: "SECRET" }),
          streamTransport: streamed as never,
          deferredTransport: deferred as never,
        });

        const { payload } = await call(tools);
        // The deferred transport carried it; the stream was never opened.
        expect((deferred.mock.calls[0] as never as unknown[])[2]).toMatchObject(
          { permission_relay: { mode: "deferred" } },
        );
        expect(streamed).not.toHaveBeenCalled();
        // Parked, not finished, and carrying what the second call needs.
        expect(payload.status).toBe("needs_approval");
        expect(payload.run_id).toBe("run-abc");
        expect(payload.perm_id).toBe("perm-" + "a".repeat(32));
        expect(payload.applied_before_stop).toBe(false);
        // No refusal reason at all: the hosted deployment relays now. This used to
        // read `remote_mode` — "this server has no way to ask you" — which is the
        // sentence the deferred flow made untrue.
        expect(payload.permission_relay.used).toBe(true);
        expect(payload.permission_relay.reason).toBe("");
      } finally {
        vi.resetModules();
      }
    });

    it("deferred reaches a client that cannot be elicited, which elicitation never could", async () => {
      // THIS PROPERTY IS DELIBERATELY INVERTED from what it was.
      //
      // It used to assert that a client without `elicitation` still got a read-only run
      // even with the opt-in, because the only relay we had streamed asks nobody could
      // see. Deferred does not stream an ask at all — it returns it, and approval rides
      // the CLIENT's own permission prompt on the second call. Client elicitation support
      // therefore stops being the gate.
      //
      // That is a widening, and worth naming: Claude Desktop declares no `elicitation`
      // but does prompt before a tool call, so it gains writes it could never have had.
      // The cost is the other half of the same fact — a client configured not to prompt
      // (`--permission-mode auto`) now approves with no human, where elicitation failed
      // closed by construction. stdio keeps elicitation for exactly that reason.
      vi.resetModules();
      process.env.REMOTE_MCP = "true";
      try {
        const { addAskBrowserStackAITool } =
          await import("../../src/tools/ask-browserstack/register.js");
        const { McpServer: RemoteMcpServer } =
          await import("@modelcontextprotocol/sdk/server/mcp.js");
        const streamed = vi.fn(() => ({
          async *[Symbol.asyncIterator]() {
            yield { event: "result", data: { status: "ok", answer: "" } };
          },
        }));
        const remote = new RemoteMcpServer({ name: "t", version: "0" });
        vi.spyOn(remote.server, "getClientCapabilities").mockReturnValue({
          roots: {},
        } as never); // no elicitation
        const deferred = vi.fn(async () => ({
          status: 200,
          body: {
            status: "needs_approval",
            run_id: "run-xyz",
            asks: [
              {
                perm_id: "perm-" + "b".repeat(32),
                product: "tm",
                mode: "ask-always",
                description: "Creating the new project",
              },
            ],
          },
        }));
        const tools = addAskBrowserStackAITool(remote, {
          agentUrl: () => "https://atlas.example/agent",
          mintToken: async () => MINTED,
          credentialsFor: () => ({ username: "ing_Xx", accessKey: "SECRET" }),
          streamTransport: streamed as never,
          deferredTransport: deferred as never,
        });

        const { payload } = await call(tools);
        expect((deferred.mock.calls[0] as never as unknown[])[2]).toMatchObject(
          { permission_relay: { mode: "deferred" } },
        );
        expect(payload.status).toBe("needs_approval");
        expect(payload.permission_relay.reason).not.toBe("no_human");
      } finally {
        vi.resetModules();
      }
    });

    it("keeps a rate-limited approval answerable, with the same decision", async () => {
      vi.resetModules();
      process.env.REMOTE_MCP = "true";
      try {
        const { addAskBrowserStackAITool } =
          await import("../../src/tools/ask-browserstack/register.js");
        const { McpServer: RemoteMcpServer } =
          await import("@modelcontextprotocol/sdk/server/mcp.js");
        const remote = new RemoteMcpServer({ name: "t", version: "0" });
        vi.spyOn(remote.server, "getClientCapabilities").mockReturnValue({
          elicitation: {},
        } as never);
        const deferred = vi.fn(async () => ({
          status: 429,
          body: {
            ok: false,
            status: "rate_limited",
            error: "You're sending requests too quickly.",
          },
        }));
        const tools = addAskBrowserStackAITool(remote, {
          agentUrl: () => "https://atlas.example/agent",
          mintToken: async () => MINTED,
          credentialsFor: () => ({ username: "ing_Xx", accessKey: "SECRET" }),
          deferredTransport: deferred as never,
        });
        const runId = "run-" + "d".repeat(32);
        const permId = "perm-" + "c".repeat(32);

        const { result, payload } = await call(tools, {
          product: "tm",
          run_id: runId,
          perm_id: permId,
          decision: "allow",
        } as never);

        expect(payload.status).toBe("rate_limited");
        expect(result.isError).toBe(true);
        expect(payload.conversation_id).toBe(runId);
        expect(payload.perm_id).toBe(permId);
        expect(payload.next_step).toEqual({
          instruction: expect.stringContaining("Do not ask the user again"),
          call: "askBrowserStackAI",
          params: {
            product: "tm",
            run_id: runId,
            perm_id: permId,
            decision: "allow",
          },
        });
      } finally {
        vi.resetModules();
      }
    });

    it("does not ask to resend a decision the run already acted on before the limit", async () => {
      vi.resetModules();
      process.env.REMOTE_MCP = "true";
      try {
        const { addAskBrowserStackAITool } =
          await import("../../src/tools/ask-browserstack/register.js");
        const { McpServer: RemoteMcpServer } =
          await import("@modelcontextprotocol/sdk/server/mcp.js");
        const remote = new RemoteMcpServer({ name: "t", version: "0" });
        vi.spyOn(remote.server, "getClientCapabilities").mockReturnValue({
          elicitation: {},
        } as never);
        const deferred = vi.fn(async () => ({
          status: 429,
          body: {
            ok: false,
            status: "rate_limited",
            answer: "Saved 6 test cases, then hit the rate limit.",
            error: "You're sending requests too quickly.",
          },
        }));
        const tools = addAskBrowserStackAITool(remote, {
          agentUrl: () => "https://atlas.example/agent",
          mintToken: async () => MINTED,
          credentialsFor: () => ({ username: "ing_Xx", accessKey: "SECRET" }),
          deferredTransport: deferred as never,
        });

        const { payload } = await call(tools, {
          product: "tm",
          run_id: "run-" + "d".repeat(32),
          perm_id: "perm-" + "c".repeat(32),
          decision: "allow",
        } as never);

        expect(payload.status).toBe("rate_limited");
        expect(JSON.stringify(payload.next_step ?? "")).not.toMatch(
          /not delivered|Do not ask the user again/,
        );
      } finally {
        vi.resetModules();
      }
    });

    it("positive control: the same seam IS called when not in remote mode", async () => {
      // Without this, the assertion above would pass just as happily if the seam were
      // broken and nothing ever called it.
      vi.resetModules();
      delete process.env.REMOTE_MCP;
      process.env.ASK_BROWSERSTACK_RELAY_TRANSPORT = "elicit";
      const { addAskBrowserStackAITool } =
        await import("../../src/tools/ask-browserstack/register.js");
      const { McpServer: StdioMcpServer } =
        await import("@modelcontextprotocol/sdk/server/mcp.js");

      const streamed = vi.fn(() => ({
        async *[Symbol.asyncIterator]() {
          yield { event: "result", data: { status: "ok", answer: "" } };
        },
      }));

      const stdio = new StdioMcpServer({ name: "t", version: "0" });
      vi.spyOn(stdio.server, "getClientCapabilities").mockReturnValue({
        elicitation: {},
      } as never);
      const tools = addAskBrowserStackAITool(stdio, {
        agentUrl: () => "https://atlas.example/agent",
        mintToken: async () => MINTED,
        credentialsFor: () => ({ username: "ing_Xx", accessKey: "SECRET" }),
        streamTransport: streamed as never,
      });

      await call(tools);
      // Without this the assertion above would pass just as happily if the relay were
      // never offered to anyone.
      expect(streamed).toHaveBeenCalledTimes(1);
      expect((streamed.mock.calls[0] as never as unknown[])[2]).toMatchObject({
        permission_relay: { mode: "stream" },
      });
    });

    it("stdio does not regress: the relay is still offered and still works", async () => {
      // REMOTE_MCP unset — byte-identical to every other test in this file.
      process.env.ASK_BROWSERSTACK_RELAY_TRANSPORT = "elicit";
      const server = await buildServer();
      fakeClient(server.getInstance(), { elicitation: {} }, [
        { action: "accept" },
      ]);
      const stub = atlas({
        asks: [{ perm_id: PERM_A, description: "Create folder." }],
      });

      const { payload } = await call(server.getTools());
      // `contract` rides along: it is what lets Atlas tell this client from every
      // published build that cannot complete an approval, and its absence makes Atlas
      // refuse to park rather than hand back an ask nobody can answer.
      expect(stub.calls[0].body.permission_relay).toEqual({
        mode: "stream",
        contract: 3,
      });
      expect(payload.permission_relay.used).toBe(true);
      expect(payload.permission_relay.reason).toBe("");
    });

    it('REMOTE_MCP="false" is stdio, not remote', async () => {
      vi.resetModules();
      process.env.REMOTE_MCP = "false";
      process.env.ASK_BROWSERSTACK_RELAY_TRANSPORT = "elicit";
      const { BrowserStackMcpServer } =
        await import("../../src/server-factory.js");
      const server = new BrowserStackMcpServer(CONFIG);
      fakeClient(server.getInstance(), { elicitation: {} }, [
        { action: "accept" },
      ]);
      const stub = atlas({
        asks: [{ perm_id: PERM_A, description: "Create folder." }],
      });

      const { payload } = await call(server.getTools());
      expect(stub.calls[0].body.permission_relay).toBeDefined();
      expect(payload.permission_relay.used).toBe(true);
    });
  });

  it("falls back to the built-in staging host when no override is set", async () => {
    delete process.env.ASK_BROWSERSTACK_ATLAS_URL;
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      seen.push(String(url));
      return {
        status: 200,
        headers: { get: () => "application/json" },
        json: async () =>
          String(url).includes("oauth2")
            ? { access_token: MINTED, expires_in: 3600 }
            : { ok: true, status: "ok", answer: "" },
      };
    });
    const server = await buildServer();
    fakeClient(server.getInstance(), { roots: {} }, []);

    const { result } = await call(server.getTools());
    expect(result.isError).toBeUndefined();
    // DEFAULT-PROD-HOSTS: asserted literally so repointing must be deliberate.
    expect(seen).toContain("https://workflows.browserstack.com/agent");
  });
});

describe("askBrowserStackAI, against the injected seam", () => {
  afterEach(() => vi.restoreAllMocks());

  it("refuses rather than calling Atlas unauthenticated, and never names the token", async () => {
    const mcp = new McpServer({ name: "t", version: "0" });
    const streamed = vi.fn();
    const tools = addAskBrowserStackAITool(mcp, {
      agentUrl: () => "https://atlas.example/agent",
      mintToken: async () => {
        throw new AskError(
          "BrowserStack AI is not authenticated: BROWSERSTACK_USERNAME and " +
            "BROWSERSTACK_ACCESS_KEY are required to sign in",
        );
      },
      credentialsFor: () => ({ username: "u", accessKey: "k" }),
      streamTransport: streamed as never,
    });

    const { payload } = await call(tools);
    expect(payload.ok).toBe(false);
    expect(payload.error).toMatch(/BROWSERSTACK_ACCESS_KEY/);
    // The point of the test: no token, so the stream is never opened at all — the
    // refusal happens before anything reaches the network.
    expect(streamed).not.toHaveBeenCalled();
  });

  it("does not need the user's access key to reach /agent", async () => {
    // It is not sent on this route, so its absence must not refuse the call the way the
    // product-API path would.
    const mcp = new McpServer({ name: "t", version: "0" });
    const deferred = vi.fn(async () => ({
      status: 200,
      body: { status: "ok", answer: "" },
    }));
    const tools = addAskBrowserStackAITool(mcp, {
      agentUrl: () => "https://atlas.example/agent",
      mintToken: async () => MINTED,
      credentialsFor: () => ({ username: "ing_Xx", accessKey: "" }),
      deferredTransport: deferred as never,
    });

    const { payload } = await call(tools);
    expect(payload.ok).toBe(true);
    expect(deferred).toHaveBeenCalledTimes(1);
    expect((deferred.mock.calls[0] as never as unknown[])[2]).toMatchObject({
      user_id: "ing_Xx",
    });
  });

  it("ends an a11y answer, and only an a11y answer, with the fix workflow pointer", async () => {
    const answered = (product: string) => {
      const mcp = new McpServer({ name: "t", version: "0" });
      const tools = addAskBrowserStackAITool(mcp, {
        agentUrl: () => "https://atlas.example/agent",
        mintToken: async () => MINTED,
        credentialsFor: () => ({ username: "u", accessKey: "k" }),
        deferredTransport: (async () => ({
          status: 200,
          body: { status: "ok", answer: "Fix the contrast first." },
        })) as never,
      });
      return tools.askBrowserStackAI.handler(
        { product, query: "what to fix first?" },
        {} as any,
      );
    };
    const POINTER =
      "first call fetchAccessibilityIssues with fixWorkflow: true";

    const a11y = await answered("a11y");
    expect(a11y.content.at(-1).text).toContain(POINTER);
    const tm = await answered("tm");
    expect(JSON.stringify(tm.content)).not.toContain(POINTER);
  });

  // Only a finished answer gets it: on a reply that says "ask the user, then call again" the
  // pointer would be a competing next step.
  it.each<[string, number, Record<string, unknown>, string]>([
    [
      "a run waiting for approval",
      200,
      {
        ok: false,
        status: "needs_approval",
        run_id: "run-" + "b".repeat(32),
        asks: [
          {
            perm_id: "perm-1",
            description: "Hide 3 issues",
            product: "a11y",
            mode: "ask-always",
          },
        ],
      },
      "needs_approval",
    ],
    [
      "a run a human declined",
      200,
      {
        status: "blocked",
        answer: "Not done.",
        needs_approval: ["Hide 3 issues"],
      },
      "blocked",
    ],
    [
      "an account without Ask AI",
      403,
      { detail: "agent is not enabled for this account" },
      "error",
    ],
  ])(
    "does not add the pointer to %s",
    async (_label, status, body, expected) => {
      const mcp = new McpServer({ name: "t", version: "0" });
      const tools = addAskBrowserStackAITool(mcp, {
        agentUrl: () => "https://atlas.example/agent",
        mintToken: async () => MINTED,
        credentialsFor: () => ({ username: "u", accessKey: "k" }),
        deferredTransport: (async () => ({ status, body })) as never,
      });

      const result = await tools.askBrowserStackAI.handler(
        { product: "a11y", query: "hide the contrast issues" },
        {} as any,
      );
      expect(JSON.parse(result.content[0].text).status).toBe(expected);
      expect(JSON.stringify(result.content)).not.toContain("fixWorkflow");
    },
  );

  it("does not add the pointer to a failed a11y call", async () => {
    const mcp = new McpServer({ name: "t", version: "0" });
    const tools = addAskBrowserStackAITool(mcp, {
      agentUrl: () => "https://atlas.example/agent",
      mintToken: async () => MINTED,
      credentialsFor: () => ({ username: "u", accessKey: "k" }),
      deferredTransport: (async () => {
        throw new Error("boom");
      }) as never,
    });

    const result = await tools.askBrowserStackAI.handler(
      { product: "a11y", query: "what to fix first?" },
      {} as any,
    );
    expect(JSON.stringify(result.content)).not.toContain("fixWorkflow");
  });

  it("reports a transport failure with nothing left to clean up", async () => {
    // Under A2 this test existed because a thrown transport could strand a bound port,
    // and the assertion was that the listener still closed. A1 binds NOTHING — no port,
    // no listener, no per-run bearer — so the leak this guarded against cannot happen.
    // What is left worth pinning is that the failure still surfaces as a clean result
    // rather than an exception escaping the tool.
    const mcp = new McpServer({ name: "t", version: "0" });
    vi.spyOn(mcp.server, "getClientCapabilities").mockReturnValue({
      elicitation: {},
    } as never);
    const tools = addAskBrowserStackAITool(mcp, {
      agentUrl: () => "https://atlas.example/agent",
      mintToken: async () => MINTED,
      credentialsFor: () => ({ username: "u", accessKey: "k" }),
      deferredTransport: (async () => {
        throw new Error("boom");
      }) as never,
    });

    const { payload } = await call(tools);
    expect(payload.error).toBe("boom");
    expect(payload.ok).toBe(false);
  });
});

describe("next_step can be followed exactly as written", () => {
  beforeEach(() => {
    process.env.ASK_BROWSERSTACK_ATLAS_URL = "https://atlas.example";
    process.env.ASK_BROWSERSTACK_AUTH_TOKEN_URL = AUTH_URL;
    process.env.ASK_BROWSERSTACK_RELAY_TRANSPORT = "deferred";
    resetTokenCache();
    vi.resetModules();
  });

  afterEach(() => {
    delete process.env.ASK_BROWSERSTACK_ATLAS_URL;
    delete process.env.ASK_BROWSERSTACK_AUTH_TOKEN_URL;
    delete process.env.ASK_BROWSERSTACK_RELAY_TRANSPORT;
    resetTokenCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("a resume carrying no query is accepted", async () => {
    // `next_step` says to call again "with exactly these params" — product, run_id,
    // perm_id, decision — and `query` was a required string, so a model that did
    // exactly what it was told got InvalidParams from the SDK before the handler ran.
    // The task lives in Atlas's checkpoint on a resume; there is nothing for a query
    // to say.
    const { decisions } = atlas({ asks: [] });
    const server = await buildServer();
    fakeClient(server.getInstance(), undefined, []);

    const { payload } = await call(server.getTools(), {
      product: "tm",
      run_id: "run-" + "a".repeat(32),
      perm_id: PERM_A,
      decision: "allow",
    } as never);

    expect(decisions).toHaveLength(1);
    expect(decisions[0].body).toMatchObject({
      perm_id: PERM_A,
      decision: "allow",
    });
    expect(payload.status).toBe("ok");
  });

  it("starting a run with no query is refused in words, not in a schema error", async () => {
    // Optional in the schema so a resume can omit it, required by the handler so the
    // model gets a sentence it can act on rather than an SDK InvalidParams.
    atlas({});
    const server = await buildServer();
    fakeClient(server.getInstance(), undefined, []);

    const { payload } = await call(server.getTools(), {
      product: "tm",
    } as never);

    expect(payload.status).toBe("error");
    expect(String(payload.error)).toMatch(/`query` is required to start a run/);
    expect(String(payload.error)).toMatch(/[Nn]othing was sent/);
  });
});

/**
 * COMPATIBILITY BOTH WAYS.
 *
 * An Atlas that predates the converged gate holds the stream OPEN until the decision
 * arrives and acknowledges it with a bare 204, continuing on the same socket. A
 * converged one emits its ask as the stream ENDS and carries the run forward on the
 * decision's own reply.
 *
 * Collecting asks and answering only after the stream closed worked against the second
 * and DEADLOCKED against the first — both sides waiting, until the server's own
 * five-minute gate denied an ask nobody had seen. That made the deploy order
 * load-bearing in a way it should not be, so both shapes are pinned here.
 */
describe("the client works against both server generations", () => {
  const RUN = "run-" + "a".repeat(32);
  const ASK = { perm_id: PERM_A, description: "Creating the project" };

  beforeEach(() => {
    process.env.ASK_BROWSERSTACK_ATLAS_URL = "https://atlas.example";
    process.env.ASK_BROWSERSTACK_AUTH_TOKEN_URL = AUTH_URL;
    process.env.ASK_BROWSERSTACK_RELAY_TRANSPORT = "elicit";
    resetTokenCache();
    vi.resetModules();
  });

  afterEach(() => {
    delete process.env.ASK_BROWSERSTACK_RELAY_TRANSPORT;
    delete process.env.ASK_BROWSERSTACK_ATLAS_URL;
    delete process.env.ASK_BROWSERSTACK_AUTH_TOKEN_URL;
    resetTokenCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** An Atlas that predates the converged gate: 204, and the run finishes on the stream. */
  function legacyAtlas() {
    const decisions: any[] = [];
    const encoder = new TextEncoder();
    let answered: () => void = () => {};
    const decisionArrived = new Promise<void>((r) => (answered = r));

    const stub = async (url: string, init: any) => {
      if (String(url) === AUTH_URL) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({ access_token: MINTED, expires_in: 3600 }),
        };
      }
      if (/\/agent\/[^/]+\/permission$/.test(String(url))) {
        decisions.push(JSON.parse(init.body));
        answered();
        // 204 — acknowledged, nothing carried. The run continues on the stream.
        return {
          ok: true,
          status: 204,
          headers: { get: () => "" },
          json: async () => null,
        };
      }
      const frame = (event: string, data: unknown) =>
        encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue(frame("run", { run_id: RUN }));
          controller.enqueue(
            frame("permission", { ...ASK, product: "tm", mode: "ask-always" }),
          );
          // THE OLD BEHAVIOUR: nothing more until the decision lands. A client that
          // waits for the stream to end before answering never gets past this line.
          await decisionArrived;
          controller.enqueue(
            frame("result", { ok: true, status: "ok", answer: "created it" }),
          );
          controller.close();
        },
      });
      return {
        ok: true,
        status: 200,
        headers: {
          get: (k: string) => (k === "content-type" ? "text/event-stream" : ""),
        },
        body: stream,
        json: async () => null,
      };
    };
    vi.stubGlobal("fetch", stub);
    return { decisions };
  }

  it("answers on the stream when the server is still waiting on it", async () => {
    const { decisions } = legacyAtlas();
    const server = await buildServer();
    fakeClient(server.getInstance(), { elicitation: {} }, [
      { action: "accept", content: { decision: "allow" } },
    ]);

    const { payload } = await call(server.getTools());

    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ perm_id: PERM_A, decision: "allow" });
    // The run finished ON THE STREAM, and that result is what the caller gets.
    expect(payload.status).toBe("ok");
    expect(unwrapUntrusted(payload.answer)).toBe("created it");
  }, 10_000);

  it("takes the continuation from the reply when the server sends one", async () => {
    // The converged shape, for contrast: the same client, the same prompt, but the
    // decision's own reply carries the finished run and the stream's `needs_approval`
    // result is stale by the time it is read.
    atlas({ asks: [ASK] });
    const server = await buildServer();
    fakeClient(server.getInstance(), { elicitation: {} }, [
      { action: "accept", content: { decision: "allow" } },
    ]);

    const { payload } = await call(server.getTools());

    expect(payload.status).toBe("ok");
    expect(unwrapUntrusted(payload.answer)).toBe("done");
  }, 10_000);
});
