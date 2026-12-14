import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  afterEach,
} from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { apiClient, DEFAULT_REQUEST_TIMEOUT_MS } from "../../src/lib/apiClient";
import {
  UpstreamScope,
  withUpstreamScope,
} from "../../src/lib/upstream-status";

vi.mock("../../src/config", () => ({
  default: { REMOTE_MCP: false, browserstackLocalOptions: {} },
}));

describe("apiClient request timeout", () => {
  let server: http.Server;
  let base: string;
  const open: http.ServerResponse[] = [];

  beforeAll(async () => {
    // Answers nothing: the headers never arrive.
    server = http.createServer((_req, res) => {
      open.push(res);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const res of open) res.destroy();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  });

  afterEach(() => vi.restoreAllMocks());

  it("gives up on a product that never answers and says which host", async () => {
    const scope: UpstreamScope = {};
    await expect(
      withUpstreamScope(scope, () =>
        apiClient.get({ url: `${base}/silent`, timeout: 200 }),
      ),
    ).rejects.toThrow(/^No answer from 127\.0\.0\.1:\d+ for 0 s$/);
    expect(scope.status).toBe(0);
  });

  it("applies the default timeout when a caller sets none", async () => {
    const instance = (apiClient as any).instance;
    const get = vi
      .spyOn(instance, "get")
      .mockResolvedValue({ status: 200, data: {} } as any);
    const post = vi
      .spyOn(instance, "post")
      .mockResolvedValue({ status: 200, data: {} } as any);

    await apiClient.get({ url: "https://api.browserstack.com/a" });
    await apiClient.post({ url: "https://api.browserstack.com/b", body: {} });
    await apiClient.get({ url: "https://api.browserstack.com/c", timeout: 5 });

    expect(get.mock.calls[0][1]?.timeout).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
    expect(post.mock.calls[0][2]?.timeout).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
    expect(get.mock.calls[1][1]?.timeout).toBe(5);
  });
});
