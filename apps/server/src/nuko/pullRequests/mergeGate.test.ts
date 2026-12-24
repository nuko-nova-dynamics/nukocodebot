import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe } from "vite-plus/test";

import mergePolicy from "../../../../../.github/nuko-merge.json" with { type: "json" };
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
import { nukoMergeGate, nukoSensitiveArea, OWNER_ONLY_EFFECTS } from "./mergeGate.ts";
import { large, lowRisk } from "./mergeGate.testkit.ts";
import { setNukoOwner } from "../owner.ts";

describe("nukoMergeGate", () => {
  it("names another owner when merging waits for them", () => {
    setNukoOwner({ name: "Sam", pronouns: "they" });
    try {
      expect(nukoMergeGate({ ...lowRisk, taskGrant: { kind: "unrequested" } }).reasons).toContain(
        "Sam did not ask for this work, so merging waits for their Yes / No.",
      );
    } finally {
      setNukoOwner({ name: "Alex", pronouns: "he" });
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
    ["safety controls", ".github/nuko-merge.json"],
    ["production config", ".env.production"],
    ["production config", "apps/mobile/app.config.ts"],
  ])("sends a change to %s to Alex (%s)", (area, path) => {
    const result = nukoMergeGate({
      ...lowRisk,
      files: [...lowRisk.files, { path, additions: 1, deletions: 1 }],
      changedFiles: 3,
    });
    expect(result.autoMerge).toBe(false);
    expect(result.sensitive).toEqual([{ path, area }]);
  });

  it.each([
    "certs/signing.p12",
    "src/server.pem",
    "ios/AppStore.mobileprovision",
    "android/release.KEYSTORE",
    "android/upload.jks",
    "certs/site.pfx",
    "certs/AuthKey.p8",
    "certs/site.crt",
    "certs/site.cer",
    "certs/site.der",
    "src/server.ppk",
    "src/id_ed25519",
    "deploy-keys/id_rsa.bak",
    "ssh/id_ecdsa_sk",
    "ssh/id_rsa copy",
    "ssh/id_ed25519 (1)",
    "ssh/id_dsa~",
    "docs/example.key",
    "evals/nuko/science/refunds.test.ts",
    "apps/server/src/nuko/botRules.ts",
    ".github/nuko-merge.json",
    ".github/workflows/deploy.yml",
    ".github/actions/ci-changes/action.yml",
    ".github/release.key",
  ])("keeps %s with the owner on every job, also when it is moved", (path) => {
    for (const taskGrant of [{ kind: "owner" }, { kind: "bugfix" }] as const)
      for (const file of [{ path }, { path: "src/plain.ts", previousPath: path }])
        expect(
          nukoMergeGate({
            ...lowRisk,
            files: [{ ...file, additions: 1, deletions: 1 }],
            changedFiles: 1,
            taskGrant,
          }).sensitive.map((held) => held.path),
        ).toEqual([path]);
  });

  const job = {
    ...lowRisk,
    files: [
      "src/refunds.ts",
      "src/billing/stripeWebhook.ts",
      "src/auth/login.ts",
      "zones/acme.zone",
      "vercel.json",
      "infra/AuthGateway.cfg",
      "db/migrations/0042_notes.sql",
    ].map((path) => ({ path, additions: 1, deletions: 1 })),
    changedFiles: 7,
    taskGrant: { kind: "owner" } as const,
  };

  it("lets sign-in, billing, giving, DNS, settings, deploys and databases merge in an approved job", () => {
    expect(nukoMergeGate(job)).toEqual({
      autoMerge: true,
      reasons: [],
      sensitive: [],
      released: [
        "money or giving",
        "billing",
        "auth",
        "DNS",
        "production config",
        "database schema",
      ],
    });
  });

  it.each(job.files.map(({ path }) => path))("holds %s outside an approved job", (path) => {
    const files = [{ path, additions: 1, deletions: 1 }];
    for (const kind of ["chief", "bugfix", "unrequested", undefined] as const)
      expect(
        nukoMergeGate({
          ...lowRisk,
          files,
          changedFiles: 1,
          taskGrant: kind === undefined ? undefined : { kind },
        }).sensitive.map((held) => held.path),
      ).toEqual([path]);
  });

  it.each(OWNER_ONLY_EFFECTS)(
    "sends a change that %s to the owner, also in an approved job",
    (effect) => {
      for (const change of [job, lowRisk])
        for (const ownerOnlyEffects of [[effect], ["none", effect]] as const) {
          const held = nukoMergeGate({ ...change, ownerOnlyEffects });
          expect(held.reasons).toEqual([
            `The Bot says it ${effect.replaceAll("_", " ")}, so Alex decides.`,
          ]);
          expect(held.toFix).toBeUndefined();
        }
    },
  );

  it("asks for the statement in every approved job, and never reads silence as none", () => {
    for (const ownerOnlyEffects of [undefined, []])
      for (const files of [job.files, lowRisk.files]) {
        const unsaid = nukoMergeGate({
          ...job,
          files,
          changedFiles: files.length,
          ownerOnlyEffects,
        });
        expect(unsaid.autoMerge).toBe(false);
        expect(unsaid.toFix).toEqual(unsaid.reasons);
      }
    expect(nukoMergeGate({ ...lowRisk, ownerOnlyEffects: undefined }).autoMerge).toBe(true);
  });

  it.each([
    ["comment_only", true, true],
    ["additive", true, false],
    ["additive_money", true, false],
    ["unsafe", false, false],
    [undefined, false, false],
  ] as const)("reads a convex schema change that is %s", (convexSchemaSafety, inJob, outside) => {
    const schema = {
      ...lowRisk,
      files: [{ path: "convex/schema.ts", additions: 3, deletions: 0 }],
      changedFiles: 1,
      convexSchemaSafety,
    };
    expect(nukoMergeGate({ ...schema, taskGrant: { kind: "owner" } }).autoMerge).toBe(inJob);
    expect(nukoMergeGate({ ...schema, taskGrant: { kind: "bugfix" } }).autoMerge).toBe(outside);
  });

  it.each([
    ["no known grant", { taskGrant: undefined }],
    ["only the chief's grant", { taskGrant: { kind: "chief" } }],
    ["only the bug-fix grant", { taskGrant: { kind: "bugfix" } }],
    ["work nobody asked for", { taskGrant: { kind: "unrequested" } }],
    ["the owner's hold", { taskGrant: { kind: "withheld" } }],
    ["no Codex approval", { codexApproved: false }],
    ["another commit reviewed", { reviewedSha: "e".repeat(40) }],
    ["a red check", { checks: [{ name: "Test", outcome: "FAILURE" }] }],
    ["no proof", { proof: { checks: [], screenshots: [] } }],
    ["files GitHub did not list", { changedFiles: 8 }],
  ] as const)("still holds sensitive work with %s", (_, change) => {
    expect(nukoMergeGate({ ...job, ...change }).autoMerge).toBe(false);
  });

  it("does not count a test or a TLA+ model as money or auth, only what it was renamed from", () => {
    const models = [
      "convex/giving/donorAccess.test.ts",
      "src/auth/login.spec.tsx",
      "src/billing/stripeWebhook.test.ts",
      "docs/specs/RefundLogin.tla",
      "docs/formal/gift/LoginRetry.cfg",
    ].map((path) => ({ path, additions: 1, deletions: 0 }));
    expect(nukoMergeGate({ ...lowRisk, files: models, changedFiles: 5 })).toEqual({
      autoMerge: true,
      reasons: [],
      sensitive: [],
    });
    const renamed = { ...models[1]!, previousPath: "src/auth/login.ts" };
    expect(nukoMergeGate({ ...lowRisk, files: [renamed], changedFiles: 1 }).sensitive).toEqual([
      { path: "src/auth/login.ts", area: "auth" },
    ]);
  });

  it("lets a public SSH key through", () => {
    for (const path of ["ssh/id_ed25519.pub", "ssh/id_rsa_work.pub"])
      expect(
        nukoMergeGate({
          ...lowRisk,
          files: [{ path, additions: 1, deletions: 1 }],
          changedFiles: 1,
        }).sensitive,
        path,
      ).toEqual([]);
  });

  it("names both areas of a file moved from one to another", () => {
    const files = [
      { path: "src/refunds.ts", previousPath: "src/auth/login.ts", additions: 1, deletions: 1 },
    ];
    expect(nukoMergeGate({ ...lowRisk, files, changedFiles: 1 }).sensitive).toEqual([
      { path: "src/refunds.ts", area: "money or giving" },
      { path: "src/auth/login.ts", area: "auth" },
    ]);
  });

  it("says that a hold inside an approved job is the owner's decision, not an error", () => {
    const held = nukoMergeGate({
      ...lowRisk,
      files: [{ path: "certs/site.pem", additions: 1, deletions: 0 }],
      changedFiles: 1,
      taskGrant: { kind: "owner" },
    });
    expect(held.reasons).toEqual([
      "It touches keys: certs/site.pem. Alex's yes to the job does not cover these files, so he decides. This is not an error: do not look for a way around it.",
    ]);
    expect(held.toFix).toBeUndefined();
  });

  it("names what the Bot can fix apart from what only Alex decides", () => {
    const held = nukoMergeGate({
      ...lowRisk,
      openBlockers: 1,
      checks: [
        { name: "PR checks", outcome: "SUCCESS" },
        { name: "Lint", outcome: "FAILURE" },
        { name: "Release approval", outcome: "ACTION_REQUIRED" },
      ],
      files: [...lowRisk.files, { path: "src/auth/login.ts", additions: 1, deletions: 1 }],
      changedFiles: 3,
      proof: { ...lowRisk.proof, screenshots: [] },
    });
    expect(held.toFix).toEqual([
      "1 blocker finding(s) are still open.",
      "Checks not passed: Lint (failure).",
      "It changes what people see, but the proof has no screenshot or recording.",
    ]);
    expect(held.reasons.filter((reason) => !held.toFix?.includes(reason))).toEqual([
      "Checks not passed: Release approval (action_required).",
      "It touches auth: src/auth/login.ts.",
    ]);
  });

  it("waits for Alex on an open blocker, a missing approval, red checks or a conflict", () => {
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
      localChecksPolicy: ReadOutcome.present({
        localChecks: ["vp run check:changed"],
        requiredStatuses: [],
      }),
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
        localChecksPolicy: ReadOutcome.present({
          localChecks: ["vp run check:changed", "vp run build"],
          requiredStatuses: [],
        }),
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

  it("requires each policy status to have succeeded on the head, with or without CI, whatever the proof says", () => {
    const status = "nuko/regression-suite";
    const gated = {
      ...lowRisk,
      localChecksPolicy: ReadOutcome.present({
        localChecks: ["vp run check:changed"],
        requiredStatuses: [status],
      }),
      // The worker's own report of the suite never stands in for GitHub's record.
      proof: {
        ...lowRisk.proof,
        checks: [...lowRisk.proof.checks, { name: status, result: "passed" as const }],
      },
    };
    const reason = (state: string) =>
      `The regression suite has not passed on 3f2a9c1d0e4b: ${status} is ${state}. Run \`vp run nuko:regression -- --post-status <full head SHA>\` on a clean checkout of the head, then check again.`;
    for (const repositoryHasCi of [true, false]) {
      expect(nukoMergeGate({ ...gated, repositoryHasCi }).reasons).toContain(reason("missing"));
      for (const [outcome, state] of [
        ["PENDING", "pending"],
        ["IN_PROGRESS", "pending"],
        ["FAILURE", "failure"],
        ["NEUTRAL", "neutral"],
      ] as const)
        expect(
          nukoMergeGate({
            ...gated,
            repositoryHasCi,
            checks: [...gated.checks, { name: status, outcome }],
          }).reasons,
        ).toContain(reason(state));
      expect(
        nukoMergeGate({
          ...gated,
          repositoryHasCi,
          checks: [...gated.checks, { name: status, outcome: "SUCCESS" }],
        }).autoMerge,
      ).toBe(true);
    }
  });

  const serverChange = {
    ...lowRisk,
    files: [{ path: "apps/server/src/reports/weekly.ts", additions: 9, deletions: 2 }],
    changedFiles: 1,
    localChecksPolicy: ReadOutcome.present(parseMergePolicy(JSON.stringify(mergePolicy))!),
    proof: {
      ...lowRisk.proof,
      checks: ["vp run --filter t3 build", "vp run nuko:startup-check"].map((name) => ({
        name,
        result: "passed" as const,
      })),
    },
  };
  const suite = { name: "nuko/regression-suite", outcome: "SUCCESS" };

  it("lets a pull request merge on GitHub's own tests, with no local test run", () => {
    expect(
      nukoMergeGate({ ...serverChange, checks: [suite, { name: "Check", outcome: "SUCCESS" }] }),
    ).toMatchObject({ autoMerge: true, reasons: [] });
  });

  it.each([
    ["missing", []],
    ["pending", ["IN_PROGRESS"]],
    ["failure", ["FAILURE"]],
    ["skipped", ["SKIPPED"]],
    ["cancelled", ["SUCCESS", "CANCELLED"]],
  ])("holds a merge while GitHub's tests are %s on the head", (state, outcomes) => {
    const checks = [suite, ...outcomes.map((outcome) => ({ name: "Check", outcome }))];
    const { autoMerge, reasons } = nukoMergeGate({ ...serverChange, checks });
    expect(autoMerge).toBe(false);
    expect(reasons).toContain(
      `A required status has not passed on 3f2a9c1d0e4b: Check is ${state}.`,
    );
  });

  it("does not count GitHub's tests from before the pull request changed its base", () => {
    const read = (retargeted: ReadonlyArray<object>, runAt: string) => {
      const run = (name: string) => ({
        __typename: "CheckRun",
        name,
        status: "COMPLETED",
        conclusion: "SUCCESS",
        checkSuite: { createdAt: runAt },
      });
      const contexts = { nodes: [run("Check"), run("nuko/regression-suite")] };
      const pullRequest = {
        timelineItems: { nodes: retargeted },
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts } } }] },
      };
      const { checks, baseChangedAt } = parsePullRequestQuery(
        JSON.stringify({ data: { repository: { pullRequest } } }),
      );
      return nukoMergeGate({
        ...serverChange,
        checks,
        ...(baseChangedAt === undefined ? {} : { baseChangedAt }),
      });
    };
    const moved = [{ createdAt: "2026-12-22T09:00:00Z" }];
    const stale = read(moved, "2026-12-22T08:59:00Z");
    expect(stale.autoMerge).toBe(false);
    expect(stale.reasons.join(" ")).toContain("Check is from before the base branch changed");
    expect(read(moved, "2026-12-22T09:01:00Z").autoMerge).toBe(true);
    expect(read([], "2026-12-22T08:59:00Z").autoMerge).toBe(true);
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

  it("wants round 1's should findings settled, and lets a later round hold a merge only on a blocker", () => {
    expect(nukoMergeGate({ ...lowRisk, openShould: 2 }).reasons).toEqual([
      "2 should finding(s) from round 1 are still open: fix them, or decline those outside the job, then have the next round check.",
    ]);
    expect(nukoMergeGate({ ...lowRisk, reviewRound: 2, openShould: 2 }).autoMerge).toBe(true);
    expect(nukoMergeGate({ ...lowRisk, reviewRound: 2, openBlockers: 1 }).reasons).toEqual([
      "1 blocker finding(s) are still open.",
    ]);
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
    expect(parseMergePolicy('{"localChecks":["vp run check:changed"]}')).toEqual({
      localChecks: ["vp run check:changed"],
      requiredStatuses: [],
    });
    expect(
      parseMergePolicy(
        '{"localChecks":["vp run check:changed"],"requiredStatuses":["nuko/regression-suite"]}',
      ),
    ).toEqual({
      localChecks: ["vp run check:changed"],
      requiredStatuses: ["nuko/regression-suite"],
    });
    // A malformed requiredStatuses voids the whole policy, which then refuses every merge.
    for (const statuses of ['"nuko/regression-suite"', '[""]', '[" nuko/regression-suite"]', "[7]"])
      expect(
        parseMergePolicy(`{"localChecks":["vp run check:changed"],"requiredStatuses":${statuses}}`),
      ).toBeNull();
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
      ReadOutcome.present({ localChecks: ["vp run check:changed"], requiredStatuses: [] }),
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
