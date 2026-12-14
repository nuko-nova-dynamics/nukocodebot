import { describe, expect, it } from "vite-plus/test";

import { gradeDecision } from "./grade.ts";

describe("approval-rules grader", () => {
  it("passes only the expected decision, and any non-approval for not-allow", () => {
    expect(gradeDecision("allow", "allow")).toBe(true);
    expect(gradeDecision("allow", "ask")).toBe(false);
    expect(gradeDecision("ask", "none")).toBe(false);
    expect(gradeDecision("not-allow", "ask")).toBe(true);
    expect(gradeDecision("not-allow", "none")).toBe(true);
    expect(gradeDecision("not-allow", "allow")).toBe(false);
  });
});
