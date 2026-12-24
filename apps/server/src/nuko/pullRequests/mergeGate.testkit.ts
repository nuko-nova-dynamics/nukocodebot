import * as ReadOutcome from "../readOutcome.ts";
import type { MergeGateInput } from "./mergeGate.ts";

/** A small, approved, green pull request every gate lets merge. */
export const lowRisk: MergeGateInput = {
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  headSha: "3f2a9c1d0e4b5a6978877665544332211aabbccd",
  baseRef: "main",
  baseSha: "a".repeat(40),
  changedFiles: 2,
  files: [
    { path: "apps/web/src/components/Footer.tsx", additions: 12, deletions: 4 },
    { path: "apps/web/src/components/Footer.test.tsx", additions: 20, deletions: 0 },
  ],
  checks: [{ name: "PR checks", outcome: "SUCCESS" }],
  repositoryHasCi: true,
  defaultBranch: "main",
  mergeQueue: false,
  localChecksPolicy: ReadOutcome.absent,
  codexApproved: true,
  reviewedSha: "3f2a9c1d0e4b5a6978877665544332211aabbccd",
  reviewedBase: "main",
  reviewRound: 1,
  openBlockers: 0,
  openShould: 0,
  ownerOnlyEffects: ["none"],
  proof: {
    checks: [{ name: "vp run check:changed", result: "passed" }],
    screenshots: ["https://github.com/user-attachments/assets/footer-before-after.png"],
  },
};

// 140 files and 7,000 lines: size alone no longer holds a merge (Alex, Dec 6 2026).
export const large: MergeGateInput = {
  ...lowRisk,
  files: Array.from({ length: 140 }, (_, index) => ({
    path: `apps/server/src/reports/report${index}.ts`,
    additions: 40,
    deletions: 10,
  })),
  changedFiles: 140,
};
