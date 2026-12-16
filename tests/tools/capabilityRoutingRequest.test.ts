import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import {
  REQUEST_MAX_CHARS,
  readRouting,
  signRouting,
} from "../../src/tools/capability-registry/routing-token.js";

vi.mock("../../src/lib/instrumentation", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  trackMCP: vi.fn(),
}));

/** Every shipped index, so listProducts has the products a real user chooses between. */
const SHIPPED_DIR = fileURLToPath(
  new URL("../../capability/", import.meta.url),
);

const REQUEST = "How many defects have been logged in TM UI Automation?";
/** What a client sent after the user answered: its own rewrite, plus the product answer. */
const REWRITE = "list projects and defects issues linked to failures";
const ANSWER = "Test Reporting & Analytics";

describe("the routing token carries the request it judged", () => {
  it("round-trips the request, trimmed and capped", () => {
    const token = signRouting({ verdict: "blank", request: `  ${REQUEST}  ` });
    expect(readRouting(token)?.request).toBe(REQUEST);

    const long = signRouting({ verdict: "blank", request: "x".repeat(1000) });
    expect(readRouting(long)?.request).toHaveLength(REQUEST_MAX_CHARS);
  });

  it("still reads a token minted without one", () => {
    const token = signRouting({ verdict: "clash", products: ["tm", "tra"] });
    const read = readRouting(token);
    expect(read).toMatchObject({ verdict: "clash" });
    expect(read?.request).toBeUndefined();
  });

  it("refuses a token whose request was edited", () => {
    const token = signRouting({ verdict: "blank", request: REQUEST });
    const [payload, signature] = token.split(".");
    const body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const forged = Buffer.from(
      JSON.stringify({ ...body, request: "generate test cases from this PRD" }),
    ).toString("base64url");
    expect(readRouting(`${forged}.${signature}`)).toBeUndefined();
  });
});

describe("agent matching after the user answers which product", () => {
  beforeEach(() => {
    process.env.CAPABILITY_REGISTRY_INDEX_DIR = SHIPPED_DIR;
    vi.resetModules();
  });
  afterEach(() => {
    delete process.env.CAPABILITY_REGISTRY_INDEX_DIR;
  });

  async function tools() {
    const { BrowserStackMcpServer } =
      await import("../../src/server-factory.js");
    return new BrowserStackMcpServer({
      "browserstack-username": "u",
      "browserstack-access-key": "k",
    } as any).getTools() as any;
  }
  const body = (raw: any) => JSON.parse(raw.content[0].text);

  async function askedThenAnswered(t: any) {
    const listed = body(await t.listProducts.handler({ query: REQUEST }));
    // The request names no product on its own, so the user is asked first.
    expect(["no_vocabulary", "products_clash"]).toContain(
      listed.routing.verdict,
    );
    return listed.routing.routing_token as string;
  }

  it("matches the agent on the user's request, not only the client's rewrite", async () => {
    const t = await tools();
    const token = await askedThenAnswered(t);
    const out = body(
      await t.searchCapability.handler({
        query: REWRITE,
        product: "tra",
        user_words: ANSWER,
        routing_token: token,
      }),
    );
    expect(Object.keys(out)[0]).toBe("use_agent");
    expect(out.use_agent.agents[0].agent).toBe("analyse_test_data");
  });

  it("matches as before when the token carries no request", async () => {
    const t = await tools();
    const out = body(
      await t.searchCapability.handler({
        query: REWRITE,
        product: "tra",
        user_words: ANSWER,
        routing_token: signRouting({ verdict: "blank" }),
      }),
    );
    expect(out.use_agent).toBeUndefined();
  });

  it("does not match an old request on a later search that answers nothing", async () => {
    const t = await tools();
    const token = signRouting({
      verdict: "settled",
      product: "tra",
      request: REQUEST,
    });
    const out = body(
      await t.searchCapability.handler({
        query: "list builds for project Web",
        product: "tra",
        routing_token: token,
      }),
    );
    expect(out.use_agent).toBeUndefined();
  });

  it("keeps the request text out of telemetry", async () => {
    const { trackMCP } = await import("../../src/lib/instrumentation.js");
    const t = await tools();
    const token = await askedThenAnswered(t);
    await t.searchCapability.handler({
      query: REWRITE,
      product: "tra",
      user_words: ANSWER,
      routing_token: token,
    });
    expect((trackMCP as any).mock.calls.length).toBeGreaterThan(0);
    const sent = JSON.stringify((trackMCP as any).mock.calls);
    expect(sent).not.toContain("have been logged");
    expect(sent).not.toContain(token);
  });
});
