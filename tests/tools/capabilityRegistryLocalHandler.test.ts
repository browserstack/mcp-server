import { describe, expect, it, vi } from "vitest";
import { CapabilityRegistry } from "../../src/tools/capability-registry/index-loader.js";
import { addCapabilityRegistryTools } from "../../src/tools/capability-registry/register.js";
import { readAnswer } from "../../src/tools/capability-registry/answer.js";

// A capability this server runs itself (web_accessibility's FP memory, which spans the product
// and the user's Atlas memory) passes every check an endpoint call passes, consent first, and
// answers the same way; nothing is sent to the product's endpoint for it.

const index = {
  schema_version: 1,
  build_id: "test",
  products: {
    p: {
      summary: "s",
      base_url: "https://p.example",
      capabilities: [
        {
          name: "save_thing",
          method: "POST",
          path: "/things",
          mode: "write",
          entity: "thing",
          intent: "Save a thing.",
          body: [
            { name: "label", type: "string", required: true },
            { name: "tags", type: "array", items: { type: "string" } },
          ],
        },
        {
          name: "read_thing",
          method: "GET",
          path: "/things",
          mode: "read",
          entity: "thing",
          intent: "Read things.",
          query: [{ name: "ruleCodes", type: "string" }],
        },
        {
          name: "revise_mcp_things",
          method: "POST",
          path: "/placeholder/things/revise",
          served_by: "mcp",
          mode: "write",
          entity: "thing",
          intent: "Change things this server keeps.",
        },
        {
          name: "list_mcp_things",
          method: "GET",
          path: "/placeholder/things",
          served_by: "mcp",
          mode: "read",
          entity: "thing",
          intent: "List things this server keeps.",
        },
      ],
      entities: {
        thing: {
          description: "A thing",
          capabilities: ["save_thing", "read_thing", "list_mcp_things", "revise_mcp_things"],
        },
      },
    },
  },
};

function harness(localRead?: string) {
  const sent: string[] = [];
  const tools: Record<string, any> = {};
  const local = vi.fn(async (args: any) => ({
    ok: true,
    completed: true,
    http_response: { status: 201, body: { saved: args.body?.label } },
  }));
  addCapabilityRegistryTools(
    {
      tool: (...args: any[]) => {
        tools[args[0]] = { handler: args.find((a) => typeof a === "function") };
        return { name: args[0] };
      },
    } as never,
    {
      registry: new CapabilityRegistry(index as never),
      baseUrlFor: async () => "https://p.example",
      credentialsFor: () => ({ username: "u", accessKey: "k" }) as never,
      transport: async (method: string, url: string) => {
        sent.push(`${method} ${url}`);
        return { status: 200, body: { from: "endpoint" } } as never;
      },
      localHandlerFor: (product: string, name?: string) =>
        product === "p" && (name === "save_thing" || name === localRead)
          ? local
          : undefined,
    } as never,
  );
  const invoke = async (input: Record<string, unknown>) =>
    readAnswer(
      await tools.invokeCapability.handler({ product: "p", ...input }, {}),
    );
  return { sent, local, invoke };
}

describe("a capability this server runs itself", () => {
  it("still asks for consent and a change summary before running", async () => {
    const { local, invoke, sent } = harness();
    const refused = await invoke({ name: "save_thing", body: { label: "a" } });
    expect(JSON.stringify(refused)).toContain("ask the user to confirm");
    expect(local).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("runs instead of the endpoint and answers in the same shape", async () => {
    const { local, invoke, sent } = harness();
    const answer: any = await invoke({
      name: "save_thing",
      body: { label: "a" },
      user_permission: "granted",
      change_summary: "save a",
    });
    expect(local).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([]);
    expect(answer.ok).toBe(true);
    expect(JSON.stringify(answer)).toContain('"saved":"a"');
  });

  it("hands the handler the arguments as bind resolves and types them", async () => {
    const { local, invoke } = harness();
    await invoke({
      name: "save_thing",
      body: { label: "a", tags: "one" },
      user_permission: "granted",
      change_summary: "save a",
    });
    expect(local.mock.calls[0][0].body).toEqual({ label: "a", tags: ["one"] });
  });

  it("checks a read's arguments too: a misspelled filter is refused, not ignored", async () => {
    const { local, invoke } = harness("read_thing");
    const answer = await invoke({
      name: "read_thing",
      query: { rulecodes: "x", ruleCodez: "y" },
    });
    expect(local).not.toHaveBeenCalled();
    expect(JSON.stringify(answer)).toContain("unknown query");
  });

  it("leaves every other capability on its endpoint", async () => {
    const { local, invoke, sent } = harness();
    await invoke({ name: "read_thing" });
    expect(local).not.toHaveBeenCalled();
    expect(sent).toEqual(["GET https://p.example/things"]);
  });

  it("never sends a capability only this server serves to the product's host", async () => {
    // Its path is a placeholder: with no local handler for it here, it is refused rather
    // than sent to a route the product does not have.
    const { invoke, sent, local } = harness();
    const answer: any = await invoke({ name: "list_mcp_things" });
    expect(sent).toEqual([]);
    expect(local).not.toHaveBeenCalled();
    expect(answer.ok).toBe(false);
    expect(answer.error).toContain("served by the BrowserStack MCP server itself");
  });

  it("runs a capability only this server serves through its local handler", async () => {
    const { invoke, sent, local } = harness("list_mcp_things");
    await invoke({ name: "list_mcp_things" });
    expect(local).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([]);
  });

  it("refuses a write only this server serves before asking the user, when it is not served here", async () => {
    // Asking for consent first would have the user approve something that cannot run.
    const { invoke, sent } = harness();
    const answer: any = await invoke({ name: "revise_mcp_things" });
    expect(sent).toEqual([]);
    expect(answer.error).toContain("served by the BrowserStack MCP server itself");
    expect(JSON.stringify(answer)).not.toContain("ask the user to confirm");
  });
});
