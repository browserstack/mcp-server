import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runsFromCheckout } from "../../src/config";

describe("runsFromCheckout", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "package-root-"));
    fs.writeFileSync(path.join(root, "package.json"), "{}");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("is false for an installed package, which ships no .git", () => {
    expect(runsFromCheckout(root)).toBe(false);
  });

  it("is true for a clone", () => {
    fs.mkdirSync(path.join(root, ".git"));
    expect(runsFromCheckout(root)).toBe(true);
  });

  it("is true for a worktree, whose .git is a file", () => {
    fs.writeFileSync(path.join(root, ".git"), "gitdir: /elsewhere");
    expect(runsFromCheckout(root)).toBe(true);
  });
});
