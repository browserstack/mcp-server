import { beforeEach, describe, expect, it, vi } from "vitest";

// The FP memory capabilities this server runs itself, because each one spans the entry in the
// accessibility API and the learning in the user's Atlas memory. What has to hold: a save
// sends the agent's learning and notes to the Atlas memory agent and links whatever it placed
// (added, reused or merged), leaving nothing behind when the entry is refused; a full memory
// keeps the decision without a learning; until the memory agent is deployed the learning is
// stored as written; an agent with no person present never writes Atlas; a revoke removes a
// learning no entry uses any more; and a revision applies its site changes to the entries.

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

import {
  company,
  confirm,
  list,
  read,
  revise,
  revoke,
  submit,
} from "../../src/tools/accessiblity-utils/fp-memory-actions.js";

const AUTH = { username: "u", password: "k" };
const LEARNING = {
  title: "role-required · acme header",
  text: "acme- header buttons: the role is set in the shadow root. Not FP: div.to_sign_in",
};
const BODY = {
  ruleCode: "role-required",
  pageUrl: "https://www.shop.example/de",
  htmlSnippet: "<acme-header-button>",
  verdict: "false_positive",
  scope: "component_family",
  source: "user_confirmed",
  userStatement: "These work with VoiceOver",
  learning: LEARNING,
};
const reply = (status: number, data: unknown) => ({
  status,
  data,
  ok: status >= 200 && status < 300,
});

beforeEach(() => {
  vi.resetAllMocks();
  // Atlas removes what it is asked to unless a test says otherwise.
  atlas.deleteLearning.mockResolvedValue({ ok: true, status: 204 });
});

const GROUPS = [
  {
    learningId: "mem_a",
    ruleCode: "role-required",
    verdict: "false_positive",
    sites: ["www.shop.example"],
    entryCount: 2,
  },
];
const memoryReply = () =>
  reply(200, { success: true, data: { groups: GROUPS } });
const saved = () =>
  reply(201, { success: true, data: { id: "fp_1", warnings: [] } });

/** Atlas as the revise tests see it: a forgotten learning is gone once the revision ran. */
let atlasLearnings: { id: string; title: string; text: string }[] = [];
let forgotten: string | undefined;
function forgetInAtlas(id: string) {
  forgotten = id;
  atlasLearnings = [
    { id: "mem_a", ...LEARNING },
    { id: "mem_b", title: "b", text: "b. Not FP: none" },
  ];
  atlas.listLearnings.mockImplementation(() => Promise.resolve(atlasLearnings));
}
function reviseInAtlas(result: Record<string, unknown>) {
  atlas.reviseLearnings.mockImplementation(() => {
    atlasLearnings = atlasLearnings.filter((l) => l.id !== forgotten);
    return Promise.resolve(result);
  });
}

describe("submit", () => {
  beforeEach(() => api.get.mockResolvedValue(memoryReply()));

  it("sends the learning, the notes, the entry and how the user's learnings are used to the memory agent", async () => {
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "add",
      item: { id: "mem_1", ...LEARNING },
    });
    api.post.mockResolvedValue(saved());

    const result = await submit(
      {
        body: {
          ...BODY,
          learningNotes: "User: works with VoiceOver. Not FP exception: mine.",
        },
      },
      AUTH,
    );

    expect(atlas.placeLearning.mock.calls[0][1]).toMatchObject({
      learning: LEARNING,
      notes: "User: works with VoiceOver. Not FP exception: mine.",
      source: "stated",
      entry: {
        ruleCode: "role-required",
        verdict: "false_positive",
        site: "www.shop.example",
      },
      usage: [
        {
          learningId: "mem_a",
          rules: ["role-required"],
          verdicts: ["false_positive"],
          usedOnSites: ["www.shop.example"],
          entries: 2,
        },
      ],
    });
    const call = api.post.mock.calls[0][0];
    expect(call.url).toContain("/api/fp-memory/v2/feedback");
    expect(call.body).toMatchObject({
      learningId: "mem_1",
      learningTitle: LEARNING.title,
    });
    expect(call.body).not.toHaveProperty("learning");
    expect(call.body).not.toHaveProperty("learningNotes");
    expect(result.ok).toBe(true);
    expect((result.http_response.body as any).data.learning).toEqual({
      action: "add",
      id: "mem_1",
      ...LEARNING,
    });
  });

  it("links a reused or merged learning, keeping the caller's own sites", async () => {
    api.get.mockResolvedValue(
      reply(200, {
        success: true,
        data: {
          groups: [
            {
              learningId: "mem_a",
              ruleCode: "role-required",
              verdict: "false_positive",
              sites: ["shop.example", "blog.shop.example"],
              entryCount: 2,
            },
          ],
        },
      }),
    );
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "merge",
      item: { id: "mem_a", title: "t", text: "merged. Not FP: x" },
    });
    api.post.mockResolvedValue(
      reply(422, { success: false, error: ["refused"] }),
    );

    await submit({ body: BODY }, AUTH);

    const body = api.post.mock.calls[0][0].body;
    expect(body.learningId).toBe("mem_a");
    // Sites are the caller's: the memory agent never widens the entry.
    expect(body).not.toHaveProperty("sites");
    expect(body).not.toHaveProperty("siteScope");
    // A merged or reused learning backs other entries: never deleted on a refused save.
    expect(atlas.deleteLearning).not.toHaveBeenCalled();
  });

  it("saves the sites the agent listed, as listed", async () => {
    api.get.mockResolvedValue(memoryReply());
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "reuse",
      item: { id: "mem_a", ...LEARNING },
    });
    api.post.mockResolvedValue(saved());

    const result = await submit(
      {
        body: {
          ...BODY,
          siteScope: "listed_sites",
          sites: ["blog.shop.example"],
        },
      },
      AUTH,
    );

    expect(api.post.mock.calls[0][0].body).toMatchObject({
      siteScope: "listed_sites",
      sites: ["blog.shop.example"],
    });
    expect(
      JSON.stringify((result.http_response.body as any).data.warnings ?? []),
    ).not.toContain("Also saved for");
  });

  it("keeps the caller's sites on the fallback save", async () => {
    api.get.mockResolvedValue(memoryReply());
    atlas.listLearnings.mockResolvedValue([
      { id: "mem_a", title: "other", text: "other. Not FP: none" },
    ]);
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "reuse",
      item: { id: "mem_a", title: "other", text: "other. Not FP: none" },
    });
    atlas.createLearning.mockResolvedValue({
      ok: true,
      status: 201,
      item: { id: "mem_new", ...LEARNING },
    });
    api.post
      .mockResolvedValueOnce(reply(422, { success: false, error: ["refused"] }))
      .mockResolvedValueOnce(saved());

    await submit(
      {
        body: { ...BODY, siteScope: "listed_sites", sites: ["shop.example"] },
      },
      AUTH,
    );

    const retried = api.post.mock.calls[1][0].body;
    expect(retried.learningId).toBe("mem_new");
    expect(retried).toMatchObject({
      siteScope: "listed_sites",
      sites: ["shop.example"],
    });
  });

  it("saves without a learning when the only match is the learning just refused", async () => {
    api.get.mockResolvedValue(memoryReply());
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "reuse",
      item: { id: "mem_a", ...LEARNING },
    });
    api.post
      .mockResolvedValueOnce(
        reply(422, { success: false, error: ["used on another site group"] }),
      )
      .mockResolvedValueOnce(saved());

    const result = await submit({ body: BODY }, AUTH);

    expect(api.post).toHaveBeenCalledTimes(2);
    const retried = api.post.mock.calls[1][0].body;
    expect(retried.learningId).toBeUndefined();
    expect(retried.noLearning).toBe(true);
    expect(atlas.createLearning).not.toHaveBeenCalled();
    expect(result.http_response.status).toBe(201);
  });

  it("sends the memory agent the entry's sites as the accessibility API stores them, without port", async () => {
    api.get.mockResolvedValue(memoryReply());
    atlas.listLearnings.mockResolvedValue([]);
    atlas.placeLearning.mockResolvedValue({ kind: "none" });
    api.post.mockResolvedValue(saved());

    await submit(
      {
        body: {
          ...BODY,
          pageUrl: "http://WWW.Shop.example:8090/de",
          siteScope: "listed_sites",
          sites: ["https://Shop.example:8443/x", "blog.shop.example"],
        },
      },
      AUTH,
    );

    expect(atlas.placeLearning.mock.calls[0][1].entry).toMatchObject({
      site: "www.shop.example",
      sites: ["shop.example", "blog.shop.example"],
    });
  });

  it("asks for the snippet before saving without a learning", async () => {
    api.get.mockResolvedValue(memoryReply());
    atlas.listLearnings.mockResolvedValue([]);
    atlas.placeLearning.mockResolvedValue({ kind: "none" });
    const body: Record<string, unknown> = { ...BODY };
    delete body.htmlSnippet;

    const result = await submit(
      { body: { ...body, scope: "site_predicate" } },
      AUTH,
    );

    expect(result.http_response.status).toBe(422);
    expect((result.http_response.body as any).error[0]).toContain(
      "htmlSnippet",
    );
    expect(api.post).not.toHaveBeenCalled();
  });

  it("stores the learning as written when the memory agent picks a learning that is not the user's", async () => {
    atlas.listLearnings.mockResolvedValue([
      { id: "mem_a", title: "other", text: "other. Not FP: none" },
    ]);
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "reuse",
      item: { id: "mem_someone_else", title: "t", text: "x. Not FP: y" },
    });
    atlas.createLearning.mockResolvedValue({
      ok: true,
      status: 201,
      item: { id: "mem_1", ...LEARNING },
    });
    api.post.mockResolvedValue(saved());

    await submit({ body: BODY }, AUTH);

    expect(atlas.createLearning).toHaveBeenCalled();
    expect(api.post.mock.calls[0][0].body.learningId).toBe("mem_1");
  });

  it("warns when a merge loses the 'Not FP:' clause", async () => {
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "merge",
      item: { id: "mem_a", title: "t", text: "all header buttons" },
    });
    api.post.mockResolvedValue(saved());

    const result = await submit({ body: BODY }, AUTH);

    expect((result.http_response.body as any).data.warnings[0]).toContain(
      "merged learning has no 'Not FP:' clause",
    );
  });

  it("deletes a learning it added when the entry is refused", async () => {
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "add",
      item: { id: "mem_1", ...LEARNING },
    });
    api.post.mockResolvedValue(
      reply(422, { success: false, error: ["different verdict"] }),
    );

    const result = await submit({ body: BODY }, AUTH);

    expect(result.http_response.status).toBe(422);
    expect(atlas.deleteLearning).toHaveBeenCalledWith(AUTH, "mem_1");
  });

  it("keeps the decision without a learning when the user's learnings are full", async () => {
    atlas.placeLearning.mockResolvedValue({ kind: "none" });
    api.post.mockResolvedValue(saved());

    const result = await submit({ body: BODY }, AUTH);

    expect(api.post.mock.calls[0][0].body).toMatchObject({ noLearning: true });
    expect((result.http_response.body as any).data.warnings[0]).toContain(
      "without a learning",
    );
  });

  it("passes the memory agent's question to the user, saving nothing", async () => {
    atlas.placeLearning.mockResolvedValue({
      kind: "ask",
      question: "Your saved learning says these are real. Which holds?",
    });

    const result = await submit({ body: BODY }, AUTH);

    expect(result.http_response.status).toBe(422);
    expect((result.http_response.body as any).error[0]).toMatch(
      /^Memory agent: Your saved learning says these are real/,
    );
    expect(api.post).not.toHaveBeenCalled();
  });

  it("stores the learning as written until the memory agent is deployed", async () => {
    atlas.placeLearning.mockResolvedValue({ kind: "unavailable", status: 404 });
    atlas.createLearning.mockResolvedValue({
      ok: true,
      status: 201,
      item: { id: "mem_1", ...LEARNING },
    });
    api.post.mockResolvedValue(saved());

    await submit({ body: BODY }, AUTH);

    expect(atlas.createLearning).toHaveBeenCalledWith(AUTH, {
      ...LEARNING,
      source: "stated",
    });
    expect(api.post.mock.calls[0][0].body.learningId).toBe("mem_1");

    // Without the memory agent, a full memory keeps the decision for the element only.
    atlas.createLearning.mockResolvedValue({
      ok: false,
      status: 409,
      message: "memory is full",
    });
    api.post.mockClear();
    const full = await submit({ body: BODY }, AUTH);
    expect(api.post.mock.calls[0][0].body).toMatchObject({ noLearning: true });
    expect((full.http_response.body as any).data.warnings[0]).toContain("full");
  });

  it("checks the learning against the limits before sending it, and warns without 'Not FP:'", async () => {
    const tooLong = await submit(
      { body: { ...BODY, learning: { title: "x".repeat(41), text: "y" } } },
      AUTH,
    );
    expect(tooLong.http_response.status).toBe(422);
    expect(atlas.placeLearning).not.toHaveBeenCalled();

    const missing = await submit(
      { body: { ...BODY, learning: undefined } },
      AUTH,
    );
    expect(missing.http_response.status).toBe(422);

    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "add",
      item: { id: "mem_1", title: "t", text: "no exceptions named" },
    });
    api.post.mockResolvedValue(saved());
    const result = await submit(
      {
        body: {
          ...BODY,
          learning: { title: "t", text: "no exceptions named" },
        },
      },
      AUTH,
    );
    expect((result.http_response.body as any).data.warnings[0]).toContain(
      "no 'Not FP:' clause",
    );
  });

  it("reads only the groups with a learning for their usage", async () => {
    atlas.placeLearning.mockResolvedValue({ kind: "none" });
    api.post.mockResolvedValue(saved());
    await submit({ body: BODY }, AUTH);
    expect(api.get.mock.calls[0][0].url).toContain("learned=true");
  });

  it("passes the accessibility API's refusal through, rather than asking for a retry", async () => {
    api.get.mockResolvedValue(
      reply(403, { success: false, error: ["not enabled for this account"] }),
    );

    const result = await submit({ body: BODY }, AUTH);

    expect(result.http_response.status).toBe(403);
    expect(JSON.stringify(result.http_response.body)).toContain("not enabled");
    expect(atlas.placeLearning).not.toHaveBeenCalled();
  });

  it("saves nothing when the user's saved decisions cannot be read", async () => {
    api.get.mockResolvedValue(reply(503, { success: false }));

    const result = await submit({ body: BODY }, AUTH);

    expect(result.http_response.status).toBe(503);
    expect(atlas.placeLearning).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("links the learning the memory agent already stored when its reply was lost", async () => {
    atlas.placeLearning.mockResolvedValue({ kind: "unavailable", status: 0 });
    atlas.listLearnings.mockResolvedValue([{ id: "mem_9", ...LEARNING }]);
    api.post.mockResolvedValue(saved());

    await submit({ body: BODY }, AUTH);

    expect(atlas.createLearning).not.toHaveBeenCalled();
    expect(api.post.mock.calls[0][0].body.learningId).toBe("mem_9");

    // That learning was there before this save: a refused entry never deletes it.
    api.post.mockResolvedValue(
      reply(422, { success: false, error: ["refused"] }),
    );
    await submit({ body: BODY }, AUTH);
    expect(atlas.deleteLearning).not.toHaveBeenCalled();
  });

  it("keeps the entry within the sites limit, the caller's sites first", async () => {
    api.get.mockResolvedValue(
      reply(200, {
        success: true,
        data: {
          groups: [
            {
              learningId: "mem_a",
              ruleCode: "role-required",
              verdict: "false_positive",
              sites: ["extra.example"],
              entryCount: 1,
            },
          ],
        },
      }),
    );
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "reuse",
      item: { id: "mem_a", ...LEARNING },
    });
    api.post.mockResolvedValue(saved());
    const sites = Array.from({ length: 20 }, (_, i) => `s${i}.example`);

    await submit({ body: { ...BODY, siteScope: "listed_sites", sites } }, AUTH);

    expect(api.post.mock.calls[0][0].body.sites).toEqual(sites);
  });

  it("falls back to the agent's own text when the accessibility API refuses the reused learning", async () => {
    atlas.listLearnings.mockResolvedValueOnce([{ id: "mem_a", ...LEARNING }]);
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "reuse",
      item: { id: "mem_a", title: "other", text: "other. Not FP: none" },
    });
    atlas.listLearnings.mockResolvedValue([
      { id: "mem_a", title: "other", text: "other. Not FP: none" },
    ]);
    atlas.createLearning.mockResolvedValue({
      ok: true,
      status: 201,
      item: { id: "mem_new", ...LEARNING },
    });
    api.post
      .mockResolvedValueOnce(
        reply(422, { success: false, error: ["used on another site group"] }),
      )
      .mockResolvedValueOnce(saved());

    const result = await submit({ body: BODY }, AUTH);

    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post.mock.calls[1][0].body.learningId).toBe("mem_new");
    expect((result.http_response.body as any).data.learning).toMatchObject({
      action: "add",
      id: "mem_new",
    });
  });

  it("saves without a learning when the fallback finds memory full, and drops the merge warning", async () => {
    atlas.listLearnings.mockResolvedValue([
      { id: "mem_a", title: "other", text: "other only" },
    ]);
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "merge",
      item: { id: "mem_a", title: "other", text: "other only" },
    });
    atlas.createLearning.mockResolvedValue({
      ok: false,
      status: 409,
      message: "memory full",
    });
    api.post
      .mockResolvedValueOnce(
        reply(422, { success: false, error: ["backs another rule"] }),
      )
      .mockResolvedValueOnce(saved());

    const result = await submit({ body: BODY }, AUTH);

    expect(api.post).toHaveBeenCalledTimes(2);
    const retried = api.post.mock.calls[1][0].body;
    expect(retried.learningId).toBeUndefined();
    expect(retried.noLearning).toBe(true);
    const data = (result.http_response.body as any).data;
    expect(data.learning).toBeUndefined();
    expect(data.warnings.join(" ")).not.toContain("merged learning");
    // The merge stays in Atlas: the user hears that the learning changed.
    expect(data.warnings.join(" ")).toContain(
      "updated the user's learning 'other' (mem_a)",
    );
  });

  it("keeps the learning and says the outcome is unknown when the save does not answer", async () => {
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "add",
      item: { id: "mem_1", ...LEARNING },
    });
    api.post.mockRejectedValue(new Error("socket hang up"));

    const result = await submit({ body: BODY }, AUTH);

    expect(result.http_response.status).toBe(503);
    expect(atlas.deleteLearning).not.toHaveBeenCalled();
  });

  it("keeps an agent_only learning with the entry, never in Atlas", async () => {
    api.post.mockResolvedValue(
      reply(201, {
        success: true,
        data: { id: "fp_1", status: "pending_review" },
      }),
    );

    await submit({ body: { ...BODY, source: "agent_only" } }, AUTH);

    expect(atlas.placeLearning).not.toHaveBeenCalled();
    expect(atlas.createLearning).not.toHaveBeenCalled();
    expect(api.post.mock.calls[0][0].body.learning).toEqual(LEARNING);
  });

  it("spends no learning on confirmed_real, and never passes a learningId through", async () => {
    api.post.mockResolvedValue(
      reply(201, { success: true, data: { id: "fp_1" } }),
    );
    await submit(
      { body: { ...BODY, verdict: "confirmed_real", learningId: "mem_x" } },
      AUTH,
    );
    expect(atlas.placeLearning).not.toHaveBeenCalled();
    const sent = api.post.mock.calls[0][0].body;
    expect(sent).not.toHaveProperty("learning");
    expect(sent.learningId).toBeUndefined();
  });
});

describe("revoke", () => {
  it("deletes the learning when no other entry of the user uses it", async () => {
    api.post.mockResolvedValue(
      reply(200, {
        success: true,
        data: {
          id: "fp_1",
          status: "revoked",
          learningId: "mem_1",
          learningOrphaned: true,
        },
      }),
    );
    atlas.deleteLearning.mockResolvedValue({ ok: true, status: 204 });
    api.get.mockResolvedValue(memoryReply());

    const result = await revoke(
      {
        path_params: { id: "fp_1" },
        body: { reason: "The header was rebuilt" },
      },
      AUTH,
    );

    expect(api.post.mock.calls[0][0].body).toEqual({
      reason: "The header was rebuilt",
    });
    expect(atlas.deleteLearning).toHaveBeenCalledWith(AUTH, "mem_1");
    expect((result.http_response.body as any).data.learningDeleted).toBe(true);
  });

  it("passes restoreTeammates, to show teammates' decisions again", async () => {
    api.post.mockResolvedValue(
      reply(200, {
        success: true,
        data: { id: "fp_1", status: "revoked", overridesRemoved: 1 },
      }),
    );

    const result = await revoke(
      {
        path_params: { id: "fp_1" },
        body: { reason: "Dev B was right after all", restoreTeammates: true },
      },
      AUTH,
    );

    expect(api.post.mock.calls[0][0].body).toEqual({
      reason: "Dev B was right after all",
      restoreTeammates: true,
    });
    expect((result.http_response.body as any).data.overridesRemoved).toBe(1);
  });

  it("keeps a learning that another save linked again after the revoke", async () => {
    api.post.mockResolvedValue(
      reply(200, {
        success: true,
        data: { id: "fp_1", learningId: "mem_a", learningOrphaned: true },
      }),
    );
    api.get.mockResolvedValue(memoryReply());

    const result = await revoke(
      { path_params: { id: "fp_1" }, body: { reason: "No longer holds" } },
      AUTH,
    );

    expect(atlas.deleteLearning).not.toHaveBeenCalled();
    expect((result.http_response.body as any).data.learningDeleted).toBe(false);
  });

  it("keeps the learning when the usage read was cut short", async () => {
    api.post.mockResolvedValue(
      reply(200, {
        success: true,
        data: { id: "fp_1", learningId: "mem_z", learningOrphaned: true },
      }),
    );
    api.get.mockResolvedValue(
      reply(200, { success: true, data: { groups: [], truncated: true } }),
    );

    const result = await revoke(
      { path_params: { id: "fp_1" }, body: { reason: "No longer holds" } },
      AUTH,
    );

    expect(atlas.deleteLearning).not.toHaveBeenCalled();
    const data = (result.http_response.body as any).data;
    expect(data.learningDeleted).toBe(false);
    // Says why it was kept and how to remove it, or the user's budget fills for no visible reason.
    expect(data.learningKept).toContain("mem_z");
    expect(data.learningKept).toContain("read in full");
    expect(data.learningKept).toContain("revise_fp_learnings");
  });

  it("says nothing about keeping a learning that another entry still uses", async () => {
    api.post.mockResolvedValue(
      reply(200, {
        success: true,
        data: { id: "fp_1", learningId: "mem_a", learningOrphaned: true },
      }),
    );
    api.get.mockResolvedValue(memoryReply());

    const result = await revoke(
      { path_params: { id: "fp_1" }, body: { reason: "No longer holds" } },
      AUTH,
    );

    expect((result.http_response.body as any).data.learningKept).toBeUndefined();
  });

  it("keeps a learning other entries still use, and passes a 403 through", async () => {
    api.post.mockResolvedValue(
      reply(200, {
        success: true,
        data: { id: "fp_1", learningId: "mem_1", learningOrphaned: false },
      }),
    );
    await revoke(
      { path_params: { id: "fp_1" }, body: { reason: "No longer holds" } },
      AUTH,
    );
    expect(atlas.deleteLearning).not.toHaveBeenCalled();

    api.post.mockResolvedValue(
      reply(403, {
        success: false,
        error: ["Only the user who saved this entry (Dev A)"],
      }),
    );
    const refused = await revoke(
      { path_params: { id: "fp_1" }, body: { reason: "No longer holds" } },
      AUTH,
    );
    expect(refused.http_response.status).toBe(403);
  });
});

describe("confirm", () => {
  const ENTRY = reply(200, {
    success: true,
    data: {
      id: "fp_7",
      ruleCode: "role-required",
      verdict: "false_positive",
      scope: "component_family",
      pageUrl: "https://www.shop.example/de",
      site: "www.shop.example",
      htmlSnippet: "<acme-header-button>",
      userStatement: "agent: no person reviewed it",
      status: "pending_review",
    },
  });
  // The entry and the person's usage are read; the memory agent is not there.
  beforeEach(() => {
    api.get.mockImplementation(async ({ url }) =>
      url.includes("/feedback/") ? ENTRY : memoryReply(),
    );
    atlas.placeLearning.mockResolvedValue({ kind: "unavailable", status: 404 });
  });

  it("refuses with a retry when the entry or the person's usage cannot be read, storing nothing", async () => {
    api.get.mockImplementation(async ({ url }) =>
      url.includes("/feedback/") ? ENTRY : reply(500, { success: false }),
    );
    const usage = await confirm(
      { path_params: { id: "fp_7" }, body: { learning: LEARNING } },
      AUTH,
    );
    expect(usage.http_response.status).toBe(503);
    expect(JSON.stringify(usage.http_response.body)).toContain("Retry");

    api.get.mockRejectedValue(new Error("timeout of 15000ms exceeded"));
    const entry = await confirm(
      { path_params: { id: "fp_7" }, body: { learning: LEARNING } },
      AUTH,
    );
    expect(entry.http_response.status).toBe(503);

    expect(atlas.placeLearning).not.toHaveBeenCalled();
    expect(atlas.createLearning).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("says what a merge changed when the confirmation then fails, keeping the learning", async () => {
    const mergedText = "acme- header buttons: role in the shadow root";
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "merge",
      item: { id: "mem_a", title: LEARNING.title, text: mergedText },
      extendSites: [],
    });
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    api.post.mockResolvedValue(
      reply(409, {
        success: false,
        data: { conflicts: [{ id: "fp_b", savedBy: "Dev B" }] },
        error: ["contradicts"],
      }),
    );

    const result = await confirm(
      { path_params: { id: "fp_7" }, body: { learning: LEARNING } },
      AUTH,
    );

    expect(result.http_response.status).toBe(409);
    const data = (result.http_response.body as any).data;
    expect(data.conflicts).toHaveLength(1);
    expect(data.learning).toMatchObject({
      action: "merge",
      id: "mem_a",
      text: mergedText,
    });
    expect(data.warnings[0]).toContain("that change stays");
    expect(data.warnings.join(" ")).toContain("no 'Not FP:' clause");
    expect(atlas.deleteLearning).not.toHaveBeenCalled();
  });

  it("writes the approved learning to the confirming person's memory and links it", async () => {
    atlas.createLearning.mockResolvedValue({
      ok: true,
      status: 201,
      item: { id: "mem_p", ...LEARNING },
    });
    api.post.mockResolvedValue(
      reply(200, { success: true, data: { id: "fp_7", status: "active" } }),
    );

    await confirm(
      {
        path_params: { id: "fp_7" },
        body: { userStatement: "Yes, fine", learning: LEARNING },
      },
      AUTH,
    );

    expect(api.post.mock.calls[0][0].url).toContain("/feedback/fp_7/confirm");
    expect(api.post.mock.calls[0][0].body).toEqual({
      userStatement: "Yes, fine",
      learningId: "mem_p",
      learningTitle: LEARNING.title,
    });
  });

  it("does not confirm with a learningId it cannot check", async () => {
    atlas.listLearnings.mockResolvedValue(undefined);

    const result = await confirm(
      { path_params: { id: "fp_7" }, body: { learningId: "mem_x" } },
      AUTH,
    );

    expect(result.http_response.status).toBe(503);
    expect(api.post).not.toHaveBeenCalled();
  });

  it("refuses a learningId that is not the person's, or one sent with a learning", async () => {
    atlas.listLearnings.mockResolvedValue([{ id: "mem_p", ...LEARNING }]);

    const foreign = await confirm(
      { path_params: { id: "fp_7" }, body: { learningId: "mem_x" } },
      AUTH,
    );
    expect(foreign.http_response.status).toBe(422);

    const both = await confirm(
      {
        path_params: { id: "fp_7" },
        body: { learningId: "mem_p", learning: LEARNING },
      },
      AUTH,
    );
    expect(both.http_response.status).toBe(422);
    expect(api.post).not.toHaveBeenCalled();
  });

  it("keeps the learning and names it for the retry when the confirm does not answer", async () => {
    atlas.createLearning.mockResolvedValue({
      ok: true,
      status: 201,
      item: { id: "mem_p", ...LEARNING },
    });
    api.post.mockRejectedValue(new Error("timeout of 15000ms exceeded"));

    const result = await confirm(
      { path_params: { id: "fp_7" }, body: { learning: LEARNING } },
      AUTH,
    );

    expect(result.http_response.status).toBe(503);
    expect(JSON.stringify(result.http_response.body)).toContain(
      "learningId mem_p",
    );
    expect(atlas.deleteLearning).not.toHaveBeenCalled();
  });

  it("deletes that learning when the confirm is refused", async () => {
    atlas.createLearning.mockResolvedValue({
      ok: true,
      status: 201,
      item: { id: "mem_p", ...LEARNING },
    });
    api.post.mockResolvedValue(reply(404, { success: false }));
    await confirm(
      { path_params: { id: "fp_7" }, body: { learning: LEARNING } },
      AUTH,
    );
    expect(atlas.deleteLearning).toHaveBeenCalledWith(AUTH, "mem_p");
  });
});

describe("read", () => {
  it("joins each group with its learning's own words, and passes every host", async () => {
    api.get.mockResolvedValue(
      reply(200, {
        success: true,
        data: {
          groups: [
            { learningId: "mem_1", ruleCode: "r", sites: [], savedByYou: true },
          ],
        },
      }),
    );
    atlas.listLearnings.mockResolvedValue([{ id: "mem_1", ...LEARNING }]);

    const result = await read(
      {
        query: {
          ruleCodes: "r",
          site: "https://a.example/x",
          hosts: "b.example",
        },
      },
      AUTH,
    );

    const url = new URL(api.get.mock.calls[0][0].url);
    expect(url.pathname).toBe("/api/fp-memory/v2/memory");
    expect(url.searchParams.get("hosts")).toBe("b.example,https://a.example/x");
    expect((result.http_response.body as any).data.groups[0]).toMatchObject({
      title: LEARNING.title,
      learning: LEARNING.text,
    });
  });
});

describe("read with include=team", () => {
  it("names a teammate's learning as theirs, not as deleted", async () => {
    api.get.mockResolvedValue(
      reply(200, {
        success: true,
        data: {
          groups: [
            {
              learningId: "mem_t",
              ruleCode: "r",
              sites: [],
              savedByYou: false,
            },
          ],
        },
      }),
    );
    atlas.listLearnings.mockResolvedValue([]);

    const result = await read({ query: { include: "team" } }, AUTH);

    expect(
      (result.http_response.body as any).data.groups[0].learningMissing,
    ).toContain("a teammate's learning");
  });

  it("never labels a teammate's group with the caller's learning of the same id", async () => {
    api.get.mockResolvedValue(
      reply(200, {
        success: true,
        data: {
          groups: [
            { learningId: "mem_h", ruleCode: "r", sites: [], savedByYou: true },
            {
              learningId: "mem_h",
              ruleCode: "r",
              sites: [],
              savedByYou: false,
            },
          ],
        },
      }),
    );
    atlas.listLearnings.mockResolvedValue([{ id: "mem_h", ...LEARNING }]);

    const groups = (
      (await read({ query: { include: "team" } }, AUTH)).http_response
        .body as any
    ).data.groups;

    expect(groups[0].title).toBe(LEARNING.title);
    expect(groups[1].title).toBeUndefined();
    expect(groups[1].learningMissing).toContain("a teammate's learning");
  });
});

describe("the learnings", () => {
  it("lists each with the sites and rules its entries use it on", async () => {
    atlas.listLearnings.mockResolvedValue([
      { id: "mem_1", ...LEARNING },
      { id: "mem_2", title: "t", text: "x" },
    ]);
    api.get.mockResolvedValue(
      reply(200, {
        success: true,
        data: {
          groups: [
            {
              learningId: "mem_1",
              ruleCode: "role-required",
              sites: ["a.example"],
              entryCount: 2,
            },
            {
              learningId: "mem_1",
              ruleCode: "aria-allowed-attr",
              sites: ["b.example"],
              entryCount: 1,
            },
          ],
        },
      }),
    );

    const items = ((await list({}, AUTH)).http_response.body as any).data.items;

    expect(items[0]).toMatchObject({
      usedOnSites: ["a.example", "b.example"],
      rules: ["role-required", "aria-allowed-attr"],
      entries: 3,
    });
    expect(items[1]).toMatchObject({ usedOnSites: [], entries: 0 });
  });

  it("applies a revision: text changes in Atlas, detaches in the accessibility API", async () => {
    api.get.mockResolvedValue(memoryReply());
    forgetInAtlas("mem_b");
    reviseInAtlas({
      kind: "done",
      changes: [
        { op: "update", id: "mem_a", title: "t", text: "x. Not FP: y" },
        { op: "delete", id: "mem_b" },
      ],
      summary: "Rewrote it and forgot the other.",
    });
    api.post.mockResolvedValue(
      reply(200, { success: true, data: { detachedEntries: 2 } }),
    );

    const result = await revise(
      { body: { brief: "The user says the other one no longer holds." } },
      AUTH,
    );

    expect(atlas.reviseLearnings.mock.calls[0][1]).toMatchObject({
      brief: "The user says the other one no longer holds.",
      usage: [{ learningId: "mem_a" }],
    });
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post.mock.calls[0][0].url).toContain(
      "/api/fp-memory/v2/learnings/mem_b/detach",
    );
    const data = (result.http_response.body as any).data;
    expect(data.changes[0]).toMatchObject({ op: "update", id: "mem_a" });
    expect(data.changes[1].detachedEntries).toBe(2);
    expect(data.summary).toBe("Rewrote it and forgot the other.");
  });

  it("rewrites a learning as given until the memory agent is deployed, and refuses a vague change", async () => {
    api.get.mockResolvedValue(memoryReply());
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    atlas.reviseLearnings.mockResolvedValue({
      kind: "unavailable",
      status: 404,
    });
    atlas.updateLearning.mockResolvedValue({ ok: true, status: 200 });

    const rewritten = await revise(
      {
        body: {
          brief: "The user widened it to every header button.",
          learningId: "mem_a",
          learning: LEARNING,
        },
      },
      AUTH,
    );
    expect(atlas.updateLearning).toHaveBeenCalledWith(AUTH, "mem_a", LEARNING);
    expect(rewritten.http_response.status).toBe(200);

    const vague = await revise(
      { body: { brief: "Forget the header learning please." } },
      AUTH,
    );
    expect(vague.http_response.status).toBe(503);
  });

  it("changes nothing when the user's learnings cannot be read first", async () => {
    api.get.mockResolvedValue(memoryReply());
    atlas.listLearnings.mockResolvedValue(undefined);

    const result = await revise(
      { body: { brief: "Forget the header-links learning." } },
      AUTH,
    );

    expect(result.http_response.status).toBe(503);
    expect(atlas.reviseLearnings).not.toHaveBeenCalled();
  });

  it("rewrites only the user's own learning until the memory agent is deployed", async () => {
    api.get.mockResolvedValue(memoryReply());
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    atlas.reviseLearnings.mockResolvedValue({
      kind: "unavailable",
      status: 404,
    });

    const result = await revise(
      {
        body: {
          brief: "The user widened it to every header button.",
          learningId: "mem_teammate",
          learning: LEARNING,
        },
      },
      AUTH,
    );

    expect(result.http_response.status).toBe(422);
    expect(atlas.updateLearning).not.toHaveBeenCalled();
  });

  it("says nothing changed when the memory agent returns no change and no question", async () => {
    api.get.mockResolvedValue(memoryReply());
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    atlas.reviseLearnings.mockResolvedValue({ kind: "done", changes: [] });

    const result = await revise(
      { body: { brief: "The user wants the header one forgotten." } },
      AUTH,
    );

    expect(result.http_response.status).toBe(502);
    expect((result.http_response.body as any).error[0]).toContain(
      "learnings are unchanged",
    );
    expect((result.http_response.body as any).error[0]).toContain(
      "revoke_false_positive_feedback",
    );
  });

  it("points a request about saved decisions by id to the revoke tool when the memory agent changes nothing", async () => {
    api.get.mockResolvedValue(memoryReply());
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    atlas.reviseLearnings.mockResolvedValue({ kind: "done", changes: [] });

    const result = await revise(
      {
        body: {
          brief:
            "The user wants fp_abc12 and fp_def34 removed, fp_abc12 first.",
        },
      },
      AUTH,
    );

    expect(result.http_response.status).toBe(502);
    expect((result.http_response.body as any).error[0]).toContain(
      "saved decisions fp_abc12, fp_def34, revoke each with revoke_false_positive_feedback",
    );
  });

  const TWO_LEARNINGS = () =>
    reply(200, {
      success: true,
      data: {
        groups: [
          { ...GROUPS[0], entryIds: ["fp_a1", "fp_a2"] },
          {
            learningId: "mem_b",
            ruleCode: "aria-allowed-attr",
            verdict: "false_positive",
            sites: ["www.shop.example"],
            entryCount: 1,
            entryIds: ["fp_b1"],
          },
        ],
      },
    });

  it("says teammates' decisions stay hidden after a site is taken off, without naming the learning's other entries", async () => {
    api.get.mockResolvedValue(TWO_LEARNINGS());
    api.post.mockResolvedValue(
      reply(200, { success: true, data: { entriesRevoked: 2 } }),
    );

    const result = await revise(
      {
        body: {
          brief: "The user says take the shop off the header one.",
          learningId: "mem_a",
          removeSites: ["www.shop.example"],
        },
      },
      AUTH,
    );

    const data = (result.http_response.body as any).data;
    expect(data.teammates).toContain("Do not say they apply again");
    // The learning's entries on its other sites keep it: revoking them would drop decisions the
    // site removal never touched, so the removed site's entries are looked up instead.
    expect(data.teammates).not.toContain("fp_a1");
    expect(data.teammates).not.toContain("fp_b1");
    expect(data.teammates).toContain("www.shop.example");
    expect(data.teammates).toContain("get_false_positive_memory");
  });

  it("says teammates' decisions stay hidden after a forget, and names the entries to revoke", async () => {
    api.get.mockResolvedValue(TWO_LEARNINGS());
    forgetInAtlas("mem_b");
    reviseInAtlas({
      kind: "done",
      changes: [{ op: "delete", id: "mem_b" }],
    });
    api.post.mockResolvedValue(
      reply(200, { success: true, data: { detachedEntries: 1 } }),
    );

    const result = await revise(
      { body: { brief: "Forget the aria one, the user says." } },
      AUTH,
    );

    const data = (result.http_response.body as any).data;
    expect(data.teammates).toContain("Do not say they apply again");
    expect(data.teammates).toContain("restoreTeammates: true");
    expect(data.teammates).toContain("fp_b1");
    expect(atlas.reviseLearnings.mock.calls[0][1].usage[0]).not.toHaveProperty(
      "entryIds",
    );
  });

  it("keeps the teammates note when the usage read was cut short, saying the list may be incomplete", async () => {
    api.get.mockResolvedValue(
      reply(200, {
        success: true,
        data: {
          groups: [{ ...GROUPS[0], entryIds: ["fp_a1"] }],
          truncated: true,
        },
      }),
    );
    forgetInAtlas("mem_b");
    reviseInAtlas({ kind: "done", changes: [{ op: "delete", id: "mem_b" }] });
    api.post.mockResolvedValue(
      reply(200, { success: true, data: { detachedEntries: 1 } }),
    );

    const result = await revise(
      { body: { brief: "Forget the header-links learning." } },
      AUTH,
    );

    const note = (result.http_response.body as any).data.teammates;
    expect(note).toContain("Do not say they apply again");
    expect(note).toContain("find them with get_false_positive_memory");
  });

  it("adds no teammates note when only a learning's text changes", async () => {
    api.get.mockResolvedValue(memoryReply());
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    atlas.reviseLearnings.mockResolvedValue({
      kind: "done",
      changes: [
        { op: "update", id: "mem_a", title: "t", text: "x. Not FP: y" },
      ],
    });

    const result = await revise(
      { body: { brief: "The user reworded the header learning." } },
      AUTH,
    );

    expect((result.http_response.body as any).data.teammates).toBeUndefined();
  });

  it("detaches a deleted learning's entries a batch per call until none remain", async () => {
    api.get.mockResolvedValue(memoryReply());
    forgetInAtlas("mem_b");
    reviseInAtlas({ kind: "done", changes: [{ op: "delete", id: "mem_b" }] });
    api.post
      .mockResolvedValueOnce(
        reply(200, {
          success: true,
          data: { detachedEntries: 500, remainingEntries: 120 },
        }),
      )
      .mockResolvedValueOnce(
        reply(200, {
          success: true,
          data: { detachedEntries: 120, remainingEntries: 0 },
        }),
      );

    const result = await revise(
      { body: { brief: "Forget the header-links learning." } },
      AUTH,
    );

    expect(api.post).toHaveBeenCalledTimes(2);
    const body = result.http_response.body as any;
    expect(body.data.changes[0]).toMatchObject({
      op: "delete",
      id: "mem_b",
      detachedEntries: 620,
    });
    expect(body.data.unfinished).toBeUndefined();
  });

  it("stops detaching after ten batches and says what is left unfinished", async () => {
    api.get.mockResolvedValue(memoryReply());
    forgetInAtlas("mem_b");
    reviseInAtlas({ kind: "done", changes: [{ op: "delete", id: "mem_b" }] });
    api.post.mockResolvedValue(
      reply(200, {
        success: true,
        data: { detachedEntries: 500, remainingEntries: 1 },
      }),
    );

    const result = await revise(
      { body: { brief: "Forget the header-links learning." } },
      AUTH,
    );

    expect(api.post).toHaveBeenCalledTimes(10);
    const body = result.http_response.body as any;
    expect(body.data.changes[0]).toMatchObject({
      detachedEntries: 5000,
      detachError: "entries still use it after 10 batches",
    });
    expect(body.data.unfinished).toContain("detaching the entries of mem_b");
  });

  it("reports a detach that failed after the learning was deleted, as unfinished", async () => {
    api.get.mockResolvedValue(memoryReply());
    forgetInAtlas("mem_b");
    reviseInAtlas({
      kind: "done",
      changes: [{ op: "delete", id: "mem_b" }],
    });
    api.post.mockResolvedValue(reply(503, { error: ["unavailable"] }));

    const result = await revise(
      { body: { brief: "Forget the header-links learning." } },
      AUTH,
    );

    const body = result.http_response.body as any;
    expect(body.success).toBe(false);
    expect(body.data.changes[0]).toMatchObject({
      op: "delete",
      id: "mem_b",
      detachError: ["unavailable"],
    });
    expect(body.data.unfinished).toContain("detaching the entries of mem_b");
  });

  it("says when the usage read was cut short", async () => {
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    api.get.mockResolvedValue(
      reply(200, { success: true, data: { groups: GROUPS, truncated: true } }),
    );

    const data = ((await list({}, AUTH)).http_response.body as any).data;

    expect(data.items[0]).toMatchObject({ entries: 2 });
    expect(data.usagePartial).toBeTruthy();
  });

  it("lists learnings without usage when the saved decisions cannot be read", async () => {
    atlas.listLearnings.mockResolvedValue([{ id: "mem_1", ...LEARNING }]);
    api.get.mockResolvedValue(reply(503, {}));

    const data = ((await list({}, AUTH)).http_response.body as any).data;

    expect(data.items[0]).not.toHaveProperty("usedOnSites");
    expect(data.usageUnknown).toBeTruthy();
  });

  it("writes nothing more when the memory agent did not answer: the change may have applied", async () => {
    api.get.mockResolvedValue(memoryReply());
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    atlas.reviseLearnings.mockResolvedValue({ kind: "unavailable", status: 0 });

    const result = await revise(
      {
        body: {
          brief: "The user says rewrite it.",
          learningId: "mem_a",
          learning: LEARNING,
        },
      },
      AUTH,
    );

    expect(result.http_response.status).toBe(503);
    expect(atlas.updateLearning).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
    expect((result.http_response.body as any).error[0]).toContain("get_fp_learnings");
  });

  it("tells the memory agent, on each usage item, when the usage read was cut short", async () => {
    api.get.mockResolvedValue(
      reply(200, {
        success: true,
        data: { groups: GROUPS, moreByRule: { "color-contrast": 3 } },
      }),
    );
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    atlas.reviseLearnings.mockResolvedValue({ kind: "done", changes: [] , question: "Which site?" });

    await revise(
      { body: { brief: "The user says it no longer holds on shop." } },
      AUTH,
    );

    // Sent as JSON: a flag on the array itself would be dropped.
    const sent = JSON.parse(
      JSON.stringify(atlas.reviseLearnings.mock.calls[0][1]),
    );
    expect(sent.usage.length).toBeGreaterThan(0);
    for (const item of sent.usage) expect(item.countsAreAtLeast).toBe(true);
  });

  it("sends no partial mark when the usage read is whole", async () => {
    api.get.mockResolvedValue(memoryReply());
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    atlas.reviseLearnings.mockResolvedValue({ kind: "done", changes: [], question: "Which site?" });

    await revise(
      { body: { brief: "The user says it no longer holds on shop." } },
      AUTH,
    );

    for (const item of atlas.reviseLearnings.mock.calls[0][1].usage)
      expect(item.countsAreAtLeast).toBeUndefined();
  });

  it("detaches a learning the memory agent forgot that was saved after the list, and names it", async () => {
    api.get.mockResolvedValue(memoryReply());
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    // Atlas has already deleted it from the user's own memory: its entries must not stay
    // linked to a learning that is gone.
    atlas.reviseLearnings.mockResolvedValue({
      kind: "done",
      changes: [{ op: "delete", id: "mem_saved_since" }],
    });
    api.post.mockResolvedValue(
      reply(200, { success: true, data: { detachedEntries: 1 } }),
    );

    const result = await revise(
      { body: { brief: "The user says to forget the shop one." } },
      AUTH,
    );

    expect(api.post.mock.calls[0][0].url).toContain(
      "/api/fp-memory/v2/learnings/mem_saved_since/detach",
    );
    const data = (result.http_response.body as any).data;
    expect(data.changes[0]).toMatchObject({
      op: "delete",
      id: "mem_saved_since",
      detachedEntries: 1,
    });
    expect(data.ignored).toContain("delete on mem_saved_since");
    expect(data.ignored).toContain("not one of the learnings read before");
    expect(data.ignored).not.toContain("Not applied");
  });

  it("changes a learning's sites directly, adding only the same company's hosts", async () => {
    api.get.mockResolvedValue(memoryReply());
    api.post.mockResolvedValue(
      reply(200, { success: true, data: { entriesChanged: 2 } }),
    );

    const result = await revise(
      {
        body: {
          brief: "The user says it holds on the shop too.",
          learningId: "mem_a",
          addSites: ["https://shop.shop.example/x", "evil.example"],
        },
      },
      AUTH,
    );

    expect(atlas.reviseLearnings).not.toHaveBeenCalled();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post.mock.calls[0][0].url).toContain(
      "/api/fp-memory/v2/learnings/mem_a/sites",
    );
    expect(api.post.mock.calls[0][0].body).toEqual({
      add: ["shop.shop.example"],
      remove: [],
    });
    const data = (result.http_response.body as any).data;
    expect(data.changes).toEqual([
      {
        op: "addSites",
        id: "mem_a",
        sites: ["shop.shop.example"],
        entries: { entriesChanged: 2 },
      },
    ]);
    expect(data.ignored).toContain("evil.example");
    expect(data.summary).toContain("added shop.shop.example");
  });

  it("removes sites directly, and says when the change was not finished", async () => {
    api.get.mockResolvedValue(memoryReply());
    api.post.mockResolvedValue(reply(500, { success: false, error: ["boom"] }));

    const result = await revise(
      {
        body: {
          brief: "The user says it no longer holds on www.",
          learningId: "mem_a",
          removeSites: ["www.shop.example"],
        },
      },
      AUTH,
    );

    expect(api.post.mock.calls[0][0].body).toEqual({
      add: [],
      remove: ["www.shop.example"],
    });
    const body = result.http_response.body as any;
    expect(body.success).toBe(false);
    expect(body.data.unfinished).toContain("removeSites on mem_a");
    expect(body.data.summary).toBe("No site was changed.");
  });

  it("does not call a learning unused when the saved decisions were read only in part", async () => {
    api.get.mockResolvedValue(
      reply(200, { success: true, data: { groups: GROUPS, truncated: true } }),
    );

    const result = await revise(
      {
        body: {
          brief: "The user says it no longer holds on www.",
          learningId: "mem_zzz",
          removeSites: ["www.shop.example"],
        },
      },
      AUTH,
    );

    expect(result.http_response.status).toBe(409);
    expect(api.post).not.toHaveBeenCalled();
  });

  it("refuses a site that is not a host instead of revising the learning's text", async () => {
    api.get.mockResolvedValue(memoryReply());

    const result = await revise(
      {
        body: {
          brief: "The user says it no longer holds there.",
          learningId: "mem_a",
          removeSites: ["not a host"],
        },
      },
      AUTH,
    );

    expect(result.http_response.status).toBe(422);
    expect(atlas.reviseLearnings).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("refuses a site change without learningId, with a new text, on both lists, or for a learning the user does not use", async () => {
    api.get.mockResolvedValue(memoryReply());
    const status = async (body: Record<string, unknown>) =>
      (
        await revise(
          {
            body: { brief: "The user says it holds on the shop too.", ...body },
          },
          AUTH,
        )
      ).http_response.status;

    expect(await status({ addSites: ["shop.example"] })).toBe(422);
    expect(
      await status({
        learningId: "mem_a",
        addSites: ["shop.example"],
        learning: LEARNING,
      }),
    ).toBe(422);
    expect(
      await status({
        learningId: "mem_a",
        addSites: ["shop.example"],
        removeSites: ["shop.example"],
      }),
    ).toBe(422);
    expect(
      await status({ learningId: "mem_a", addSites: "shop.example" }),
    ).toBe(422);
    expect(
      await status({ learningId: "mem_zzz", addSites: ["shop.example"] }),
    ).toBe(404);
    expect(api.post).not.toHaveBeenCalled();
    expect(atlas.reviseLearnings).not.toHaveBeenCalled();
  });
});

describe("company", () => {
  it("is the registrable domain, a shared host's own tenant, and an IP alone", () => {
    expect(company("shop.acme.com")).toBe("acme.com");
    expect(company("shop.acme.co.uk")).toBe("acme.co.uk");
    expect(company("acme.github.io")).not.toBe(company("globex.github.io"));
    expect(company("docs.acme.github.io")).toBe("acme.github.io");
    expect(company("store.myshopify.com")).toBe("store.myshopify.com");
    expect(company("192.168.0.1")).toBe("192.168.0.1");
    expect(company("10.0.0.1")).not.toBe(company("192.168.0.1"));
  });
});

describe("group memory", () => {
  const TEAM = {
    learningId: "mem_b",
    ruleCode: "role-required",
    verdict: "false_positive",
    savedByYou: false,
    savedBy: ["Dev B"],
    entryCount: 1,
    entryIds: ["fp_b"],
    pendingReview: 0,
    sites: ["www.shop.example"],
  };
  const teamRead = (groupMemory = true) =>
    reply(200, { success: true, data: { groups: [TEAM], groupMemory } });
  const reads = (url: string) =>
    url.includes("learned=true")
      ? memoryReply()
      : url.includes("/feedback/")
        ? reply(200, {
            success: true,
            data: {
              id: "fp_7",
              ruleCode: "role-required",
              verdict: "false_positive",
              scope: "component_family",
              pageUrl: "https://www.shop.example/de",
              site: "www.shop.example",
              htmlSnippet: "<acme-header-button>",
              userStatement: "agent: no person reviewed it",
              status: "pending_review",
            },
          })
        : teamRead();

  beforeEach(() => {
    api.get.mockImplementation(async ({ url }) => reads(url));
  });

  it("sends teammates' learnings on this rule and site to the memory agent, with the ones the user overrides", async () => {
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "add",
      item: { id: "mem_1", ...LEARNING },
      extendSites: [],
    });
    api.post.mockResolvedValue(saved());

    await submit(
      { body: { ...BODY, overrides: ["mem_b", "fp_elsewhere"] } },
      AUTH,
    );

    const teamCall = api.get.mock.calls.find(([r]) =>
      r.url.includes("ruleCodes="),
    )![0];
    expect(new URL(teamCall.url).searchParams.get("hosts")).toBe(
      "www.shop.example",
    );
    // The team view: a report's read keeps only a few teammates per rule.
    expect(new URL(teamCall.url).searchParams.get("include")).toBe("team");
    expect(atlas.placeLearning.mock.calls[0][1]).toMatchObject({
      teammates: [{ id: "mem_b", savedBy: "Dev B" }],
      overrides: ["mem_b"],
    });
    // The accessibility API checks every override itself, the element ones included.
    expect(api.post.mock.calls[0][0].body.overrides).toEqual([
      "mem_b",
      "fp_elsewhere",
    ]);
  });

  it("answers 409 with the teammates' learnings the memory agent found it contradicts, saving nothing", async () => {
    atlas.placeLearning.mockResolvedValue({
      kind: "ask",
      question: "Dev B saved that these buttons are real issues.",
      conflictsWith: ["mem_b"],
    });

    const result = await submit({ body: BODY }, AUTH);

    expect(result.http_response.status).toBe(409);
    const body = result.http_response.body as any;
    expect(body.data.conflicts).toEqual([
      { learningId: "mem_b", savedBy: "Dev B" },
    ]);
    expect(body.error[0]).toContain("overrides");
    expect(api.post).not.toHaveBeenCalled();
  });

  it("sends every teammate's learning on the rule, and says when the team read was cut short", async () => {
    const own = { ...TEAM, learningId: "mem_mine", savedByYou: true, savedBy: [] };
    const teamGroups = ["mem_b", "mem_c", "mem_d", "mem_e"].map((id, i) => ({
      ...TEAM,
      learningId: id,
      entryIds: [`fp_${i}`],
      savedBy: [`Dev ${i}`],
    }));
    api.get.mockImplementation(async ({ url }) =>
      url.includes("learned=true")
        ? memoryReply()
        : reply(200, {
            success: true,
            data: {
              groups: [own, ...teamGroups],
              groupMemory: true,
              moreByRule: { "role-required": 3 },
            },
          }),
    );
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "add",
      item: { id: "mem_1", ...LEARNING },
      extendSites: [],
    });
    api.post.mockResolvedValue(saved());

    const result = await submit({ body: BODY }, AUTH);

    expect(
      atlas.placeLearning.mock.calls[0][1].teammates.map((t: any) => t.id),
    ).toEqual(["mem_b", "mem_c", "mem_d", "mem_e"]);
    expect(
      (result.http_response.body as any).data.warnings.join(" "),
    ).toContain("checked this learning against only some");
  });

  it("says nothing about a partial check when the team read was whole", async () => {
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "add",
      item: { id: "mem_1", ...LEARNING },
      extendSites: [],
    });
    api.post.mockResolvedValue(saved());

    const result = await submit({ body: BODY }, AUTH);

    expect(
      JSON.stringify((result.http_response.body as any).data.warnings ?? []),
    ).not.toContain("only some");
  });

  it("sends no teammates without group memory", async () => {
    api.get.mockImplementation(async ({ url }) =>
      url.includes("learned=true") ? memoryReply() : teamRead(false),
    );
    atlas.placeLearning.mockResolvedValue({ kind: "none" });
    api.post.mockResolvedValue(saved());

    await submit({ body: BODY }, AUTH);

    expect(atlas.placeLearning.mock.calls[0][1]).not.toHaveProperty(
      "teammates",
    );
  });

  it("passes the accessibility API's conflict through, and drops the learning it added", async () => {
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "add",
      item: { id: "mem_1", ...LEARNING },
      extendSites: [],
    });
    api.post.mockResolvedValue(
      reply(409, {
        success: false,
        data: { conflicts: [{ id: "fp_b", savedBy: "Dev B" }] },
        error: ["contradicts"],
      }),
    );

    const result = await submit({ body: BODY }, AUTH);

    expect(result.http_response.status).toBe(409);
    expect(atlas.deleteLearning).toHaveBeenCalledWith(AUTH, "mem_1");
  });

  it("places a confirmed entry's learning, checking it against teammates', and passes overrides", async () => {
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "reuse",
      item: { id: "mem_a", ...LEARNING },
      extendSites: [],
    });
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    api.post.mockResolvedValue(
      reply(200, { success: true, data: { id: "fp_7", status: "active" } }),
    );

    const result = await confirm(
      {
        path_params: { id: "fp_7" },
        body: {
          userStatement: "Yes",
          learning: LEARNING,
          overrides: ["mem_b"],
        },
      },
      AUTH,
    );

    expect(atlas.placeLearning.mock.calls[0][1]).toMatchObject({
      entry: {
        ruleCode: "role-required",
        site: "www.shop.example",
        userStatement: "Yes",
      },
      teammates: [{ id: "mem_b", savedBy: "Dev B" }],
      overrides: ["mem_b"],
    });
    expect(atlas.createLearning).not.toHaveBeenCalled();
    expect(api.post.mock.calls[0][0].body).toEqual({
      userStatement: "Yes",
      learningId: "mem_a",
      learningTitle: LEARNING.title,
      overrides: ["mem_b"],
    });
    expect((result.http_response.body as any).data.learning).toEqual({
      action: "reuse",
      id: "mem_a",
      title: LEARNING.title,
      text: LEARNING.text,
    });
  });

  it("says on confirm when the team read was cut short", async () => {
    api.get.mockImplementation(async ({ url }) =>
      url.includes("include=team")
        ? reply(200, {
            success: true,
            data: { groups: [TEAM], groupMemory: true, truncated: true },
          })
        : reads(url),
    );
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "add",
      item: { id: "mem_1", ...LEARNING },
      extendSites: [],
    });
    api.post.mockResolvedValue(
      reply(200, { success: true, data: { id: "fp_7", status: "active" } }),
    );

    const result = await confirm(
      { path_params: { id: "fp_7" }, body: { learning: LEARNING } },
      AUTH,
    );

    expect(
      (result.http_response.body as any).data.warnings.join(" "),
    ).toContain("checked this learning against only some");
  });

  it("asks the person when the confirmation contradicts a teammate, confirming nothing", async () => {
    atlas.placeLearning.mockResolvedValue({
      kind: "ask",
      question: "Dev B saved the opposite.",
      conflictsWith: ["mem_b"],
    });

    const result = await confirm(
      { path_params: { id: "fp_7" }, body: { learning: LEARNING } },
      AUTH,
    );

    expect(result.http_response.status).toBe(409);
    expect(api.post).not.toHaveBeenCalled();
    // The pending entry is confirmed again, not saved anew.
    const error = (result.http_response.body as any).error[0];
    expect(error).toContain("confirm fp_7 again");
    expect(error).not.toContain("save again");
  });

  it("says a merge the memory agent applied stays when the save is then refused", async () => {
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "merge",
      item: { id: "mem_a", title: "t", text: "merged. Not FP: y" },
      extendSites: [],
    });
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    api.post.mockResolvedValue(
      reply(409, {
        success: false,
        data: { conflicts: [{ id: "fp_b", savedBy: "Dev B" }] },
        error: ["contradicts"],
      }),
    );

    const result = await submit({ body: BODY }, AUTH);

    expect(result.http_response.status).toBe(409);
    const data = (result.http_response.body as any).data;
    expect(data.conflicts).toEqual([{ id: "fp_b", savedBy: "Dev B" }]);
    expect(data.learningMerged).toMatchObject({ id: "mem_a", text: "merged. Not FP: y" });
    expect(data.learningMerged.note).toContain("that change stays");
    expect(atlas.deleteLearning).not.toHaveBeenCalled();
  });

  it("says when a learning added for a refused save could not be removed", async () => {
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "add",
      item: { id: "mem_1", ...LEARNING },
      extendSites: [],
    });
    atlas.deleteLearning.mockResolvedValue({ ok: false, status: 503 });
    api.post.mockResolvedValue(
      reply(409, { success: false, data: { conflicts: [] }, error: ["contradicts"] }),
    );

    const result = await submit({ body: BODY }, AUTH);

    expect(atlas.deleteLearning).toHaveBeenCalledWith(AUTH, "mem_1");
    expect((result.http_response.body as any).data.learningNotRemoved).toContain("mem_1");
  });

  it("warns when teammates' learnings could not be read, rather than read it as group memory off", async () => {
    api.get.mockImplementation(async ({ url }) =>
      url.includes("include=team") ? reply(503, { success: false }) : reads(url),
    );
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "add",
      item: { id: "mem_1", ...LEARNING },
      extendSites: [],
    });
    api.post.mockResolvedValue(
      reply(201, { success: true, data: { id: "fp_1", warnings: [] } }),
    );

    const result = await submit({ body: BODY }, AUTH);

    expect(
      (result.http_response.body as any).data.warnings.join(" "),
    ).toContain("could not be read just now");
  });

  it("says nothing about a skipped check when the team view is refused (4xx), only when it fails", async () => {
    api.get.mockImplementation(async ({ url }) =>
      url.includes("include=team") ? reply(403, { success: false }) : reads(url),
    );
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "add",
      item: { id: "mem_1", ...LEARNING },
      extendSites: [],
    });
    api.post.mockResolvedValue(
      reply(201, { success: true, data: { id: "fp_1", warnings: [] } }),
    );

    const result = await submit({ body: BODY }, AUTH);

    expect(
      (result.http_response.body as any).data.warnings.join(" "),
    ).not.toContain("could not be read just now");
  });

  it("says nothing about a skipped check without group memory", async () => {
    api.get.mockImplementation(async ({ url }) =>
      url.includes("include=team") ? teamRead(false) : reads(url),
    );
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "add",
      item: { id: "mem_1", ...LEARNING },
      extendSites: [],
    });
    api.post.mockResolvedValue(
      reply(201, { success: true, data: { id: "fp_1", warnings: [] } }),
    );

    const result = await submit({ body: BODY }, AUTH);

    expect(
      (result.http_response.body as any).data.warnings.join(" "),
    ).not.toContain("could not be read just now");
  });

  it("confirms for its element only when the refused learning is the approved text itself, never a twin", async () => {
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "reuse",
      item: { id: "mem_a", ...LEARNING },
      extendSites: [],
    });
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    api.post
      .mockResolvedValueOnce(
        reply(422, {
          success: false,
          error: ["learningId mem_a is used on other sites"],
        }),
      )
      .mockResolvedValueOnce(
        reply(200, { success: true, data: { id: "fp_7", status: "active" } }),
      );

    const result = await confirm(
      { path_params: { id: "fp_7" }, body: { learning: LEARNING } },
      AUTH,
    );

    expect(atlas.createLearning).not.toHaveBeenCalled();
    expect(api.post.mock.calls[1][0].body).not.toHaveProperty("learningId");
    const data = (result.http_response.body as any).data;
    expect(data).not.toHaveProperty("learning");
    expect(data.warnings[0]).toContain("for its element only");
  });

  it("links an identical learning when the memory agent's reply was lost on confirm", async () => {
    atlas.placeLearning.mockResolvedValue({
      kind: "unavailable",
      status: 0,
      message: "timeout",
    });
    atlas.listLearnings.mockResolvedValue([{ id: "mem_a", ...LEARNING }]);
    api.post.mockResolvedValue(
      reply(200, { success: true, data: { id: "fp_7", status: "active" } }),
    );

    const result = await confirm(
      { path_params: { id: "fp_7" }, body: { learning: LEARNING } },
      AUTH,
    );

    expect(atlas.createLearning).not.toHaveBeenCalled();
    expect(api.post.mock.calls[0][0].body.learningId).toBe("mem_a");
    expect((result.http_response.body as any).data.learning).toMatchObject({
      action: "reuse",
      id: "mem_a",
    });
  });

  it("reports a merge on confirm, its lost 'Not FP:' clause, and the merge kept after a fallback", async () => {
    const merged = { id: "mem_a", title: "Old", text: "Merged, no clause" };
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "merge",
      item: merged,
      extendSites: [],
    });
    atlas.listLearnings.mockResolvedValue([merged]);
    atlas.createLearning.mockResolvedValue({
      ok: true,
      status: 201,
      item: { id: "mem_new", ...LEARNING },
    });
    api.post
      .mockResolvedValueOnce(
        reply(422, { success: false, error: ["used on other sites"] }),
      )
      .mockResolvedValueOnce(
        reply(200, { success: true, data: { id: "fp_7", status: "active" } }),
      );

    const result = await confirm(
      { path_params: { id: "fp_7" }, body: { learning: LEARNING } },
      AUTH,
    );

    const data = (result.http_response.body as any).data;
    expect(data.learning).toMatchObject({ action: "add", id: "mem_new" });
    expect(data.warnings).toHaveLength(1);
    expect(data.warnings[0]).toContain("Merged, no clause");
  });

  it("warns when a merge on confirm lost its 'Not FP:' clause", async () => {
    const merged = { id: "mem_a", title: "Old", text: "Merged, no clause" };
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "merge",
      item: merged,
      extendSites: [],
    });
    atlas.listLearnings.mockResolvedValue([merged]);
    api.post.mockResolvedValue(
      reply(200, { success: true, data: { id: "fp_7", status: "active" } }),
    );

    const result = await confirm(
      { path_params: { id: "fp_7" }, body: { learning: LEARNING } },
      AUTH,
    );

    const data = (result.http_response.body as any).data;
    expect(data.learning).toEqual({ action: "merge", ...merged });
    expect(data.warnings[0]).toContain("'Not FP:'");
  });

  it("sends the memory agent the learning behind a teammate's decision id in overrides", async () => {
    atlas.placeLearning.mockResolvedValue({ kind: "none" });
    api.post.mockResolvedValue(saved());

    await submit({ body: { ...BODY, overrides: [" fp_b ", "fp_b"] } }, AUTH);

    expect(atlas.placeLearning.mock.calls[0][1]).toMatchObject({
      overrides: ["mem_b"],
    });
    expect(api.post.mock.calls[0][0].body.overrides).toEqual(["fp_b"]);
  });

  it("refuses overrides that are not strings, or more than 20", async () => {
    const many = Array.from({ length: 21 }, (_, i) => `fp_${i}`);
    for (const overrides of [[1], many, "fp_b"]) {
      const result = await submit({ body: { ...BODY, overrides } }, AUTH);
      expect(result.http_response.status).toBe(422);
      const confirmed = await confirm(
        { path_params: { id: "fp_7" }, body: { overrides } },
        AUTH,
      );
      expect(confirmed.http_response.status).toBe(422);
    }
    expect(api.post).not.toHaveBeenCalled();
  });

  it("stores the approved learning as written when the reused one is refused on confirm", async () => {
    atlas.placeLearning.mockResolvedValue({
      kind: "placed",
      action: "reuse",
      item: { id: "mem_a", title: "Other", text: "Other text. Not FP: none" },
      extendSites: [],
    });
    atlas.listLearnings.mockResolvedValue([
      { id: "mem_a", title: "Other", text: "Other text. Not FP: none" },
    ]);
    atlas.createLearning.mockResolvedValue({
      ok: true,
      status: 201,
      item: { id: "mem_new", ...LEARNING },
    });
    api.post
      .mockResolvedValueOnce(
        reply(422, {
          success: false,
          error: ["learningId mem_a is used on other sites"],
        }),
      )
      .mockResolvedValueOnce(
        reply(200, { success: true, data: { id: "fp_7", status: "active" } }),
      );

    const result = await confirm(
      { path_params: { id: "fp_7" }, body: { learning: LEARNING } },
      AUTH,
    );

    expect(api.post.mock.calls[1][0].body.learningId).toBe("mem_new");
    expect(result.http_response.status).toBe(200);
  });

  it("reads teammates' learnings in their words for a group memory read", async () => {
    api.get.mockResolvedValue(teamRead());
    atlas.readTeamLearnings.mockResolvedValue(
      new Map([["mem_b", { id: "mem_b", title: "B's", text: "theirs" }]]),
    );

    const result = await read({ query: { ruleCodes: "role-required" } }, AUTH);

    expect(atlas.listLearnings).not.toHaveBeenCalled();
    expect((result.http_response.body as any).data.groups[0]).toMatchObject({
      learningId: "mem_b",
      title: "B's",
      learning: "theirs",
    });
  });

  it("reads teammates' learnings only for their decisions, not another user's pending entry", async () => {
    const pending = {
      ...TEAM,
      learningId: "mem_p",
      entryIds: ["fp_p"],
      pendingReview: 1,
    };
    api.get.mockResolvedValue(
      reply(200, {
        success: true,
        data: { groups: [TEAM, pending], groupMemory: true },
      }),
    );
    atlas.readTeamLearnings.mockResolvedValue(new Map());

    await read({ query: { ruleCodes: "role-required" } }, AUTH);

    expect(atlas.readTeamLearnings.mock.calls[0][1]).toEqual(["mem_b"]);
  });
});
