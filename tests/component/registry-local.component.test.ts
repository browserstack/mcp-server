/**
 * Component tests: invokeCapability for a capability this server runs itself (served_by "mcp").
 * web_accessibility's false-positive memory is read by a local handler, not by an HTTP call
 * to the capability's own path. The meta test allows one spec per tool, and the
 * invokeCapability spec covers an endpoint capability, so this path has its own file.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("../../src/lib/instrumentation.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  trackMCP: vi.fn(),
}));

import { http, HttpResponse } from "msw";
import type { GrrRegion } from "../../src/lib/region-context.js";
import { EU_HOST } from "./harness/cases.js";
import {
  recordedCalls,
  resetMsw,
  startMsw,
  stopMsw,
  unhandledRequests,
} from "./harness/msw.js";
import { callTool } from "./harness/run.js";
import { COMPONENT_ACCESS_KEY, startServer } from "./harness/server.js";

const MEMORY =
  /^https:\/\/api-accessibility(-eu|-in|-au)?\.browserstack\.com\/api\/fp-memory\/v2\/memory(\?.*)?$/;

const ARGS = {
  name: "get_false_positive_memory",
  product: "web_accessibility",
  query: { ruleCodes: "image-alt" },
};

beforeAll(startMsw);
afterAll(stopMsw);
afterEach(() => resetMsw());

async function invoke(region: GrrRegion, status = 200) {
  const server = await startServer({ profile: "local-US", region });
  try {
    resetMsw([
      http.get(MEMORY, () =>
        HttpResponse.json(
          status === 200
            ? {
                success: true,
                data: {
                  groupMemory: false,
                  groups: [
                    {
                      id: "fp-1",
                      ruleCode: "image-alt",
                      note: "Remote note 4c7",
                      savedByYou: false,
                    },
                  ],
                },
              }
            : { success: false, error: "Remote failure 5e1" },
          { status },
        ),
      ),
    ]);
    const out = await callTool(server.client, "invokeCapability", ARGS);
    return { out, calls: recordedCalls(), unhandled: unhandledRequests() };
  } finally {
    await server.close();
  }
}

describe("invokeCapability: a capability served by this server (local handler)", () => {
  it("reads the memory from the Accessibility host, not from the capability path", async () => {
    const { out, calls, unhandled } = await invoke("us");
    expect(unhandled).toEqual([]);
    expect(out.threw).toBe(false);
    expect(out.isError).toBe(false);
    expect(out.text).toMatch(/"ok":true/);
    expect(out.text).toContain("Remote note 4c7");
    expect(out.text).not.toContain(COMPONENT_ACCESS_KEY);
    expect(
      calls.map((c) => `${c.method} ${c.url.host}${c.url.pathname}`),
    ).toEqual([
      "GET api-accessibility.browserstack.com/api/fp-memory/v2/memory",
    ]);
    expect(calls[0].url.searchParams.get("ruleCodes")).toBe("image-alt");
  });

  it("sends an EU account's read to the EU host", async () => {
    const { out, calls } = await invoke("eu");
    expect(out.isError).toBe(false);
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c.url.host).toMatch(EU_HOST);
  });

  // fp-memory-actions.ts passThrough: any 5xx becomes a 503 that asks for a retry, and the
  // upstream body is not shown.
  it("turns an upstream 500 into a 503 retry, without the access key or a stack", async () => {
    const { out } = await invoke("us", 500);
    expect(out.threw).toBe(false);
    expect(out.text).toMatch(/"ok":false/);
    expect(out.text).toMatch(/"status":503/);
    expect(out.text).toMatch(/could not be read .* Retry\./);
    expect(out.text).not.toContain("Remote failure 5e1");
    expect(out.text).not.toContain(COMPONENT_ACCESS_KEY);
    expect(out.text).not.toMatch(/\n\s+at .+:\d+:\d+/);
  });

  // Known issue, the same as in the invokeCapability spec: ok:false comes back without
  // isError. This pins the bug's exact symptom, so it turns red when the bug is fixed
  // (then expect isError true), and not on an unrelated break.
  it("known issue: an upstream 500 comes back without isError", async () => {
    const { out } = await invoke("us", 500);
    expect(out.threw).toBe(false);
    expect(out.text).toMatch(/"ok":false/);
    expect(out.isError).toBe(false);
  });
});
