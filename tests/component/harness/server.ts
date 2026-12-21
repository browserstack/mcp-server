/**
 * Component-test server under test: the real BrowserStackMcpServer, connected to an MCP Client over
 * InMemoryTransport. No network: MSW answers every HTTP call (see msw.ts).
 *
 * src/config.ts reads env when it loads. So each start does vi.resetModules(), sets the
 * env of the profile, and imports the server again.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AccountRegion } from "../../../src/lib/region-context.js";

export type Profile = "local-US" | "remote-US";
export const PROFILES: readonly Profile[] = ["local-US", "remote-US"];

export const COMPONENT_USERNAME = "component-user";
/**
 * A case fails if a tool result contains this key, or the Basic auth value built from it.
 * The key is new for each run, so a fixed string in a fixture cannot match it by chance.
 */
export const COMPONENT_ACCESS_KEY = `cmp${randomBytes(8).toString("hex")}`;
/** The value tools send in `Authorization: Basic ...`. An error that echoes headers leaks it. */
export const COMPONENT_BASIC_AUTH = Buffer.from(
  `${COMPONENT_USERNAME}:${COMPONENT_ACCESS_KEY}`,
).toString("base64");
/** The secrets that must never reach the client. */
export const SECRETS: readonly string[] = [
  COMPONENT_ACCESS_KEY,
  COMPONENT_BASIC_AUTH,
];

/** Env of each profile. Proxy variables are cleared, so no run depends on the host. */
const PROFILE_ENV: Record<Profile, Record<string, string>> = {
  "local-US": { REMOTE_MCP: "false" },
  "remote-US": { REMOTE_MCP: "true" },
};

/**
 * HOME for the server under test. The device cache writes to ~/.browserstack, so a run
 * must never touch the developer's real cache.
 */
export const COMPONENT_HOME = mkdtempSync(join(tmpdir(), "component-home-"));
/** MCP_UPLOAD_BASE_DIR for the server. A spec puts the files it uploads here. */
export const COMPONENT_UPLOAD_DIR = mkdtempSync(
  join(tmpdir(), "component-uploads-"),
);
// Each test file loads this module, so each file removes its own two dirs.
afterAll(() => {
  for (const dir of [COMPONENT_HOME, COMPONENT_UPLOAD_DIR])
    rmSync(dir, { recursive: true, force: true });
});

const FIXED_ENV: Record<string, string> = {
  HOME: COMPONENT_HOME,
  USERPROFILE: COMPONENT_HOME,
  MCP_UPLOAD_BASE_DIR: COMPONENT_UPLOAD_DIR,
};

const CLEARED_ENV = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
  "DEV_MODE",
  "BROWSERSTACK_AUTOMATION_BASE_URL",
  "O11Y_TFA_RCA_BASE_URL",
  "BROWSERSTACK_O11Y_UI_BASE_URL",
  "ASK_BROWSERSTACK_DISABLED",
  "ASK_BROWSERSTACK_ATLAS_URL",
  "ASK_BROWSERSTACK_AUTH_TOKEN_URL",
  "ASK_BROWSERSTACK_RELAY_TRANSPORT",
];

export interface StartedServer {
  client: Client;
  close: () => Promise<void>;
}

export interface StartOptions {
  profile: Profile;
  /** The account region the server sees. Default: US. */
  region?: AccountRegion;
}

export async function startServer({
  profile,
  region = "us",
}: StartOptions): Promise<StartedServer> {
  vi.resetModules();
  vi.unstubAllEnvs();
  for (const name of CLEARED_ENV) vi.stubEnv(name, undefined);
  for (const [name, value] of Object.entries({
    ...FIXED_ENV,
    ...PROFILE_ENV[profile],
  })) {
    vi.stubEnv(name, value);
  }
  // tests/setup.ts mocks the lookup to undefined (= US). Here the region is explicit.
  vi.doMock("../../../src/lib/account-region.js", () => ({
    accountRegion: async () => region,
  }));

  const { BrowserStackMcpServer } =
    await import("../../../src/server-factory.js");
  const bs = new BrowserStackMcpServer({
    "browserstack-username": COMPONENT_USERNAME,
    "browserstack-access-key": COMPONENT_ACCESS_KEY,
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "mcp-component", version: "1.0.0" },
    { capabilities: {} },
  );
  await Promise.all([
    client.connect(clientTransport),
    bs.getInstance().connect(serverTransport),
  ]);
  return {
    client,
    close: async () => {
      await client.close();
      vi.doUnmock("../../../src/lib/account-region.js");
    },
  };
}
