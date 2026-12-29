import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The shipped Load Testing index (not a fixture) — this guards the name contract
// the registry depends on: describeEntity advertises capabilities by name, and
// searchCapability/invokeCapability/describeCapability address them by that name.
// Every LT capability was unnamed at one point, which left those handles
// unresolvable ("unknown_capability … search again"); this test stops that
// regressing.
const INDEX = fileURLToPath(
  new URL("../../capability/loadtesting.capability-index.json", import.meta.url),
);

const lt = JSON.parse(readFileSync(INDEX, "utf8")).loadtesting;

describe("loadtesting capability index — name contract", () => {
  it("every capability publishes a name", () => {
    const unnamed = lt.capabilities.filter((c: any) => !c.name);
    expect(unnamed, unnamed.map((c: any) => `${c.method} ${c.path}`).join(", ")).toHaveLength(0);
  });

  it("capability names are unique", () => {
    const names = lt.capabilities.map((c: any) => c.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("every name an entity references resolves to a real capability", () => {
    const capNames = new Set(lt.capabilities.map((c: any) => c.name));
    const referenced = new Set<string>();
    for (const doc of Object.values(lt.entities) as any[]) {
      (doc.capabilities || []).forEach((n: string) => referenced.add(n));
    }
    const unresolvable = [...referenced].filter((n) => !capNames.has(n));
    expect(unresolvable, unresolvable.join(", ")).toHaveLength(0);
  });

  it("every entity carries the describeEntity fields, including relations", () => {
    for (const [name, doc] of Object.entries(lt.entities) as [string, any][]) {
      expect(doc.title, name).toBeTruthy();
      expect(Array.isArray(doc.aliases), name).toBe(true);
      expect(doc.id_convention, name).toBeTruthy();
      expect(Array.isArray(doc.relations), `${name}.relations`).toBe(true);
      expect(Array.isArray(doc.capabilities), name).toBe(true);
    }
  });

  it("searchLoadTests is a group-scoped name lookup (no projectId path param)", () => {
    const cap = lt.capabilities.find((c: any) => c.name === "searchLoadTests");
    expect(cap).toBeTruthy();
    expect(cap.method).toBe("GET");
    expect(cap.path).toBe("/api/v1/agent/loadTests/search");
    // group-scoped: it must NOT require a projectId the way listLoadTests does.
    expect(cap.path_params || []).toHaveLength(0);
    const queryNames = (cap.query || []).map((q: any) => q.name);
    expect(queryNames).toContain("name");
    // it resolves under the loadTest entity so describeEntity surfaces it.
    expect(lt.entities.loadTest.capabilities).toContain("searchLoadTests");
  });
});

// The resolution contract the guidance leans on: name-by-search on listLoadTests
// and date-window filtering on listLoadTestRuns. Without these params the agent
// can only page-and-scan, which fans out badly in large projects.
describe("loadtesting capability index — resolution contract", () => {
  const byName = (n: string) =>
    lt.capabilities.find((c: any) => c.name === n);
  const queryNames = (n: string) =>
    (byName(n)?.query || []).map((q: any) => q.name);

  it("listLoadTestProjects resolves a project by name via search", () => {
    expect(queryNames("listLoadTestProjects")).toContain("search");
  });

  it("listLoadTests resolves a test by name via search", () => {
    expect(queryNames("listLoadTests")).toContain("search");
  });

  it("listLoadTestRuns resolves a run by date window", () => {
    const q = queryNames("listLoadTestRuns");
    expect(q).toContain("sinceIso");
    expect(q).toContain("untilIso");
  });

  it("createLoadTest declares the name maxLength and the hybrid children[] param", () => {
    const create = byName("createLoadTest");
    const nameField = (create.body || []).find((f: any) => f.name === "name");
    expect(nameField.maxLength).toBe(255);
    expect((create.body || []).some((f: any) => f.name === "children")).toBe(true);
  });

  // The framework options must be scoped to the chosen testType: picking API must
  // never surface Browser frameworks and vice-versa. The flat `values` enum alone
  // let clients render all nine across every type, so the per-type map is the
  // authoritative option set a client presents.
  it("createLoadTest framework is scoped by testType and keeps the full enum for validation", () => {
    const create = byName("createLoadTest");
    const framework = (create.body || []).find(
      (f: any) => f.name === "framework",
    );
    expect(framework.scopedBy).toBe("testType");
    expect(framework.valuesByTestType.plu).toEqual([
      "k6",
      "jmeter",
      "gatling",
      "locust",
    ]);
    expect(framework.valuesByTestType.blu).toEqual([
      "playwright",
      "selenium",
      "webdriverio",
      "nightwatch",
      "lcncnightwatch",
    ]);
    // hybrid's top-level framework is the Browser leg; the API leg lives in children[]
    expect(framework.valuesByTestType.hybrid).toEqual(
      framework.valuesByTestType.blu,
    );
    // no framework appears under both types
    const api = new Set<string>(framework.valuesByTestType.plu);
    expect(
      framework.valuesByTestType.blu.some((f: string) => api.has(f)),
    ).toBe(false);
    // the flat enum still carries every value so invoke-time validation accepts any valid framework
    expect(framework.values).toEqual([
      ...framework.valuesByTestType.plu,
      ...framework.valuesByTestType.blu,
    ]);
  });
});

// The response body passes through unchanged, so the index text is the only place an
// agent learns what the WebSocket metrics and run-verdict fields mean. The same WebSocket
// connection error rate is a percent (0-100) in kpis, compare and trends but a 0-1 ratio
// elsewhere, so every description of a WebSocket number states its unit.
describe("loadtesting capability index — WebSocket metrics and run verdict", () => {
  const cap = (n: string) => lt.capabilities.find((c: any) => c.name === n);
  const props = (schema: string) => lt.schemas[schema].properties;
  const desc = (p: any) => String(p?.description ?? "");
  const guidance = (n: string) => cap(n).guidance.join("\n");

  describe("getLoadTestRunReport", () => {
    const report = props("GetLoadTestRunReportData");

    it("kpis says websocket.* keys come only on request, with their units", () => {
      const text = desc(report.kpis);
      expect(text).toContain("@websocket");
      expect(text).toMatch(/websocket\.connection\.errors\.percentage[^.]*percent, 0-100/);
      expect(text).toMatch(/errors\.rate[^.]*0-1 ratio/);
      expect(text).toContain("milliseconds");
      expect(text).toContain("messages per second");
    });

    // The backend gives a notApplicable reason only in some cases, so the text names
    // them instead of promising a reason for every missing metric.
    it("kpis names the cases where meta.notApplicable gives a reason", () => {
      const text = desc(report.kpis);
      expect(text).not.toContain("says why");
      expect(text).toContain("meta.notApplicable gives a reason when the run used no WebSocket");
      expect(text).toContain("not found or are past the time-range retention");
      expect(text).toContain("sent no HTTP requests");
    });

    it("meta tells the agent to relay notApplicable reasons as written", () => {
      expect(desc(report.meta)).toContain("notApplicable");
      expect(desc(report.meta)).toContain("as written");
    });

    it("runSummary is a backed return that documents assertions.byProtocol", () => {
      expect(cap("getLoadTestRunReport").returns).toContain("runSummary");
      const byProtocol =
        report.runSummary?.properties?.assertions?.properties?.byProtocol;
      expect(byProtocol).toBeDefined();
      const text = desc(byProtocol);
      for (const bucket of ["http", "websocket", "all"]) expect(text).toContain(bucket);
      expect(text).toMatch(/present only/i);
      expect(text).toContain("not SLA thresholds");
      expect(text).toMatch(/passRate[^.]*percent, 0-100/);
      expect(text).toContain("assertionsByEndpoint");
    });

    // Buckets are sparse and non-overlapping, and all means "protocol unknown", so an
    // agent must not read a missing bucket as 0 or all as a sum of the others.
    it("byProtocol says the buckets are sparse and all is not a total", () => {
      const text = desc(
        report.runSummary.properties.assertions.properties.byProtocol,
      );
      expect(text).toContain("sparse and do not overlap");
      expect(text).toContain("all means protocol unknown, not a total of http and websocket");
      expect(text).toContain("Do not report a missing bucket as 0");
      expect(text).toContain("not yet labelled with a protocol");
    });

    it("guidance covers k6 checks under all and the high-error verdicts", () => {
      const g = guidance("getLoadTestRunReport");
      expect(g).toMatch(/k6[^\n]*checks[^\n]*\ball\b/);
      expect(g).toMatch(/byProtocol[^\n]*protocol unknown, not a total/);
      expect(g).toContain("never report a missing bucket as 0");
      expect(g).toMatch(/high_error[^\n]*passed_high_error[^\n]*resultReason/);
    });
  });

  describe("compareLoadTestRuns", () => {
    const compare = props("CompareLoadTestRunsData");
    // These follow the size of the load profile, not its quality.
    const VOLUME = [
      "websocket.sessions.total",
      "websocket.session.duration.p95",
      "websocket.messages.sent.rate.avg",
      "websocket.messages.received.rate.avg",
    ];

    it("kpiDeltas direction widens with neutral, after the original values", () => {
      const direction = compare.kpiDeltas.items.properties.direction;
      expect(direction.enum).toEqual([
        "improved",
        "regressed",
        "unchanged",
        "unknown",
        "neutral",
      ]);
      const text = desc(direction);
      for (const metric of VOLUME) expect(text).toContain(metric);
      expect(text).toContain("size of the load profile");
      expect(text).toContain("never improved or regressed");
    });

    it("kpiDeltas says where websocket.* rows go, their units and what unknown means", () => {
      const text = desc(compare.kpiDeltas);
      expect(text).toContain("appended after");
      expect(text).toContain("metrics is omitted or names them");
      expect(text).toMatch(/websocket\.connection\.errors\.percentage[^.]*percent, 0-100/);
      expect(text).toContain("milliseconds");
      expect(text).toContain("messages per second");
      expect(text).toContain("unknown");
    });

    it("webSocketPresence is a backed return that says when it is present", () => {
      expect(cap("compareLoadTestRuns").returns).toContain("webSocketPresence");
      const presence = compare.webSocketPresence;
      expect(presence?.type).toBe("object");
      expect(desc(presence)).toMatch(/present only/i);
      expect(presence.properties.presentOn.enum).toEqual([
        "both",
        "baseline",
        "candidate",
      ]);
      expect(presence.properties.baselineHasWebSocket.type).toBe("boolean");
      expect(presence.properties.candidateHasWebSocket.type).toBe("boolean");
    });

    it("warnings and guidance cover WebSocket rows", () => {
      expect(desc(compare.warnings)).toContain("WebSocket");
      expect(guidance("compareLoadTestRuns")).toMatch(
        /@websocket[^\n]*webSocketPresence[^\n]*neutral/,
      );
    });

    // Runs saved before WebSocket detection are unmarked: no rows must not read as "no WebSocket".
    it("guidance says missing websocket.* rows mean not known and points to the run report", () => {
      const g = guidance("compareLoadTestRuns");
      expect(g).toContain("either run is marked as using WebSocket");
      expect(g).toMatch(/no webSocketPresence mean not known, never that a run had no WebSocket/);
      expect(g).toMatch(/getLoadTestRunReport with metrics=@websocket/);
    });
  });

  describe("getLoadTestMetricsManifest", () => {
    const manifest = props("GetLoadTestMetricsManifestData");
    const WEBSOCKET_METRICS = [
      "websocket.sessions.total",
      "websocket.connection.errors.percentage",
      "websocket.connect.time.avg",
      "websocket.connect.time.p90",
      "websocket.connect.time.p95",
      "websocket.connect.time.p99",
      "websocket.connect.time.max",
      "websocket.connect.time.min",
      "websocket.session.duration.p95",
      "websocket.messages.sent.rate.avg",
      "websocket.messages.received.rate.avg",
    ];

    it("metrics lists the WebSocket metrics, their units and the groupBy limit", () => {
      const text = desc(manifest.metrics);
      for (const metric of WEBSOCKET_METRICS) expect(text).toContain(metric);
      expect(text).toContain("percent, 0-100");
      expect(text).toContain("msgPerSec");
      expect(text).toContain("groupBy");
    });

    it("says JMeter message rates count frames, Ping/Pong included", () => {
      expect(desc(manifest.metrics)).toContain(
        "On JMeter runs the two message rates count WebSocket frames, Ping/Pong control frames included.",
      );
    });

    it("aliases names @websocket and says @all leaves it out", () => {
      const text = desc(manifest.aliases);
      expect(text).toContain("@websocket");
      expect(text).toContain("@all does not include them");
    });

    // The backend returns aliases as an array of {alias, members}, not a map.
    it("aliases is typed as an array of {alias, members}", () => {
      expect(manifest.aliases.type).toBe("array");
      const item = manifest.aliases.items;
      expect(item.type).toBe("object");
      expect(item.properties.alias.type).toBe("string");
      expect(item.properties.members.type).toBe("array");
      expect(item.properties.members.items.type).toBe("string");
    });

    it("guidance no longer says the manifest depends only on the test's type", () => {
      const g = guidance("getLoadTestMetricsManifest");
      expect(g).not.toContain("Depends only on the test's type");
      expect(g).toContain("WebSocket");
    });

    // The manifest follows the test's newest script, and an edit keeps the testId,
    // so a cache keyed by testId must not outlive a script or config change.
    it("caching guidance ends the cache at a script or config change", () => {
      const g = guidance("getLoadTestMetricsManifest");
      const idConvention = lt.entities.metrics.id_convention;
      expect(g).not.toContain("cache the result per test, client-side.");
      expect(g).toContain("fetch it again after the test's script or config changes");
      expect(idConvention).not.toContain("fetch once");
      expect(idConvention).toContain("fetch it again after the test's script or config changes");
      // Two tests of the same type can differ in WebSocket use, so the catalogue is per test.
      expect(idConvention).not.toContain("per-testType");
      expect(idConvention).toContain("a per-test catalogue");
      expect(idConvention).toContain("whether its newest script uses WebSocket");
      const entityDesc = lt.entities.metrics.description;
      expect(entityDesc).not.toContain("per-testType");
      expect(entityDesc).toContain("The per-test catalogue");
      expect(entityDesc).toContain("whether its newest script uses WebSocket");
      expect(guidance("getLoadTestRunReport")).not.toContain("what applies to this test type");
      expect(guidance("getLoadTestRunReport")).toContain(
        "see getLoadTestMetricsManifest for what applies to this test.",
      );
    });
  });

  describe.each([
    ["getLoadTestHistoricalTrends", "GetLoadTestHistoricalTrendsData"],
    ["getLoadTestProjectTrends", "GetLoadTestProjectTrendsData"],
  ])("%s", (name, schema) => {
    it("metrics says when WebSocket series appear and what a missing point means", () => {
      const text = desc(props(schema).metrics);
      expect(text).toContain("@websocket");
      expect(text).toContain("not zero");
      expect(text).toContain("not stored yet");
      expect(text).toContain("could not be read");
      expect(text).toContain("sampleSize");
      expect(text).toContain("percent, 0-100");
      expect(text).toContain("neutral");
    });

    it("guidance says @all excludes WebSocket and neutral is not a degradation", () => {
      const g = guidance(name);
      expect(g).toMatch(/@all[^\n]*@websocket/);
      expect(g).toMatch(/neutral[^\n]*degradation/);
    });
  });

  describe("run verdict fields", () => {
    const VERDICT = ["executionStatus", "result", "displayStatus", "resultReason"];
    const runRow = (schema: string) => props(schema).runs.items.properties;

    it.each([
      ["GetLoadTestRunStatusData", () => props("GetLoadTestRunStatusData")],
      ["ListLoadTestRunsData runs[]", () => runRow("ListLoadTestRunsData")],
      ["ListProjectLoadTestRunsData runs[]", () => runRow("ListProjectLoadTestRunsData")],
      [
        "GetLoadTestRunReportData runSummary",
        () => props("GetLoadTestRunReportData").runSummary.properties,
      ],
    ])("%s documents the four nullable, account-gated verdict fields", (_, bagOf) => {
      const bag = bagOf();
      for (const field of VERDICT) {
        expect(bag[field]?.nullable, field).toBe(true);
        expect(desc(bag[field]), field).toMatch(
          /present when run verdicts are enabled for the account/i,
        );
      }
      // result is null on every run that did not complete, not only before the end
      expect(desc(bag.result)).toContain("did not complete");
      // resultReason names its error-rate fields with their unit, and a null message
      expect(desc(bag.resultReason)).toContain(
        "errorRatePct and errorRateBarPct on a completed run, both percents, 0-100",
      );
      expect(desc(bag.resultReason)).toContain("message may be null, and then report code");
    });

    // returns lists every top-level data field (as on every other capability), so all
    // four verdict fields belong there, not only result and resultReason.
    it("run status returns all four verdict fields", () => {
      expect(cap("getLoadTestRunStatus").returns).toEqual(
        expect.arrayContaining(VERDICT),
      );
    });

    it("keeps the text public and leaves later WebSocket fields undocumented", () => {
      const text = JSON.stringify(lt);
      expect(text).not.toMatch(/\b(LTS|LTAI|LTAR)-\d+/);
      expect(text).not.toMatch(/run_result|websocket_reporting/);
      // The report's websocket block and its by_reason / unavailable form ship later;
      // documenting them before the backend serves them would promise absent fields.
      expect(text).not.toMatch(/by_reason|WS_DATA_UNAVAILABLE/);
      expect(props("GetLoadTestRunReportData").websocket).toBeUndefined();
    });

    it("leaves the legacy run-list verdict as it was", () => {
      for (const schema of ["ListLoadTestRunsData", "ListProjectLoadTestRunsData"])
        expect(runRow(schema).verdict).toEqual({ type: "string", nullable: true });
    });
  });
});
