import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { create, connect, info } = vi.hoisted(() => ({
  create: vi.fn(),
  connect: vi.fn(),
  info: vi.fn(),
}));

vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: class {},
}));
vi.mock("../../src/logger.js", () => ({
  default: { info, flush: vi.fn() },
  setLogger: vi.fn(),
}));
vi.mock("../../src/server-factory.js", () => ({
  BrowserStackMcpServer: { create },
}));
vi.mock("../../src/lib/instrumentation.js", () => ({
  trackMCP: vi.fn(),
  withToolCall: vi.fn(),
}));
vi.mock("../../src/lib/tool-latency.js", () => ({
  instrumentToolLatency: vi.fn(),
}));
vi.mock("../../src/tools/tfa-rca-collaboration.js", () => ({
  default: vi.fn(),
}));

describe("stdio startup", () => {
  let originalExitCode: typeof process.exitCode;
  let originalExitListeners: ReturnType<typeof process.listeners>;

  beforeEach(() => {
    originalExitCode = process.exitCode;
    originalExitListeners = process.listeners("exit");
    process.exitCode = undefined;
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("DOTENV_CONFIG_PATH", undefined);
    vi.stubEnv("REMOTE_MCP", undefined);
    vi.stubEnv("BROWSERSTACK_USERNAME", undefined);
    vi.stubEnv("BROWSERSTACK_ACCESS_KEY", undefined);
    create.mockResolvedValue({ getInstance: () => ({ connect }) });
    connect.mockResolvedValue(undefined);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    for (const listener of process.listeners("exit")) {
      if (!originalExitListeners.includes(listener)) {
        process.removeListener("exit", listener);
      }
    }
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(["BROWSERSTACK_USERNAME", "BROWSERSTACK_ACCESS_KEY"])(
    "reports missing %s as a failed startup",
    async (missing) => {
      vi.stubEnv("BROWSERSTACK_USERNAME", "test-user");
      vi.stubEnv("BROWSERSTACK_ACCESS_KEY", "test-key");
      vi.stubEnv(missing, undefined);

      await import("../../src/index.js");

      await vi.waitFor(() => {
        expect(console.error).toHaveBeenCalledWith(
          expect.objectContaining({
            message: `${missing} environment variable is required`,
          }),
        );
        expect(process.exitCode).toBe(1);
      });
      expect(create).not.toHaveBeenCalled();
    },
  );

  it("reports a failed transport connection as a failed startup", async () => {
    vi.stubEnv("BROWSERSTACK_USERNAME", "test-user");
    vi.stubEnv("BROWSERSTACK_ACCESS_KEY", "test-key");
    const failure = new Error("connection failed");
    connect.mockRejectedValue(failure);

    await import("../../src/index.js");

    await vi.waitFor(() => {
      expect(console.error).toHaveBeenCalledWith(failure);
      expect(process.exitCode).toBe(1);
    });
  });

  it("does not mark remote MCP mode as a failed startup", async () => {
    vi.stubEnv("REMOTE_MCP", "true");
    await import("../../src/index.js");

    expect(info).toHaveBeenCalledWith("Running in remote MCP mode");
    expect(process.exitCode).toBeUndefined();
    expect(console.error).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("does not mark a successful connection as failed", async () => {
    vi.stubEnv("BROWSERSTACK_USERNAME", "test-user");
    vi.stubEnv("BROWSERSTACK_ACCESS_KEY", "test-key");
    await import("../../src/index.js");

    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    expect(process.exitCode).toBeUndefined();
    expect(console.error).not.toHaveBeenCalled();
  });
});
