import { createHash } from "node:crypto";
import logger from "../logger.js";
import { apiClient } from "./apiClient.js";
import { BrowserStackConfig } from "./types.js";
import {
  AuthFailureKind,
  CentralAuthError,
  fetchTokenTransport,
  mintCentralToken,
} from "./central-oauth.js";
import { AccountRegion, GRR_REGIONS, GrrRegion } from "./region-context.js";

const AUTH_TOKEN_URL = "https://auth.browserstack.com/oauth2/v2/token";
const SCOPE = "oauth_user_profile";
const LOOKUP_TIMEOUT_MS = 5_000;
/** How long a failed lookup answers "unknown" before the next call tries again. */
export const RETRY_AFTER_MS = 5_000;
/** How long a looked-up region is reused before it is looked up again. */
export const REGION_TTL_MS = 6 * 60 * 60_000;
/** How long a region found by probing is reused, so BrowserStack auth is asked again soon. */
export const PROBED_TTL_MS = 5 * 60_000;

// Tried in order when BrowserStack auth can't answer; the first host that accepts the
// account's credentials is its region. US first: it serves every account outside GRR,
// and refuses a GRR account, which then answers on its own region's host.
const PROBE_HOSTS: ReadonlyArray<[GrrRegion, string]> = [
  ["us", "https://test-management.browserstack.com"],
  ["eu", "https://test-management-eu.browserstack.com"],
  ["uk", "https://test-management-uk.browserstack.com"],
  ["in", "https://test-management-in.browserstack.com"],
  ["au", "https://test-management-au.browserstack.com"],
];
/** A host's answer that is about the account, not the probe: wrong key, no product, forbidden. */
const REFUSED = new Set([401, 402, 403]);
const MAX_ENTRIES = 1_000;

/**
 * How the region in use was found: BrowserStack auth's token, a Test Management host that
 * accepted the account, or the default host because every host refused it.
 */
export type RegionSource = "token" | "probe" | "fallback";

/** What telemetry records about an account's region lookup. */
export interface RegionLookup {
  source?: RegionSource;
  /** Why the latest lookup got no token, even when a probe then found the region. */
  authFailure?: AuthFailureKind;
}

interface Lookup extends RegionLookup {
  settled?: AccountRegion;
  settledAt?: number;
  ttl?: number;
  pending?: Promise<AccountRegion>;
  failedAt?: number;
}

// Keyed on a hash of the credentials, so servers built per request for the same account
// share one lookup. Holds only the region; bounded, oldest entry evicted first.
const lookups = new Map<string, Lookup>();

function keyFor(config: BrowserStackConfig): string {
  return createHash("sha256")
    .update(
      `${config["browserstack-username"]}\0${config["browserstack-access-key"]}`,
    )
    .digest("hex");
}

function remember(key: string, entry: Lookup): void {
  lookups.delete(key);
  lookups.set(key, entry);
  if (lookups.size > MAX_ENTRIES) {
    lookups.delete(lookups.keys().next().value!);
  }
}

/** Reads `user.grr.region` from the token; an account with no region is a US account. */
export function regionFromToken(token: string): AccountRegion {
  const payload = JSON.parse(
    Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
  );
  const raw = payload?.user?.grr?.region;
  if (raw === undefined || raw === null || raw === "") return "us";
  const region = String(raw).toLowerCase();
  if ((GRR_REGIONS as readonly string[]).includes(region)) {
    return region as GrrRegion;
  }
  logger.warn(
    `BrowserStack auth names a region this server does not know: ${region}`,
  );
  return "unknown";
}

interface TokenAnswer {
  region: GrrRegion | "refused" | "unlisted" | null;
  authFailure?: AuthFailureKind;
}

/**
 * The account's region from BrowserStack auth; "refused" when auth rejects the
 * credentials, "unlisted" when it names a region not known here, null when it can't
 * answer.
 */
async function fromToken(config: BrowserStackConfig): Promise<TokenAnswer> {
  try {
    const token = await mintCentralToken({
      url: AUTH_TOKEN_URL,
      scope: SCOPE,
      credentials: {
        username: config["browserstack-username"],
        accessKey: config["browserstack-access-key"],
      },
      transport: fetchTokenTransport(LOOKUP_TIMEOUT_MS),
      refreshSkewMs: 0,
      cacheEnabled: false,
    });
    const region = regionFromToken(token);
    return { region: region === "unknown" ? "unlisted" : region };
  } catch (error) {
    logger.warn(
      `Could not look up the account's region: ${(error as Error)?.message}`,
    );
    // Anything else is a token that could not be read.
    const authFailure =
      error instanceof CentralAuthError ? error.kind : "unusable";
    // Auth answers a wrong key with a refusal (400 or 401), not a failure to answer.
    const refused =
      authFailure === "refused_credentials" || authFailure === "refused_scope";
    return { region: refused ? "refused" : null, authFailure };
  }
}

/**
 * The region whose Test Management host accepts the account; "rejected" when every host
 * refuses the account itself (401, 402, 403), null when none accepts it for any other
 * reason (a timeout, a 5xx), which says nothing about the account.
 */
async function probe(
  config: BrowserStackConfig,
): Promise<GrrRegion | "rejected" | null> {
  const authorization =
    "Basic " +
    Buffer.from(
      `${config["browserstack-username"]}:${config["browserstack-access-key"]}`,
    ).toString("base64");
  let rejected = 0;
  const answers: string[] = [];
  for (const [region, host] of PROBE_HOSTS) {
    try {
      const res = await apiClient.get({
        url: `${host}/api/v2/projects/`,
        headers: { Authorization: authorization },
        timeout: LOOKUP_TIMEOUT_MS,
        raise_error: false,
      });
      if (res.ok) return region;
      if (REFUSED.has(res.status)) rejected++;
      answers.push(`${region} ${res.status}`);
    } catch (error) {
      logger.debug(`Region probe failed for ${host}: ${error}`);
      answers.push(`${region} unreachable`);
    }
  }
  logger.warn(`No region probe accepted the account: ${answers.join(", ")}`);
  return rejected === PROBE_HOSTS.length ? "rejected" : null;
}

interface Answer {
  region: GrrRegion;
  source: RegionSource;
  ttl: number;
  /** The default host for want of an answer, not the account's region: never replaces a known one. */
  fallback?: true;
}

interface LookupResult {
  /** Null when neither auth nor a probe names a known region. */
  answer: Answer | null;
  authFailure?: AuthFailureKind;
}

/** BrowserStack auth's answer, else a probe's. */
async function lookUp(config: BrowserStackConfig): Promise<LookupResult> {
  const { region, authFailure } = await fromToken(config);
  if (region && region !== "refused" && region !== "unlisted") {
    return { answer: { region, source: "token", ttl: REGION_TTL_MS } };
  }
  const probed = await probe(config);
  if (probed && probed !== "rejected") {
    return {
      answer: { region: probed, source: "probe", ttl: PROBED_TTL_MS },
      authFailure,
    };
  }
  // Auth answered (refusing the key, or naming a region not known here) and every host
  // refused the account (401, 402, 403): that is about the account, not the lookup, a
  // wrong key or no Test Management plan, which an Automate-only account never has.
  // Send the call to the default host so the product reports the real problem, instead
  // of telling the user to retry a lookup that cannot change. When auth could not be
  // reached the region stays unknown, and the next call looks up again.
  const answer: Answer | null =
    region !== null && probed === "rejected"
      ? { region: "us", source: "fallback", ttl: PROBED_TTL_MS, fallback: true }
      : null;
  return { answer, authFailure };
}

/**
 * The account's region, looked up once per account and refreshed after REGION_TTL_MS
 * (PROBED_TTL_MS when it was found by probing). When auth can't answer, the region is
 * found by probing the Test Management hosts. Returned directly once known, so a known
 * region costs a call no wait; undefined without credentials. A refresh keeps answering the last known region, and keeps it if the
 * refresh fails. With no region known, a failure answers "unknown" for RETRY_AFTER_MS,
 * and the next call after that looks up again.
 */
export function accountRegion(
  config: BrowserStackConfig | undefined,
): AccountRegion | undefined | Promise<AccountRegion> {
  if (
    !config?.["browserstack-username"] ||
    !config?.["browserstack-access-key"]
  ) {
    return undefined;
  }
  const now = Date.now();
  const key = keyFor(config);
  const lookup = lookups.get(key);
  if (lookup?.settled && now - lookup.settledAt! < lookup.ttl!) {
    return lookup.settled;
  }
  if (lookup?.pending) return lookup.settled ?? lookup.pending;
  if (
    lookup?.failedAt !== undefined &&
    now - lookup.failedAt < RETRY_AFTER_MS
  ) {
    return lookup.settled ?? "unknown";
  }

  const entry: Lookup = {
    settled: lookup?.settled,
    settledAt: lookup?.settledAt,
    ttl: lookup?.ttl,
    source: lookup?.source,
    authFailure: lookup?.authFailure,
  };
  entry.pending = lookUp(config).then(({ answer, authFailure }) => {
    entry.pending = undefined;
    entry.authFailure = authFailure;
    if (answer === null || (answer.fallback && entry.settled)) {
      entry.failedAt = Date.now();
      return entry.settled ?? "unknown";
    }
    entry.settled = answer.region;
    entry.settledAt = Date.now();
    entry.ttl = answer.ttl;
    entry.source = answer.source;
    entry.failedAt = undefined;
    return answer.region;
  });
  remember(key, entry);
  return entry.settled ?? entry.pending;
}

/** How the account's region was last looked up; undefined before any lookup. */
export function regionLookup(
  config: BrowserStackConfig | undefined,
): RegionLookup | undefined {
  if (!config) return undefined;
  const lookup = lookups.get(keyFor(config));
  return lookup && { source: lookup.source, authFailure: lookup.authFailure };
}
