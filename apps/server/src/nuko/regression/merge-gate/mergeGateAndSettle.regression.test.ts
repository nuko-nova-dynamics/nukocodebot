// oxlint-disable effecttsgo/node-builtin-import -- The box-cleanup test runs the box's git check on real repositories.
/**
 * Protected regression tests for the merge gate and settling: each guards a fix that shipped.
 */
import * as NodePath from "node:path";

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { beforeEach, expect } from "vite-plus/test";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { BOT_A, BOT_B, baseCandidate, NOW_MS } from "../../autoSettle/autoSettle.testkit.ts";
import { BOT_AUTO_SETTLE_QUIET_MS, evaluateTier0 } from "../../autoSettle/tier0.ts";
import type { BotWorkerSettlementCandidate } from "../../autoSettle/types.ts";
import { lostWork } from "../../boxes/boxGit.ts";
import { deleteReason } from "../../boxes/lifetimeRules.ts";
import {
  idle,
  inWorkFolder,
  now,
  runCheck,
  top,
  unsavedRepo,
  untrackedIn,
} from "../../boxes/lifetimeRules.testkit.ts";
import { deriveTaskGrantFromOwnerTurn } from "../../constitution/lineage.ts";
import {
  createConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "../../constitution/store.ts";
import { OpenWork } from "../../openWork/OpenWorkService.ts";
import { setNukoOwner } from "../../owner.ts";
import { NukoGh } from "../../pullRequests/github.ts";
import { nukoMergeGate, nukoSensitiveArea } from "../../pullRequests/mergeGate.ts";
import { large, lowRisk } from "../../pullRequests/mergeGate.testkit.ts";
import { nukoBotMergeCheckAction } from "../../pullRequests/tools.ts";
import { answers, BASE, facts, HEAD, input, withGh } from "../../pullRequests/tools.testkit.ts";

// These tests assert the text Alex's installs get.
beforeEach(() => setNukoOwner({ name: "Alex", pronouns: "he" }));

// Regression for #451
it("#451 a large, approved, fully checked pull request is not held on size", () => {
  expect(nukoMergeGate(large)).toEqual({ autoMerge: true, reasons: [], sensitive: [] });
});

// Regression for #253
it("#253 the merge gate leaves ordinary code, UI and docs paths alone", () => {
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

// Regression for #321
it.effect("#321 a base merge policy GitHub cannot read requires review", () =>
  Effect.gen(function* () {
    const footer = answers("apps/web/src/components/Footer.tsx");
    const mock = withGh((args) => {
      if (args.includes(`expression=${BASE}:.github`)) throw new Error("Timed out reading policy");
      return footer(args);
    });
    const result = yield* nukoBotMergeCheckAction(input).pipe(mock.provide);
    assert.isFalse(result.autoMerge);
    assert.match(result.reasons.join(" "), /could not verify/);
  }),
);

// Regression for #530
it("#530 a test-only file named for access is not held on a Alex task with test proof", () => {
  const accessTest = {
    ...lowRisk,
    files: [{ path: "convex/crm/linksAccess.test.ts", additions: 30, deletions: 5 }],
    changedFiles: 1,
    proof: {
      checks: [{ name: "vp test run linksAccess", result: "passed" as const }],
      screenshots: [],
    },
  };
  expect(nukoMergeGate({ ...accessTest, taskGrant: { kind: "owner" } })).toEqual({
    autoMerge: true,
    reasons: [],
    sensitive: [],
  });
  // Without Alex's task grant, or in an auth folder, it still waits for him.
  expect(nukoMergeGate(accessTest).autoMerge).toBe(false);
  expect(
    nukoMergeGate({
      ...accessTest,
      taskGrant: { kind: "owner" },
      files: [{ path: "apps/server/src/auth/linksAccess.test.ts", additions: 30, deletions: 5 }],
    }).autoMerge,
  ).toBe(false);
});

// Regression for #525
it.effect(
  "#525 a Alex task merge grant reaches its worker's subagent, and unrequested or held work waits",
  () =>
    Effect.gen(function* () {
      const botId = ThreadId.make("bot-church");
      const workerId = ThreadId.make("worker-release-ota");
      const subagentId = ThreadId.make("subagent-release-ota");
      const remoteEnv = EnvironmentId.make("env-build-box");
      const store = createConstitutionStore();
      setConstitutionStoreForTest(store);
      try {
        const releaseGrant = deriveTaskGrantFromOwnerTurn({
          byOwner: true,
          originBotThreadId: botId,
          originRunId: "run-alex-1",
          grantedAtMs: 1_000,
          ownerMessage: "Yes, port the fix into release/16.0.0-ota-2 and ship it.",
        })!;
        yield* store.issueChildBundle({
          childThreadId: workerId,
          parentThreadId: botId,
          parentIsBot: true,
          parentName: "Example Church",
          taskGrant: releaseGrant,
        });
        yield* store.issueChildBundle({
          childThreadId: subagentId,
          parentThreadId: workerId,
          parentIsBot: false,
        });

        const releaseFacts = JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: { name: "main" },
              pullRequest: {
                url: "https://github.com/acme/web/pull/685",
                title: "Bump 16.0.0 build number",
                state: "OPEN",
                isDraft: false,
                mergeable: "MERGEABLE",
                headRefOid: HEAD,
                baseRefName: "release/16.0.0-ota-2",
                changedFiles: 1,
                isMergeQueueEnabled: false,
                baseRef: { target: { oid: BASE, checkSuites: { nodes: [] }, status: null } },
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
        });
        const releaseGh = withGh((args) => {
          if (args[1] === "graphql") {
            return args.some((arg) => arg.startsWith("expression="))
              ? JSON.stringify({ data: { repository: { object: null } } })
              : releaseFacts;
          }
          const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
          if (endpoint.includes("/files")) {
            return JSON.stringify([[{ filename: "src/version.ts", additions: 1, deletions: 1 }]]);
          }
          if (endpoint.endsWith("/permissions")) return "true\n";
          if (endpoint.includes("/workflows")) return "2\n";
          throw new Error(`unexpected gh ${args.join(" ")}`);
        });

        const botScope = {
          environmentId: EnvironmentId.make("env-home"),
          requestNamespace: "mcp",
          thread: { threadId: botId, bot: true, subagent: false },
        } as unknown as McpInvocationContext.McpInvocationScope;

        // Subagent inherits Alex's release branch grant -> autoMerge = true!
        const allowed = yield* nukoBotMergeCheckAction({
          ...input,
          pullRequestUrl: "https://github.com/acme/web/pull/685",
          reviewedBase: "release/16.0.0-ota-2",
          workerThreadId: subagentId,
        }).pipe(
          releaseGh.provide,
          Effect.provideService(McpInvocationContext.McpInvocationContext, botScope),
        );
        assert.isTrue(allowed.autoMerge);
        assert.strictEqual(allowed.grantStatus, "owner_task");

        // Unrequested routine worker from OpenWork -> refused fail-closed!
        const routineRefused = yield* nukoBotMergeCheckAction({
          ...input,
          workerThreadId: ThreadId.make("worker-routine-1"),
          environmentId: remoteEnv,
        }).pipe(
          withGh(answers("apps/web/src/components/Footer.tsx")).provide,
          Effect.provideService(McpInvocationContext.McpInvocationContext, botScope),
          Effect.provideService(OpenWork, {
            resolveMergeGrant: () =>
              Effect.succeed({
                source: "worker" as const,
                grant: { kind: "unrequested" as const },
              }),
          } as unknown as OpenWork["Service"]),
        );
        assert.isFalse(routineRefused.autoMerge);
        assert.strictEqual(routineRefused.grantStatus, "unrequested");
        assert.match(routineRefused.reasons.join(" "), /Alex did not ask/);

        // Canonical PR binding mismatch (unrelated worker supplied) -> refused fail-closed!
        const mismatchRefused = yield* nukoBotMergeCheckAction({
          ...input,
          pullRequestUrl: "https://github.com/acme/web/pull/685",
          reviewedBase: "release/16.0.0-ota-2",
          workerThreadId: workerId,
        }).pipe(
          releaseGh.provide,
          Effect.provideService(McpInvocationContext.McpInvocationContext, botScope),
          Effect.provideService(OpenWork, {
            resolveMergeGrant: () =>
              Effect.succeed({
                source: "mismatch" as const,
                grant: { kind: "unrequested" as const },
              }),
          } as unknown as OpenWork["Service"]),
        );
        assert.isFalse(mismatchRefused.autoMerge);
        assert.strictEqual(mismatchRefused.grantStatus, "unrequested");

        // Unknown supplied workerThreadId -> fails closed instead of falling back to standing_only!
        const unknownWorkerRefused = yield* nukoBotMergeCheckAction({
          ...input,
          workerThreadId: ThreadId.make("worker-unknown"),
          environmentId: remoteEnv,
        }).pipe(
          withGh(answers("apps/web/src/components/Footer.tsx")).provide,
          Effect.provideService(McpInvocationContext.McpInvocationContext, botScope),
          Effect.provideService(OpenWork, {
            resolveMergeGrant: () => Effect.succeed({ source: "not_found" as const, grant: null }),
          } as unknown as OpenWork["Service"]),
        );
        assert.isFalse(unknownWorkerRefused.autoMerge);
        assert.strictEqual(unknownWorkerRefused.grantStatus, "unrequested");

        // Canonical pr_binding verdict (e.g. stale generation -> unrequested, or hold) is
        // authoritative and cannot be overridden by an affirmative worker bundle.
        const staleBindingRefused = yield* nukoBotMergeCheckAction({
          ...input,
          pullRequestUrl: "https://github.com/acme/web/pull/685",
          reviewedBase: "release/16.0.0-ota-2",
          workerThreadId: workerId,
        }).pipe(
          releaseGh.provide,
          Effect.provideService(McpInvocationContext.McpInvocationContext, botScope),
          Effect.provideService(OpenWork, {
            resolveMergeGrant: () =>
              Effect.succeed({
                source: "pr_binding" as const,
                grant: { kind: "unrequested" as const },
              }),
          } as unknown as OpenWork["Service"]),
        );
        assert.isFalse(staleBindingRefused.autoMerge);
        assert.strictEqual(staleBindingRefused.grantStatus, "unrequested");

        // Canonical pr_binding with unknown provenance (grant: null) fails closed instead of
        // falling back to standing approval.
        const unknownProvenanceRefused = yield* nukoBotMergeCheckAction({
          ...input,
          workerThreadId: workerId,
        }).pipe(
          withGh(answers("apps/web/src/components/Footer.tsx")).provide,
          Effect.provideService(McpInvocationContext.McpInvocationContext, botScope),
          Effect.provideService(OpenWork, {
            resolveMergeGrant: () => Effect.succeed({ source: "pr_binding" as const, grant: null }),
          } as unknown as OpenWork["Service"]),
        );
        assert.isFalse(unknownProvenanceRefused.autoMerge);
        assert.strictEqual(unknownProvenanceRefused.grantStatus, "unrequested");

        // Newer withheld follow-up in OpenWork overrides initial bundle grant!
        const withheldRefused = yield* nukoBotMergeCheckAction({
          ...input,
          pullRequestUrl: "https://github.com/acme/web/pull/685",
          reviewedBase: "release/16.0.0-ota-2",
          workerThreadId: workerId,
        }).pipe(
          releaseGh.provide,
          Effect.provideService(McpInvocationContext.McpInvocationContext, botScope),
          Effect.provideService(OpenWork, {
            resolveMergeGrant: () =>
              Effect.succeed({
                source: "worker" as const,
                grant: { kind: "withheld" as const, grantedAtMs: 5_000 },
              }),
          } as unknown as OpenWork["Service"]),
        );
        assert.isFalse(withheldRefused.autoMerge);
        assert.strictEqual(withheldRefused.grantStatus, "withheld");
        assert.match(withheldRefused.reasons.join(" "), /asked not to merge/);
      } finally {
        resetConstitutionStoreForTest();
      }
    }),
);

// Regression for #196
it.effect(
  "#196 a Bot's own reported-bug fix merges without Alex unless it touches what only he approves or the setting is off",
  () =>
    Effect.gen(function* () {
      const scope = {
        environmentId: EnvironmentId.make("env-home"),
        requestNamespace: "mcp",
        thread: { threadId: ThreadId.make("bot-church"), bot: true, subagent: false },
      } as unknown as McpInvocationContext.McpInvocationScope;
      const bugFix = {
        source: "client" as const,
        report: "Ana (church office) by email: the app crashes when opening Events.",
      };
      const check = (options: {
        readonly path: string;
        readonly grant: { readonly kind: "unrequested"; readonly botStarted?: true };
        readonly bugFix?: typeof bugFix;
        readonly settingOn?: boolean;
      }) =>
        nukoBotMergeCheckAction({
          ...input,
          workerThreadId: ThreadId.make("worker-crash"),
          ...(options.bugFix === undefined ? {} : { bugFix: options.bugFix }),
        }).pipe(
          withGh(answers(options.path)).provide,
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(OpenWork, {
            resolveMergeGrant: () =>
              Effect.succeed({ source: "pr_binding" as const, grant: options.grant }),
          } as unknown as OpenWork["Service"]),
          Effect.provide(
            ServerSettings.ServerSettingsService.layerTest({
              nukoBugFixAutoMerge: options.settingOn ?? true,
            }),
          ),
        );
      const fixFile = "apps/mobile/src/events/eventList.ts";
      const botStarted = { kind: "unrequested" as const, botStarted: true as const };

      const allowed = yield* check({ path: fixFile, grant: botStarted, bugFix });
      assert.isTrue(allowed.autoMerge);
      assert.strictEqual(allowed.grantStatus, "standing_bugfix");
      assert.deepStrictEqual(allowed.reasons, []);
      assert.match(allowed.next, /deploy it to production, publish it by OTA/);
      assert.match(allowed.next, /reported the bug still waits for his Send/);

      const notBugFix = yield* check({ path: fixFile, grant: botStarted });
      assert.isFalse(notBugFix.autoMerge);
      assert.strictEqual(notBugFix.grantStatus, "unrequested");
      assert.match(notBugFix.reasons.join(" "), /not marked as a fix for a bug/);

      const notOwnWork = yield* check({ path: fixFile, grant: { kind: "unrequested" }, bugFix });
      assert.isFalse(notOwnWork.autoMerge);
      assert.match(notOwnWork.reasons.join(" "), /only work your own worker started/);

      for (const path of [
        "apps/server/src/auth/sessionToken.ts",
        "apps/mobile/src/billing/paywall.ts",
        "prisma/schema.prisma",
        "infra/dns/records.zone",
        "apps/mobile/eas.json",
      ]) {
        const sensitive = yield* check({ path, grant: botStarted, bugFix });
        assert.isFalse(sensitive.autoMerge, path);
        assert.strictEqual(sensitive.grantStatus, "standing_bugfix", path);
        assert.match(sensitive.reasons.join(" "), /A bug fix that touches these still waits/, path);
      }

      const off = yield* check({ path: fixFile, grant: botStarted, bugFix, settingOn: false });
      assert.isFalse(off.autoMerge);
      assert.strictEqual(off.grantStatus, "unrequested");
      assert.match(off.reasons.join(" "), /bug-fix merge setting is off/);
    }),
);

// Regression for #675
it.effect(
  "#675 the chief of staff clears only the unrequested gate and keeps every other gate",
  () =>
    Effect.gen(function* () {
      const chiefId = ThreadId.make("bot-chief-1");
      const regularBotId = ThreadId.make("bot-regular-1");
      const chiefScope = {
        environmentId: EnvironmentId.make("env-home"),
        requestNamespace: "mcp",
        thread: { threadId: chiefId, bot: true, subagent: false },
      } as unknown as McpInvocationContext.McpInvocationScope;
      const regularScope = {
        environmentId: EnvironmentId.make("env-home"),
        requestNamespace: "mcp",
        thread: { threadId: regularBotId, bot: true, subagent: false },
      } as unknown as McpInvocationContext.McpInvocationScope;

      const threadsService = {
        getThreadShell: (id: ThreadId) =>
          Effect.succeed(
            id === chiefId
              ? {
                  id: chiefId,
                  lineage: { parentThreadId: null },
                  archivedAt: null,
                  deletedAt: null,
                  botConfig: { chief: true },
                }
              : {
                  id: regularBotId,
                  lineage: { parentThreadId: null },
                  archivedAt: null,
                  deletedAt: null,
                  botConfig: { chief: false },
                },
          ),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"];

      const unrequestedOpenWork = {
        resolveMergeGrant: (args: { readonly includeAllBots?: boolean | undefined }) => {
          seenIncludeAllBots.push(args.includeAllBots === true);
          return Effect.succeed({
            source: "pr_binding" as const,
            grant: { kind: "unrequested" as const },
          });
        },
      } as unknown as OpenWork["Service"];

      const seenIncludeAllBots: boolean[] = [];
      const runCheck = (options: {
        readonly scope: McpInvocationContext.McpInvocationScope;
        readonly path?: string;
        readonly overrides?: Partial<Parameters<typeof nukoBotMergeCheckAction>[0]>;
        readonly openWork?: OpenWork["Service"];
        readonly gh?: (args: ReadonlyArray<string>) => string;
      }) =>
        nukoBotMergeCheckAction({
          ...input,
          ...options.overrides,
        }).pipe(
          withGh(options.gh ?? answers(options.path ?? "apps/web/src/components/Footer.tsx"))
            .provide,
          Effect.provideService(McpInvocationContext.McpInvocationContext, options.scope),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threadsService),
          Effect.provideService(OpenWork, options.openWork ?? unrequestedOpenWork),
        );

      // 1. Chief passes when "Alex did not ask for this work" is the only reason left.
      const chiefAllowed = yield* runCheck({ scope: chiefScope });
      assert.isTrue(chiefAllowed.autoMerge);
      assert.strictEqual(chiefAllowed.grantStatus, "chief_of_staff");
      assert.deepStrictEqual(chiefAllowed.reasons, []);
      assert.include(chiefAllowed.next, "chief of staff");
      assert.isTrue(seenIncludeAllBots[0]);

      // 2. Non-chief Bot still gets Alex's Yes / No for the same unrequested PR.
      const regularBlocked = yield* runCheck({ scope: regularScope });
      assert.isFalse(regularBlocked.autoMerge);
      assert.strictEqual(regularBlocked.grantStatus, "unrequested");
      assert.match(regularBlocked.reasons.join(" "), /Alex did not ask/);
      assert.isFalse(seenIncludeAllBots[1]);

      // 3. Every sensitive area still blocks the chief, including Alex-only exemptions.
      const sensitivePaths = [
        "apps/server/src/auth/login.ts",
        "apps/server/src/billing/savedCards.ts",
        "dns/records.zone",
        "prisma/schema.prisma",
        ".github/workflows/ci.yml",
        "apps/server/src/nuko/pullRequests/mergeGate.ts",
        "apps/server/src/mcp/McpToolAccess.test.ts",
      ];
      for (const path of sensitivePaths) {
        const res = yield* runCheck({ scope: chiefScope, path });
        assert.isFalse(res.autoMerge, `expected ${path} to block chief`);
        assert.strictEqual(res.grantStatus, "chief_of_staff");
        assert.match(res.reasons.join(" "), /It touches /);
      }

      // 4. Failed CI check, missing review, and missing proof still block the chief.
      const failingFacts = facts.replace('"conclusion":"SUCCESS"', '"conclusion":"FAILURE"');
      const failedCi = yield* runCheck({
        scope: chiefScope,
        gh: (args) =>
          args[1] === "graphql" && !args.some((arg) => arg.startsWith("expression="))
            ? failingFacts
            : answers("apps/web/src/components/Footer.tsx")(args),
      });
      assert.isFalse(failedCi.autoMerge);
      assert.match(failedCi.reasons.join(" "), /Checks not passed/);

      const noReview = yield* runCheck({
        scope: chiefScope,
        overrides: { codexApproved: false },
      });
      assert.isFalse(noReview.autoMerge);
      assert.match(noReview.reasons.join(" "), /Codex review has not approved/);

      const noProof = yield* runCheck({
        scope: chiefScope,
        overrides: { proof: { checks: [], screenshots: input.proof.screenshots } },
      });
      assert.isFalse(noProof.autoMerge);
      assert.match(noProof.reasons.join(" "), /proof lists no tests or checks/);

      // 5. Explicit holds and fail-closed binding states still block the chief.
      const withheldRes = yield* runCheck({
        scope: chiefScope,
        openWork: {
          resolveMergeGrant: () =>
            Effect.succeed({
              source: "pr_binding" as const,
              grant: { kind: "withheld" as const, grantedAtMs: 5_000 },
            }),
        } as unknown as OpenWork["Service"],
      });
      assert.isFalse(withheldRes.autoMerge);
      assert.strictEqual(withheldRes.grantStatus, "withheld");

      for (const failClosed of [
        { source: "mismatch" as const, grant: { kind: "unrequested" as const } },
        { source: "stale_binding" as const, grant: { kind: "unrequested" as const } },
        { source: "pr_binding" as const, grant: null },
      ]) {
        const res = yield* runCheck({
          scope: chiefScope,
          openWork: {
            resolveMergeGrant: () => Effect.succeed(failClosed),
          } as unknown as OpenWork["Service"],
        });
        assert.isFalse(res.autoMerge, `expected ${failClosed.source} to block chief`);
        assert.strictEqual(res.grantStatus, "unrequested");
      }

      const unknownWorker = yield* runCheck({
        scope: chiefScope,
        overrides: { workerThreadId: ThreadId.make("worker-unknown") },
        openWork: {
          resolveMergeGrant: () => Effect.succeed({ source: "not_found" as const, grant: null }),
        } as unknown as OpenWork["Service"],
      });
      assert.isFalse(unknownWorker.autoMerge);
      assert.strictEqual(unknownWorker.grantStatus, "unrequested");

      // 6. A newly signed local hold on a bound worker overrides an unrequested PR binding
      //    even before OpenWork processes the hold event asynchronously.
      const store = createConstitutionStore();
      setConstitutionStoreForTest(store);
      try {
        const heldWorkerId = ThreadId.make("worker-live-hold");
        const holdGrant = deriveTaskGrantFromOwnerTurn({
          byOwner: true,
          originBotThreadId: regularBotId,
          originRunId: "run-live-hold",
          grantedAtMs: 9_000,
          ownerMessage: "Hold off and don't merge this PR.",
        })!;
        yield* store.issueChildBundle({
          childThreadId: heldWorkerId,
          parentThreadId: regularBotId,
          parentIsBot: true,
          parentName: "Example Studio",
          taskGrant: holdGrant,
        });
        const liveHoldBlocked = yield* runCheck({
          scope: chiefScope,
          openWork: {
            resolveMergeGrant: () =>
              Effect.succeed({
                source: "pr_binding" as const,
                grant: { kind: "unrequested" as const },
                localThreadIds: [heldWorkerId],
              }),
          } as unknown as OpenWork["Service"],
        });
        assert.isFalse(liveHoldBlocked.autoMerge);
        assert.strictEqual(liveHoldBlocked.grantStatus, "withheld");

        // A hold signed DURING the GitHub read is still honored before the gate decides.
        const midReadWorkerId = ThreadId.make("worker-mid-read-hold");
        let signedMidRead = false;
        const midReadBlocked = yield* nukoBotMergeCheckAction(input).pipe(
          Effect.provideService(NukoGh, {
            run: (args) =>
              Effect.gen(function* () {
                if (!signedMidRead) {
                  signedMidRead = true;
                  yield* store
                    .issueChildBundle({
                      childThreadId: midReadWorkerId,
                      parentThreadId: regularBotId,
                      parentIsBot: true,
                      parentName: "Example Studio",
                      taskGrant: holdGrant,
                    })
                    .pipe(Effect.orDie);
                }
                return answers("apps/web/src/components/Footer.tsx")(args);
              }),
          }),
          Effect.provideService(McpInvocationContext.McpInvocationContext, chiefScope),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threadsService),
          Effect.provideService(OpenWork, {
            resolveMergeGrant: () =>
              Effect.succeed({
                source: "pr_binding" as const,
                grant: { kind: "unrequested" as const },
                localThreadIds: [midReadWorkerId],
              }),
          } as unknown as OpenWork["Service"]),
        );
        assert.isFalse(midReadBlocked.autoMerge);
        assert.strictEqual(midReadBlocked.grantStatus, "withheld");
      } finally {
        resetConstitutionStoreForTest();
      }
    }),
);

// Regression for #614
it("#614 auto-settle never settles a thread that breaks a hard safety guard", () => {
  const cases: ReadonlyArray<readonly [string, Partial<BotWorkerSettlementCandidate>, string]> = [
    ["already settled", { settled: true }, "already_settled_or_archived"],
    ["bot itself", { isBot: true }, "is_bot_thread"],
    ["user-started thread", { createdBy: "user" }, "user_started"],
    ["other Bot's thread", { ownerBotThreadId: BOT_B }, "not_owned_by_sweeping_bot"],
    [
      "delegated subagent",
      { relationshipToParent: "subagent", deliveryKind: "none" },
      "delegated_subagent_not_bot_owned",
    ],
    ["pinned thread", { pinned: true }, "pinned"],
    ["auto-settle disabled", { autoSettleDisabled: true }, "auto_settle_disabled"],
    ["snoozed thread", { snoozedUntil: "2026-12-12T00:00:00.000Z" }, "snoozed"],
    [
      "still running",
      { activeRunId: "run-2", latestRunStatus: "running" },
      "last_run_not_completed:running",
    ],
    ["failed run", { latestRunStatus: "failed" }, "last_run_not_completed:failed"],
    ["interrupted run", { latestRunStatus: "interrupted" }, "last_run_not_completed:interrupted"],
    ["pending approval/question", { pendingRequestCount: 1 }, "pending_approval_or_question"],
    ["open Bot question", { hasOpenBotQuestion: true }, "pending_approval_or_question"],
    ["pending background task", { hasPendingBackgroundTasks: true }, "pending_background_or_wait"],
    ["held end", { hasHeldEnd: true }, "pending_background_or_wait"],
    ["thread wait", { blockedOnThreadWait: true }, "pending_background_or_wait"],
    ["bot wait", { hasPendingBotWait: true }, "pending_background_or_wait"],
    ["pending reminder", { hasPendingReminder: true }, "pending_background_or_wait"],
    ["human follow-up", { hasHumanFollowUp: true }, "human_posted_followup"],
    [
      "open PR",
      {
        pullRequests: [
          {
            url: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/604",
            state: "open",
            mergedAt: null,
            closedAt: null,
            watched: false,
          },
        ],
      },
      "open_or_unknown_pr",
    ],
    [
      "watched PR",
      {
        pullRequests: [
          {
            url: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/604",
            state: "merged",
            mergedAt: "2026-12-11T00:55:00.000Z",
            closedAt: "2026-12-11T00:55:00.000Z",
            watched: true,
          },
        ],
      },
      "watched_pr",
    ],
    ["undelivered report", { reportDeliveredToBot: false }, "report_not_delivered_to_bot"],
    ["no delivery record", { deliveryKind: "none" }, "no_delivery_record"],
    [
      "quiet period not elapsed",
      {
        substantiveCompletedAt: DateTime.formatIso(
          DateTime.makeUnsafe(NOW_MS - BOT_AUTO_SETTLE_QUIET_MS + 60_000),
        ),
        deliveredAt: DateTime.formatIso(
          DateTime.makeUnsafe(NOW_MS - BOT_AUTO_SETTLE_QUIET_MS + 60_000),
        ),
      },
      "quiet_period_not_elapsed",
    ],
  ];

  for (const [label, patch, expectedReason] of cases) {
    const decision = evaluateTier0(baseCandidate(patch), NOW_MS, { sweepBotThreadId: BOT_A });
    assert.strictEqual(decision.action, "leave", `Expected leave for ${label}`);
    assert.strictEqual(decision.reason, expectedReason, `Reason mismatch for ${label}`);
  }
});

// Regression for #542
it("#542 a finished top-level box is deleted only once it settles or every pull request merged", () => {
  const rule = (
    life: { watching: number; turn_ended_at: string | null; settled_at: string | null },
    states: Array<string | null>,
  ) =>
    deleteReason({
      row: top,
      life,
      pullRequests: states.map((state) => ({ state })),
      parentSettled: false,
      nowMs: now,
    });
  assert.equal(rule(idle, []), null, "finished with nothing linked: kept until settled");
  assert.equal(rule(idle, ["open"]), null, "an open pull request keeps it");
  assert.equal(rule(idle, ["merged", "closed"]), null, "a closed one is not merged");
  assert.equal(rule(idle, ["merged", "merged"]), "merged");
  assert.equal(rule({ ...idle, settled_at: "2026-12-09T18:01:00.000Z" }, ["open"]), "settled");
  assert.equal(
    rule({ watching: 1, turn_ended_at: null, settled_at: null }, ["merged"]),
    null,
    "a running turn keeps it",
  );
});

// Regression for #656
it("#656 the git check finds unsaved work in retry and dot-named clone folders", () =>
  inWorkFolder((work) => {
    const repos = ["req-1/.github", "req-1/..app", "req-1-try-2/app"].map((folder) =>
      NodePath.join(work, folder),
    );
    for (const repo of repos) unsavedRepo(repo);
    const state = runCheck(work);
    assert.isNotNull(state);
    assert.sameMembers([...state!.repositories], repos);
    for (const repo of repos) assert.isTrue(untrackedIn(state, repo), repo);
    assert.include(lostWork(state!) ?? "", "3 uncommitted or untracked file(s)");
  }));
