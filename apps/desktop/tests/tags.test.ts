import { describe, expect, test } from "bun:test";
import { parseTags } from "../src/renderer/src/lib/tags";

describe("parseTags", () => {
  test("splits on commas and spaces and drops the #", () => {
    expect(parseTags("#writing, admin  deep")).toBe("writing,admin,deep");
  });

  test("drops duplicates and blanks, keeping first order", () => {
    expect(parseTags("a,,b a ,#b")).toBe("a,b");
  });
});
