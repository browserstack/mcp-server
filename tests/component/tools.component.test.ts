/**
 * Component tests: each tool through a real MCP client, with MSW for every HTTP call.
 * Spec: Confluence AIA "MCP Server Regression – Layer Implementation Spec", section 4.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/instrumentation.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  trackMCP: vi.fn(),
}));
vi.mock("browserstack-local", () => ({
  Local: vi.fn(() => ({
    start: vi.fn((_o: unknown, cb: (e?: Error) => void) => cb()),
    stop: vi.fn((cb: () => void) => cb()),
    isRunning: vi.fn(() => false),
  })),
}));

// Never start, find or kill a real BrowserStackLocal process.
vi.mock("../../src/lib/local.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  killExistingBrowserStackLocalProcesses: vi.fn(async () => {}),
  ensureLocalBinarySetup: vi.fn(async () => {}),
}));
vi.mock("child_process", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  execSync: vi.fn(() => {
    throw new Error("Component tests: child_process.execSync is not allowed");
  }),
}));

// webdriverio sends WebDriver calls through undici's own fetch, which MSW does not see.
// So no case may open a real WebDriver session.
vi.mock("webdriverio", () => ({
  remote: vi.fn(async () => {
    throw new Error(
      "Component tests: webdriverio.remote is not allowed (no real WebDriver session)",
    );
  }),
}));

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { hostFor, type RegionalHostKind } from "../../src/lib/regional-host.js";
import type { GrrRegion } from "../../src/lib/region-context.js";
import { ALL_SPECS } from "./cases/index.js";
import { EU_HOST, expandSpec, type Row } from "./harness/cases.js";
import { resetMsw, startMsw, stopMsw } from "./harness/msw.js";
import { knownIssueVerdict, runRow } from "./harness/run.js";
import {
  PROFILES,
  startServer,
  type Profile,
  type StartedServer,
} from "./harness/server.js";

beforeAll(startMsw);
afterAll(stopMsw);

// Every kind of regional host (src/lib/regional-host.ts). `npm run typecheck:component` fails
// when a kind is added there and not here.
const HOST_KINDS = {
  testManagement: true,
  appAutomateCloud: true,
  automateHubUrl: true,
  appAutomateHubUrl: true,
  accessibilityApi: true,
  accessibilityDashboard: true,
  appAccessibilityApi: true,
  appAccessibilityDashboard: true,
  observabilityApi: true,
  automationApi: true,
  automateApi: true,
  appAutomateApi: true,
  appAutomateHub: true,
} satisfies Record<RegionalHostKind, true>;

/** The hosts regional-host.ts gives one region, as an exact-hostname pattern. */
function regionHosts(region: GrrRegion): RegExp {
  const names = (Object.keys(HOST_KINDS) as RegionalHostKind[]).map((kind) => {
    const host = hostFor(kind, region);
    return host.includes("://") ? new URL(host).hostname : host;
  });
  // Escape every regex metacharacter, backslash included, not only the dots.
  const alt = [...new Set(names)].map((n) =>
    n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  return new RegExp(`^(${alt.join("|")})$`);
}

/**
 * The region rows are written for an EU account. For another region the same row runs, and
 * each call must go to a host of that region instead of an EU host. Other hosts the row
 * allows (a CSV or S3 download, www) stay allowed.
 */
function forRegion(row: Row, region: GrrRegion): Row {
  if (region === "eu" || !row.expect.hosts) return row;
  const own = regionHosts(region);
  return {
    ...row,
    expect: {
      ...row.expect,
      hosts: row.expect.hosts.map((h) => (h === EU_HOST ? own : h)),
    },
  };
}

function rowsFor(profile: Profile, region: GrrRegion | undefined): Row[] {
  return ALL_SPECS.filter((s) => !s.profiles || s.profiles.includes(profile))
    .flatMap(expandSpec)
    .filter((r): r is Row => !("na" in r))
    .filter((r) => (r.kind === "region") === Boolean(region))
    .map((r) => (region ? forRegion(r, region) : r));
}

function suite(name: string, profile: Profile, region?: GrrRegion) {
  const rows = rowsFor(profile, region);
  describe.skipIf(!rows.length)(name, () => {
    let server: StartedServer;
    const tools = new Map<string, Tool>();

    beforeAll(async () => {
      server = await startServer({ profile, region: region ?? "us" });
      for (const t of (await server.client.listTools()).tools)
        tools.set(t.name, t);
    });
    afterAll(async () => {
      resetMsw();
      await server?.close();
    });

    for (const row of rows) {
      // An accepted bug (row.bug) runs as a normal row, so it fails until the bug is fixed.
      // A known-issue row (not yet accepted as a bug) passes only while it fails with its
      // symptom: it turns red when the behaviour changes, and when it fails for any other reason.
      const issue = row.knownIssue;
      const title = row.bug
        ? `${row.id} (bug ${row.bug})`
        : issue
          ? `${row.id} (known issue: ${issue.reason})`
          : row.id;
      it(title, async () => {
        const problems = await runRow(server.client, row, tools);
        expect(issue ? knownIssueVerdict(problems, issue) : problems).toEqual(
          [],
        );
      });
    }
  });
}

for (const profile of PROFILES) suite(profile, profile);
// Region: an account outside the US on the local profile. Each call must go to a host of
// its region. UK shares the EU grid, and has no Accessibility hosts of its own.
suite("local-EU (region)", "local-US", "eu");
suite("local-UK (region)", "local-US", "uk");
suite("local-AU (region)", "local-US", "au");
suite("local-IN (region)", "local-US", "in");
