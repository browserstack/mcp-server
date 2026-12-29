import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { searchCapabilities } from "../../src/tools/capability-registry/search.js";

// The shipped Requestly index (not a fixture). Guards the authoring rules its writes depend
// on: a version on every update, a fresh idempotency_key on every create, no deletes, and
// guidance that says an update cannot be undone. The api-server replays a copy of these
// inputs and outputs in its own CI, so a change here is copied there too.
const INDEX = fileURLToPath(
  new URL("../../capability/requestly.capability-index.json", import.meta.url),
);
const raw = JSON.parse(readFileSync(INDEX, "utf8"));
const rq = raw.requestly;
const caps: any[] = rq.capabilities;
const body = (c: any, n: string) =>
  (c.body || []).find((p: any) => p.name === n);
const guidance = (c: any) => (c.guidance || []).join(" ");

describe("requestly capability index", () => {
  it("loads as one product with basic auth on one https host", () => {
    expect(raw.schema_version).toBe(1);
    expect(
      Object.keys(raw).filter(
        (k) => !["schema_version", "version", "build_id"].includes(k),
      ),
    ).toEqual(["requestly"]);
    expect(rq.auth).toEqual({ type: "http", scheme: "basic" });
    expect(rq.base_url).toMatch(/^https:\/\//);
  });

  it("keeps the summary short and names what is not here", () => {
    expect(rq.summary.length).toBeLessThanOrEqual(900);
    for (const word of [
      "deleting",
      "on demand",
      "local projects",
      "specifications",
      "mock servers",
      "docs",
    ])
      expect(rq.summary).toContain(word);
  });

  it("publishes unique names, every one an entity lists", () => {
    const names = caps.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    const listed = Object.values<any>(rq.entities).flatMap(
      (e) => e.capabilities,
    );
    expect([...listed].sort()).toEqual([...names].sort());
  });

  it("deletes nothing: every capability reads or writes", () => {
    for (const c of caps) expect(["read", "write"], c.name).toContain(c.mode);
    expect(caps.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("pages every list at 100 per page", () => {
    for (const c of caps.filter((c) =>
      (c.query || []).some((q: any) => q.name === "cursor"),
    )) {
      expect(c.paginated, c.name).toBe(true);
      expect(c.max_page_size, c.name).toBe(100);
    }
  });

  it("gives every id a UUID example", () => {
    for (const c of caps)
      for (const p of c.path_params || []) {
        expect(p.format, `${c.name}.${p.name}`).toBe("uuid");
        expect(p.example, `${c.name}.${p.name}`).toMatch(/^[0-9a-f-]{36}$/);
      }
  });

  // `variables` is keyed by variable name: declared fields would be required at its top level.
  const unfielded = new Set(["pinnedEnvironmentIds", "variables"]);
  it("declares fields on every object and array parameter but a name-keyed map", () => {
    for (const c of caps)
      for (const p of c.body || []) {
        if (p.type !== "object" && p.type !== "array") continue;
        if (unfielded.has(p.name))
          expect(p.fields, `${c.name}.${p.name}`).toBeUndefined();
        else expect(p.fields?.length, `${c.name}.${p.name}`).toBeGreaterThan(0);
      }
  });

  // The API checks each variable as {id, syncValue, type}; only a new environment may leave id out.
  it("tells a caller every variable needs an id but on a new environment", () => {
    for (const c of caps)
      for (const p of [
        ...(c.body || []),
        ...(c.body || []).flatMap((b) => b.fields || []),
      ]) {
        if (p.name !== "variables") continue;
        if (c.name === "create_environment")
          expect(p.description, c.name).toContain("id is optional");
        else expect(p.description, c.name).toContain("{id, syncValue, type}");
      }
  });

  it("asks every update for its version and says it cannot be undone", () => {
    const updates = caps.filter((c) => c.method === "PATCH");
    expect(updates.length).toBeGreaterThan(0);
    for (const c of updates) {
      expect(body(c, "version")?.required, c.name).toBe(true);
      expect(guidance(c), c.name).toContain("cannot be undone");
      expect(guidance(c), c.name).toContain("MASKED_VALUE_IN_TEXT");
    }
  });

  it("asks every create for an idempotency_key of 8 to 64 characters", () => {
    for (const c of caps.filter((c) => c.method === "POST")) {
      const key = body(c, "idempotency_key");
      expect(key?.required, c.name).toBe(true);
      expect([key.minLength, key.maxLength], c.name).toEqual([8, 64]);
    }
  });

  it("keeps user-typed values out of change_summary on every write", () => {
    for (const c of caps.filter((c) => c.mode === "write"))
      expect(guidance(c), c.name).toContain(
        "never copy a value the user typed",
      );
  });

  it("gives the cloud notice before a run-now", () => {
    const run = caps.find((c) => c.name === "run_scheduled_run_now");
    expect(guidance(run)).toContain("not on their machine");
  });

  it("never turns a one-off run into a schedule the user did not ask for", () => {
    const create = caps.find((c) => c.name === "create_scheduled_run");
    const run = caps.find((c) => c.name === "run_scheduled_run_now");
    expect(guidance(create)).toContain(
      "Never create one to run a collection once",
    );
    expect(guidance(run)).toContain(
      "Never create a schedule just to run a collection once",
    );
    expect(run.intent).toContain("Run an existing scheduled run once");
    expect(create.intent).toContain("starts paused");
  });

  it("resumes a schedule only when the user asks", () => {
    const update = caps.find((c) => c.name === "update_scheduled_run");
    expect(guidance(update)).toContain(
      "Set state active only when the user asks to resume it",
    );
  });

  it("keeps auth and secrets on hosts the user named", () => {
    for (const name of ["create_request", "update_request"])
      expect(guidance(caps.find((c) => c.name === name)), name).toContain(
        "Send auth or secret variables only to hosts the user named",
      );
  });

  it("changes scripts and packages only when asked, showing the code first", () => {
    for (const name of [
      "create_request",
      "update_request",
      "create_collection",
      "update_collection",
      "create_example",
      "update_example",
    ])
      expect(guidance(caps.find((c) => c.name === name)), name).toContain(
        "Add or change a script only when the user asked",
      );
    for (const name of ["create_custom_package", "update_custom_package"])
      expect(guidance(caps.find((c) => c.name === name)), name).toMatch(
        /only when the user asked for (it|that change), and show the user the full/,
      );
  });

  it("lets a write clear auth with null, as the API takes it", () => {
    for (const name of [
      "create_request",
      "update_request",
      "create_collection",
      "update_collection",
      "create_example",
      "update_example",
    ]) {
      const auth = body(
        caps.find((c) => c.name === name),
        "data",
      ).fields.find((f: any) => f.name === "auth");
      expect(auth.accepts_null, name).toBe(true);
      expect(auth.description, name).toContain("null means no auth");
    }
  });

  it("finds list_projects for 'list projects', though every path names projects", () => {
    const { hits } = searchCapabilities({ requestly: rq }, "list projects", {
      product: "requestly",
      entity: "project",
    });
    // Second today: search's isCollection counts /projects/{projectId} as a listing too.
    expect(hits.slice(0, 2).map((h) => h.capability.name)).toContain(
      "list_projects",
    );
  });

  it("asks for new ids on a 409 only where the caller makes them", () => {
    const withLine = caps
      .filter((c) => guidance(c).includes("409 CONFLICT here"))
      .map((c) => c.name)
      .sort();
    expect(withLine).toEqual(["create_collection", "create_environment"]);
  });

  it("names no project type the API does not serve", () => {
    for (const c of caps) {
      expect(c.intent, c.name).not.toContain("personal");
      expect(guidance(c), c.name).not.toContain("personal");
    }
  });

  it("carries the Postman words a user brings", () => {
    const aliases = Object.values<any>(rq.entities).flatMap((e) => e.aliases);
    for (const word of ["workspace", "folder", "api", "endpoint", "monitor"])
      expect(aliases).toContain(word);
  });
});
