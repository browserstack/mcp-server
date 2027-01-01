import { apiClient } from "./apiClient.js";
import logger from "../logger.js";
import { BrowserStackConfig } from "./types.js";
import { getBrowserStackAuth } from "./get-auth.js";
import appConfig from "../config.js";
import { getRegionalHost, usesRegionalHosts } from "./regional-host.js";
import {
  RegionProbeError,
  RegionProbeResult,
  everyHostRejectedCertificate,
} from "./error.js";

// Probe order when the account has no regional hosts here.
const TM_BASE_URLS = [
  "https://test-management.browserstack.com",
  "https://test-management-eu.browserstack.com",
  "https://test-management-uk.browserstack.com",
  "https://test-management-in.browserstack.com",
  "https://test-management-au.browserstack.com",
] as const;

let cachedBaseUrl: string | null = null;

export async function getTMBaseURL(
  config: BrowserStackConfig,
): Promise<string> {
  // A routed region is used as given, like every other product. Any other account keeps
  // the probe below.
  if (usesRegionalHosts()) {
    return getRegionalHost("testManagement");
  }

  // Skip the module-level cache in remote (multi-tenant) mode: it is process-shared,
  // so the first user's region would be served to every subsequent user — breaking
  // requests for users on a different region's BrowserStack account.
  if (!appConfig.REMOTE_MCP && cachedBaseUrl) {
    logger.debug(`Using cached TM base URL: ${cachedBaseUrl}`);
    return cachedBaseUrl;
  }

  logger.info(
    "No cached TM base URL found, testing available URLs with authentication",
  );

  const authString = getBrowserStackAuth(config);
  const [username, password] = authString.split(":");
  const authHeader =
    "Basic " + Buffer.from(`${username}:${password}`).toString("base64");

  const failures: string[] = [];
  // One entry per host tried, in probe order; status 0 means no answer at all, and
  // `code` then holds the network error's code.
  const results: RegionProbeResult[] = [];

  for (const baseUrl of TM_BASE_URLS) {
    try {
      const res = await probeHost(baseUrl, authHeader);

      if (!res.ok) {
        failures.push(`${baseUrl}: HTTP ${res.status}`);
        results.push({ host: baseUrl, status: res.status });
      }

      if (res.ok) {
        // Only populate the cache in single-tenant (stdio) mode; in remote mode
        // the cache must stay empty so each user discovers their own region.
        if (!appConfig.REMOTE_MCP) {
          cachedBaseUrl = baseUrl;
        }
        logger.info(`Selected TM base URL: ${baseUrl}`);
        return baseUrl;
      }
    } catch (err) {
      const code = errorCode(err);
      failures.push(`${baseUrl}: ${code ?? (err as Error)?.message}`);
      results.push({ host: baseUrl, status: 0, ...(code ? { code } : {}) });
      logger.debug(`Failed TM base URL: ${baseUrl} (${err})`);
    }
  }

  const hint = everyHostRejectedCertificate(results)
    ? " Every host failed the TLS certificate check, which usually means a proxy on your network replaces BrowserStack's certificate. Set BROWSERSTACK_LOCAL_OPTION_USECACERTIFICATE (or NODE_EXTRA_CA_CERTS) to your network's CA certificate file and restart the MCP server."
    : "";

  throw new RegionProbeError(
    `Unable to connect to BrowserStack Test Management. Please check your credentials and network connection.Please open an issue on GitHub if the problem persists.${hint} Details: ${failures.join("; ")}`,
    results,
  );
}

/**
 * Socket errors after the connection opened. apiClient retries only a connection that
 * never opened, because a write may already have reached the server; the probe is a
 * GET, so one more try is safe and keeps a dropped connection from failing the call.
 * Not ECONNABORTED: axios uses that code for its own timeout, and retrying a host that
 * never answers would double the wait (120 s each, up to five hosts).
 */
const RETRYABLE_SOCKET_CODES = new Set(["ECONNRESET", "EPIPE"]);

function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown })?.code;
  return typeof code === "string" ? code : undefined;
}

async function probeHost(baseUrl: string, authHeader: string) {
  const request = () =>
    apiClient.get({
      url: `${baseUrl}/api/v2/projects/`,
      headers: { Authorization: authHeader },
      raise_error: false,
    });
  try {
    return await request();
  } catch (err) {
    if (!RETRYABLE_SOCKET_CODES.has(errorCode(err) ?? "")) throw err;
    logger.debug(`Retrying TM base URL after ${errorCode(err)}: ${baseUrl}`);
    return await request();
  }
}
