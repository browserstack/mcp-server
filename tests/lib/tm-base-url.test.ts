import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/lib/apiClient", () => ({
  apiClient: {
    get: vi.fn(),
  },
}));

vi.mock("../../src/logger", () => ({
  default: { error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

// Re-imported per-test by resetting modules so the module-level
// `cachedBaseUrl` and the mocked `appConfig.REMOTE_MCP` stay isolated
// across cases.
async function loadModule(remoteMcp: boolean) {
  vi.resetModules();
  vi.doMock("../../src/config", () => ({
    __esModule: true,
    default: { REMOTE_MCP: remoteMcp },
  }));
  const apiClientMod = await import("../../src/lib/apiClient");
  const tmMod = await import("../../src/lib/tm-base-url");
  return {
    apiClient: apiClientMod.apiClient,
    getTMBaseURL: tmMod.getTMBaseURL,
  };
}

const mockConfig = {
  "browserstack-username": "u",
  "browserstack-access-key": "k",
};

describe("getTMBaseURL — multi-tenant cache discipline", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("stdio mode (REMOTE_MCP=false): caches the discovered base URL across calls", async () => {
    const { apiClient, getTMBaseURL } = await loadModule(false);
    (apiClient.get as any).mockResolvedValueOnce({ ok: true });

    const first = await getTMBaseURL(mockConfig);
    expect(first).toBe("https://test-management.browserstack.com");
    expect(apiClient.get).toHaveBeenCalledTimes(1);

    // Second call must hit the cache; no additional HTTP call.
    const second = await getTMBaseURL(mockConfig);
    expect(second).toBe(first);
    expect(apiClient.get).toHaveBeenCalledTimes(1);
  });

  it("remote mode (REMOTE_MCP=true): never caches, re-discovers each call", async () => {
    const { apiClient, getTMBaseURL } = await loadModule(true);
    // First user — region 1 succeeds on the first URL.
    (apiClient.get as any).mockResolvedValueOnce({ ok: true });
    const userA = await getTMBaseURL(mockConfig);
    expect(userA).toBe("https://test-management.browserstack.com");

    // Second user (different region) — first URL fails, EU succeeds.
    (apiClient.get as any)
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true });
    const userB = await getTMBaseURL(mockConfig);
    expect(userB).toBe("https://test-management-eu.browserstack.com");

    // Three HTTP calls total: one for user A, two for user B.
    // If the cache leaked across users, user B would have been served userA's URL with zero new calls.
    expect(apiClient.get).toHaveBeenCalledTimes(3);
  });
});

describe("getTMBaseURL — failure details", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reports the HTTP status when requests complete (auth/permission failure)", async () => {
    const { apiClient, getTMBaseURL } = await loadModule(false);
    (apiClient.get as any).mockResolvedValue({ ok: false, status: 401 });

    const err = (await getTMBaseURL(mockConfig).catch(
      (e) => e as Error,
    )) as unknown as Error;
    expect(err.message).toMatch(/HTTP 401/);
  });

  it("reports the Node error code when requests never complete (network failure)", async () => {
    const { apiClient, getTMBaseURL } = await loadModule(false);
    (apiClient.get as any).mockRejectedValue(
      Object.assign(new Error("self signed cert"), {
        code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      }),
    );

    const err = (await getTMBaseURL(mockConfig).catch(
      (e) => e as Error,
    )) as unknown as Error;
    expect(err.message).toMatch(/UNABLE_TO_VERIFY_LEAF_SIGNATURE/);
  });

  it("passes through any other status verbatim (not just auth codes)", async () => {
    const { apiClient, getTMBaseURL } = await loadModule(false);
    (apiClient.get as any).mockResolvedValue({ ok: false, status: 503 });

    const err = (await getTMBaseURL(mockConfig).catch(
      (e) => e as Error,
    )) as unknown as Error;
    expect(err.message).toMatch(/HTTP 503/);
  });
});

describe("getTMBaseURL — account region", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function loadWithRegion(region: string | undefined) {
    vi.resetModules();
    vi.doMock("../../src/config", () => ({
      __esModule: true,
      default: { REMOTE_MCP: false },
    }));
    const apiClientMod = await import("../../src/lib/apiClient");
    const tmMod = await import("../../src/lib/tm-base-url");
    const { withAccountRegion } = await import("../../src/lib/region-context");
    return {
      apiClient: apiClientMod.apiClient,
      getTMBaseURL: (config: typeof mockConfig) =>
        withAccountRegion(region as any, () => tmMod.getTMBaseURL(config)),
    };
  }

  it("an EU account uses its host directly, like every other product", async () => {
    const { apiClient, getTMBaseURL } = await loadWithRegion("eu");
    await expect(getTMBaseURL(mockConfig)).resolves.toBe(
      "https://test-management-eu.browserstack.com",
    );
    expect(apiClient.get).not.toHaveBeenCalled();
  });

  it("uses the IN host as given for an IN account", async () => {
    const { apiClient, getTMBaseURL } = await loadWithRegion("in");
    await expect(getTMBaseURL(mockConfig)).resolves.toBe(
      "https://test-management-in.browserstack.com",
    );
    expect(apiClient.get).not.toHaveBeenCalled();
  });

  it.each([undefined, "us", "unknown"])(
    "%s keeps the US → EU → UK → IN → AU probe",
    async (region) => {
      const { apiClient, getTMBaseURL } = await loadWithRegion(region);
      (apiClient.get as any)
        .mockResolvedValueOnce({ ok: false, status: 401 })
        .mockResolvedValueOnce({ ok: true });
      await expect(getTMBaseURL(mockConfig)).resolves.toBe(
        "https://test-management-eu.browserstack.com",
      );
      expect(
        (apiClient.get as any).mock.calls.map(
          (c: any[]) => new URL(c[0].url).host,
        ),
      ).toEqual([
        "test-management.browserstack.com",
        "test-management-eu.browserstack.com",
      ]);
    },
  );
});

describe("getTMBaseURL — socket errors and certificate errors", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const reset = () =>
    Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  const cert = () =>
    Object.assign(new Error("self-signed certificate in certificate chain"), {
      code: "SELF_SIGNED_CERT_IN_CHAIN",
    });

  it("retries a host once when its connection is reset, and uses it if the retry answers", async () => {
    const { apiClient, getTMBaseURL } = await loadModule(false);
    (apiClient.get as any)
      .mockRejectedValueOnce(reset())
      .mockResolvedValueOnce({ ok: true });

    await expect(getTMBaseURL(mockConfig)).resolves.toBe(
      "https://test-management.browserstack.com",
    );
    expect(apiClient.get).toHaveBeenCalledTimes(2);
  });

  it("moves to the next host when the retry is reset too", async () => {
    const { apiClient, getTMBaseURL } = await loadModule(false);
    (apiClient.get as any)
      .mockRejectedValueOnce(reset())
      .mockRejectedValueOnce(reset())
      .mockResolvedValueOnce({ ok: true });

    await expect(getTMBaseURL(mockConfig)).resolves.toBe(
      "https://test-management-eu.browserstack.com",
    );
    expect(apiClient.get).toHaveBeenCalledTimes(3);
  });

  it("does not retry a host that timed out", async () => {
    const { apiClient, getTMBaseURL } = await loadModule(false);
    // axios's own timeout error: code ECONNABORTED.
    (apiClient.get as any)
      .mockRejectedValueOnce(
        Object.assign(new Error("No answer from host for 120 s"), {
          code: "ECONNABORTED",
        }),
      )
      .mockResolvedValueOnce({ ok: true });

    await expect(getTMBaseURL(mockConfig)).resolves.toBe(
      "https://test-management-eu.browserstack.com",
    );
    expect(apiClient.get).toHaveBeenCalledTimes(2);
  });

  it("does not retry a certificate error", async () => {
    const { apiClient, getTMBaseURL } = await loadModule(false);
    (apiClient.get as any)
      .mockRejectedValueOnce(cert())
      .mockResolvedValueOnce({ ok: true });

    await expect(getTMBaseURL(mockConfig)).resolves.toBe(
      "https://test-management-eu.browserstack.com",
    );
    expect(apiClient.get).toHaveBeenCalledTimes(2);
  });

  it("tells the user how to trust their network's certificate when every host fails the TLS check", async () => {
    const { apiClient, getTMBaseURL } = await loadModule(false);
    (apiClient.get as any).mockRejectedValue(cert());

    const err = (await getTMBaseURL(mockConfig).catch((e) => e)) as any;
    expect(err.message).toMatch(
      /^Unable to connect to BrowserStack Test Management/,
    );
    expect(err.message).toMatch(/BROWSERSTACK_LOCAL_OPTION_USECACERTIFICATE/);
    expect(err.message).toMatch(/NODE_EXTRA_CA_CERTS/);
    expect(err.message).toMatch(/SELF_SIGNED_CERT_IN_CHAIN/);
    expect(err.results).toHaveLength(5);
    expect(
      err.results.every(
        (r: any) => r.status === 0 && r.code === "SELF_SIGNED_CERT_IN_CHAIN",
      ),
    ).toBe(true);
  });

  it("keeps the certificate hint out when only some hosts fail the TLS check", async () => {
    const { apiClient, getTMBaseURL } = await loadModule(false);
    (apiClient.get as any)
      .mockRejectedValueOnce(cert())
      .mockResolvedValue({ ok: false, status: 401 });

    const err = (await getTMBaseURL(mockConfig).catch((e) => e)) as Error;
    expect(err.message).not.toMatch(/NODE_EXTRA_CA_CERTS/);
  });
});
