import { beforeEach, describe, expect, it, vi } from "vitest";

// The Atlas memory agent sits behind one endpoint: a request with an entry places a learning,
// one without changes the user's learnings. Until Atlas ships it, a 404 (or any failure) must
// read as "unavailable" so the save falls back to writing the learning as written.

const api = vi.hoisted(() => ({ post: vi.fn() }));
const mint = vi.hoisted(() => vi.fn());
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
  reviseLearnings,
} from "../../src/tools/accessiblity-utils/fp-atlas.js";

const AUTH = { username: "u", password: "k" };
const LEARNING = { title: "t", text: "x. Not FP: y" };
const reply = (status: number, data: unknown) => ({ status, data });

beforeEach(() => {
  vi.resetAllMocks();
  mint.mockResolvedValue("tok");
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
