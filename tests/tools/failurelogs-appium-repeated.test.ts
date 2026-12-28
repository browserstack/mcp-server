import { describe, it, expect, vi, beforeEach } from "vitest";
import { apiClient } from "../../src/lib/apiClient";
import {
  retrieveAppiumLogs,
  summarizeRepeatedCommands,
} from "../../src/tools/failurelogs-utils/app-automate";

vi.mock("../../src/lib/get-auth", () => ({
  getBrowserStackAuth: vi.fn(() => "user:key"),
}));

const SELECTOR = '//XCUIElementTypeButton[@name=\\"Pay\\"]';

function at(second: number, ms: number): string {
  const s = 10 + second;
  return `2026-11-23 05:${String(Math.floor(s / 60) + 54).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}:${String(ms).padStart(3, "0")}`;
}

function findAttempt(second: number, status = 404): string[] {
  return [
    `${at(second, 100)} - [HTTP] --> POST /wd/hub/session/f30db832/element`,
    `${at(second, 101)} - [HTTP] {"using":"xpath","value":"${SELECTOR}"}`,
    `${at(second, 102)} - [debug] [W3C (f30db832)] Calling AppiumDriver.findElement() with args: ["xpath","${SELECTOR}","f30db832"]`,
    `${at(second, 300)} - [HTTP] <-- POST /wd/hub/session/f30db832/element ${status} 201 ms - 574`,
  ];
}

function sourceCall(second: number): string[] {
  return [
    `${at(second, 500)} - [HTTP] --> GET /wd/hub/session/f30db832/source`,
    `${at(second, 501)} - [debug] [W3C (f30db832)] Calling AppiumDriver.getPageSource() with args: ["f30db832"]`,
    `${at(second, 700)} - [HTTP] <-- GET /wd/hub/session/f30db832/source 200 199 ms - 9000`,
  ];
}

const FIND = `findElement(["xpath","${SELECTOR}","f30db832"])`;

describe("summarizeRepeatedCommands", () => {
  it("collapses a polling wait into one entry with attempts, span and last status", () => {
    const attempts = Array.from({ length: 35 }, (_, i) =>
      findAttempt(i, i === 34 ? 200 : 404),
    ).flat();

    const { repeated, omitted } = summarizeRepeatedCommands(
      attempts.join("\n"),
    );

    expect(omitted).toBe(0);
    expect(repeated).toEqual([
      {
        command: FIND,
        attempts: 35,
        seconds: 34,
        first_seen: at(0, 100),
        last_seen: at(34, 100),
        last_status: 200,
      },
    ]);
  });

  it("keeps a wait together when other commands run between its attempts", () => {
    const log = [0, 1, 2, 3]
      .flatMap((i) => [...findAttempt(i), ...sourceCall(i)])
      .join("\n");

    const { repeated } = summarizeRepeatedCommands(log);

    expect(repeated.map((r) => [r.command, r.attempts])).toEqual([
      [FIND, 4],
      ['getPageSource(["f30db832"])', 4],
    ]);
  });

  it("splits attempts more than 5 seconds apart into separate waits", () => {
    const log = [0, 1, 2, 20, 21, 22].flatMap((i) => findAttempt(i)).join("\n");

    const { repeated } = summarizeRepeatedCommands(log);

    expect(repeated.map((r) => r.attempts)).toEqual([3, 3]);
  });

  it("ignores commands sent fewer than 3 times in a row", () => {
    const log = [...findAttempt(0), ...findAttempt(1)].join("\n");

    expect(summarizeRepeatedCommands(log).repeated).toEqual([]);
  });

  it("does not count typing different text as a repeated command", () => {
    const typing = (second: number, text: string) => [
      `${at(second, 0)} - [HTTP] --> POST /wd/hub/session/f30db832/element/abc/value`,
      `${at(second, 1)} - [HTTP] {"text":"${text}","value":["x"]}`,
      `${at(second, 2)} - [HTTP] <-- POST /wd/hub/session/f30db832/element/abc/value 200 10 ms - 20`,
    ];
    const log = [
      ...typing(0, "alice"),
      ...typing(1, "bob"),
      ...typing(2, "carol"),
    ].join("\n");

    expect(summarizeRepeatedCommands(log).repeated).toEqual([]);
  });

  it("does not count typing through mobile: type as a repeated command", () => {
    const typing = (second: number, text: string) => [
      `${at(second, 0)} - [HTTP] --> POST /wd/hub/session/f30db832/execute/sync`,
      `${at(second, 1)} - [HTTP] {"script":"mobile: type","args":[{"text":"${text}"}]}`,
      `${at(second, 2)} - [HTTP] <-- POST /wd/hub/session/f30db832/execute/sync 200 10 ms - 20`,
    ];
    const log = [
      ...typing(0, "alice"),
      ...typing(1, "bob"),
      ...typing(2, "carol"),
    ].join("\n");

    expect(summarizeRepeatedCommands(log).repeated).toEqual([]);
  });

  it("keeps a wait together when each find is slow", () => {
    // A 10 s implicit wait: each find answers about 10 s after it is sent.
    const slowFind = (start: number) => [
      `${at(start, 0)} - [HTTP] --> POST /wd/hub/session/f30db832/element`,
      `${at(start, 1)} - [debug] [W3C (f30db832)] Calling AppiumDriver.findElement() with args: ["xpath","${SELECTOR}","f30db832"]`,
      `${at(start + 10, 0)} - [HTTP] <-- POST /wd/hub/session/f30db832/element 404 10000 ms - 574`,
    ];
    const log = [0, 10.5, 21, 31.5]
      .flatMap((s) => slowFind(Math.floor(s)))
      .join("\n");

    const { repeated } = summarizeRepeatedCommands(log);

    expect(repeated).toHaveLength(1);
    expect(repeated[0]).toMatchObject({
      command: FIND,
      attempts: 4,
      last_status: 404,
    });
  });
});

describe("retrieveAppiumLogs with repeated commands", () => {
  beforeEach(() => vi.restoreAllMocks());

  function mockLog(log: string) {
    vi.spyOn(apiClient, "get").mockResolvedValue({
      ok: true,
      status: 200,
      data: log,
    } as never);
  }

  it("adds the repeated commands after the failures", async () => {
    mockLog([0, 1, 2].flatMap((i) => findAttempt(i)).join("\n"));

    const text = await retrieveAppiumLogs("b", "s", {} as never);

    expect(text).toMatch(/Repeated Commands \(1;/);
    expect(text).toContain('"attempts": 3');
  });

  it("leaves the output unchanged when nothing repeats", async () => {
    mockLog(findAttempt(0).join("\n"));

    const text = await retrieveAppiumLogs("b", "s", {} as never);

    expect(text).not.toContain("Repeated Commands");
  });
});
