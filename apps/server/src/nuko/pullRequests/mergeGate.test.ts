// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyOpenPullRequest,
  parseOpenPullRequests,
  parseMergePolicy,
  parseMergePolicyTree,
  parsePullRequestFiles,
  parsePullRequestQuery,
} from "./github.ts";
import { type MergeGateInput, nukoMergeGate, nukoSensitiveArea } from "./mergeGate.ts";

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
  localChecksPolicy: null,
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
  it("lets a small, approved, green pull request merge", () => {
    expect(nukoMergeGate(lowRisk)).toEqual({ autoMerge: true, reasons: [], sensitive: [] });
  });

  it.each([
    ["auth", "apps/server/src/auth/session.ts"],
    ["billing", "src/billing/stripeWebhook.ts"],
    ["DNS", "infra-notes/dns/records.md"],
    ["database schema", "apps/server/src/persistence/Migrations/042_add_column.ts"],
    ["database schema", "convex/schema.ts"],
    ["production config", ".github/workflows/deploy.yml"],
    ["production config", "fly.toml"],
    ["production config", ".env.production"],
    ["auth", "apps/server/src/provider/CodexChatGptAuth.ts"],
    ["auth", "apps/server/src/auth/RpcAuthorization.ts"],
    ["auth", "apps/desktop/src/linuxSecretStorage.ts"],
    ["auth", "apps/server/src/mcp/threadAccess.ts"],
    ["auth", "apps/server/src/peer/PeerClientPairing.ts"],
    ["auth", "apps/web/src/components/LoginForm.tsx"],
    ["database schema", "apps/server/src/persistence/Migrations.ts"],
    ["database schema", "db/0042_saved_cards.sql"],
    ["database schema", "prisma/schema.prisma"],
    ["DNS", "zones/acme.test.zone"],
    ["production config", "Dockerfile"],
    ["production config", "deploy/relay.yml"],
    ["production config", "infra/relay/main.tf"],
    ["production config", "apps/server/t3.service"],
    ["production config", ".github/nuko-merge.json"],
    ["production config", ".github/actions/mobile-build/action.yml"],
    ["production config", "apps/mobile/app.config.ts"],
    ["production config", "apps/mobile/app.json"],
  ])("sends a change to %s to Julio (%s)", (area, path) => {
    const result = nukoMergeGate({
      ...lowRisk,
      files: [...lowRisk.files, { path, additions: 1, deletions: 1 }],
      changedFiles: 3,
    });
    expect(result.autoMerge).toBe(false);
    expect(result.sensitive).toEqual([{ path, area }]);
  });

  it("waits for Julio on an open blocker, a missing approval, red checks or a large diff", () => {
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
    expect(
      nukoMergeGate({
        ...lowRisk,
        files: [{ path: "src/big.ts", additions: 450, deletions: 0 }],
        changedFiles: 1,
      }).autoMerge,
    ).toBe(false);
    expect(nukoMergeGate({ ...lowRisk, changedFiles: 140 }).autoMerge).toBe(false);
    expect(nukoMergeGate({ ...lowRisk, mergeable: "CONFLICTING" }).autoMerge).toBe(false);
    expect(nukoMergeGate({ ...lowRisk, isDraft: true }).autoMerge).toBe(false);
  });

  it("accepts local checks only in a repository with no CI whose policy names them", () => {
    const noChecks = { ...lowRisk, checks: [], localChecksPolicy: ["vp run check:changed"] };
    expect(nukoMergeGate({ ...noChecks, repositoryHasCi: false }).autoMerge).toBe(true);
    expect(
      nukoMergeGate({ ...noChecks, repositoryHasCi: false, localChecksPolicy: null }).autoMerge,
    ).toBe(false);
    expect(
      nukoMergeGate({
        ...noChecks,
        repositoryHasCi: false,
        proof: { ...lowRisk.proof, checks: [{ name: "manual smoke test", result: "passed" }] },
      }).reasons,
    ).toEqual(["These required local checks did not pass: vp run check:changed."]);
    expect(nukoMergeGate({ ...noChecks, repositoryHasCi: true }).autoMerge).toBe(false);
    expect(nukoMergeGate({ ...noChecks, repositoryHasCi: null }).autoMerge).toBe(false);
    expect(
      nukoMergeGate({
        ...noChecks,
        repositoryHasCi: false,
        proof: { ...lowRisk.proof, checks: [{ name: "vp run check:changed", result: "failed" }] },
      }).autoMerge,
    ).toBe(false);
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

  it("waits for a new review when the pull request moved past the reviewed commit", () => {
    expect(
      nukoMergeGate({ ...lowRisk, headSha: "9999999aaa9999999aaa9999999aaa9999999aaa" }).reasons,
    ).toEqual(["Codex reviewed 3f2a9c1d0e4b, but the pull request is at 9999999aaa99."]);
  });

  it("merges only into the default branch, which GitHub's merge cannot otherwise hold", () => {
    expect(
      nukoMergeGate({ ...lowRisk, baseRef: "feature/parent", reviewedBase: "feature/parent" })
        .reasons,
    ).toEqual(["It merges into feature/parent, not the default branch main."]);
  });

  it("sends a pull request whose base merges through a queue to Julio", () => {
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

  it("takes only a link or a file path as a screenshot", () => {
    expect(
      nukoMergeGate({
        ...lowRisk,
        proof: {
          ...lowRisk.proof,
          screenshots: [
            "screenshots available",
            "https:///",
            "https://github.com/acme/web/pull/88",
            "https://github.com/acme/web/pull/88?x=.png",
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

  it("waits for a new review when the pull request now merges into another branch", () => {
    expect(nukoMergeGate({ ...lowRisk, reviewedBase: "feature/parent" }).reasons).toEqual([
      "Codex reviewed it against feature/parent, but it now merges into main.",
    ]);
  });

  it("asks for the proof: a test or check, and a screenshot when people see the change", () => {
    expect(nukoMergeGate({ ...lowRisk, proof: { checks: [], screenshots: [] } }).reasons).toEqual([
      "The proof lists no tests or checks that ran.",
      "It changes what people see, but the proof has no screenshot or recording.",
    ]);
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

  it("leaves ordinary code whose names hold common words alone", () => {
    for (const path of [
      "apps/server/src/orchestration-v2/ProviderSessionManager.ts",
      "packages/contracts/src/OrchestrationV2DomainEvent.ts",
      "packages/effect-acp/src/schema.ts",
      "apps/web/src/lib/chunkReloadGuard.ts",
      "apps/server/src/orchestration-v2/restartPolicy.ts",
      "apps/web/src/env.ts",
      "apps/server/src/provider/managedRelease.ts",
      "apps/server/src/git/sharedCheckoutGuard.ts",
      "apps/mobile/src/lib/designTokens.ts",
      "apps/web/src/components/settings/SubscriptionList.tsx",
    ]) {
      expect(nukoSensitiveArea(path), path).toBeNull();
    }
  });

  it("leaves ordinary UI and docs paths alone", () => {
    expect(nukoSensitiveArea("apps/web/src/components/chat/Composer.tsx")).toBeNull();
    expect(nukoSensitiveArea("docs/user/bots.md")).toBeNull();
    expect(nukoSensitiveArea("apps/server/src/nuko/botTools/service.ts")).toBeNull();
    expect(nukoSensitiveArea("apps/web/src/components/renderRow.tsx")).toBeNull();
  });
});

describe("GitHub reads", () => {
  it("reads the local checks a merge policy names, and nothing from a malformed one", () => {
    expect(parseMergePolicy('{"localChecks":["vp run check:changed"]}')).toEqual([
      "vp run check:changed",
    ]);
    expect(parseMergePolicy('{"localChecks":[]}')).toBeNull();
    expect(parseMergePolicy('{"localChecks":["vp run check:changed", 7]}')).toBeNull();
    expect(parseMergePolicy("not json")).toBeNull();
  });

  it("reads this repository's merge policy, and the gate passes only when every check in it passed", () => {
    const policy = parseMergePolicy(
      NodeFS.readFileSync(
        new URL("../../../../../.github/nuko-merge.json", import.meta.url),
        "utf8",
      ),
    );
    expect(policy).toEqual([
      "vp run --filter t3 test",
      "vp run --filter t3 build",
      "vp run nuko:startup-check",
    ]);
    const noCi = { ...lowRisk, checks: [], repositoryHasCi: false, localChecksPolicy: policy };
    const proof = (names: ReadonlyArray<string>) => ({
      ...lowRisk.proof,
      checks: names.map((name) => ({ name, result: "passed" as const })),
    });
    expect(nukoMergeGate({ ...noCi, proof: proof(policy ?? []) }).autoMerge).toBe(true);
    // A passing status does not stand in for the local checks, even where a deploy status on the
    // base branch made the repository look like it runs CI.
    for (const repositoryHasCi of [false, true]) {
      expect(
        nukoMergeGate({
          ...noCi,
          repositoryHasCi,
          checks: [{ name: "Vercel preview", outcome: "SUCCESS" }],
          proof: proof(["vp run check:changed"]),
        }).autoMerge,
      ).toBe(false);
    }
    expect(
      nukoMergeGate({ ...noCi, proof: proof(["vp run check:changed", "vp run --filter t3 build"]) })
        .reasons,
    ).toEqual([
      "These required local checks did not pass: vp run --filter t3 test, vp run nuko:startup-check.",
    ]);
  });

  it("reads where a renamed file came from, across pages", () => {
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
  });

  it("reads a pull request, its base commit's checks and the policy from GitHub's answers", () => {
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
    expect(facts).toEqual({
      url: "https://github.com/acme/app/pull/7",
      title: "Fix footer links",
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      headSha: "3f2a9c1d0e4b5a6978877665544332211aabbccd",
      baseRef: "main",
      baseSha: "a".repeat(40),
      changedFiles: 1,
      checks: [
        { name: "Test", outcome: "SUCCESS" },
        { name: "Lint", outcome: "IN_PROGRESS" },
        { name: "vercel", outcome: "SUCCESS" },
      ],
      defaultBranch: "main",
      mergeQueue: false,
      baseReports: 1,
      checksAfter: null,
    });
    // A deleted base and an unread merge queue are unknowns; a second page of checks is read next.
    const sparse = parsePullRequestQuery(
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
    );
    expect(sparse).toMatchObject({
      baseSha: "",
      baseReports: null,
      mergeQueue: null,
      checks: [],
      checksAfter: "c1",
    });

    const tree = (entry: Record<string, unknown>) =>
      JSON.stringify({ data: { repository: { object: { entries: [entry] } } } });
    const policy = { object: { text: '{"localChecks":["vp run check:changed"]}' } };
    expect(
      parseMergePolicyTree(tree({ name: "nuko-merge.json", type: "blob", mode: 33188, ...policy })),
    ).toEqual(["vp run check:changed"]);
    // A symlink is a blob with another mode: never followed.
    expect(
      parseMergePolicyTree(tree({ name: "nuko-merge.json", type: "blob", mode: 40960, ...policy })),
    ).toBe("unreadable");
    expect(parseMergePolicyTree(JSON.stringify({ data: { repository: { object: null } } }))).toBe(
      null,
    );
  });

  it("keeps an unreadable base policy distinct from an absent one", () => {
    const payload = (object: unknown) => JSON.stringify({ data: { repository: { object } } });
    const policy = (text: unknown) =>
      payload({
        entries: [{ name: "nuko-merge.json", type: "blob", mode: 33188, object: { text } }],
      });
    expect(parseMergePolicyTree(payload({ entries: [] }))).toBeNull();
    expect(parseMergePolicyTree(policy(null))).toBe("unreadable");
    expect(parseMergePolicyTree(policy("not json"))).toBe("unreadable");
    expect(parseMergePolicyTree(payload({}))).toBe("unreadable");
    expect(parseMergePolicyTree(JSON.stringify({ errors: [{ message: "unavailable" }] }))).toBe(
      "unreadable",
    );
  });

  it("requires review when the base policy could not be verified", () => {
    const verdict = nukoMergeGate({ ...lowRisk, localChecksPolicy: "unreadable" });
    expect(verdict.autoMerge).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("could not verify");
  });

  it("sorts open pull requests into working, ready and blocked", () => {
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
    expect(pullRequests).toEqual([
      {
        url: "https://github.com/acme/app/pull/9",
        title: "Bump vite",
        repo: "acme/app",
        state: "blocked",
        why: "merge conflicts",
        updatedAt: "2026-12-02T10:00:00Z",
      },
    ]);
  });
});

it("sends a pull request whose base commit could not be read to Julio", () => {
  expect(nukoMergeGate({ ...lowRisk, baseSha: "" }).reasons).toEqual([
    "Its base branch's current commit could not be read, so the merge could not be checked afterwards.",
  ]);
});
