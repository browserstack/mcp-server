import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

/**
 * Whether this server runs from a checkout of its repository rather than from the
 * published package: the package ships only `dist` and `capability`, so a `.git` entry
 * beside `package.json` (a directory, or a file in a worktree) means a checkout.
 */
export function runsFromCheckout(packageRoot: string): boolean {
  return fs.existsSync(path.join(packageRoot, ".git"));
}

const PACKAGE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/**
 * A checkout is a development build unless DEV_MODE says otherwise; an installed
 * package is not unless DEV_MODE says so.
 */
function devMode(): boolean {
  const flag = process.env.DEV_MODE;
  if (flag === "true") return true;
  if (flag === "false") return false;
  return runsFromCheckout(PACKAGE_ROOT);
}

// List of supported BrowserStack Local option names (as per SDK)
const BROWSERSTACK_LOCAL_OPTION_KEYS = [
  "proxyHost",
  "proxyPort",
  "proxyUser",
  "proxyPass",
  "useCaCertificate",
  "localProxyHost",
  "localProxyPort",
  "localProxyUser",
  "localProxyPass",
  "pacFile",
  "force",
  "forceLocal",
  "onlyAutomate",
  "verbose",
  "logFile",
  "binarypath",
  "f",
  "excludeHosts",
];

// Build browserstackLocalOptions from individual env vars
const browserstackLocalOptions: Record<string, any> = {};
for (const key of BROWSERSTACK_LOCAL_OPTION_KEYS) {
  // Env var name: BROWSERSTACK_LOCAL_OPTION_<UPPERCASE_KEY>
  const envVar = process.env[`BROWSERSTACK_LOCAL_OPTION_${key.toUpperCase()}`];
  if (envVar !== undefined) {
    browserstackLocalOptions[key] = envVar;
  }
}

// Overridable via O11Y_TFA_RCA_BASE_URL to target a staging tenant.
const DEFAULT_O11Y_TFA_RCA_BASE_URL = "https://api-automation.browserstack.com";

// Overridable via BROWSERSTACK_AUTOMATION_BASE_URL to target a non-prod env.
const DEFAULT_BROWSERSTACK_AUTOMATION_BASE_URL =
  "https://api-automation.browserstack.com";

// Overridable via BROWSERSTACK_O11Y_UI_BASE_URL to point at a staging UI.
const DEFAULT_BROWSERSTACK_O11Y_UI_BASE_URL =
  "https://automation.browserstack.com";

/**
 * DEV_MODE:
 *   If true, this is a development build: no telemetry is sent, so testing the server
 *   does not count as usage. On by default in a checkout of the repository, off in the
 *   published package; DEV_MODE=true or DEV_MODE=false overrides either.
 *
 * USE_OWN_LOCAL_BINARY_PROCESS:
 *   If true, the system will not start a new local binary process, but will use the user's own process.
 */
export class Config {
  constructor(
    public readonly DEV_MODE: boolean,
    public readonly browserstackLocalOptions: Record<string, any>,
    public readonly USE_OWN_LOCAL_BINARY_PROCESS: boolean,
    public readonly REMOTE_MCP: boolean,
    public readonly UPLOAD_BASE_DIR: string | undefined,
    public readonly O11Y_TFA_RCA_BASE_URL: string,
    public readonly BROWSERSTACK_AUTOMATION_BASE_URL: string,
    public readonly BROWSERSTACK_O11Y_UI_BASE_URL: string,
    // askBrowserStackAI's process-startup settings. Declared here rather than read from
    // process.env inside src/tools/, per rules/tool-design.md — and so the remote wrapper,
    // which only forwards env it knows about, has one place to look.
    //
    // ASK_BROWSERSTACK_DISABLED is deliberately NOT here: it is a kill switch, and reading
    // it per call keeps it effective without a restart. Fixing it at boot would mean a pod
    // roll to disable the tool, which is slowest exactly when you need it fastest.
    public readonly ASK_BROWSERSTACK_ATLAS_URL: string | undefined,
    public readonly ASK_BROWSERSTACK_AUTH_TOKEN_URL: string | undefined,
    /**
     * Which relay transport to use, overriding what the deployment implies.
     *
     * `relayMode` otherwise derives this from `REMOTE_MCP`, which conflates two
     * different questions: "am I the hosted process" and "can I hold a connection open
     * across a human". Only the second decides the transport, and they come apart the
     * moment anyone wants to exercise the deferred, two-call flow from a local stdio
     * install — `REMOTE_MCP=true` cannot do it, because this entrypoint exits on that
     * flag by design (the hosted deployment runs remote-mcp-server instead).
     *
     * "deferred" | "elicit". Anything else is ignored.
     */
    public readonly ASK_BROWSERSTACK_RELAY_TRANSPORT: string | undefined,
    /**
     * Overrides how long a check-back waits on a run that is still working, in
     * milliseconds; 0 disables the wait. Undefined leaves the transport-aware default.
     * A tuning knob, not a kill switch, so it is fixed at boot with the rest.
     */
    public readonly BROWSERSTACK_RUN_SETTLE_MS: number | undefined,
  ) {}
}

const config = new Config(
  devMode(),
  browserstackLocalOptions,
  process.env.USE_OWN_LOCAL_BINARY_PROCESS === "true",
  process.env.REMOTE_MCP === "true",
  process.env.MCP_UPLOAD_BASE_DIR && process.env.MCP_UPLOAD_BASE_DIR.length > 0
    ? process.env.MCP_UPLOAD_BASE_DIR
    : undefined,
  process.env.O11Y_TFA_RCA_BASE_URL &&
    process.env.O11Y_TFA_RCA_BASE_URL.length > 0
    ? process.env.O11Y_TFA_RCA_BASE_URL
    : DEFAULT_O11Y_TFA_RCA_BASE_URL,
  process.env.BROWSERSTACK_AUTOMATION_BASE_URL &&
    process.env.BROWSERSTACK_AUTOMATION_BASE_URL.length > 0
    ? process.env.BROWSERSTACK_AUTOMATION_BASE_URL
    : DEFAULT_BROWSERSTACK_AUTOMATION_BASE_URL,
  process.env.BROWSERSTACK_O11Y_UI_BASE_URL &&
    process.env.BROWSERSTACK_O11Y_UI_BASE_URL.length > 0
    ? process.env.BROWSERSTACK_O11Y_UI_BASE_URL
    : DEFAULT_BROWSERSTACK_O11Y_UI_BASE_URL,
  process.env.ASK_BROWSERSTACK_ATLAS_URL &&
    process.env.ASK_BROWSERSTACK_ATLAS_URL.trim().length > 0
    ? process.env.ASK_BROWSERSTACK_ATLAS_URL
    : undefined,
  process.env.ASK_BROWSERSTACK_AUTH_TOKEN_URL &&
    process.env.ASK_BROWSERSTACK_AUTH_TOKEN_URL.trim().length > 0
    ? process.env.ASK_BROWSERSTACK_AUTH_TOKEN_URL
    : undefined,
  (process.env.ASK_BROWSERSTACK_RELAY_TRANSPORT || "").trim().toLowerCase() ||
    undefined,
  /^\d+$/.test((process.env.BROWSERSTACK_RUN_SETTLE_MS || "").trim())
    ? Number((process.env.BROWSERSTACK_RUN_SETTLE_MS as string).trim())
    : undefined,
);

export default config;
