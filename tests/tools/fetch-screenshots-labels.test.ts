import { describe, it, expect, vi, beforeEach, Mock } from "vitest";
import { ScreenshotUrlScanner } from "../../src/tools/automate-utils/fetch-screenshots";
import { fetchAutomationScreenshotsTool } from "../../src/tools/automate";
import { SessionType } from "../../src/lib/constants";
import { apiClient } from "../../src/lib/apiClient";

vi.mock("../../src/lib/apiClient", () => ({
  apiClient: { get: vi.fn() },
}));
vi.mock("../../src/logger", () => ({
  default: { error: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const config = {
  "browserstack-username": "fake-user",
  "browserstack-access-key": "fake-key",
};

const S = "9eaca30c2d3fb8517ac11e469724ab2421bc63c3";
const S3 = `https://automate.browserstack.com/s3-debug/browserstack-debug-screenshots-prod-use1/${S}`;

function debugLog(count: number): string {
  return Array.from(
    { length: count },
    (_, i) => `2026-12-15 9:0:${i + 1}:5 DEBUG ${S3}/screenshot-${i + 1}.jpeg`,
  ).join("\n");
}

function serve(log: string) {
  (apiClient.get as Mock).mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith("/logs")) {
      return Promise.resolve({ ok: true, status: 200, data: log });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      data: Buffer.from(`png-${url}`),
    });
  });
}

describe("screenshot times from the session log", () => {
  it("keeps each URL's log time, zero-padded", () => {
    const scanner = new ScreenshotUrlScanner();
    scanner.push(`2026-12-5 9:7:3:16 DEBUG ${S3}/a.jpeg`);
    scanner.push(
      `2026-12-5 9:7:4:1 REQUEST [2026-12-5 9:7:4:1] GET /session/${S}/screenshot {}`,
    );
    scanner.push(`2026-12-5 9:7:5:2 RESPONSE {"value":"${S3}/b.png"}`);

    expect(scanner.entries()).toEqual([
      { url: `${S3}/a.jpeg`, takenAt: "2026-12-05 09:07:03" },
      { url: `${S3}/b.png`, takenAt: "2026-12-05 09:07:05" },
    ]);
  });

  it("keeps a repeated URL at its first sighting", () => {
    const scanner = new ScreenshotUrlScanner();
    scanner.push(`2026-12-15 9:0:1:0 DEBUG ${S3}/a.jpeg`);
    scanner.push(`2026-12-15 9:0:9:0 DEBUG ${S3}/a.jpeg`);

    expect(scanner.entries()).toEqual([
      { url: `${S3}/a.jpeg`, takenAt: "2026-12-15 09:00:01" },
    ]);
  });
});

describe("fetchAutomationScreenshots labels", () => {
  beforeEach(() => vi.clearAllMocks());

  it("labels the last five of twelve with their place and time, oldest first", async () => {
    serve(debugLog(12));

    const result = await fetchAutomationScreenshotsTool(
      { sessionId: S, sessionType: SessionType.Automate },
      config,
    );

    const texts = result.content
      .filter((block) => block.type === "text")
      .map((block) => (block as { text: string }).text);
    expect(texts).toEqual([
      "Retrieved the last 5 of 12 screenshots in the session, oldest first.",
      "Screenshot 8 of 12, taken at 2026-12-15 09:00:08",
      "Screenshot 9 of 12, taken at 2026-12-15 09:00:09",
      "Screenshot 10 of 12, taken at 2026-12-15 09:00:10",
      "Screenshot 11 of 12, taken at 2026-12-15 09:00:11",
      "Screenshot 12 of 12, taken at 2026-12-15 09:00:12",
    ]);
    const images = result.content.filter((block) => block.type === "image");
    expect(images).toHaveLength(5);
    expect(result.content[1].type).toBe("text");
    expect(result.content[2].type).toBe("image");
  });

  it("keeps the original summary when every screenshot is returned", async () => {
    serve(debugLog(2));

    const result = await fetchAutomationScreenshotsTool(
      { sessionId: S, sessionType: SessionType.Automate },
      config,
    );

    expect((result.content[0] as { text: string }).text).toBe(
      "Retrieved 2 screenshot(s) from the end of the session.",
    );
    expect((result.content[1] as { text: string }).text).toBe(
      "Screenshot 1 of 2, taken at 2026-12-15 09:00:01",
    );
  });
});
