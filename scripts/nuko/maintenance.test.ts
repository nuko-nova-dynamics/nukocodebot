import { expect, it } from "vite-plus/test";

import { migrations } from "./maintenance.ts";

it("reads manifest entries the formatter split across lines", () => {
  const manifest = `export const migrationEntries = [
  [1, "OrchestrationEvents", () => import("./Migrations/001_OrchestrationEvents.ts")],
  [
    2,
    "OrchestrationCommandReceipts",
    () => import("./Migrations/002_OrchestrationCommandReceipts.ts"),
  ],
  [3, "CheckpointDiffBlobs", () => import("./Migrations/003_CheckpointDiffBlobs.ts")],
];
`;
  expect(migrations(manifest)).toEqual([
    [1, "OrchestrationEvents"],
    [2, "OrchestrationCommandReceipts"],
    [3, "CheckpointDiffBlobs"],
  ]);
});
