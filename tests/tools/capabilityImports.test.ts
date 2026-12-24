import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { CapabilityRegistry } from "../../src/tools/capability-registry/index-loader.js";
import { addCapabilityRegistryTools } from "../../src/tools/capability-registry/register.js";
import {
  importedSlice,
  resolveImport,
  resolveImports,
} from "../../src/tools/capability-registry/imports.js";
import {
  ambiguousProducts,
  importedTerms,
  productAnchors,
} from "../../src/tools/capability-registry/search.js";
import type { ProductIndex } from "../../src/tools/capability-registry/types.js";

// A consumer product imports a slice of an owner product: Test Management shows Test
// Reporting & Analytics' quality gates, dashboards and builds as its own screens. The
// import routes a Test Management request for one of them to tra with no product question,
// answers a tm search from tra's slice, and resolves the slice's handles under tm.

/** The indexes as shipped, loaded raw. */
function shipped(): Record<string, ProductIndex> {
  const products: Record<string, ProductIndex> = {};
  for (const file of readdirSync("capability"))
    if (file.endsWith(".capability-index.json")) {
      const name = file.replace(".capability-index.json", "");
      products[name] = JSON.parse(readFileSync(`capability/${file}`, "utf8"))[
        name
      ] as ProductIndex;
    }
  return products;
}

const QG_ON_TM =
  "Retrieve Runs and Names of Test Runs that have been run in the " +
  "rails61-adhoc-sanity project on Test Management and have failed the Quality Gate";

/** Two small products: `owner` has gates and builds, `consumer` imports the gates. */
function fixture(imports?: unknown): Record<string, ProductIndex> {
  const capability = (
    name: string,
    entity: string,
    mode = "read",
    intent = "",
  ) => ({
    name,
    method: mode === "read" ? "GET" : "POST",
    path: `/${name}`,
    mode,
    entity,
    intent: intent || name.replace(/_/g, " "),
  });
  return {
    owner: {
      summary: "Owner Product: builds and their quality gates.",
      base_url: "https://owner.example",
      capabilities: [
        capability("list_quality_gates", "quality_gate"),
        capability("update_quality_gate", "quality_gate", "write"),
        capability("list_builds", "build"),
        capability("list_webhooks", "webhook"),
      ],
      agents: [
        {
          name: "gate-analyst",
          description: "Explains quality gate results.",
          signals: ["quality gate"],
          intents: ["show the quality gates"],
        },
        {
          name: "gate-fixer",
          description: "Proposes quality gate rule changes.",
          signals: ["quality gate"],
          intents: ["show the quality gates"],
        },
      ],
      entities: {
        quality_gate: {
          description: "A pass/fail policy on a build.",
          aliases: ["quality gate", "gate", "case"],
        },
        build: { description: "One CI run.", aliases: ["build", "launch"] },
        webhook: { description: "An outbound hook.", aliases: ["webhook"] },
      },
    },
    consumer: {
      summary: "Consumer Product: test cases and manual runs.",
      base_url: "https://consumer.example",
      // Routing reads a product's name from here, as it does for tm ("test management").
      routing_terms: ["consumer product"],
      ...(imports ? { imports } : {}),
      capabilities: [capability("list_cases", "test_case")],
      entities: {
        test_case: { description: "A test case.", aliases: ["case"] },
      },
    },
  } as unknown as Record<string, ProductIndex>;
}

const GATES = {
  from: "owner",
  entities: ["quality_gate"],
  summary: "Quality gates, shown in Consumer Product.",
};

describe("resolving an import", () => {
  it("grants the capabilities filed under the imported entities, and no others", () => {
    const slice = resolveImport(fixture(), "consumer", GATES);
    expect(slice?.entities).toEqual(["quality_gate"]);
    expect(slice?.capabilities.map((c) => c.name)).toEqual([
      "list_quality_gates",
      "update_quality_gate",
    ]);
  });

  it("deny takes a capability out by name and by mode", () => {
    const byName = resolveImport(fixture(), "consumer", {
      ...GATES,
      deny: { capabilities: ["update_quality_gate"] },
    });
    expect(byName?.capabilities.map((c) => c.name)).toEqual([
      "list_quality_gates",
    ]);
    const byMode = resolveImport(fixture(), "consumer", {
      ...GATES,
      deny: { modes: ["write"] },
    });
    expect(byMode?.capabilities.map((c) => c.name)).toEqual([
      "list_quality_gates",
    ]);
  });

  it("fails closed: an unknown entity is dropped and reported", () => {
    const slice = resolveImport(fixture(), "consumer", {
      ...GATES,
      entities: ["quality_gate", "no_such_entity"],
    });
    expect(slice?.entities).toEqual(["quality_gate"]);
    expect(slice?.dropped).toEqual(["entity 'no_such_entity'"]);
  });

  it("an import that grants nothing resolves to nothing, never to everything", () => {
    const products = fixture();
    expect(
      resolveImport(products, "consumer", { ...GATES, entities: ["nope"] }),
    ).toBeUndefined();
    expect(
      resolveImport(products, "consumer", { ...GATES, from: "nobody" }),
    ).toBeUndefined();
    expect(
      resolveImport(products, "consumer", { ...GATES, from: "consumer" }),
    ).toBeUndefined();
    expect(
      resolveImport(products, "consumer", {
        ...GATES,
        deny: { modes: ["read", "write"] },
      }),
    ).toBeUndefined();
  });

  it("brings no agent unless the import names it", () => {
    expect(resolveImport(fixture(), "consumer", GATES)?.agents).toEqual([]);
    const named = resolveImport(fixture(), "consumer", {
      ...GATES,
      agents: ["gate-analyst", "no-such-agent"],
    });
    expect(named?.agents).toEqual(["gate-analyst"]);
    expect(named?.dropped).toEqual(["agent 'no-such-agent'"]);
  });

  it("is one hop: what the owner imports does not come with it", () => {
    const products = fixture([GATES]);
    (products.owner as any).imports = [
      { from: "consumer", entities: ["test_case"], summary: "Cases." },
    ];
    expect(
      resolveImports(products, "consumer").flatMap((s) =>
        s.capabilities.map((c) => c.name),
      ),
    ).toEqual(["list_quality_gates", "update_quality_gate"]);
  });
});

describe("the words an import routes on", () => {
  it("are the owner's entity names and aliases, longest first", () => {
    expect(importedTerms(fixture([GATES]), "consumer")).toEqual({
      owner: ["quality gate", "gate"],
    });
  });

  it("never include a word the consumer's own vocabulary claims", () => {
    // `case` is an alias of the owner's quality gate and of the consumer's test case.
    expect(importedTerms(fixture([GATES]), "consumer").owner).not.toContain(
      "case",
    );
  });

  it("deny.terms stops a word routing and leaves its capabilities in the slice", () => {
    const products = fixture([
      {
        from: "owner",
        entities: ["build"],
        deny: { terms: ["launch"] },
        summary: "Builds.",
      },
    ]);
    expect(importedTerms(products, "consumer").owner).toEqual(["build"]);
    expect(
      importedSlice(products, "consumer", "owner")?.capabilities.map(
        (c) => c.name,
      ),
    ).toEqual(["list_builds"]);
  });
});

describe("a consumer request for an imported feature routes to the owner", () => {
  const products = fixture([GATES]);

  it("settles on the owner, for the consumer, with nothing to ask", () => {
    const got = ambiguousProducts(
      products,
      "show the quality gates in Consumer Product",
    );
    expect(got.products).toEqual([]);
    expect(got.settled).toBe("owner");
    expect(got.served_for).toBe("consumer");
  });

  it("without the import the same request is not the owner's alone", () => {
    const got = productAnchors(
      fixture(),
      "show the quality gates in Consumer Product",
    );
    expect(got.products).toEqual(["consumer", "owner"]);
  });

  it("leaves the consumer's own requests with the consumer", () => {
    expect(
      ambiguousProducts(products, "list the cases in Consumer Product").settled,
    ).toBe("consumer");
  });

  it("does not move a request for something the import does not name", () => {
    // `webhook` is the owner's, but the consumer does not import it.
    expect(
      productAnchors(products, "list the webhooks in Consumer Product")
        .products,
    ).toEqual(["consumer", "owner"]);
  });
});

describe("Test Management imports from tra, on the shipped indexes", () => {
  const products = shipped();

  it("the import resolves with nothing dropped", () => {
    const slices = resolveImports(products, "tm");
    expect(slices.map((s) => s.from)).toEqual(["tra"]);
    expect(slices[0].dropped).toEqual([]);
    expect(slices[0].entities).toContain("quality_gate");
  });

  it("names no tra agent: a Test Management request is done with the capabilities", () => {
    expect(resolveImports(products, "tm")[0].agents).toEqual([]);
  });

  it("the reported prompt settles on tra for tm instead of clashing", () => {
    const got = ambiguousProducts(products, QG_ON_TM);
    expect(got.products).toEqual([]);
    expect(got.settled).toBe("tra");
    expect(got.served_for).toBe("tm");
    expect(productAnchors(products, QG_ON_TM).products).toEqual(["tra"]);
  });

  it.each([
    "which test runs failed the quality gate in Test Management",
    "show the builds in my test management project",
    "show flaky tests in Test Management",
    "show testing trends in test management",
    "compare two builds in Test Management",
    "list my Test Management dashboards",
  ])("'%s' goes to tra without a question", (words) => {
    const got = ambiguousProducts(products, words);
    expect(got.products).toEqual([]);
    expect(got.settled).toBe("tra");
  });

  it.each([
    "list test cases in Test Management",
    "list test runs in test management",
    "show failed test runs in Test Management",
    "list projects in Test Management",
    "launch a test run in Test Management",
    "list automated test cases in Test Management",
    "show the test management project settings",
  ])("'%s' stays with tm", (words) => {
    expect(ambiguousProducts(products, words).settled).toBe("tm");
  });

  it("a two-part request moves only the search that asks for the imported part", () => {
    const request =
      "create a test case in Test Management and check the quality gate";
    // The half that creates a test case is not tra's. (It is not settled on tm either:
    // `case` is shared with another product, as it was before the import.)
    const create = ambiguousProducts(products, request, "create test case");
    expect(create.settled).toBeUndefined();
    expect(create.products).not.toContain("tra");
    expect(
      ambiguousProducts(products, request, "quality gate result").settled,
    ).toBe("tra");
  });
});

describe("the registry tools, with the import", () => {
  function tools(products = fixture([GATES]), agentsEnabled = false) {
    const handlers: Record<string, any> = {};
    const registry = new CapabilityRegistry({
      schema_version: 1,
      build_id: "t",
      products,
    } as never);
    addCapabilityRegistryTools(
      {
        tool: (...args: unknown[]) => {
          handlers[args[0] as string] = args.find(
            (a) => typeof a === "function",
          );
          return { name: args[0] };
        },
      } as never,
      {
        registry,
        baseUrlFor: async () => "https://p.example",
        credentialsFor: () => ({ username: "u", accessKey: "k" }) as never,
        transport: async () => ({ status: 200, body: {} }) as never,
        agentsEnabled: () => agentsEnabled,
      } as never,
    );
    const call = async (tool: string, input: Record<string, unknown>) =>
      JSON.parse((await handlers[tool](input, {} as never)).content[0].text);
    return { call, registry };
  }

  it("listProducts says whose request it is and that there is nothing to confirm", async () => {
    const out = await tools().call("listProducts", {
      query: "show the quality gates in Consumer Product",
    });
    expect(out.routing.verdict).toBe("no_clash");
    expect(out.routing.product).toBe("owner");
    expect(out.routing.served_for).toBe("consumer");
    expect(out.routing.note).toContain("SEARCH owner");
    expect(out.routing.note).toContain("do not ask them to choose a product");
  });

  it("listProducts lists the import under the consumer", async () => {
    const out = await tools().call("listProducts", {});
    const consumer = out.products.find((p: any) => p.name === "consumer");
    expect(consumer.imports).toEqual([
      expect.objectContaining({
        from: "owner",
        summary: GATES.summary,
        entities: ["quality_gate"],
      }),
    ]);
    expect(
      out.products.find((p: any) => p.name === "owner").imports,
    ).toBeUndefined();
  });

  it("a search of the consumer for an imported feature answers from the owner's slice", async () => {
    const out = await tools().call("searchCapability", {
      product: "consumer",
      query: "list quality gates",
    });
    expect(out.ok).not.toBe(false);
    expect(out.imported).toMatchObject({ from: "owner", into: "consumer" });
    expect(out.capabilities.map((c: any) => [c.name, c.product])).toEqual([
      ["list_quality_gates", "owner"],
      ["update_quality_gate", "owner"],
    ]);
  });

  it("without the import the same search is refused as the wrong product", async () => {
    const out = await tools(fixture()).call("searchCapability", {
      product: "consumer",
      query: "list quality gates",
    });
    expect(out.ok).toBe(false);
  });

  it("a search of the consumer for its own things is untouched", async () => {
    const out = await tools().call("searchCapability", {
      product: "consumer",
      query: "list cases in consumer product",
    });
    expect(out.imported).toBeUndefined();
    expect(out.capabilities.map((c: any) => c.name)).toEqual(["list_cases"]);
  });

  it("a slice handle resolves under the consumer; one outside the slice does not", () => {
    const { registry } = tools();
    expect(
      registry.byNameLookup("list_quality_gates", "consumer").product,
    ).toBe("owner");
    expect(() => registry.byNameLookup("list_builds", "consumer")).toThrow(
      /unknown_capability/,
    );
  });

  // The search judges the caller's rewrite, and a rewrite can lose the words that settled
  // the request. `case` is a word both fixture products claim.
  describe("a settled request, searched with words that clash", () => {
    const REQUEST = "show the quality gates in Consumer Product";

    it("listProducts tells the caller to send its token with the search", async () => {
      const out = await tools().call("listProducts", { query: REQUEST });
      expect(out.routing.routing_token).toBeTruthy();
      expect(out.routing.note).toContain(
        "sending this `routing_token` with every search",
      );
    });

    it("without the token it is refused, and the refusal names the way through", async () => {
      const out = await tools().call("searchCapability", {
        product: "owner",
        query: "list cases",
      });
      expect(out.ok).toBe(false);
      expect(out.error).toContain("No valid `routing_token` came with this");
      expect(out.error).toContain("there is nothing to ask the user");
    });

    it("with the token listProducts returned, it is answered", async () => {
      const { call } = tools();
      const listed = await call("listProducts", { query: REQUEST });
      const out = await call("searchCapability", {
        product: "owner",
        query: "list cases",
        routing_token: listed.routing.routing_token,
      });
      expect(out.ok).not.toBe(false);
      expect(out.capabilities.length).toBeGreaterThan(0);
    });

    it("the token also settles a search of the product the user named", async () => {
      const { call } = tools();
      const listed = await call("listProducts", { query: REQUEST });
      expect(listed.routing.served_for).toBe("consumer");
      const search = { product: "consumer", query: "list cases" };
      expect((await call("searchCapability", search)).ok).toBe(false);
      const out = await call("searchCapability", {
        ...search,
        routing_token: listed.routing.routing_token,
      });
      expect(out.ok).not.toBe(false);
      expect(out.capabilities.map((c: any) => c.name)).toEqual(["list_cases"]);
    });

    it("a token from a clash does not get through the same way", async () => {
      const { call } = tools();
      const listed = await call("listProducts", { query: "list cases" });
      expect(listed.routing.verdict).toBe("products_clash");
      const out = await call("searchCapability", {
        product: "owner",
        query: "list cases",
        routing_token: listed.routing.routing_token,
      });
      expect(out.ok).toBe(false);
      // It carried a token, so it is not told to go and fetch one.
      expect(out.error).not.toContain("No valid `routing_token`");
    });
  });

  // The owner has two agents that both match a quality-gate request.
  describe("the owner's agents, for a request served for the consumer", () => {
    const REQUEST = "show the quality gates in Consumer Product";
    const GRANT = { ...GATES, agents: ["gate-analyst"] };
    const names = (handoff: any) => handoff?.agents.map((a: any) => a.name);

    it("listProducts offers only the agent the import names", async () => {
      const out = await tools(fixture([GRANT]), true).call("listProducts", {
        query: REQUEST,
      });
      expect(out.agent_match.product).toBe("owner");
      expect(names(out.agent_match)).toEqual(["gate-analyst"]);
    });

    it("an import that names no agent offers none", async () => {
      const out = await tools(fixture([GATES]), true).call("listProducts", {
        query: REQUEST,
      });
      expect(out.routing.product).toBe("owner");
      expect(out.agent_match).toBeUndefined();
    });

    it("the owner's own request still reaches all of its agents", async () => {
      const out = await tools(fixture([GRANT]), true).call("listProducts", {
        query: "show the quality gates",
      });
      expect(out.routing.served_for).toBeUndefined();
      expect(names(out.agent_match)).toEqual(["gate-analyst", "gate-fixer"]);
    });

    it("a search of the owner with the request's token offers only the named agent", async () => {
      const { call } = tools(fixture([GRANT]), true);
      const listed = await call("listProducts", { query: REQUEST });
      const out = await call("searchCapability", {
        product: "owner",
        query: "show the quality gates",
        routing_token: listed.routing.routing_token,
      });
      expect(names(out.use_agent)).toEqual(["gate-analyst"]);
    });

    it("a search of the consumer answered from the slice offers the named agent, as the owner's", async () => {
      const out = await tools(fixture([GRANT]), true).call("searchCapability", {
        product: "consumer",
        query: "show the quality gates",
      });
      expect(out.imported.from).toBe("owner");
      expect(out.use_agent.product).toBe("owner");
      expect(names(out.use_agent)).toEqual(["gate-analyst"]);
    });

    it("lists the named agents with the import", async () => {
      const out = await tools(fixture([GRANT]), true).call("listProducts", {});
      const consumer = out.products.find((p: any) => p.name === "consumer");
      expect(consumer.imports[0].agents).toEqual(["gate-analyst"]);
    });
  });

  it("describeEntity describes an imported entity under the consumer", async () => {
    const out = await tools().call("describeEntity", {
      product: "consumer",
      entity: "quality_gate",
    });
    expect(out).toMatchObject({
      product: "owner",
      entity: "quality_gate",
      imported_into: "consumer",
    });
  });
});
