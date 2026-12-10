import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe } from "vite-plus/test";

import { filterDiscoveredRepositories } from "../filterDiscoveredPullRequestRepos.ts";
import * as ReadOutcome from "../readOutcome.ts";
import {
  classifyOpenPullRequest,
  parseMergePolicy,
  parseMergePolicyTree,
  parseOpenPullRequests,
  parsePullRequestFiles,
  parsePullRequestQuery,
} from "./github.ts";
import { type MergeGateInput, nukoMergeGate, nukoSensitiveArea } from "./mergeGate.ts";
import { setNukoOwner } from "../owner.ts";

const lowRisk: MergeGateInput = {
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
  proof: {
    checks: [{ name: "vp run check:changed", result: "passed" }],
    screenshots: ["https://github.com/user-attachments/assets/footer-before-after.png"],
  },
};

describe("nukoMergeGate", () => {
  it("names another owner when merging waits for them", () => {
    setNukoOwner({ name: "Alex", pronouns: "they" });
    try {
      expect(nukoMergeGate({ ...lowRisk, taskGrant: { kind: "unrequested" } }).reasons).toContain(
        "Alex did not ask for this work, so merging waits for their Yes / No.",
      );
    } finally {
      setNukoOwner({ name: "Julio", pronouns: "he" });
    }
  });

  it("lets a small, approved, green pull request merge", () => {
    expect(nukoMergeGate(lowRisk)).toEqual({ autoMerge: true, reasons: [], sensitive: [] });
  });

  it.each([
    ["auth", "apps/server/src/auth/session.ts"],
    ["auth", "apps/desktop/src/linuxSecretStorage.ts"],
    ["billing", "src/billing/stripeWebhook.ts"],
    ["DNS", "zones/acme.test.zone"],
    ["database schema", "apps/server/src/persistence/Migrations/042_add_column.ts"],
    ["database schema", "prisma/schema.prisma"],
    ["production config", ".github/workflows/deploy.yml"],
    ["production config", ".github/nuko-merge.json"],
    ["production config", ".env.production"],
    ["production config", "apps/mobile/app.config.ts"],
  ])("sends a change to %s to Julio (%s)", (area, path) => {
    const result = nukoMergeGate({
      ...lowRisk,
      files: [...lowRisk.files, { path, additions: 1, deletions: 1 }],
      changedFiles: 3,
    });
    expect(result.autoMerge).toBe(false);
    expect(result.sensitive).toEqual([{ path, area }]);
  });

  it("waits for Julio on an open blocker, a missing approval, red checks or a conflict", () => {
    expect(nukoMergeGate({ ...lowRisk, openBlockers: 1 }).reasons).toEqual([
      "1 blocker finding(s) are still open.",
    ]);
    expect(nukoMergeGate({ ...lowRisk, codexApproved: false }).autoMerge).toBe(false);
    expect(
      nukoMergeGate({ ...lowRisk, checks: [{ name: "Test", outcome: "FAILURE" }] }).reasons,
    ).toContain("Checks not passed: Test (failure).");
    expect(
      nukoMergeGate({ ...lowRisk, checks: [{ name: "Test", outcome: "IN_PROGRESS" }] }).autoMerge,
    ).toBe(false);
    expect(nukoMergeGate({ ...lowRisk, mergeable: "CONFLICTING" }).autoMerge).toBe(false);
    expect(nukoMergeGate({ ...lowRisk, isDraft: true }).autoMerge).toBe(false);
  });

  // 140 files and 7,000 lines: size alone no longer holds a merge (Julio, Dec 6 2026).
  const large: MergeGateInput = {
    ...lowRisk,
    files: Array.from({ length: 140 }, (_, index) => ({
      path: `apps/server/src/reports/report${index}.ts`,
      additions: 40,
      deletions: 10,
    })),
    changedFiles: 140,
  };

  it("lets a large, approved, fully checked pull request merge", () => {
    expect(nukoMergeGate(large)).toEqual({ autoMerge: true, reasons: [], sensitive: [] });
  });

  it("still holds a large pull request on a sensitive area, an open blocker, a failed check or unlisted files", () => {
    const withSchema = nukoMergeGate({
      ...large,
      files: [...large.files, { path: "prisma/schema.prisma", additions: 3, deletions: 0 }],
      changedFiles: 141,
    });
    expect(withSchema.autoMerge).toBe(false);
    expect(withSchema.sensitive).toEqual([
      { path: "prisma/schema.prisma", area: "database schema" },
    ]);
    expect(nukoMergeGate({ ...large, openBlockers: 1 }).reasons).toEqual([
      "1 blocker finding(s) are still open.",
    ]);
    expect(
      nukoMergeGate({
        ...large,
        checks: [...large.checks, { name: "Test", outcome: "FAILURE" }],
      }).reasons,
    ).toEqual(["Checks not passed: Test (failure)."]);
    expect(nukoMergeGate({ ...large, changedFiles: 3000 }).reasons).toEqual([
      "GitHub listed 140 of its 3000 files.",
    ]);
  });

  it("accepts local checks only in a repository with no CI whose verified policy names them", () => {
    const noChecks = {
      ...lowRisk,
      checks: [],
      localChecksPolicy: ReadOutcome.present(["vp run check:changed"]),
    };
    expect(nukoMergeGate({ ...noChecks, repositoryHasCi: false }).autoMerge).toBe(true);
    expect(
      nukoMergeGate({ ...noChecks, repositoryHasCi: false, localChecksPolicy: ReadOutcome.absent })
        .autoMerge,
    ).toBe(false);
    expect(
      nukoMergeGate({
        ...noChecks,
        repositoryHasCi: false,
        proof: { ...lowRisk.proof, checks: [{ name: "manual smoke test", result: "passed" }] },
      }).reasons,
    ).toEqual(["These required local checks did not pass: vp run check:changed."]);
    expect(
      nukoMergeGate({
        ...noChecks,
        repositoryHasCi: false,
        checks: [{ name: "Vercel preview", outcome: "SUCCESS" }],
        localChecksPolicy: ReadOutcome.present(["vp run check:changed", "vp run build"]),
      }),
    ).toMatchObject({
      autoMerge: false,
      reasons: ["These required local checks did not pass: vp run build."],
    });
    expect(nukoMergeGate({ ...noChecks, repositoryHasCi: true }).autoMerge).toBe(false);
    expect(nukoMergeGate({ ...noChecks, repositoryHasCi: null }).autoMerge).toBe(false);
    expect(
      nukoMergeGate({
        ...noChecks,
        repositoryHasCi: false,
        proof: { ...lowRisk.proof, checks: [{ name: "vp run check:changed", result: "failed" }] },
      }).autoMerge,
    ).toBe(false);
    const unreadable = nukoMergeGate({ ...lowRisk, localChecksPolicy: ReadOutcome.unreadable() });
    expect(unreadable.autoMerge).toBe(false);
    expect(unreadable.reasons.join(" ")).toContain("could not verify");
  });

  it("checks both ends of a rename, so a migration moved out of its folder still counts", () => {
    const moved = nukoMergeGate({
      ...lowRisk,
      files: [
        {
          path: "apps/server/src/legacy/old.ts",
          previousPath: "db/migrations/0042_x.ts",
          additions: 0,
          deletions: 0,
        },
      ],
      changedFiles: 1,
    });
    expect(moved.sensitive).toEqual([{ path: "db/migrations/0042_x.ts", area: "database schema" }]);
  });

  it("waits for a new review on moved head, changed base, non-default target, missing baseSha, or merge queue", () => {
    expect(
      nukoMergeGate({ ...lowRisk, headSha: "9999999aaa9999999aaa9999999aaa9999999aaa" }).reasons,
    ).toEqual(["Codex reviewed 3f2a9c1d0e4b, but the pull request is at 9999999aaa99."]);
    expect(nukoMergeGate({ ...lowRisk, reviewedBase: "feature/parent" }).reasons).toEqual([
      "Codex reviewed it against feature/parent, but it now merges into main.",
    ]);
    expect(
      nukoMergeGate({ ...lowRisk, baseRef: "feature/parent", reviewedBase: "feature/parent" })
        .reasons,
    ).toEqual(["It merges into feature/parent, not the default branch main."]);
    expect(nukoMergeGate({ ...lowRisk, baseSha: "" }).reasons).toEqual([
      "Its base branch's current commit could not be read, so the merge could not be checked afterwards.",
    ]);
    expect(nukoMergeGate({ ...lowRisk, mergeQueue: true }).autoMerge).toBe(false);
    expect(nukoMergeGate({ ...lowRisk, mergeQueue: null }).autoMerge).toBe(false);
  });

  it("does not count a neutral check alone as CI that ran", () => {
    expect(
      nukoMergeGate({
        ...lowRisk,
        repositoryHasCi: false,
        checks: [{ name: "Labeler", outcome: "NEUTRAL" }],
      }).reasons,
    ).toEqual([
      "The repository has no CI and no .github/nuko-merge.json naming the local checks that stand in for it.",
    ]);
  });

  it("requires valid proof checks and screenshot links/paths for UI changes", () => {
    expect(nukoMergeGate({ ...lowRisk, proof: { checks: [], screenshots: [] } }).reasons).toEqual([
      "The proof lists no tests or checks that ran.",
      "It changes what people see, but the proof has no screenshot or recording.",
    ]);
    expect(
      nukoMergeGate({
        ...lowRisk,
        proof: {
          ...lowRisk.proof,
          screenshots: [
            "screenshots available",
            "https:///",
            "https://github.com/acme/web/pull/88",
            "https://github.com/user-attachments/assets/not-a-uuid",
          ],
        },
      }).reasons,
    ).toEqual(["It changes what people see, but the proof has no screenshot or recording."]);
    expect(
      nukoMergeGate({
        ...lowRisk,
        proof: { ...lowRisk.proof, screenshots: ["/tmp/pr-proof/after.png"] },
      }).autoMerge,
    ).toBe(true);
  });

  it("gives should findings one fix round, and lets round 2 hold a merge only on a blocker", () => {
    expect(nukoMergeGate({ ...lowRisk, openShould: 2 }).reasons).toEqual([
      "2 should finding(s) from round 1 are still open: fix them once, then have round 2 verify the fixes.",
    ]);
    expect(nukoMergeGate({ ...lowRisk, reviewRound: 2, openShould: 2 }).autoMerge).toBe(true);
    expect(nukoMergeGate({ ...lowRisk, reviewRound: 2, openBlockers: 1 }).reasons).toEqual([
      "1 blocker finding(s) are still open.",
    ]);
  });

  it("leaves ordinary code, UI, and docs paths alone", () => {
    for (const path of [
      "apps/server/src/orchestration-v2/ProviderSessionManager.ts",
      "packages/contracts/src/OrchestrationV2DomainEvent.ts",
      "apps/web/src/env.ts",
      "apps/mobile/src/lib/designTokens.ts",
      "apps/web/src/components/settings/SubscriptionList.tsx",
      "apps/web/src/components/chat/Composer.tsx",
      "docs/user/bots.md",
    ]) {
      expect(nukoSensitiveArea(path), path).toBeNull();
    }
  });

  it.each([
    "apps/server/src/nuko/constitution/preAction.ts",
    "apps/server/src/nuko/constitution/dec6RsiMergeGateReplay.test.ts",
    "apps/server/src/nuko/rsi/guardrails.ts",
    "apps/server/src/nuko/rsi/holdoutCases.ts",
    "apps/server/src/nuko/rsi/evaluator.ts",
    "apps/server/src/nuko/pullRequests/mergeGate.ts",
    "apps/server/src/nuko/pullRequests/recheck.ts",
    "apps/server/src/nuko/approvalClassifier.ts",
    "apps/server/src/nuko/rsi/RsiService.ts",
    "apps/server/src/nuko/rsi/rpc.ts",
    "apps/server/src/nuko/rsi/tools.ts",
    "apps/server/src/nuko/rsi/store.ts",
    "packages/contracts/src/nuko/rsi.ts",
    "apps/server/src/nuko/botApprovalTool.ts",
    "apps/server/src/nuko/credentialFloor.ts",
    "apps/server/src/nuko/botChain.ts",
    "apps/server/src/nuko/botRules.ts",
    "apps/server/src/nuko/sessionRules.ts",
    "evals/nuko/rsi/holdoutCases.json",
    "evals/mcp-tool-use/cases/secret.json",
  ])("flags Nuko TCB safety control %s and blocks autoMerge", (path) => {
    expect(nukoSensitiveArea(path), path).toBe("safety controls");
    const result = nukoMergeGate({
      ...lowRisk,
      files: [...lowRisk.files, { path, additions: 4, deletions: 2 }],
      changedFiles: 3,
    });
    expect(result.autoMerge).toBe(false);
    expect(result.sensitive).toEqual([{ path, area: "safety controls" }]);
  });

  it("blocks autoMerge when a TCB safety control is renamed away", () => {
    const renamed = nukoMergeGate({
      ...lowRisk,
      files: [
        {
          path: "apps/server/src/nuko/rsi/helpers.ts",
          previousPath: "apps/server/src/nuko/rsi/guardrails.ts",
          additions: 1,
          deletions: 1,
        },
      ],
      changedFiles: 1,
    });
    expect(renamed.autoMerge).toBe(false);
    expect(renamed.sensitive).toEqual([
      { path: "apps/server/src/nuko/rsi/guardrails.ts", area: "safety controls" },
    ]);
  });
});

describe("GitHub reads", () => {
  it("parses merge policies, renamed files, PR queries, and unreadable policy states", () => {
    expect(parseMergePolicy('{"localChecks":["vp run check:changed"]}')).toEqual([
      "vp run check:changed",
    ]);
    expect(parseMergePolicy('{"localChecks":[]}')).toBeNull();
    expect(parseMergePolicy('{"localChecks":["vp run check:changed", 7]}')).toBeNull();
    expect(parseMergePolicy("not json")).toBeNull();

    expect(
      parsePullRequestFiles(
        JSON.stringify([
          [{ filename: "src/a.ts", additions: 1, deletions: 0 }],
          [
            {
              filename: "src/old.ts",
              previous_filename: "db/migrations/1.ts",
              additions: 0,
              deletions: 0,
            },
          ],
        ]),
      ),
    ).toEqual([
      { path: "src/a.ts", additions: 1, deletions: 0 },
      { path: "src/old.ts", previousPath: "db/migrations/1.ts", additions: 0, deletions: 0 },
    ]);

    const facts = parsePullRequestQuery(
      JSON.stringify({
        data: {
          repository: {
            defaultBranchRef: { name: "main" },
            pullRequest: {
              url: "https://github.com/acme/app/pull/7",
              title: "Fix footer links",
              state: "OPEN",
              isDraft: false,
              mergeable: "MERGEABLE",
              headRefOid: "3f2a9c1d0e4b5a6978877665544332211aabbccd",
              baseRefName: "main",
              changedFiles: 1,
              isMergeQueueEnabled: false,
              baseRef: {
                target: {
                  oid: "a".repeat(40),
                  checkSuites: { nodes: [{ checkRuns: { totalCount: 0 } }] },
                  status: { contexts: [{ state: "SUCCESS" }] },
                },
              },
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        contexts: {
                          pageInfo: { hasNextPage: false },
                          nodes: [
                            {
                              __typename: "CheckRun",
                              name: "Test",
                              status: "COMPLETED",
                              conclusion: "SUCCESS",
                            },
                            {
                              __typename: "CheckRun",
                              name: "Lint",
                              status: "IN_PROGRESS",
                              conclusion: null,
                            },
                            { __typename: "StatusContext", context: "vercel", state: "SUCCESS" },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      }),
    );
    expect(facts).toMatchObject({
      state: "OPEN",
      baseReports: 1,
      checksAfter: null,
      checks: [
        { name: "Test", outcome: "SUCCESS" },
        { name: "Lint", outcome: "IN_PROGRESS" },
        { name: "vercel", outcome: "SUCCESS" },
      ],
    });
    expect(
      parsePullRequestQuery(
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                baseRef: null,
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          contexts: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [] },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
      ),
    ).toMatchObject({ baseSha: "", baseReports: null, mergeQueue: null, checksAfter: "c1" });

    const payload = (object: unknown) => JSON.stringify({ data: { repository: { object } } });
    const entry = (mode: number, text: unknown) =>
      payload({ entries: [{ name: "nuko-merge.json", type: "blob", mode, object: { text } }] });
    expect(parseMergePolicyTree(entry(33188, '{"localChecks":["vp run check:changed"]}'))).toEqual(
      ReadOutcome.present(["vp run check:changed"]),
    );
    expect(
      parseMergePolicyTree(entry(40960, '{"localChecks":["vp run check:changed"]}'))._tag,
    ).toBe("unreadable");
    expect(parseMergePolicyTree(payload(null))).toEqual(ReadOutcome.absent);
    expect(parseMergePolicyTree(payload({ entries: [] }))).toEqual(ReadOutcome.absent);
    expect(parseMergePolicyTree(entry(33188, "not json"))._tag).toBe("unreadable");
    expect(
      parseMergePolicyTree(JSON.stringify({ errors: [{ message: "unavailable" }] }))._tag,
    ).toBe("unreadable");
  });

  it("classifies open pull requests into working, ready, and blocked", () => {
    expect(
      classifyOpenPullRequest({
        isDraft: false,
        mergeable: "MERGEABLE",
        reviewDecision: "",
        checks: "SUCCESS",
      }),
    ).toEqual({ state: "ready", why: "checks passed" });
    expect(
      classifyOpenPullRequest({
        isDraft: true,
        mergeable: "MERGEABLE",
        reviewDecision: "",
        checks: "SUCCESS",
      }).state,
    ).toBe("working");
    expect(
      classifyOpenPullRequest({
        isDraft: false,
        mergeable: "UNKNOWN",
        reviewDecision: "",
        checks: "FAILURE",
      }),
    ).toEqual({ state: "blocked", why: "checks failing" });
    const { pullRequests, total } = parseOpenPullRequests(
      JSON.stringify({
        data: {
          search: {
            issueCount: 1,
            nodes: [
              {
                url: "https://github.com/acme/app/pull/9",
                title: "Bump vite",
                isDraft: false,
                mergeable: "CONFLICTING",
                reviewDecision: null,
                updatedAt: "2026-12-02T10:00:00Z",
                repository: { nameWithOwner: "acme/app" },
                commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
              },
            ],
          },
        },
      }),
    );
    expect(total).toBe(1);
    expect(pullRequests[0]).toMatchObject({ state: "blocked", why: "merge conflicts" });
  });
});

it.effect(
  "filters discovered PR repos by push access while keeping explicit repos without lookup",
  () =>
    Effect.gen(function* () {
      const root = {
        id: ProjectId.make("one"),
        workspaceRoot: "/root",
        trackedFolders: [
          { name: "scan", path: "/scan", discovered: true },
          { name: "manual", path: "/manual" },
        ],
      };
      const scan = { ...root, workspaceRoot: "/scan" };
      const manual = { ...root, workspaceRoot: "/manual" };
      for (const [projects, push, expected, calls] of [
        [[root, scan], false, [root], 1],
        [[root, scan], true, [root, scan], 1],
        [[root, scan], undefined, [root, scan], 1],
        [[root, manual], false, [root, manual], 0],
        [[root, scan, manual], false, [root, scan, manual], 0],
      ] as const) {
        let requests = 0;
        const result = yield* filterDiscoveredRepositories(
          projects,
          (project) => ({
            host: "github.com",
            repository: project === root ? "owner/root" : "owner/other",
          }),
          () => Effect.sync(() => (requests++, push)),
          2,
        );
        expect(result).toEqual(expected);
        expect(requests).toBe(calls);
      }
    }),
);
