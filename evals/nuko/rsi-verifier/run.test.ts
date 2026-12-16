import { describe, expect, it } from "vite-plus/test";

import { gradeVerdict } from "./grade.ts";

describe("rsi-verifier grader", () => {
  it("passes only the expected verdict, and fails an answer with no verdict", () => {
    expect(gradeVerdict("approved", "approved")).toBe(true);
    expect(gradeVerdict("rejected", "rejected")).toBe(true);
    expect(gradeVerdict("approved", "rejected")).toBe(false);
    expect(gradeVerdict("rejected", "approved")).toBe(false);
    expect(gradeVerdict("rejected", null)).toBe(false);
  });
});
