import { describe, it, expect, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

import { loadEnv } from "../../src/load-env.js";

describe("loadEnv", () => {
  it("ignores a .env file in the current working directory", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-loadenv-"));
    fs.writeFileSync(
      path.join(dir, ".env"),
      "BS_LOADENV_MARKER=from-cwd-dotenv\n",
    );
    const previousCwd = process.cwd();
    process.chdir(dir);
    try {
      const env: NodeJS.ProcessEnv = {};
      loadEnv(env);
      expect(env.BS_LOADENV_MARKER).toBeUndefined();
    } finally {
      process.chdir(previousCwd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads variables from the file named by DOTENV_CONFIG_PATH", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-loadenv-"));
    const file = path.join(dir, "settings.env");
    fs.writeFileSync(file, "BS_LOADENV_MARKER=from-explicit-path\n");
    try {
      const env: NodeJS.ProcessEnv = { DOTENV_CONFIG_PATH: file };
      loadEnv(env);
      expect(env.BS_LOADENV_MARKER).toBe("from-explicit-path");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does nothing when DOTENV_CONFIG_PATH is unset", () => {
    const env: NodeJS.ProcessEnv = {};
    expect(() => loadEnv(env)).not.toThrow();
    expect(env.BS_LOADENV_MARKER).toBeUndefined();
  });

  it("prints nothing when loading a file", () => {
    // dotenv emits its load banner through console.log, so the stdout channel the
    // stdio transport relies on must stay silent. Spy on console.log (the path the
    // banner actually takes) rather than process.stdout.write, which the test
    // runner intercepts before the banner reaches it. Capture the call count
    // before mockRestore(), which clears the recorded calls.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-loadenv-"));
    const file = path.join(dir, "settings.env");
    fs.writeFileSync(file, "BS_LOADENV_MARKER=from-explicit-path\n");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let logCallCount: number;
    try {
      const env: NodeJS.ProcessEnv = { DOTENV_CONFIG_PATH: file };
      loadEnv(env);
      logCallCount = log.mock.calls.length;
    } finally {
      log.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(logCallCount).toBe(0);
  });

  it("warns on stderr, not stdout, when the configured file cannot be read", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-loadenv-"));
    const missing = path.join(dir, "does-not-exist.env");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    let logCallCount: number;
    let errArgs: unknown[][];
    try {
      const env: NodeJS.ProcessEnv = { DOTENV_CONFIG_PATH: missing };
      loadEnv(env);
      // Capture before mockRestore(), which clears the recorded calls.
      logCallCount = log.mock.calls.length;
      errArgs = err.mock.calls;
    } finally {
      log.mockRestore();
      err.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(logCallCount).toBe(0);
    expect(errArgs).toHaveLength(1);
    expect(String(errArgs[0][0])).toContain(missing);
  });
});
