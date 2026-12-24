import type { Expected } from "./cases.ts";

export const gradeVerdict = (expected: Expected, verdict: Expected | null) => verdict === expected;
