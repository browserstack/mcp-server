import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import {
  ambiguousProducts,
  productAnchors,
} from "../../src/tools/capability-registry/search.js";
import type { ProductIndex } from "../../src/tools/capability-registry/types.js";

const products: Record<string, ProductIndex> = {};
for (const file of readdirSync("capability"))
  if (file.endsWith(".capability-index.json")) {
    const name = file.replace(".capability-index.json", "");
    products[name] = JSON.parse(readFileSync(`capability/${file}`, "utf8"))[
      name
    ] as ProductIndex;
  }

describe("Test Management dashboards route to tra", () => {
  it.each([
    "create a dashboard in Test Management",
    "create a TM dashboard for my project",
    "create a test management dashboard",
    "build a release readiness dashboard for my TM project",
    "I'm building a Test Management dashboard for my release",
    "set up a Test Management dashboard",
    "I need a Test Management dashboard showing pass rate per release",
    "creating a TM dashboard",
  ])("'%s' anchors tra alone", (words) => {
    expect(productAnchors(products, words).products).toEqual(["tra"]);
  });

  it("the product name quoted alone hands off when the query asks for a dashboard", () => {
    expect(
      productAnchors(products, "Test Management", "create dashboard view")
        .products,
    ).toEqual(["tra"]);
    expect(
      ambiguousProducts(products, "Test Management", "create dashboard view")
        .settled,
    ).toBe("tra");
  });

  it("leaves other Test Management requests with tm", () => {
    expect(
      productAnchors(products, "show my test management test runs").products,
    ).toEqual(["tm"]);
    expect(
      ambiguousProducts(products, "Test Management", "list test runs").settled,
    ).toBe("tm");
  });

  it.each([
    "show automation stats on my Test Management project dashboard",
    "download the test management dashboard",
    "test case count trend from the Test Management dashboard",
  ])("reading tm's project dashboard stays tm: '%s'", (words) => {
    expect(productAnchors(products, words).products).toContain("tm");
    expect(ambiguousProducts(products, words).settled).toBe("tm");
  });

  it.each([
    "add test results to the run, then show the Test Management dashboard",
    "show the Test Management dashboard",
  ])(
    "a verb aimed at something else leaves tm's dashboard with tm: '%s'",
    (words) => {
      expect(ambiguousProducts(products, words).settled).toBe("tm");
    },
  );

  it("the agent's query reads tm's dashboard: the user's 'Test Management' stays tm", () => {
    expect(
      ambiguousProducts(
        products,
        "Test Management",
        "update test run status and show dashboard",
      ).settled,
    ).toBe("tm");
  });

  it("a two-part request moves only the search whose query asks for the dashboard", () => {
    const request =
      "create a test run in test management and a dashboard for it";
    expect(
      ambiguousProducts(products, request, "create test run").settled,
    ).toBe("tm");
    expect(
      ambiguousProducts(products, request, "create dashboard view").settled,
    ).toBe("tra");
    expect(
      productAnchors(products, request, "create test run").products,
    ).toContain("tm");
  });

  it("without the search's own query, a two-part request is judged whole (known limit)", () => {
    expect(
      ambiguousProducts(
        products,
        "create a test run in test management and a dashboard for it",
      ).settled,
    ).toBe("tra");
  });

  it.each([
    "list dashboards in test management",
    "show my test management dashboards",
  ])("asking for many dashboards goes to tra: '%s'", (words) => {
    expect(ambiguousProducts(products, words).settled).toBe("tra");
  });

  it("the user's 'Test Management' with a dashboard read in the query stays tm", () => {
    const query = "export project dashboard automation stats";
    expect(productAnchors(products, "Test Management", query).products).toEqual(
      ["tm"],
    );
    expect(ambiguousProducts(products, "Test Management", query).settled).toBe(
      "tm",
    );
  });

  it("keeps tm's own dashboard analytics with tm", () => {
    expect(
      ambiguousProducts(
        products,
        "export the test management project dashboard analytics",
      ).settled,
    ).toBe("tm");
  });
});

describe("dashboard views name the project by numeric id", () => {
  const views = (products.tra.capabilities ?? []).filter((capability) =>
    capability.path.startsWith("/api/v1/dashboards/views"),
  );

  it("covers the dashboard view capabilities", () => {
    expect(views.length).toBeGreaterThan(0);
  });

  it.each(views.map((capability) => [capability.name, capability]))(
    "%s takes a required project_id and source, nothing else",
    (_name, capability) => {
      const query =
        (capability as { query?: { name: string; required?: boolean }[] })
          .query ?? [];
      const names = query.map((param) => param.name);
      expect(names).toContain("source");
      expect(query.find((param) => param.name === "project_id")?.required).toBe(
        true,
      );
      for (const dropped of [
        "project_name",
        "project_identifier",
        "isThProject",
      ])
        expect(names).not.toContain(dropped);
    },
  );
});
