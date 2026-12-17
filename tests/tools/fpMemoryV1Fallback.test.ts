import { beforeEach, describe, expect, it, vi } from "vitest";

// The second false-positive memory is released per account. An account without it keeps the first
// one: reports are filtered with its entries, and it can still save, read and revoke them. What has
// to hold: v1 is used only on v2's "not enabled" answer, never to get around another refusal; an
// account with v2 never calls v1; nothing reaches the user's Atlas memory on a v1 account; and an
// account with neither is told so without an error in its reports.

vi.unmock("../../src/tools/accessiblity-utils/fp-memory.js");

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const atlas = vi.hoisted(() => ({
  listLearnings: vi.fn(),
  createLearning: vi.fn(),
  updateLearning: vi.fn(),
  deleteLearning: vi.fn(),
  placeLearning: vi.fn(),
  reviseLearnings: vi.fn(),
  readTeamLearnings: vi.fn(),
}));
vi.mock("../../src/lib/apiClient.js", () => ({ apiClient: api }));
vi.mock("../../src/tools/accessiblity-utils/fp-atlas.js", async (orig) => ({
  ...(await orig<object>()),
  ...atlas,
}));
vi.mock("../../src/logger.js", () => ({
  default: { error: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

import { FP_LOCAL_HANDLERS } from "../../src/tools/accessiblity-utils/fp-memory-actions.js";
import {
  applyMemory,
  memoryForReport,
} from "../../src/tools/accessiblity-utils/fp-memory.js";
import { FP_V1_FILING_GUIDE } from "../../src/tools/accessiblity-utils/fp-memory-v1.js";

const AUTH = { username: "u", password: "k" };
const SITE = "www.shop.example";
const PAGE = `https://${SITE}/de`;
const reply = (status: number, data: unknown) => ({
  status,
  data,
  ok: status >= 200 && status < 300,
});
const OFF = () =>
  reply(403, {
    success: false,
    data: null,
    error: ["False-positive memory is not enabled for this account."],
  });
const ENTRY = {
  id: "fp_old",
  site: SITE,
  global: false,
  verdict: "false_positive",
  scope: "component_family",
  rootCause: "the role is set inside the shadow root",
  pattern: { predicate: "every acme- header button" },
  userStatement: "works with VoiceOver",
};
const V1_MEMORY = (
  entries: object[] = [ENTRY],
  nextCursor: string | null = null,
) =>
  reply(200, {
    success: true,
    data: {
      nextCursor,
      rules: [
        {
          ruleCode: "role-required",
          docsUrl: "https://docs.example/role-required",
          entryCount: entries.length,
          entries,
        },
      ],
    },
  });

/** The accessibility API with v2 off; v1 answers as given. */
function v2Off(v1: (url: string) => unknown) {
  const route = ({ url }: { url: string }) =>
    Promise.resolve(url.includes("/fp-memory/v2/") ? OFF() : v1(url));
  api.get.mockImplementation(route);
  api.post.mockImplementation(route);
}
const urls = (mock: typeof api.get) =>
  mock.mock.calls.map(([request]) => request.url as string);
const v1Calls = () =>
  [...urls(api.get), ...urls(api.post)].filter((u) => u.includes("/v1/"));
const atlasWrites = () =>
  [
    atlas.createLearning,
    atlas.updateLearning,
    atlas.deleteLearning,
    atlas.placeLearning,
    atlas.reviseLearnings,
  ].flatMap((m) => m.mock.calls);

const BODY = {
  ruleCode: "role-required",
  pageUrl: PAGE,
  component: "acme-header",
  htmlSnippet: "<acme-header-button>",
  verdict: "false_positive",
  scope: "component_family",
  source: "user_confirmed",
  userStatement: "These work with VoiceOver",
  learning: {
    title: "role-required · acme header",
    text: "acme- header buttons: the role is set in the shadow root. Not FP: div.to_sign_in",
  },
};
const submit = (extra: object = {}) =>
  FP_LOCAL_HANDLERS.submit_false_positive_feedback(
    { body: { ...BODY, ...extra } },
    AUTH,
  );
const created = () =>
  reply(201, { success: true, data: { id: "fp_new", warnings: [] } });

beforeEach(() => {
  vi.resetAllMocks();
  atlas.listLearnings.mockResolvedValue([]);
});

describe("a report on an account without v2", () => {
  const issue = { issue_type: "role-required", HTML_snippet: "<acme-x>" };

  it("marks the issues v1 entries may cover, on their site only, and says how to remove them", async () => {
    v2Off(() => V1_MEMORY());
    const memory = await memoryForReport(AUTH, ["role-required"], [SITE]);
    const view = applyMemory(memory, [
      { ...issue, affected_page: PAGE },
      { ...issue, affected_page: "https://other.example/" },
    ]);

    expect(v1Calls()[0]).toContain(`site=${SITE}`);
    expect(view.marked).toBe(1);
    expect(view.records[0].saved_fp_entries).toEqual(["fp_old"]);
    expect(view.records[1].saved_fp_entries).toBeUndefined();
    expect(view.lead[0]).toContain("saved_fp_entries");
    expect(view.notes.join("\n")).toContain("every acme- header button");
    expect(view.notes).toContain(FP_V1_FILING_GUIDE);
  });

  it("lists later pages' marked issues with their cursor", async () => {
    v2Off(() => V1_MEMORY());
    const memory = await memoryForReport(AUTH, ["role-required"], [SITE]);
    const view = applyMemory(memory, [], undefined, [
      { cursor: 50, records: [{ ...issue, affected_page: PAGE }] },
    ]);
    expect(view.laterMarked).toBe(1);
    expect(view.later[0]).toContain('"page_cursor":50');
  });

  it("reads every site's entries when the report has several", async () => {
    v2Off(() => V1_MEMORY());
    await memoryForReport(AUTH, ["role-required"], [SITE, "b.example"]);
    expect(v1Calls()[0]).not.toContain("site=");
  });

  it("is unchanged, and offers no saving, when the account has neither version", async () => {
    v2Off(OFF);
    const memory = await memoryForReport(AUTH, ["role-required"], [SITE]);
    expect(memory).toBeUndefined();
    expect(applyMemory(memory, [issue]).notes).toEqual([]);
  });

  it("is answered without memory when v1 fails or does not answer", async () => {
    v2Off(() => reply(500, { success: false }));
    expect(await memoryForReport(AUTH, ["r"], [SITE])).toBeUndefined();
    v2Off(() => Promise.reject(new Error("timeout")));
    expect(await memoryForReport(AUTH, ["r"], [SITE])).toBeUndefined();
  });
});

describe("saving on an account without v2", () => {
  it("saves a v1 entry from the learning, and writes nothing to Atlas", async () => {
    v2Off(created);
    const result = await submit({ learningNotes: "User: the role is there." });

    expect(result.http_response.status).toBe(201);
    const request = api.post.mock.calls
      .map(([r]) => r)
      .find((r) => r.url.endsWith("/api/fp-memory/v1/feedback"));
    const predicate =
      "acme- header buttons: the role is set in the shadow root.";
    expect(request.body).toMatchObject({
      ruleCode: "role-required",
      pageUrl: PAGE,
      verdict: "false_positive",
      scope: "component_family",
      rootCause: predicate,
      pattern: { predicate },
      counterExamples: ["div.to_sign_in"],
      userStatement: "These work with VoiceOver",
      global: false,
    });
    expect(request.body).not.toHaveProperty("source");
    // Notes are for the user's own memory; teammates may see a v1 entry.
    expect(JSON.stringify(request.body)).not.toContain("the role is there");
    expect(atlasWrites()).toEqual([]);
  });

  it("keeps 'all my sites', and sends no counter example for 'Not FP: none'", async () => {
    v2Off(created);
    await submit({
      siteScope: "all_my_sites",
      learning: {
        title: "t",
        text: "acme- header buttons: role in the shadow root. Not FP: none",
      },
    });
    const { body } = api.post.mock.calls.at(-1)![0];
    expect(body.global).toBe(true);
    expect(body).not.toHaveProperty("counterExamples");
  });

  it("says which listed sites were not saved", async () => {
    v2Off(created);
    const result = await submit({
      siteScope: "listed_sites",
      sites: ["pay.shop.example"],
    });
    expect((result.http_response.body as any).data.warnings[0]).toContain(
      "pay.shop.example",
    );
  });

  it("refuses what v1 cannot hold, without calling it", async () => {
    v2Off(created);
    for (const extra of [
      { verdict: "confirmed_real", learning: undefined },
      { source: "agent_only" },
      { learning: { title: "t", text: "too short. Not FP: none" } },
    ]) {
      const result = await submit(extra);
      expect(result.http_response.status).toBe(422);
    }
    expect(v1Calls()).toEqual([]);
  });

  it("passes v1's duplicate through", async () => {
    v2Off(() => reply(409, { success: false, data: { existingId: "fp_old" } }));
    const result = await submit();
    expect(result.http_response).toMatchObject({
      status: 409,
      body: { data: { existingId: "fp_old" } },
    });
  });

  it("says it is unavailable, and not to retry, when the account has neither version", async () => {
    v2Off(OFF);
    const result = await submit();
    expect(result.http_response.status).toBe(403);
    expect(JSON.stringify(result.http_response.body)).toContain("do not retry");
    expect(atlasWrites()).toEqual([]);
  });
});

describe("reading and revoking on an account without v2", () => {
  it("reads the entries, with how to apply them", async () => {
    v2Off(() => V1_MEMORY([ENTRY], "fp_old"));
    const result = await FP_LOCAL_HANDLERS.get_false_positive_memory(
      { query: { ruleCodes: "role-required", hosts: SITE } },
      AUTH,
    );
    const { data } = result.http_response.body as any;
    expect(v1Calls()[0]).toContain(`site=${SITE}`);
    expect(data.rules[0].entries[0].id).toBe("fp_old");
    expect(data.howToApply).toContain("pattern and root_cause");
    expect(data.truncated).toBeTruthy();
  });

  it("revokes an entry", async () => {
    v2Off(() =>
      reply(200, { success: true, data: { id: "fp_old", status: "revoked" } }),
    );
    const result = await FP_LOCAL_HANDLERS.revoke_false_positive_feedback(
      { path_params: { id: "fp_old" }, body: { reason: "it is a real issue" } },
      AUTH,
    );
    expect(result.http_response.status).toBe(200);
    expect(v1Calls()).toEqual([
      expect.stringContaining("/api/fp-memory/v1/feedback/fp_old/revoke"),
    ]);
  });

  it("points learning calls at the entries, and changes nothing", async () => {
    v2Off(() => V1_MEMORY());
    for (const [name, args] of [
      ["get_fp_learnings", {}],
      ["revise_fp_learnings", { body: { brief: "forget the header one" } }],
      ["confirm_false_positive_feedback", { path_params: { id: "fp_1" } }],
    ] as const) {
      const result = await FP_LOCAL_HANDLERS[name](args, AUTH);
      expect(result.http_response.status).toBe(403);
      expect(JSON.stringify(result.http_response.body)).toContain(
        "get_false_positive_memory",
      );
    }
    expect(atlasWrites()).toEqual([]);
  });
});

describe("v1 is never used otherwise", () => {
  it("when v2 answers", async () => {
    const v2 = reply(200, { success: true, data: { groups: [] } });
    api.get.mockResolvedValue(v2);
    api.post.mockResolvedValue(created());
    atlas.placeLearning.mockResolvedValue({ kind: "none" });
    await memoryForReport(AUTH, ["role-required"], [SITE]);
    await FP_LOCAL_HANDLERS.get_false_positive_memory({}, AUTH);
    await submit();
    expect(v1Calls()).toEqual([]);
  });

  it("when v2 refuses for another reason (a role, an entry's author) or fails", async () => {
    for (const refusal of [
      reply(403, {
        success: false,
        error: ["Only the user who saved this entry can remove it"],
      }),
      reply(403, { error: "You do not have permission to act on issues" }),
      reply(403, undefined),
      reply(500, { success: false, error: ["Could not read"] }),
    ]) {
      api.get.mockResolvedValue(refusal);
      api.post.mockResolvedValue(refusal);
      expect(await memoryForReport(AUTH, ["r"], [SITE])).toBeUndefined();
      await FP_LOCAL_HANDLERS.revoke_false_positive_feedback(
        { path_params: { id: "fp_1" }, body: { reason: "no longer true" } },
        AUTH,
      );
      await submit();
    }
    expect(v1Calls()).toEqual([]);
  });
});
