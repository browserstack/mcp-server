import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  CapabilityRegistry,
  IndexError,
  InvocationError,
  isDisabled,
} from "../../src/tools/capability-registry/index-loader.js";
import { searchCapabilities } from "../../src/tools/capability-registry/search.js";

/**
 * The invariant under test is NOT "search filters disabled capabilities". It is that a
 * disabled capability is absent from the loaded model, so every reader is filtered whether
 * or not it remembers to be. Each test below therefore goes through a different reader.
 */
function registryWith(products: Record<string, unknown>): CapabilityRegistry {
  return new CapabilityRegistry({
    schema_version: 1,
    build_id: "test",
    products,
  } as any);
}

const LIVE = {
  name: "list_attachments_v1",
  method: "GET",
  path: "/api/v1/projects/{project_id}/attachments",
  mode: "read",
  entity: "attachment",
  intent: "List the attachments on a project.",
};
const OFF = {
  name: "upload_generic_attachments",
  method: "POST",
  path: "/api/v1/projects/{project_id}/generic/attachments",
  mode: "write",
  entity: "attachment",
  intent: "Upload attachments to a project.",
  disabled: true,
};

function product(extra: Record<string, unknown> = {}) {
  return {
    tm: {
      summary: "test management",
      capabilities: [LIVE, OFF],
      entities: {
        attachment: {
          aliases: ["file", "upload"],
          capabilities: ["list_attachments_v1", "upload_generic_attachments"],
        },
      },
      ...extra,
    },
  };
}

describe("the disabled flag", () => {
  it("reads any truthy value as disabled, and fails closed on an unexpected shape", () => {
    expect(isDisabled({ ...LIVE } as any)).toBe(false);
    expect(isDisabled({ ...LIVE, disabled: true } as any)).toBe(true);
    // Not a boolean — still hidden. A suppression flag that arrives in a shape we did
    // not expect must not quietly re-enable the capability.
    expect(isDisabled({ ...LIVE, disabled: "yes" } as any)).toBe(true);
    expect(isDisabled({ ...LIVE, disabled: 1 } as any)).toBe(true);
    expect(isDisabled({ ...LIVE, disabled: false } as any)).toBe(false);
  });
});

describe("a disabled capability is absent from the loaded model", () => {
  it("is gone from the capabilities array every reader iterates", () => {
    const registry = registryWith(product());
    const names = registry.index.products.tm.capabilities.map((c) => c.name);
    expect(names).toEqual(["list_attachments_v1"]);
  });

  it("is gone from the entity's capability list, which describeEntity returns wholesale", () => {
    const registry = registryWith(product());
    expect(registry.index.products.tm.entities.attachment.capabilities).toEqual(
      ["list_attachments_v1"],
    );
  });

  it("leaves the original bundle untouched rather than mutating the caller's object", () => {
    const products = product();
    registryWith(products);
    expect((products.tm.capabilities as unknown[]).length).toBe(2);
    expect(products.tm.entities.attachment.capabilities).toHaveLength(2);
  });

  it("reports how many each product withholds", () => {
    expect(registryWith(product()).disabledCounts()).toEqual({ tm: 1 });
  });

  it("reports nothing, and keeps every capability, when none is disabled", () => {
    const products = {
      tm: { summary: "s", capabilities: [LIVE], entities: {} },
    };
    const registry = registryWith(products);
    expect(registry.disabledCounts()).toEqual({});
    // The product is always the processed one now — the raw bundle used to be shared
    // when nothing was disabled, which dropped the per-surface guidance for exactly those
    // products — so equality is by content, not identity.
    expect(registry.index.products.tm).toEqual(products.tm);
    expect(registry.index.products.tm.capabilities.map((c) => c.name)).toEqual([
      LIVE.name,
    ]);
  });
});

describe("searchCapability cannot surface one", () => {
  it("does not return it for a query whose words it matches best", () => {
    const registry = registryWith(product());
    const hit = searchCapabilities(
      registry.index.products,
      "upload attachments",
      {
        product: "tm",
      },
    );
    expect(hit.hits.map((h) => h.capability.name)).not.toContain(
      "upload_generic_attachments",
    );
  });

  it("does not return it in browse mode, which skips scoring entirely", () => {
    const registry = registryWith(product());
    const all = searchCapabilities(registry.index.products, "*", {
      product: "tm",
      limit: 50,
    });
    expect(all.total_matched).toBe(1);
    expect(all.hits.map((h) => h.capability.name)).toEqual([
      "list_attachments_v1",
    ]);
  });

  it("does not return it under a mode filter that matches it", () => {
    const registry = registryWith(product());
    const writes = searchCapabilities(registry.index.products, "*", {
      product: "tm",
      mode: "write",
      limit: 50,
    });
    expect(writes.hits).toHaveLength(0);
  });
});

describe("a withheld handle answers the same way as an absent one", () => {
  // Search, describe and every listing already behave as though it does not exist.
  // Invocation says the same, because "withheld" is a fact about the artifact rather than
  // this surface, and it invites a retry or a request to enable something that cannot be
  // enabled here. The distinction survives on the error, for telemetry only.
  it("tells a caller holding the name that it does not exist", () => {
    const registry = registryWith(product());
    expect(() => registry.byNameLookup("upload_generic_attachments")).toThrow(
      InvocationError,
    );
    try {
      registry.byNameLookup("upload_generic_attachments");
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("unknown_capability");
      expect(message).not.toContain("disabled");
      expect(message).not.toContain("withheld");
      // Countable without being disclosed.
      expect((error as InvocationError).withheld).toBe(true);
    }
  });

  it("does the same for a caller holding the endpoint instead of the name", () => {
    const registry = registryWith(product());
    try {
      registry.byEndpointLookup(
        "POST",
        "/api/v1/projects/{project_id}/generic/attachments",
      );
      throw new Error("expected a refusal");
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("unknown_endpoint");
      expect(message).not.toContain("disabled");
      expect((error as InvocationError).withheld).toBe(true);
    }
  });

  it("leaves a genuinely absent name unmarked, so the two are told apart in telemetry", () => {
    const registry = registryWith(product());
    try {
      registry.byNameLookup("no_such_capability");
      throw new Error("expected a refusal");
    } catch (error) {
      expect((error as InvocationError).withheld).toBeUndefined();
    }
  });

  it("still says unknown for a name that is genuinely absent", () => {
    const registry = registryWith(product());
    expect(() => registry.byNameLookup("no_such_capability")).toThrow(
      /unknown_capability/,
    );
  });
});

describe("the load-time checks still see disabled capabilities", () => {
  it("rejects a name clash even when one side is disabled", () => {
    // Otherwise re-enabling the flag would fail the load later, somewhere with far less
    // context than the loader has.
    expect(() =>
      registryWith({
        tm: {
          summary: "s",
          capabilities: [LIVE, { ...OFF, name: "list_attachments_v1" }],
          entities: {},
        },
      }),
    ).toThrow(IndexError);
  });
});

describe("the shipped tm index", () => {
  const FILE = "capability/tm.capability-index.json";
  /**
   * The published surface is the capabilities that PASSED live probing. Everything that did
   * not — blocked, drifted, unverified, and the destructive tier — is withheld while the
   * product team works through it, and every bulk operation is withheld as well (see the
   * suite below), so 63 of 245 are off and 182 remain. download_report is withheld too: it
   * answers with a job channel the API cannot resolve, so it can never deliver the file it
   * is named for.
   *
   * A few are spot-checked by name rather than pinning the whole list: the point of this
   * test is that the flag in the shipped artifact is spelled correctly and actually takes
   * effect, not to restate the roster, which is expected to shrink as defects are fixed.
   */
  const WITHHELD_COUNT = 63;
  const PUBLISHED_COUNT = 182;
  const FILE_BEARING = [
    "import_dataset_csv",
    "upload_ai_attachments",
    "link_attachments_to_test_case",
  ];

  it("withholds the non-passing capabilities, including the file-bearing ones", async () => {
    const { readFileSync } = await import("node:fs");
    const raw = JSON.parse(readFileSync(FILE, "utf8"));
    const off = new Set(
      raw.tm.capabilities
        .filter((c: any) => c.disabled)
        .map((c: any) => c.name),
    );
    expect(off.size).toBe(WITHHELD_COUNT);
    for (const name of FILE_BEARING) expect(off.has(name)).toBe(true);
    // Every destructive capability is withheld, so the tier is now invisible as well as
    // refused. Nothing that passed is caught up in it.
    const destructive = raw.tm.capabilities.filter(
      (c: any) => c.mode === "destructive",
    );
    expect(destructive.every((c: any) => c.disabled)).toBe(true);
  });

  /**
   * The fixture tests above prove the mechanism. This one proves it against the artifact
   * that actually ships, because the two can disagree: a flag spelled wrongly in the index
   * costs nothing at load and silently publishes the capability.
   */
  it("loads with those three absent from every surface", () => {
    const registry = CapabilityRegistry.fromFile(FILE);
    const tm = registry.index.products.tm;

    expect(tm.capabilities).toHaveLength(PUBLISHED_COUNT);
    expect(registry.disabledCounts()).toEqual({ tm: WITHHELD_COUNT });

    const live = new Set(tm.capabilities.map((c) => c.name));
    for (const name of FILE_BEARING) expect(live.has(name)).toBe(false);

    // Not in any entity's capability list either.
    const listed = new Set(
      Object.values(tm.entities).flatMap((doc: any) =>
        Array.isArray(doc?.capabilities) ? doc.capabilities : [],
      ),
    );
    for (const name of FILE_BEARING) expect(listed.has(name)).toBe(false);

    // Not reachable by browsing the whole product.
    const all = searchCapabilities(registry.index.products, "*", {
      product: "tm",
      limit: 1000,
    });
    expect(all.total_matched).toBe(PUBLISHED_COUNT);
    // The destructive tier cannot be browsed into either, which it could before.
    const destructive = searchCapabilities(registry.index.products, "*", {
      product: "tm",
      mode: "destructive",
      limit: 1000,
    });
    expect(destructive.total_matched).toBe(0);

    // And the queries that would have found them return the live neighbours instead.
    const hits = searchCapabilities(registry.index.products, "upload a file", {
      product: "tm",
      limit: 20,
    });
    for (const name of FILE_BEARING) {
      expect(hits.hits.map((h) => h.capability.name)).not.toContain(name);
    }

    // Still refused by name — as not found, the same answer every other surface gives.
    for (const name of FILE_BEARING) {
      expect(() => registry.byNameLookup(name, "tm")).toThrow(
        /unknown_capability/,
      );
    }
  });
});

describe("bulk operations in every shipped index", () => {
  /**
   * BULK OPERATIONS ARE WITHHELD IN EVERY PRODUCT. One flat call with an empty selector
   * moved a whole project's test cases: a single bulk call can touch every row in scope,
   * and this surface has no preview or confirmation step. Until it does, nothing that
   * writes to a selection of existing records is published. That means two things:
   *
   * - every capability whose name, route or intent says "bulk" is disabled, and
   * - no published write takes a selector — `select_all`, `shared_selection`, or a
   *   `/selection/...` field — so the same blast radius cannot come in under another name.
   * - no published write that changes an EXISTING record takes a case-set selector
   *   (`include_all`, `folder_ids`, `include_sub_folders`, `filter_test_cases`). On a run
   *   update these replace the whole case list, dropping results and assignees with a 200.
   *   A `create_*` capability may keep them: it only fills a record that did not exist.
   *
   * A new bulk capability or selector param added to any index fails here until it is
   * flagged or removed, so the rule cannot erode one onboarding at a time.
   */
  const SELECTOR =
    /^(select_all|test_case_select_all|shared_selection|selection)$/;
  const CASE_SET =
    /^(include_all|folder_ids|include_sub_folders|filter_test_cases)$/;

  function shipped() {
    const files = readdirSync("capability").filter((f) =>
      f.endsWith(".capability-index.json"),
    );
    const out: Array<{ product: string; c: any }> = [];
    for (const file of files) {
      const raw = JSON.parse(readFileSync(`capability/${file}`, "utf8"));
      for (const [product, bundle] of Object.entries<any>(raw)) {
        for (const c of bundle?.capabilities ?? []) out.push({ product, c });
      }
    }
    return out;
  }

  /**
   * Bulk writes kept on a short leash: each item is named by an explicit id, a call carries at
   * most 50 of them, and nothing is deleted. A move goes back with another move; a copy sits
   * beside its original. Requestly serves both under `/bulk/`.
   */
  const EXPLICIT_ID_BULK = new Set([
    "requestly.move_items",
    "requestly.duplicate_items",
  ]);

  it("flags every capability whose name, route or intent says bulk as disabled", () => {
    const all = shipped();
    expect(all.length).toBeGreaterThan(0);
    const live = all
      .filter(({ c }) =>
        /bulk/i.test(`${c.name} ${c.path ?? ""} ${c.intent ?? ""}`),
      )
      .filter(({ c }) => !c.disabled)
      .map(({ product, c }) => `${product}.${c.name}`)
      .filter((name) => !EXPLICIT_ID_BULK.has(name));
    expect(live).toEqual([]);
  });

  it("lets a bulk route through only when every item is an explicit id", () => {
    const byName = new Map(
      shipped().map(({ product, c }) => [`${product}.${c.name}`, c]),
    );
    for (const name of EXPLICIT_ID_BULK) {
      const c = byName.get(name);
      expect(c, name).toBeDefined();
      expect(c.mode, name).toBe("write");
      const body = (c.body ?? []) as any[];
      const items = body.find((p) => p.name === "items");
      expect(items?.type, name).toBe("array");
      // Explicit ids still add up to a bulk write: the exception holds only with a cap.
      expect(items.maxItems, name).toBeGreaterThan(0);
      expect(items.maxItems, name).toBeLessThanOrEqual(50);
      expect(
        items.fields.find((f: any) => f.name === "id")?.required,
        name,
      ).toBe(true);
      // Each item names one record; no item field can select more.
      expect(items.fields.map((f: any) => f.name).sort(), name).toEqual(
        name.endsWith("move_items")
          ? ["expectedVersion", "id", "rank", "type"]
          : ["id", "type"],
      );
      // Nothing beside the list can widen it: only the target and the retry key.
      expect(
        body
          .map((p) => p.name)
          .filter((n) => n !== "items")
          .sort(),
        name,
      ).toEqual(
        name.endsWith("move_items")
          ? ["idempotency_key", "targetCollectionId"]
          : ["idempotency_key"],
      );
    }
  });

  it("publishes no write that takes a bulk selector", () => {
    const live: string[] = [];
    for (const { product, c } of shipped()) {
      if (c.disabled || c.mode === "read") continue;
      for (const group of ["path_params", "query", "body"]) {
        for (const p of Array.isArray(c[group]) ? c[group] : []) {
          const path = String(p?.json_path ?? "");
          // A report's case selection only scopes what the report reads; it changes no
          // records, so it is not a bulk write.
          if (path.startsWith("/report_filters/")) continue;
          const name = String(p?.name);
          const creates = String(c.name).startsWith("create_");
          if (
            SELECTOR.test(name) ||
            path.startsWith("/selection/") ||
            (CASE_SET.test(name) && !creates)
          ) {
            live.push(`${product}.${c.name}: ${group}.${p.name}`);
          }
        }
      }
    }
    expect(live).toEqual([]);
  });
});
