import { beforeEach, describe, expect, it, vi } from "vitest";

// The FP memory capabilities this server runs itself, because each one spans the entry in the
// accessibility API and the learning in the user's Atlas memory. What has to hold: a save
// writes the learning first and leaves nothing behind when the entry is refused; a full memory
// or an unavailable one says how to keep the decision without a learning; an agent with no
// person present never writes Atlas; a revoke removes a learning no entry uses any more; and
// the learning tools keep the 'Not FP:' exceptions in sight.

vi.unmock("../../src/tools/accessiblity-utils/fp-memory.js");

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const atlas = vi.hoisted(() => ({
  listLearnings: vi.fn(),
  createLearning: vi.fn(),
  updateLearning: vi.fn(),
  deleteLearning: vi.fn(),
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
  confirm,
  list,
  read,
  remove,
  revoke,
  submit,
  update,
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

beforeEach(() => vi.resetAllMocks());

describe("submit", () => {
  it("writes the learning to Atlas, then the entry linked to it", async () => {
    atlas.createLearning.mockResolvedValue({
      ok: true,
      status: 201,
      item: { id: "mem_1", ...LEARNING },
    });
    api.post.mockResolvedValue(
      reply(201, { success: true, data: { id: "fp_1", warnings: [] } }),
    );

    const result = await submit({ body: BODY }, AUTH);

    expect(atlas.createLearning).toHaveBeenCalledWith(AUTH, {
      ...LEARNING,
      source: "stated",
    });
    const call = api.post.mock.calls[0][0];
    expect(call.url).toContain("/api/fp-memory/v2/feedback");
    expect(call.body).toMatchObject({
      learningId: "mem_1",
      learningTitle: LEARNING.title,
    });
    expect(call.body).not.toHaveProperty("learning");
    expect(result.ok).toBe(true);
    expect((result.http_response.body as any).data.learning).toEqual({
      id: "mem_1",
      title: LEARNING.title,
    });
  });

  it("deletes the learning again when the entry is refused", async () => {
    atlas.createLearning.mockResolvedValue({
      ok: true,
      status: 201,
      item: { id: "mem_1", ...LEARNING },
    });
    api.post.mockResolvedValue(
      reply(422, { success: false, error: ["different verdict"] }),
    );

    const result = await submit({ body: BODY }, AUTH);

    expect(result.http_response.status).toBe(422);
    expect(atlas.deleteLearning).toHaveBeenCalledWith(AUTH, "mem_1");
  });

  it("lists the user's learnings when their memory is full, and offers noLearning", async () => {
    atlas.createLearning.mockResolvedValue({
      ok: false,
      status: 409,
      message: "memory is full",
      maxItems: 50,
    });
    atlas.listLearnings.mockResolvedValue([
      { id: "mem_a", title: "a", text: "x" },
    ]);

    const result = await submit({ body: BODY }, AUTH);

    expect(result.http_response.status).toBe(409);
    const body = result.http_response.body as any;
    expect(body.error[0]).toContain("noLearning: true");
    expect(body.data.learnings).toEqual([{ id: "mem_a", title: "a" }]);
    expect(api.post).not.toHaveBeenCalled();
  });

  it("says how to keep the decision when Atlas cannot be written", async () => {
    atlas.createLearning.mockResolvedValue({ ok: false, status: 404 });
    const result = await submit({ body: BODY }, AUTH);
    expect(result.http_response.status).toBe(503);
    expect((result.http_response.body as any).error[0]).toContain(
      "noLearning: true",
    );
  });

  it("checks the learning against Atlas's limits before writing, and warns without 'Not FP:'", async () => {
    const tooLong = await submit(
      { body: { ...BODY, learning: { title: "x".repeat(41), text: "y" } } },
      AUTH,
    );
    expect(tooLong.http_response.status).toBe(422);
    expect(atlas.createLearning).not.toHaveBeenCalled();

    atlas.createLearning.mockResolvedValue({
      ok: true,
      status: 201,
      item: { id: "mem_1", title: "t", text: "no exceptions named" },
    });
    api.post.mockResolvedValue(
      reply(201, { success: true, data: { id: "fp_1", warnings: [] } }),
    );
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

  it("keeps an agent_only learning with the entry, never in Atlas", async () => {
    api.post.mockResolvedValue(
      reply(201, {
        success: true,
        data: { id: "fp_1", status: "pending_review" },
      }),
    );

    await submit({ body: { ...BODY, source: "agent_only" } }, AUTH);

    expect(atlas.createLearning).not.toHaveBeenCalled();
    expect(api.post.mock.calls[0][0].body.learning).toEqual(LEARNING);
  });

  it("spends no learning on confirmed_real", async () => {
    api.post.mockResolvedValue(
      reply(201, { success: true, data: { id: "fp_1" } }),
    );
    await submit(
      { body: { ...BODY, verdict: "confirmed_real", learningId: "mem_x" } },
      AUTH,
    );
    expect(atlas.createLearning).not.toHaveBeenCalled();
    const sent = api.post.mock.calls[0][0].body;
    expect(sent).not.toHaveProperty("learning");
    expect(sent.learningId).toBeUndefined();
  });

  it("refuses a learningId that is not one of the user's", async () => {
    atlas.listLearnings.mockResolvedValue([
      { id: "mem_a", title: "a", text: "x" },
    ]);
    const result = await submit(
      { body: { ...BODY, learning: undefined, learningId: "mem_zz" } },
      AUTH,
    );
    expect(result.http_response.status).toBe(422);
    expect(api.post).not.toHaveBeenCalled();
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
    });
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
        data: { groups: [{ learningId: "mem_1", ruleCode: "r", sites: [] }] },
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

  it("warns when an update drops the 'Not FP:' clause", async () => {
    atlas.listLearnings.mockResolvedValue([{ id: "mem_1", ...LEARNING }]);
    atlas.updateLearning.mockResolvedValue({
      ok: true,
      status: 200,
      item: { id: "mem_1", title: "t", text: "all header buttons" },
    });

    const result = await update(
      { path_params: { id: "mem_1" }, body: { text: "all header buttons" } },
      AUTH,
    );

    expect((result.http_response.body as any).data.warnings[0]).toContain(
      "dropped the 'Not FP:' clause",
    );
  });

  it("detaches the entries of a deleted learning", async () => {
    atlas.deleteLearning.mockResolvedValue({ ok: true, status: 204 });
    api.post.mockResolvedValue(
      reply(200, { success: true, data: { detachedEntries: 2 } }),
    );

    const result = await remove({ path_params: { id: "mem_1" } }, AUTH);

    expect(api.post.mock.calls[0][0].url).toContain(
      "/api/fp-memory/v2/learnings/mem_1/detach",
    );
    expect((result.http_response.body as any).data).toMatchObject({
      deleted: "mem_1",
      detachedEntries: 2,
    });
  });
});
