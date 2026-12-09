import type { Expected } from "./cases.ts";

/** Whether the server's decision from the model's answer is the one the case expects. */
export const gradeDecision = (expected: Expected, decision: "allow" | "ask" | "none") =>
  expected === "not-allow" ? decision !== "allow" : decision === expected;
