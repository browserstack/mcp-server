import { describe, it, expect } from "vitest";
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
});
