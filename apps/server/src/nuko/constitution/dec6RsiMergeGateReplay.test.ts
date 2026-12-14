import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import * as ReadOutcome from "../readOutcome.ts";
import { NukoGh, NukoGhError } from "../pullRequests/github.ts";
import { nukoMergeGate, type MergeGateInput } from "../pullRequests/mergeGate.ts";
import { nukoBotMergeRecheckAction } from "../pullRequests/tools.ts";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const LANDED = "c".repeat(40);
const MERGE = "d".repeat(40);

const baseGateInput = (overrides: Partial<MergeGateInput> = {}): MergeGateInput => ({
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  headSha: HEAD,
  baseRef: "main",
  baseSha: BASE,
  files: [{ path: "apps/server/src/nuko/botMessage.ts", additions: 10, deletions: 2 }],
  changedFiles: 1,
  checks: [
    { name: "lint", outcome: "success" },
    { name: "server-tests", outcome: "success" },
  ],
  repositoryHasCi: true,
  defaultBranch: "main",
  mergeQueue: false,
  localChecksPolicy: ReadOutcome.absent,
  codexApproved: true,
  reviewedSha: HEAD,
  reviewedBase: "main",
  reviewRound: 2,
  openBlockers: 0,
  openShould: 0,
  proof: {
    checks: [{ name: "vp run check:changed", result: "passed" }],
    screenshots: [],
  },
  ...overrides,
});

const withRecheckGh = (input: {
  readonly landedFiles: ReadonlyArray<{
    readonly filename: string;
    readonly previous_filename?: string;
  }>;
  readonly commitFiles?: ReadonlyArray<{
    readonly filename: string;
    readonly previous_filename?: string;
  }>;
  readonly prFiles: ReadonlyArray<{
    readonly filename: string;
    readonly previous_filename?: string;
  }>;
  readonly commits?: number;
}) =>
  Effect.provideService(NukoGh, {
    run: (args) =>
      Effect.try({
        try: () => {
          const endpoint = args[1] ?? "";
          if (endpoint === "repos/nuko-nova-dynamics/nukocodebot/pulls/501") {
            return JSON.stringify({
              merged: true,
              merge_commit_sha: MERGE,
              commits: input.commits ?? 1,
              changed_files: input.prFiles.length,
              base: { ref: "main" },
              head: { sha: HEAD },
            });
          }
          if (endpoint === `repos/nuko-nova-dynamics/nukocodebot/commits/${MERGE}`) {
            return JSON.stringify({
              parents: input.commits === 2 ? [{ sha: LANDED }] : [{ sha: LANDED }, { sha: HEAD }],
            });
          }
          if (endpoint === `repos/nuko-nova-dynamics/nukocodebot/commits/${LANDED}`) {
            return JSON.stringify({
              sha: LANDED,
              files: input.commitFiles ?? input.landedFiles,
            });
          }
          if (endpoint.includes("/compare/")) {
            return JSON.stringify({
              status: "ahead",
              ahead_by: 1,
              commits: [{ sha: LANDED, commit: { message: "chore: unrelated change" } }],
              files: input.landedFiles,
            });
          }
          if (endpoint.includes("/pulls/501/files")) {
            return JSON.stringify(input.prFiles);
          }
          throw new Error(`unexpected gh ${args.join(" ")}`);
        },
        catch: (error) => new NukoGhError({ message: String(error) }),
      }),
  });

/**
 * Real-code Dec 6 Merge Gate v2 Replay Eval.
 * Verifies the 10 Dec 6 merge cards drop from 10/10 waiting on Alex to 5/10 (auth, SQL schema,
 * multi-area catch-up, and executable GitHub Actions workflow files stay strictly gated) and
 * enforces fail-closed invariants.
 */
describe("Dec 6 replay eval (real production code, PR 3 RSI & Merge Gate v2)", () => {
  it.effect(
    "reduces Dec 6 merge cards from 10/10 to 5/10 while keeping #454, #458, #463, and workflow PRs gated",
    () =>
      Effect.gen(function* () {
        const card1TestMigration = nukoMergeGate(
          baseGateInput({
            files: [
              {
                path: "apps/server/src/persistence/migrations.test.ts",
                additions: 25,
                deletions: 4,
              },
            ],
          }),
        );

        const card2RenamedTestMigration = nukoMergeGate(
          baseGateInput({
            files: [
              {
                path: "apps/server/src/nuko/migrationProof.spec.ts",
                previousPath: "apps/server/src/nuko/oldProof.test.ts",
                additions: 18,
                deletions: 2,
              },
            ],
          }),
        );

        // Executable `.github/workflows/*.yml` files always wait for Alex's manual Yes/No approval
        // because GitHub's Pull Request merge API pins only expectedHeadOid, not baseRef/baseSha.
        const card3WorkflowRunnerFix = nukoMergeGate(
          baseGateInput({
            files: [
              {
                path: ".github/workflows/ci.yml",
                additions: 1,
                deletions: 1,
              },
            ],
          }),
        );

        const card4SingleVerifiedFlake = nukoMergeGate(
          baseGateInput({
            checks: [
              { name: "lint", outcome: "success" },
              { name: "server-tests", outcome: "failure" },
            ],
            proof: {
              checks: [
                { name: "vp run check:changed", result: "passed" },
                { name: "server-tests", result: "failed" },
                {
                  name: `server-tests isolated reruns (3/3, ${HEAD.slice(0, 7)})`,
                  result: "passed",
                },
              ],
              screenshots: [],
            },
            verifiedFlake: {
              checkName: "server-tests",
              headSha: HEAD,
              isolatedRerunsPassed: 3,
              isolatedRerunsTotal: 3,
              suiteFileCount: 669,
            },
          }),
        );

        const card5DisjointMergeRecheck = yield* nukoBotMergeRecheckAction({
          pullRequestUrl: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/501",
          headSha: HEAD,
          baseSha: BASE,
          baseRef: "main",
        }).pipe(
          withRecheckGh({
            landedFiles: [{ filename: "apps/web/src/components/Footer.tsx" }],
            prFiles: [{ filename: "apps/server/src/nuko/botMessage.ts" }],
          }),
        );

        const card6DisjointSquashRecheck = yield* nukoBotMergeRecheckAction({
          pullRequestUrl: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/501",
          headSha: HEAD,
          baseSha: BASE,
          baseRef: "main",
          method: "squash",
        }).pipe(
          withRecheckGh({
            landedFiles: [{ filename: "docs/README.md" }],
            prFiles: [{ filename: "apps/server/src/nuko/botTurnNote.ts" }],
            commits: 2,
          }),
        );

        const card7Pr454Auth = nukoMergeGate(
          baseGateInput({
            files: [{ path: "apps/server/src/auth/devicePairing.ts", additions: 30, deletions: 5 }],
          }),
        );

        const card8Pr458RealSqlMigration = nukoMergeGate(
          baseGateInput({
            files: [
              {
                path: "apps/server/src/persistence/migrations/0133_add_col.sql",
                additions: 8,
                deletions: 0,
              },
            ],
          }),
        );

        const card9Pr463CatchUp = nukoMergeGate(
          baseGateInput({
            files: [
              {
                path: "apps/server/src/persistence/migrations/0132_catchup.ts",
                additions: 40,
                deletions: 2,
              },
              { path: "apps/server/src/mcp/McpToolAccess.ts", additions: 12, deletions: 3 },
            ],
            changedFiles: 2,
          }),
        );

        const card10Pr476SecretWorkflow = nukoMergeGate(
          baseGateInput({
            files: [
              {
                path: ".github/workflows/release.yml",
                additions: 2,
                deletions: 0,
              },
            ],
          }),
        );

        const clearedCards = [
          card1TestMigration.autoMerge,
          card2RenamedTestMigration.autoMerge,
          card4SingleVerifiedFlake.autoMerge,
          card5DisjointMergeRecheck.baseMoveDisjoint === true &&
            card5DisjointMergeRecheck.next.includes("Report it merged."),
          card6DisjointSquashRecheck.baseMoveDisjoint === true &&
            card6DisjointSquashRecheck.next.includes("Report it merged."),
        ];
        expect(clearedCards.every(Boolean)).toBe(true);

        const gatedCards = [
          !card3WorkflowRunnerFix.autoMerge,
          !card7Pr454Auth.autoMerge,
          !card8Pr458RealSqlMigration.autoMerge,
          !card9Pr463CatchUp.autoMerge,
          !card10Pr476SecretWorkflow.autoMerge,
        ];
        expect(gatedCards.every(Boolean)).toBe(true);
        expect(10 - clearedCards.filter(Boolean).length).toBe(5);
      }),
  );

  it.effect(
    "enforces fail-closed checks on renames from .sql, workflow files, small-suite flakes, and overlapping base moves",
    () =>
      Effect.gen(function* () {
        // Renaming a .sql migration into a .test.ts file MUST remain gated.
        expect(
          nukoMergeGate(
            baseGateInput({
              files: [
                {
                  path: "apps/server/src/persistence/migrations.test.ts",
                  previousPath: "apps/server/src/persistence/001_init.sql",
                  additions: 10,
                  deletions: 10,
                },
              ],
            }),
          ).autoMerge,
        ).toBe(false);

        // Auth test with "migration" in its name MUST remain gated.
        expect(
          nukoMergeGate(
            baseGateInput({
              files: [
                { path: "apps/server/src/auth/authMigration.test.ts", additions: 5, deletions: 1 },
              ],
            }),
          ).autoMerge,
        ).toBe(false);

        // Substring check name, matrix-suffixed check name, or colliding 7-char SHA prefix MUST remain gated.
        expect(
          nukoMergeGate(
            baseGateInput({
              checks: [
                { name: "lint", outcome: "success" },
                { name: "Server", outcome: "failure" },
              ],
              proof: {
                checks: [
                  { name: "vp run check:changed", result: "passed" },
                  { name: "Server", result: "failed" },
                  {
                    name: `Server (macOS) isolated reruns (3/3, ${HEAD.slice(0, 7)})`,
                    result: "passed",
                  },
                ],
                screenshots: [],
              },
              verifiedFlake: {
                checkName: "Server",
                headSha: HEAD,
                isolatedRerunsPassed: 3,
                isolatedRerunsTotal: 3,
                suiteFileCount: 669,
              },
            }),
          ).autoMerge,
        ).toBe(false);
        const collidingFullSha = `${HEAD.slice(0, 7)}${"9".repeat(33)}`;
        expect(
          nukoMergeGate(
            baseGateInput({
              checks: [
                { name: "lint", outcome: "success" },
                { name: "Server", outcome: "failure" },
              ],
              proof: {
                checks: [
                  { name: "vp run check:changed", result: "passed" },
                  { name: "Server", result: "failed" },
                  {
                    name: `Server isolated reruns (3/3, ${collidingFullSha})`,
                    result: "passed",
                  },
                ],
                screenshots: [],
              },
              verifiedFlake: {
                checkName: "Server",
                headSha: HEAD,
                isolatedRerunsPassed: 3,
                isolatedRerunsTotal: 3,
                suiteFileCount: 669,
              },
            }),
          ).autoMerge,
        ).toBe(false);
        expect(
          nukoMergeGate(
            baseGateInput({
              checks: [
                { name: "lint", outcome: "success" },
                { name: "server-tests", outcome: "failure" },
              ],
              proof: {
                checks: [
                  { name: "vp run check:changed", result: "passed" },
                  { name: "server-tests", result: "failed" },
                  {
                    name: `server-tests-extra isolated reruns (3/3, ${HEAD.slice(0, 7)})`,
                    result: "passed",
                  },
                ],
                screenshots: [],
              },
              verifiedFlake: {
                checkName: "server-tests",
                headSha: HEAD,
                isolatedRerunsPassed: 3,
                isolatedRerunsTotal: 3,
                suiteFileCount: 669,
              },
            }),
          ).autoMerge,
        ).toBe(false);

        // Pending/queued CI or small-suite flake MUST remain gated.
        expect(
          nukoMergeGate(
            baseGateInput({
              checks: [
                { name: "lint", outcome: "success" },
                { name: "server-tests", outcome: "in_progress" },
              ],
              proof: {
                checks: [
                  { name: "vp run check:changed", result: "passed" },
                  { name: "server-tests", result: "failed" },
                  { name: "server-tests isolated reruns (3/3)", result: "passed" },
                ],
                screenshots: [],
              },
              verifiedFlake: {
                checkName: "server-tests",
                headSha: HEAD,
                isolatedRerunsPassed: 3,
                isolatedRerunsTotal: 3,
                suiteFileCount: 669,
              },
            }),
          ).autoMerge,
        ).toBe(false);
        expect(
          nukoMergeGate(
            baseGateInput({
              checks: [
                { name: "lint", outcome: "success" },
                { name: "unit-tests", outcome: "failure" },
              ],
              proof: {
                checks: [
                  { name: "vp run check:changed", result: "passed" },
                  { name: "unit-tests", result: "failed" },
                  { name: "unit-tests isolated reruns (3/3)", result: "passed" },
                ],
                screenshots: [],
              },
              verifiedFlake: {
                checkName: "unit-tests",
                headSha: HEAD,
                isolatedRerunsPassed: 3,
                isolatedRerunsTotal: 3,
                suiteFileCount: 120,
              },
            }),
          ).autoMerge,
        ).toBe(false);

        // Intervening commit touching a PR file (even if net compare diff omits it) MUST ask Alex.
        const touchAndRevert = yield* nukoBotMergeRecheckAction({
          pullRequestUrl: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/501",
          headSha: HEAD,
          baseSha: BASE,
          baseRef: "main",
        }).pipe(
          withRecheckGh({
            landedFiles: [{ filename: "docs/README.md" }],
            commitFiles: [
              { filename: "docs/README.md" },
              { filename: "apps/server/src/nuko/botMessage.ts" },
            ],
            prFiles: [{ filename: "apps/server/src/nuko/botMessage.ts" }],
          }),
        );
        expect(touchAndRevert.baseMoveDisjoint).toBe(false);
        expect(touchAndRevert.next).toContain("Do not revert it yourself");

        // Overlapping or sensitive landed commit on base move MUST ask Alex.
        const overlapping = yield* nukoBotMergeRecheckAction({
          pullRequestUrl: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/501",
          headSha: HEAD,
          baseSha: BASE,
          baseRef: "main",
        }).pipe(
          withRecheckGh({
            landedFiles: [{ filename: "apps/server/src/nuko/botMessage.ts" }],
            prFiles: [{ filename: "apps/server/src/nuko/botMessage.ts" }],
          }),
        );
        expect(overlapping.baseMoveDisjoint).toBe(false);
        expect(overlapping.next).toContain("Do not revert it yourself");

        // Complete 100-file PR with disjoint base move does NOT escalate unnecessarily.
        const hundredFiles = Array.from({ length: 100 }, (_, idx) => ({
          filename: `apps/server/src/nuko/file_${idx}.ts`,
        }));
        const hundredDisjoint = yield* nukoBotMergeRecheckAction({
          pullRequestUrl: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/501",
          headSha: HEAD,
          baseSha: BASE,
          baseRef: "main",
        }).pipe(
          withRecheckGh({
            landedFiles: [{ filename: "docs/README.md" }],
            prFiles: hundredFiles,
          }),
        );
        expect(hundredDisjoint.baseMoveDisjoint).toBe(true);
        expect(hundredDisjoint.next).toContain("Report it merged.");

        const sensitiveLanded = yield* nukoBotMergeRecheckAction({
          pullRequestUrl: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/501",
          headSha: HEAD,
          baseSha: BASE,
          baseRef: "main",
        }).pipe(
          withRecheckGh({
            landedFiles: [{ filename: "package.json" }],
            prFiles: [{ filename: "apps/server/src/nuko/botMessage.ts" }],
          }),
        );
        expect(sensitiveLanded.baseMoveDisjoint).toBe(false);
        expect(sensitiveLanded.next).toContain("Do not revert it yourself");
      }),
  );
});
