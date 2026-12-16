import appConfig from "../config.js";
import { SessionType } from "./constants.js";
import { currentRegionScope, GrrRegion, regionOf } from "./region-context.js";
import { recordRegionProbeFailure } from "./upstream-status.js";

type Hosts = Record<GrrRegion, string>;

// Hosts per region as BrowserStack auth names them (Rails `grr_urls`). UK shares the EU
// grid, so its hubs are EU's, and has no Accessibility hosts of its own, so those stay on
// the defaults as Rails leaves them.
const AUTOMATE_API: Hosts = {
  us: "https://api.browserstack.com",
  eu: "https://api-eu-only.browserstack.com",
  uk: "https://api-euw2-only.browserstack.com",
  in: "https://api-aps-only.browserstack.com",
  au: "https://api-apse-only.browserstack.com",
};

const HUB: Hosts = {
  us: "hub.browserstack.com",
  eu: "hub-eu-only.browserstack.com",
  uk: "hub-eu-only.browserstack.com",
  in: "hub-aps-only.browserstack.com",
  au: "hub-apse-only.browserstack.com",
};

const HOSTS = {
  testManagement: {
    us: "https://test-management.browserstack.com",
    eu: "https://test-management-eu.browserstack.com",
    uk: "https://test-management-uk.browserstack.com",
    in: "https://test-management-in.browserstack.com",
    au: "https://test-management-au.browserstack.com",
  },
  automateApi: AUTOMATE_API,
  appAutomateApi: AUTOMATE_API,
  appAutomateCloud: {
    ...AUTOMATE_API,
    us: "https://api-cloud.browserstack.com",
  },
  appAutomateHub: HUB,
  automateHubUrl: {
    us: `https://${HUB.us}`,
    eu: `https://${HUB.eu}`,
    uk: `https://${HUB.uk}`,
    in: `https://${HUB.in}`,
    au: `https://${HUB.au}`,
  },
  appAutomateHubUrl: {
    us: "https://hub-cloud.browserstack.com",
    eu: `https://${HUB.eu}`,
    uk: `https://${HUB.uk}`,
    in: `https://${HUB.in}`,
    au: `https://${HUB.au}`,
  },
  accessibilityApi: {
    us: "https://api-accessibility.browserstack.com",
    eu: "https://api-accessibility-eu.browserstack.com",
    uk: "https://api-accessibility.browserstack.com",
    in: "https://api-accessibility-in.browserstack.com",
    au: "https://api-accessibility-au.browserstack.com",
  },
  accessibilityDashboard: {
    us: "https://accessibility.browserstack.com",
    eu: "https://accessibility-eu.browserstack.com",
    uk: "https://accessibility.browserstack.com",
    in: "https://accessibility-in.browserstack.com",
    au: "https://accessibility-au.browserstack.com",
  },
  appAccessibilityApi: {
    us: "https://api-app-accessibility.browserstack.com",
    eu: "https://api-app-accessibility-eu.browserstack.com",
    uk: "https://api-app-accessibility.browserstack.com",
    in: "https://api-app-accessibility-in.browserstack.com",
    au: "https://api-app-accessibility-au.browserstack.com",
  },
  appAccessibilityDashboard: {
    us: "https://app-accessibility.browserstack.com",
    eu: "https://app-accessibility-eu.browserstack.com",
    uk: "https://app-accessibility.browserstack.com",
    in: "https://app-accessibility-in.browserstack.com",
    au: "https://app-accessibility-au.browserstack.com",
  },
  observabilityApi: {
    us: "https://api-observability.browserstack.com",
    eu: "https://api-observability-eu.browserstack.com",
    uk: "https://api-observability-uk.browserstack.com",
    in: "https://api-observability-in.browserstack.com",
    au: "https://api-observability-au.browserstack.com",
  },
  automationApi: {
    us: "https://api-automation.browserstack.com",
    eu: "https://api-automation-eu.browserstack.com",
    uk: "https://api-automation-uk.browserstack.com",
    in: "https://api-automation-in.browserstack.com",
    au: "https://api-automation-au.browserstack.com",
  },
} as const satisfies Record<string, Hosts>;

export type RegionalHostKind = keyof typeof HOSTS;

export function hostFor(kind: RegionalHostKind, region: GrrRegion): string {
  return HOSTS[kind][region];
}

/** True when `hostname` is `kind`'s host in any region, so a link from any region resolves. */
export function isRegionalHostname(
  kind: RegionalHostKind,
  hostname: string,
): boolean {
  return Object.values(HOSTS[kind]).some(
    (host) => new URL(host).hostname === hostname,
  );
}

/** This call's account region; undefined outside a call or when the lookup failed. */
export function currentRegion(): GrrRegion | undefined {
  return regionOf(currentRegionScope()?.account);
}

export const REGION_UNKNOWN_MESSAGE =
  "Could not confirm your BrowserStack account's region. Please retry in a few seconds.";

/**
 * Thrown instead of guessing a host when the account's region could not be looked up.
 * Recorded as a region-probe failure with no host answer (0), so telemetry files it as
 * this server's (`mcp` / `region_probe`) even when a tool catches it and returns the text,
 * instead of leaving an unexplained `unknown` row.
 */
export class AccountRegionUnknownError extends Error {
  constructor() {
    super(REGION_UNKNOWN_MESSAGE);
    this.name = "AccountRegionUnknownError";
    recordRegionProbeFailure(0);
  }
}

/** Throws when this call's account region could not be looked up. */
export function assertRegionKnown(): void {
  if (currentRegionScope()?.account === "unknown") {
    throw new AccountRegionUnknownError();
  }
}

/** Thrown when a product served only from US hosts is called for an account elsewhere. */
export class RegionNotSupportedError extends Error {
  constructor(product: string) {
    super(
      `${product} isn't available for your BrowserStack account's region yet.`,
    );
    this.name = "RegionNotSupportedError";
  }
}

/** Throws unless this call's account can use `product`, which is served from US hosts only. */
export function assertUsAccount(product: string): void {
  assertRegionKnown();
  const region = currentRegion();
  if (region && region !== "us") throw new RegionNotSupportedError(product);
}

/** The region whose hosts this call uses; throws when the region is unknown. */
export function routedRegion(): GrrRegion {
  assertRegionKnown();
  return currentRegion() ?? "us";
}

/** True when this call goes to regional hosts rather than the defaults. */
export function usesRegionalHosts(): boolean {
  const region = currentRegion();
  return region !== undefined && region !== "us";
}

/** REST host for a session's product: App Automate or Automate. */
export function sessionApiHost(sessionType: string): string {
  return getRegionalHost(
    sessionType === SessionType.AppAutomate ? "appAutomateApi" : "automateApi",
  );
}

/**
 * An env var's host when it points somewhere other than `kind`'s US default, without a
 * trailing slash; undefined when it is unset or names the default in any spelling.
 */
export function hostOverride(
  url: string | undefined,
  kind: RegionalHostKind,
): string | undefined {
  const value = url?.trim().replace(/\/+$/, "");
  if (!value) return undefined;
  try {
    if (new URL(value).origin === new URL(HOSTS[kind].us).origin) {
      return undefined;
    }
  } catch {
    // Not a URL: pass it through as given.
  }
  return value;
}

export function getRegionalHost(kind: RegionalHostKind): string {
  if (kind === "automationApi") {
    const override = hostOverride(
      appConfig.BROWSERSTACK_AUTOMATION_BASE_URL,
      kind,
    );
    if (override) return override;
  }
  return hostFor(kind, routedRegion());
}
