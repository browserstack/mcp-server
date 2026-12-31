import { beforeEach, describe, expect, it, vi } from "vitest";

// Scan names: central-scanner refuses any character outside a short list (and "--"), and
// agents name scans after page titles and paths. 21 scans in a week failed on that.
// Failed runs: the result said only "The dashboard says why".

const m = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));

vi.mock("../../src/lib/apiClient.js", () => ({ apiClient: { post: m.post, get: m.get } }));
vi.mock("../../src/lib/local.js", () => ({
  isLocalURL: () => false,
  ensureLocalBinarySetup: vi.fn(),
  killExistingBrowserStackLocalProcesses: vi.fn(),
}));
vi.mock("../../src/config.js", () => ({
  default: { REMOTE_MCP: false, USE_OWN_LOCAL_BINARY_PROCESS: false },
}));
vi.mock("../../src/logger.js", () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

async function scannerModule() {
  return vi.importActual<typeof import("../../src/tools/accessiblity-utils/scanner.js")>(
    "../../src/tools/accessiblity-utils/scanner.js",
  );
}

async function scanner() {
  const { AccessibilityScanner } = await scannerModule();
  const s = new AccessibilityScanner();
  s.setAuth({ username: "u", password: "p" });
  return s;
}

// The rule central-scanner applies (lib/util.rb validate_project_name).
const ALLOWED = /^[A-Za-z0-9_:*.@!$\s\-'{}[\](]*$/;

describe("cleanScanName", () => {
  it.each([
    ["Checkout / Cart | Prod", "Checkout - Cart - Prod"],
    ["Home (v2)", "Home [v2]"],
    ["Café, menu & more", "Cafe - menu - more"],
    ["docs/getting-started", "docs-getting-started"],
    ["release--candidate", "release-candidate"],
    ["50% off; today?", "50 - off - today"],
    ['Say "hi"', "Say - hi"],
    ["  Checkout  page\tone ", "Checkout page one"],
    ["Already-valid name_1.2:*@!$ {x} [y]", "Already-valid name_1.2:*@!$ {x} [y]"],
  ])("cleans %j to %j", async (name, cleaned) => {
    const { cleanScanName } = await scannerModule();
    expect(cleanScanName(name, "site.example")).toBe(cleaned);
  });

  it("falls back to the given name when nothing usable is left", async () => {
    const { cleanScanName } = await scannerModule();
    expect(cleanScanName("日本語のページ", "www.example.jp")).toBe("www.example.jp");
    expect(cleanScanName("/// | ///", "site.example")).toBe("site.example");
  });

  it("only ever gives a name the API takes, within 255 characters", async () => {
    const { cleanScanName } = await scannerModule();
    for (const name of [
      "a".repeat(400),
      "x/".repeat(200),
      "Ünïcödé — test (draft) #3 <b>bold</b> `code` \\path\\ \"q\" 'a' & | ; > < ? % , \n end",
    ]) {
      const cleaned = cleanScanName(name, "site.example");
      expect(cleaned).toMatch(ALLOWED);
      expect(cleaned).not.toContain("--");
      expect(cleaned.length).toBeLessThanOrEqual(255);
      expect(cleaned).toMatch(/[A-Za-z0-9]/);
    }
  });
});

describe("AccessibilityScanner.startScan names", () => {
  beforeEach(() => {
    vi.resetModules();
    m.post.mockReset();
    m.post.mockResolvedValue({ data: { success: true, data: { id: "1", scanRunId: "2" } } });
  });

  it("sends a cleaned name and says the name changed", async () => {
    const started = await (await scanner()).startScan("Checkout / Cart", ["https://shop.example/"]);

    expect(m.post.mock.calls[0][0].body.name).toBe("Checkout - Cart");
    expect(started).toMatchObject({ scanName: "Checkout - Cart", nameChanges: ["characters"] });
  });

  it("sends a valid name unchanged and reports no change", async () => {
    const started = await (await scanner()).startScan("checkout", ["https://shop.example/"]);

    expect(m.post.mock.calls[0][0].body.name).toBe("checkout");
    expect(started).not.toHaveProperty("scanName");
    expect(started).not.toHaveProperty("nameChanges");
  });

  it("timestamps the cleaned name when it is taken too", async () => {
    m.post
      .mockRejectedValueOnce({ response: { status: 422, data: { message: "A scan with the provided name already exists" } } })
      .mockResolvedValueOnce({ data: { success: true, data: { id: "1", scanRunId: "2" } } });

    const started = await (await scanner()).startScan("Checkout / Cart", ["https://shop.example/"]);

    const renamed = m.post.mock.calls[1][0].body.name;
    expect(renamed).toMatch(/^Checkout - Cart \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC$/);
    expect(started).toMatchObject({ scanName: renamed, nameChanges: ["characters", "taken"] });
  });
});

describe("AccessibilityScanner.failureDetails", () => {
  beforeEach(() => {
    vi.resetModules();
    m.get.mockReset();
  });

  const ok = (data: unknown) => ({ ok: true, data: { success: true, data } });
  const list = (lastScanDetails: unknown) =>
    ok({ scans: [{ id: 7, lastScanDetails }, { id: 8, lastScanDetails: { scanRunId: 2, error: "other scan" } }] });
  const logs = ok({
    urlCount: 3,
    scanLogs: [
      { pageUrl: "https://site.example/", description: "Scan complete", status: "success", error: null },
      { pageUrl: "https://site.example/a", description: "[HTTP 403] Forbidden", status: "failure", error: null },
      { pageUrl: "https://site.example/b", description: "Redirected", status: "redirect", error: "too many hops", finalRedirectUrl: "https://site.example/c" },
    ],
  });
  function route(listResp: unknown, logsResp: unknown) {
    m.get.mockImplementation(async ({ url }: { url: string }) =>
      url.endsWith("/scan_logs") ? logsResp : listResp,
    );
  }

  it("gives the run's reason and each page that did not scan", async () => {
    route(list({ scanRunId: 2, error: "The requested page is not reachable" }), logs);

    const details = await (await scanner()).failureDetails("7", "2");

    expect(details.reason).toBe("The requested page is not reachable");
    expect(details.pages).toEqual([
      { pageUrl: "https://site.example/a", status: "failure", reason: "[HTTP 403] Forbidden" },
      { pageUrl: "https://site.example/b", status: "redirect", reason: "Redirected; too many hops; redirected to https://site.example/c" },
    ]);
    expect(m.get.mock.calls.map(([o]) => o.url)).toContain(
      "https://api-accessibility.browserstack.com/api/website-scanner/v1/scans/7/scan_runs/2/scan_logs",
    );
  });

  it("takes no reason from another run of the scan", async () => {
    route(list({ scanRunId: 1, error: "an older run's reason" }), logs);

    expect((await (await scanner()).failureDetails("7", "2")).reason).toBeUndefined();
  });

  it("gives nothing, rather than an error, when the reads fail", async () => {
    m.get.mockRejectedValue(new Error("network down"));
    await expect((await scanner()).failureDetails("7", "2")).resolves.toEqual({ pages: [] });

    route({ ok: false, data: {} }, { ok: false, data: {} });
    await expect((await scanner()).failureDetails("7", "2")).resolves.toEqual({ pages: [] });
  });

  // A failed run first carries the scanner's general message; the real reason replaces it
  // a few seconds later, once the run's session log has been read.
  describe("for a run that has just failed", () => {
    const GENERAL = "Something went wrong. Please contact support if the issue persists";
    const REAL = "The requested page is not reachable. Please ensure the domain is accessible";

    beforeEach(() => {
      vi.useFakeTimers();
      return () => vi.useRealTimers();
    });

    function reasons(...errors: string[]) {
      let read = 0;
      m.get.mockImplementation(async ({ url }: { url: string }) =>
        url.endsWith("/scan_logs")
          ? logs
          : list({ scanRunId: 2, error: errors[Math.min(read++, errors.length - 1)] }),
      );
    }
    const listReads = () =>
      m.get.mock.calls.filter(([o]) => !o.url.endsWith("/scan_logs")).length;

    async function details(justFailed?: boolean) {
      const read = (await scanner()).failureDetails("7", "2", justFailed);
      await vi.runAllTimersAsync();
      return read;
    }

    it("reads the reason again until the real one is there", async () => {
      reasons(GENERAL, GENERAL, REAL);
      const found = await details(true);
      expect(found.reason).toBe(REAL);
      expect(found.pages).toHaveLength(2);
      expect(listReads()).toBe(3);
    });

    it("keeps the general reason when no other one comes", async () => {
      reasons(GENERAL);
      expect((await details(true)).reason).toBe(GENERAL);
      expect(listReads()).toBe(5);
    });

    it("keeps the general reason when a later read fails", async () => {
      let read = 0;
      m.get.mockImplementation(async ({ url }: { url: string }) => {
        if (url.endsWith("/scan_logs")) return logs;
        if (read++) throw new Error("network down");
        return list({ scanRunId: 2, error: GENERAL });
      });
      expect((await details(true)).reason).toBe(GENERAL);
    });

    it("does not wait when the first reason names a code", async () => {
      reasons(`${GENERAL}, script_timeout_error`, REAL);
      expect((await details(true)).reason).toBe(`${GENERAL}, script_timeout_error`);
      expect(listReads()).toBe(1);
    });

    it("does not wait for a run that failed earlier", async () => {
      reasons(GENERAL, REAL);
      expect((await details()).reason).toBe(GENERAL);
      expect(listReads()).toBe(1);
    });

    // The first read can give nothing at all: the list read failed, or the list's last run
    // is still the one before.
    it("reads the reason again when the first read failed", async () => {
      let read = 0;
      m.get.mockImplementation(async ({ url }: { url: string }) => {
        if (url.endsWith("/scan_logs")) return logs;
        return read++ ? list({ scanRunId: 2, error: REAL }) : { ok: false, data: {} };
      });
      expect((await details(true)).reason).toBe(REAL);
      expect(listReads()).toBe(2);
    });

    it("reads the reason again when the list does not have this run yet", async () => {
      let read = 0;
      m.get.mockImplementation(async ({ url }: { url: string }) => {
        if (url.endsWith("/scan_logs")) return logs;
        return list(read++ ? { scanRunId: 2, error: REAL } : { scanRunId: 1, error: "an older run" });
      });
      expect((await details(true)).reason).toBe(REAL);
      expect(listReads()).toBe(2);
    });

    it("gives no reason when none ever comes", async () => {
      reasons("");
      const found = await details(true);
      expect(found).not.toHaveProperty("reason");
      expect(found.pages).toHaveLength(2);
      expect(listReads()).toBe(5);
    });

    it("does not wait for a missing reason on a run that failed earlier", async () => {
      reasons("", REAL);
      expect(await details()).not.toHaveProperty("reason");
      expect(listReads()).toBe(1);
    });
  });
});
