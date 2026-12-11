import { beforeEach, describe, expect, it, vi } from "vitest";

// The Atlas memory agent sits behind one endpoint: a request with an entry places a learning,
// one without changes the user's learnings. Until Atlas ships it, a 404 (or any failure) must
// read as "unavailable" so the save falls back to writing the learning as written.

const api = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));
const mint = vi.hoisted(() => vi.fn());
const transport = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/central-oauth.js", () => ({
  fetchTokenTransport: transport,
}));
vi.mock("../../src/lib/apiClient.js", () => ({ apiClient: api }));
vi.mock("../../src/tools/ask-browserstack/central-oauth.js", () => ({
  mintCentralToken: mint,
}));
vi.mock("../../src/tools/ask-browserstack/config.js", () => ({
  atlasBaseUrl: () => "https://atlas.test",
  authTokenUrl: () => "https://auth.test",
}));

import {
  placeLearning,
  readTeamLearnings,
  reviseLearnings,
} from "../../src/tools/accessiblity-utils/fp-atlas.js";

const AUTH = { username: "u", password: "k" };
const LEARNING = { title: "t", text: "x. Not FP: y" };
const reply = (status: number, data: unknown) => ({ status, data });

beforeEach(() => {
  vi.resetAllMocks();
  mint.mockResolvedValue("tok");
  transport.mockReturnValue("transport");
});

describe("minting the user's token for Atlas", () => {
  it("gives the mint the Atlas read's budget, not the 15s default", async () => {
    // On a report the mint sits between the accessibility read and the Atlas read: a slow
    // auth must not hold the issues back.
    api.get.mockResolvedValue(reply(200, { items: [] }));
    await readTeamLearnings(AUTH, ["mem_a"]);
    expect(transport).toHaveBeenCalledWith(8_000);
    expect(mint.mock.calls[0][2]).toBe("transport");
  });
});

describe("the Atlas memory agent endpoint", () => {
  it("places a learning: one endpoint, with the entry", async () => {
    api.post.mockResolvedValue(
      reply(200, {
        action: "merge",
        item: { id: "mem_a", ...LEARNING },
      }),
    );

    const placed = await placeLearning(AUTH, {
      learning: LEARNING,
      notes: "n",
      source: "stated",
      entry: { ruleCode: "r" },
      usage: [],
    });

    const call = api.post.mock.calls[0][0];
    expect(call.url).toBe("https://atlas.test/api/memory/place");
    expect(call.headers).toEqual({ Authorization: "Bearer tok" });
    expect(call.body).toMatchObject({
      product: "a11y",
      agent: "fp-review",
      entry: { ruleCode: "r" },
    });
    expect(placed).toEqual({
      kind: "placed",
      action: "merge",
      item: { id: "mem_a", ...LEARNING },
      reason: undefined,
    });
  });

  it("reads none, ask, a refusal, and anything else as unavailable", async () => {
    const place = () =>
      placeLearning(AUTH, {
        learning: LEARNING,
        notes: "",
        source: "stated",
        entry: {},
        usage: [],
      });
    api.post.mockResolvedValueOnce(reply(200, { action: "none" }));
    expect((await place()).kind).toBe("none");
    api.post.mockResolvedValueOnce(
      reply(200, { action: "ask", question: "Which holds?" }),
    );
    expect(await place()).toEqual({ kind: "ask", question: "Which holds?" });
    api.post.mockResolvedValueOnce(
      reply(422, { error: { message: "looks like a credential" } }),
    );
    expect(await place()).toEqual({
      kind: "refused",
      message: "looks like a credential",
    });
    api.post.mockResolvedValueOnce(reply(404, { error: "not found" }));
    expect((await place()).kind).toBe("unavailable");
    api.post.mockResolvedValueOnce(reply(200, { action: "bogus" }));
    expect((await place()).kind).toBe("unavailable");
    api.post.mockRejectedValueOnce(new Error("ECONNRESET"));
    expect(await place()).toEqual({
      kind: "unavailable",
      status: 0,
      message: "ECONNRESET",
    });
  });

  it("changes learnings through the same endpoint, without an entry", async () => {
    api.post.mockResolvedValue(
      reply(200, {
        changes: [
          { op: "update", id: "mem_a", title: "t2", text: "x2. Not FP: y" },
          // Site changes are no longer Atlas's: dropped if it ever sends one.
          { op: "removeSites", id: "mem_a", sites: ["shop.example"] },
          { op: "rename", id: "mem_a" },
        ],
        summary: "Narrowed it.",
      }),
    );

    const revision = await reviseLearnings(AUTH, {
      brief: "no longer on shop",
      usage: [],
    });

    const call = api.post.mock.calls[0][0];
    expect(call.url).toBe("https://atlas.test/api/memory/place");
    expect(call.body).not.toHaveProperty("entry");
    expect(revision).toEqual({
      kind: "done",
      changes: [
        { op: "update", id: "mem_a", title: "t2", text: "x2. Not FP: y" },
      ],
      summary: "Narrowed it.",
    });

    api.post.mockResolvedValueOnce(reply(501, {}));
    expect(
      (await reviseLearnings(AUTH, { brief: "forget it", usage: [] })).kind,
    ).toBe("unavailable");
  });

  it("drops a change whose op is not a plain update or delete string", async () => {
    // String(["delete"]) is "delete": an array must not pass as one and skip the detach.
    api.post.mockResolvedValue(
      reply(200, {
        changes: [
          { op: ["delete"], id: "mem_a" },
          { op: "delete", id: "mem_b" },
        ],
      }),
    );
    const revision = await reviseLearnings(AUTH, { brief: "forget", usage: [] });
    expect(revision).toMatchObject({
      kind: "done",
      changes: [{ op: "delete", id: "mem_b" }],
    });
  });

  it("mints one token per request, and a new one for the next request", async () => {
    api.post.mockResolvedValue(reply(200, { action: "none" }));
    const request = { username: "u", password: "k" };
    const place = (auth: typeof AUTH) =>
      placeLearning(auth, {
        learning: LEARNING,
        notes: "",
        source: "stated",
        entry: {},
        usage: [],
      });

    await place(request);
    await place(request);
    expect(mint).toHaveBeenCalledTimes(1);

    await place({ username: "u", password: "k" });
    expect(mint).toHaveBeenCalledTimes(2);
  });
});

describe("group memory", () => {
  it("reads teammates' learnings by id, keeping only the ids asked for", async () => {
    api.get.mockResolvedValue({
      status: 200,
      ok: true,
      data: {
        items: [
          { id: "mem_b", title: "t", text: "x", author: 102 },
          { id: "mem_other", title: "o", text: "o" },
        ],
      },
    });

    const team = await readTeamLearnings(AUTH, ["mem_b", "mem_b", "mem_c"]);

    const sent = new URL(api.get.mock.calls[0][0].url);
    expect(sent.origin + sent.pathname).toBe("https://atlas.test/api/memory");
    expect(Object.fromEntries(sent.searchParams)).toEqual({
      product: "a11y",
      agent: "fp-review",
      ids: "mem_b,mem_c",
    });
    expect(api.post).not.toHaveBeenCalled();
    expect([...team!.entries()]).toEqual([
      ["mem_b", { id: "mem_b", title: "t", text: "x", userId: "102" }],
    ]);
  });

  it("reads more than TEAM_READ_MAX ids in batches, so none is taken for deleted", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `mem_${i}`);
    const asked = (url: string) =>
      new URL(url).searchParams.get("ids")!.split(",");
    api.get.mockImplementation(async ({ url }) => ({
      status: 200,
      ok: true,
      data: {
        items: asked(url).map((id) => ({ id, title: "t", text: "x" })),
      },
    }));

    const team = await readTeamLearnings(AUTH, ids);

    expect(api.get).toHaveBeenCalledTimes(2);
    expect(asked(api.get.mock.calls[0][0].url)).toHaveLength(50);
    expect(asked(api.get.mock.calls[1][0].url)).toHaveLength(10);
    expect(team!.size).toBe(60);
  });

  it("is undefined when one batch cannot be read", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `mem_${i}`);
    api.get
      .mockResolvedValueOnce({ status: 200, ok: true, data: { items: [] } })
      .mockResolvedValueOnce({ status: 503, ok: false, data: {} });

    expect(await readTeamLearnings(AUTH, ids)).toBeUndefined();
  });

  it("asks nothing for no ids, and is undefined when Atlas cannot be read", async () => {
    expect(await readTeamLearnings(AUTH, [])).toEqual(new Map());
    expect(api.get).not.toHaveBeenCalled();

    api.get.mockResolvedValue({ status: 404, ok: false, data: {} });
    expect(await readTeamLearnings(AUTH, ["mem_b"])).toBeUndefined();
    api.get.mockRejectedValue(new Error("timeout"));
    expect(await readTeamLearnings(AUTH, ["mem_b"])).toBeUndefined();
  });

  it("sends teammates' learnings to place, and reads the ones an ask contradicts", async () => {
    api.post.mockResolvedValue(
      reply(200, {
        action: "ask",
        question: "Dev B says these are real?",
        conflictsWith: ["mem_b", 7],
      }),
    );

    const placed = await placeLearning(AUTH, {
      learning: LEARNING,
      notes: "",
      source: "stated",
      entry: {},
      usage: [],
      teammates: [{ id: "mem_b", savedBy: "Dev B" }],
      overrides: [],
    });

    expect(api.post.mock.calls[0][0].body).toMatchObject({
      teammates: [{ id: "mem_b", savedBy: "Dev B" }],
      overrides: [],
    });
    expect(placed).toEqual({
      kind: "ask",
      question: "Dev B says these are real?",
      conflictsWith: ["mem_b"],
    });
  });
});
