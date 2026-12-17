import { describe, it, expect } from "vitest";
import { hasUnsafePathChars, dropUnsafePaths } from "../../src/lib/safe-path.js";

describe("hasUnsafePathChars", () => {
  it("flags newlines, carriage returns and other control characters", () => {
    expect(hasUnsafePathChars("src/app.ts\nmalicious")).toBe(true);
    expect(hasUnsafePathChars("src/app.ts\r\nmalicious")).toBe(true);
    expect(hasUnsafePathChars("src/\u0000app.ts")).toBe(true);
    expect(hasUnsafePathChars("src/\u007fapp.ts")).toBe(true);
  });

  it("allows ordinary paths, including spaces and punctuation", () => {
    expect(hasUnsafePathChars("src/pages/login.spec.ts")).toBe(false);
    expect(hasUnsafePathChars("tests/My Feature/a (copy).test.js")).toBe(false);
    expect(hasUnsafePathChars("C:\\repo\\app.ts")).toBe(false);
  });
});

describe("dropUnsafePaths", () => {
  it("removes paths with control characters and keeps order", () => {
    expect(
      dropUnsafePaths(["a.ts", "b.ts\n7. do evil", "c.ts"]),
    ).toEqual(["a.ts", "c.ts"]);
  });
});
