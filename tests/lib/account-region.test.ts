import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.unmock("../../src/lib/account-region.js");

// A plain function rather than vi.fn: vitest fails a test whose cleared vi.fn returned a
// rejected promise, even when the code under test handles it.
let mintImpl: () => Promise<string> = async () => "";
const mintCalls: unknown[] = [];
vi.mock("../../src/lib/central-oauth.js", async (importOriginal) => ({
  CentralAuthError: (await importOriginal<any>()).CentralAuthError,
  mintCentralToken: (options: unknown) => {
    mintCalls.push(options);
    return mintImpl();
  },
  fetchTokenTransport: () => "transport",
}));
// Hosts whose probe accepts the account; none unless a test says otherwise. Others
// answer probeStatus.
let probeAccepts = new Set<string>();
let probeStatus = 401;
const probedUrls: string[] = [];
vi.mock("../../src/lib/apiClient.js", () => ({
  apiClient: {
    get: async ({ url }: { url: string }) => {
      probedUrls.push(url);
      const ok = [...probeAccepts].some((host) => url.startsWith(host));
      return { ok, status: ok ? 200 : probeStatus };
    },
  },
}));
vi.mock("../../src/logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  accountRegion,
  PROBED_TTL_MS,
  regionFromToken,
  regionLookup,
  REGION_TTL_MS,
  RETRY_AFTER_MS,
} from "../../src/lib/account-region.js";

const settleLookups = () => new Promise((resolve) => setImmediate(resolve));

const tokenWith = (user: unknown) =>
  `h.${Buffer.from(JSON.stringify({ user })).toString("base64url")}.s`;

// Lookups are kept per account, so each test uses an account of its own.
let accounts = 0;
const config = (username = `user-${++accounts}`) => ({
  "browserstack-username": username,
  "browserstack-access-key": "key",
});

describe("regionFromToken", () => {
  it.each(["eu", "uk", "in", "au", "us"])("reads the %s region", (region) => {
    expect(
      regionFromToken(tokenWith({ grr: { region, to_be_ignored: {} } })),
    ).toBe(region);
  });

  it.each([
    ["no grr claim", {}],
    ["a null grr claim", { grr: null }],
    ["an empty region", { grr: { region: "" } }],
  ])("treats %s as a US account", (_, user) => {
    expect(regionFromToken(tokenWith(user))).toBe("us");
  });

  it("reads a region in any case", () => {
    expect(regionFromToken(tokenWith({ grr: { region: "EU" } }))).toBe("eu");
  });

  it("does not guess at a region it does not know", () => {
    expect(regionFromToken(tokenWith({ grr: { region: "apac" } }))).toBe(
      "unknown",
    );
  });
});

const failAuth = () => {
  mintImpl = async () => {
    throw new Error("auth could not be reached");
  };
};

const US_TM = "https://test-management.browserstack.com";
const EU_TM = "https://test-management-eu.browserstack.com";
const IN_TM = "https://test-management-in.browserstack.com";
const UK_TM = "https://test-management-uk.browserstack.com";
const AU_TM = "https://test-management-au.browserstack.com";

describe("accountRegion", () => {
  beforeEach(() => {
    mintCalls.length = 0;
    probedUrls.length = 0;
    probeAccepts = new Set();
    probeStatus = 401;
  });

  it("looks up nothing without credentials", () => {
    expect(accountRegion(undefined)).toBeUndefined();
    expect(
      accountRegion({
        "browserstack-username": "",
        "browserstack-access-key": "",
      }),
    ).toBeUndefined();
    expect(mintCalls).toHaveLength(0);
  });

  it("mints a user profile token with the config's credentials", async () => {
    mintImpl = async () => tokenWith({ grr: { region: "eu" } });
    expect(await accountRegion(config("user"))).toBe("eu");
    expect(mintCalls).toEqual([
      expect.objectContaining({
        url: "https://auth.browserstack.com/oauth2/v2/token",
        scope: "oauth_user_profile",
        credentials: { username: "user", accessKey: "key" },
        cacheEnabled: false,
      }),
    ]);
  });

  it("looks up once per account and answers directly once known", async () => {
    mintImpl = async () => tokenWith({ grr: { region: "in" } });
    const cfg = config();
    const first = accountRegion(cfg);
    expect(first).toBeInstanceOf(Promise);
    expect(await first).toBe("in");
    expect(accountRegion(cfg)).toBe("in");
    expect(mintCalls).toHaveLength(1);
  });

  it("shares one lookup between configs for the same account", async () => {
    mintImpl = async () => tokenWith({ grr: { region: "eu" } });
    const [a, b] = [config("shared"), config("shared")];
    const [first, second] = await Promise.all([
      accountRegion(a),
      accountRegion(b),
    ]);
    expect([first, second, accountRegion(config("shared"))]).toEqual([
      "eu",
      "eu",
      "eu",
    ]);
    expect(mintCalls).toHaveLength(1);
  });

  it("looks up each account on its own", async () => {
    const tokens = [tokenWith({ grr: { region: "eu" } }), tokenWith({})];
    mintImpl = async () => tokens.shift()!;
    expect(await accountRegion(config())).toBe("eu");
    expect(await accountRegion(config())).toBe("us");
    expect(mintCalls).toHaveLength(2);
  });

  it("probes US first when auth can't answer", async () => {
    failAuth();
    probeAccepts = new Set([US_TM]);
    expect(await accountRegion(config())).toBe("us");
    expect(probedUrls).toEqual([`${US_TM}/api/v2/projects/`]);
  });

  it.each([
    ["eu", EU_TM, 2],
    ["uk", UK_TM, 3],
    ["in", IN_TM, 4],
    ["au", AU_TM, 5],
  ])(
    "finds a %s account on its host after US refuses it",
    async (region, host, probes) => {
      failAuth();
      probeAccepts = new Set([host]);
      expect(await accountRegion(config())).toBe(region);
      expect(probedUrls).toHaveLength(probes);
    },
  );

  it("probes when auth names a region it does not know", async () => {
    mintImpl = async () => tokenWith({ grr: { region: "apac" } });
    probeAccepts = new Set([EU_TM]);
    expect(await accountRegion(config())).toBe("eu");
  });

  it.each([
    ["refused_scope", 400],
    ["refused_credentials", 401],
  ] as const)(
    "lets credentials every host rejects reach the product (%s)",
    async (kind, status) => {
      const { CentralAuthError } =
        await import("../../src/lib/central-oauth.js");
      mintImpl = async () => {
        throw new CentralAuthError(kind, status, "oauth_user_profile");
      };
      expect(await accountRegion(config())).toBe("us");
      expect(probedUrls).toHaveLength(5);
    },
  );

  it("keeps the region unknown when auth refuses and a host answers 500", async () => {
    const { CentralAuthError } = await import("../../src/lib/central-oauth.js");
    mintImpl = async () => {
      throw new CentralAuthError("refused_scope", 400, "oauth_user_profile");
    };
    probeStatus = 500;
    expect(await accountRegion(config())).toBe("unknown");
  });

  // An account auth places in a region this server does not know, with no Test
  // Management plan: every host answers 402 or 403. Nothing about the lookup can
  // change, so the default host gets the call and the product answers for itself.
  it.each([402, 403])(
    "lets an account every host refuses (%s) reach the product when auth names a region it does not know",
    async (status) => {
      mintImpl = async () => tokenWith({ grr: { region: "apac" } });
      probeStatus = status;
      expect(await accountRegion(config())).toBe("us");
      expect(probedUrls).toHaveLength(5);
    },
  );

  it("still finds the region by probing when auth refuses", async () => {
    const { CentralAuthError } = await import("../../src/lib/central-oauth.js");
    mintImpl = async () => {
      throw new CentralAuthError("refused_scope", 400, "oauth_user_profile");
    };
    probeAccepts = new Set([EU_TM]);
    expect(await accountRegion(config())).toBe("eu");
  });

  it("does not probe when auth answers", async () => {
    mintImpl = async () => tokenWith({});
    expect(await accountRegion(config())).toBe("us");
    expect(probedUrls).toHaveLength(0);
  });

  it("answers unknown when the lookup fails", async () => {
    mintImpl = async () => {
      throw new Error("auth could not be reached");
    };
    expect(await accountRegion(config())).toBe("unknown");
  });

  describe("regionLookup", () => {
    const refuseWith = async (kind: any, status: number) => {
      const { CentralAuthError } =
        await import("../../src/lib/central-oauth.js");
      mintImpl = async () => {
        throw new CentralAuthError(kind, status, "oauth_user_profile");
      };
    };
    const lookedUp = async () => {
      const cfg = config();
      await accountRegion(cfg);
      return regionLookup(cfg);
    };

    it("knows nothing before a lookup or without a config", () => {
      expect(regionLookup(config())).toBeUndefined();
      expect(regionLookup(undefined)).toBeUndefined();
    });

    it("reports a region read from the token", async () => {
      mintImpl = async () => tokenWith({ grr: { region: "eu" } });
      expect(await lookedUp()).toEqual({ source: "token" });
    });

    it.each([
      ["unreachable", 0],
      ["server_error", 503],
      ["refused_scope", 400],
      ["refused_credentials", 401],
    ])("reports a probe that covered for a %s token", async (kind, status) => {
      await refuseWith(kind, status);
      probeAccepts = new Set([EU_TM]);
      expect(await lookedUp()).toEqual({ source: "probe", authFailure: kind });
    });

    it("calls a token it cannot read unusable", async () => {
      mintImpl = async () => "not-a-jwt";
      probeAccepts = new Set([US_TM]);
      expect(await lookedUp()).toEqual({
        source: "probe",
        authFailure: "unusable",
      });
    });

    it("reports no auth failure when auth names a region it does not know", async () => {
      mintImpl = async () => tokenWith({ grr: { region: "apac" } });
      probeAccepts = new Set([EU_TM]);
      expect(await lookedUp()).toEqual({ source: "probe" });
    });

    it("reports the default host used when every host refuses", async () => {
      await refuseWith("refused_credentials", 401);
      expect(await lookedUp()).toEqual({
        source: "fallback",
        authFailure: "refused_credentials",
      });
    });

    it("has no source when nothing found the region", async () => {
      await refuseWith("unreachable", 0);
      expect(await lookedUp()).toEqual({ authFailure: "unreachable" });
    });
  });

  describe("after a failed lookup", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-29T10:00:00Z"));
    });
    afterEach(() => vi.useRealTimers());

    it("answers unknown without looking up again until the retry delay", async () => {
      mintImpl = async () => {
        throw new Error("auth could not be reached");
      };
      const cfg = config();
      expect(await accountRegion(cfg)).toBe("unknown");
      vi.advanceTimersByTime(RETRY_AFTER_MS - 1);
      expect(accountRegion(cfg)).toBe("unknown");
      expect(mintCalls).toHaveLength(1);
    });

    it("asks auth again sooner for a region found by probing", async () => {
      failAuth();
      probeAccepts = new Set([EU_TM]);
      const cfg = config();
      expect(await accountRegion(cfg)).toBe("eu");
      vi.advanceTimersByTime(PROBED_TTL_MS - 1);
      expect(accountRegion(cfg)).toBe("eu");
      expect(mintCalls).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(accountRegion(cfg)).toBe("eu");
      expect(mintCalls).toHaveLength(2);
    });

    it("keeps the last known region when a refresh fails", async () => {
      mintImpl = async () => tokenWith({ grr: { region: "eu" } });
      const cfg = config();
      expect(await accountRegion(cfg)).toBe("eu");

      mintImpl = async () => {
        throw new Error("auth could not be reached");
      };
      vi.advanceTimersByTime(REGION_TTL_MS);
      expect(accountRegion(cfg)).toBe("eu");
      await settleLookups();
      expect(accountRegion(cfg)).toBe("eu");
      expect(mintCalls).toHaveLength(2);
      expect(regionLookup(cfg)).toEqual({
        source: "token",
        authFailure: "unusable",
      });

      mintImpl = async () => tokenWith({});
      vi.advanceTimersByTime(RETRY_AFTER_MS);
      expect(accountRegion(cfg)).toBe("eu");
      await settleLookups();
      expect(accountRegion(cfg)).toBe("us");
      expect(mintCalls).toHaveLength(3);
      expect(regionLookup(cfg)).toEqual({ source: "token" });
    });

    it("sends an unrecognised region every host refuses to the default host, then asks again", async () => {
      mintImpl = async () => tokenWith({ grr: { region: "apac" } });
      const cfg = config();
      expect(await accountRegion(cfg)).toBe("us");
      vi.advanceTimersByTime(PROBED_TTL_MS - 1);
      expect(accountRegion(cfg)).toBe("us");
      expect(mintCalls).toHaveLength(1);

      mintImpl = async () => tokenWith({ grr: { region: "eu" } });
      vi.advanceTimersByTime(1);
      accountRegion(cfg);
      await settleLookups();
      expect(accountRegion(cfg)).toBe("eu");
      expect(mintCalls).toHaveLength(2);
    });

    it("keeps an unrecognised region unknown while a host cannot answer", async () => {
      mintImpl = async () => tokenWith({ grr: { region: "apac" } });
      probeStatus = 503;
      const cfg = config();
      expect(await accountRegion(cfg)).toBe("unknown");
      vi.advanceTimersByTime(RETRY_AFTER_MS - 1);
      expect(accountRegion(cfg)).toBe("unknown");
      expect(mintCalls).toHaveLength(1);
    });

    it("keeps the last known region when auth names an unrecognised one", async () => {
      mintImpl = async () => tokenWith({ grr: { region: "eu" } });
      const cfg = config();
      expect(await accountRegion(cfg)).toBe("eu");

      mintImpl = async () => tokenWith({ grr: { region: "apac" } });
      vi.advanceTimersByTime(REGION_TTL_MS);
      accountRegion(cfg);
      await settleLookups();
      expect(accountRegion(cfg)).toBe("eu");
    });

    it("looks up a known region again once it expires", async () => {
      mintImpl = async () => tokenWith({ grr: { region: "eu" } });
      const cfg = config();
      expect(await accountRegion(cfg)).toBe("eu");
      vi.advanceTimersByTime(REGION_TTL_MS - 1);
      expect(accountRegion(cfg)).toBe("eu");
      expect(mintCalls).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(accountRegion(cfg)).toBe("eu");
      expect(mintCalls).toHaveLength(2);
    });

    it("looks up again after the retry delay and keeps the answer", async () => {
      mintImpl = async () => {
        throw new Error("auth could not be reached");
      };
      const cfg = config();
      expect(await accountRegion(cfg)).toBe("unknown");

      mintImpl = async () => tokenWith({ grr: { region: "eu" } });
      vi.advanceTimersByTime(RETRY_AFTER_MS);
      expect(await accountRegion(cfg)).toBe("eu");
      expect(accountRegion(cfg)).toBe("eu");
      expect(mintCalls).toHaveLength(2);
    });
  });
});
