import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { deriveTaskGrantFromOwnerTurn } from "../constitution/lineage.ts";
import {
  createConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "../constitution/store.ts";
import { OpenWork } from "../openWork/OpenWorkService.ts";
import { NukoGh, NukoGhError } from "./github.ts";
import { NukoMergeLagRetryDelaysMs } from "./recheck.ts";
import { nukoBotMergeCheckAction, nukoBotMergeRecheckAction } from "./tools.ts";
import { beforeEach } from "vite-plus/test";
import { setNukoOwner } from "../owner.ts";

// These tests assert the text Julio's installs get.
beforeEach(() => setNukoOwner({ name: "Julio", pronouns: "he" }));

const BASE = "b".repeat(40);
const LANDED = "c".repeat(40);
const MERGE = "d".repeat(40);
const HEAD = "3f2a9c1d0e4b5a6978877665544332211aabbccd";

const facts = JSON.stringify({
  data: {
    repository: {
      defaultBranchRef: { name: "main" },
      pullRequest: {
        url: "https://github.com/acme/web/pull/88",
        title: "Add saved cards",
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
        headRefOid: HEAD,
        baseRefName: "main",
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

const answers = (path: string) => (args: ReadonlyArray<string>) => {
  if (args[1] === "graphql") {
    return args.some((arg) => arg.startsWith("expression="))
      ? JSON.stringify({ data: { repository: { object: null } } })
      : facts;
  }
  const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
  if (endpoint.includes("/files")) {
    return JSON.stringify([[{ filename: path, additions: 20, deletions: 2 }]]);
  }
  if (endpoint.endsWith("/permissions")) return "true\n";
  if (endpoint.includes("/workflows")) return "2\n";
  throw new Error(`unexpected gh ${args.join(" ")}`);
};

const withGh = (answer: (args: ReadonlyArray<string>) => string) => {
  const calls: Array<ReadonlyArray<string>> = [];
  return {
    calls,
    provide: Effect.provideService(NukoGh, {
      run: (args) =>
        Effect.try({
          try: () => (calls.push(args), answer(args)),
          catch: (error) => new NukoGhError({ message: `gh failed: ${String(error)}` }),
        }),
    }),
  };
};

const input = {
  pullRequestUrl: "https://github.com/acme/web/pull/88",
  codexApproved: true,
  reviewedSha: HEAD,
  reviewedBase: "main",
  reviewRound: 1,
  openBlockers: 0,
  openShould: 0,
  proof: {
    checks: [{ name: "vp run check:changed", result: "passed" as const }],
    screenshots: ["https://github.com/user-attachments/assets/before-after.png"],
  },
};

it.effect("sends a billing change to Julio with the proof, and lets a footer fix merge", () =>
  Effect.gen(function* () {
    const billing = withGh(answers("apps/server/src/billing/savedCards.ts"));
    const refused = yield* nukoBotMergeCheckAction(input).pipe(billing.provide);
    assert.isFalse(refused.autoMerge);
    assert.match(refused.reasons.join(" "), /billing/);
    assert.deepStrictEqual(refused.proof, input.proof);
    assert.include(refused.next, "Yes / No");
    assert.strictEqual(billing.calls.length, 5);
    assert.isTrue(billing.calls.some((args) => args.includes(`expression=${BASE}:.github`)));

    const footer = withGh(answers("apps/web/src/components/Footer.tsx"));
    const allowed = yield* nukoBotMergeCheckAction(input).pipe(footer.provide);
    assert.isTrue(allowed.autoMerge);
    assert.include(allowed.next, "merged, installed and verified");
    assert.strictEqual(allowed.pullRequest.headSha, HEAD);
    assert.strictEqual(allowed.pullRequest.baseSha, BASE);
    assert.strictEqual(allowed.pullRequest.baseRef, "main");
    assert.include(allowed.next, "t3_bot_merge_recheck");
  }),
);

it.effect("reads checks past the first page at the head commit, as gh pr view did", () =>
  Effect.gen(function* () {
    const firstPage = JSON.parse(facts) as {
      data: {
        repository: {
          pullRequest: {
            commits: {
              nodes: Array<{
                commit: { statusCheckRollup: { contexts: { pageInfo: Record<string, unknown> } } };
              }>;
            };
          };
        };
      };
    };
    firstPage.data.repository.pullRequest.commits.nodes[0]!.commit.statusCheckRollup.contexts.pageInfo =
      { hasNextPage: true, endCursor: "c1" };
    const paged = (conclusion: string) =>
      withGh((args) => {
        if (args.some((arg) => arg === "after=c1")) {
          return JSON.stringify({
            data: {
              repository: {
                object: {
                  statusCheckRollup: {
                    contexts: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          __typename: "CheckRun",
                          name: "Test 101",
                          status: "COMPLETED",
                          conclusion,
                        },
                      ],
                    },
                  },
                },
              },
            },
          });
        }
        if (args[1] === "graphql" && !args.some((arg) => arg.startsWith("expression="))) {
          return JSON.stringify(firstPage);
        }
        return answers("apps/web/src/components/Footer.tsx")(args);
      });
    const green = paged("SUCCESS");
    assert.isTrue((yield* nukoBotMergeCheckAction(input).pipe(green.provide)).autoMerge);
    assert.isTrue(green.calls.some((args) => args.includes(`oid=${HEAD}`)));
    const red = yield* nukoBotMergeCheckAction(input).pipe(paged("FAILURE").provide);
    assert.include(red.reasons.join(" "), "Test 101 (failure)");
  }),
);

it.effect("sends a pull request GitHub cannot show to Julio, with the proof", () =>
  Effect.gen(function* () {
    const result = yield* nukoBotMergeCheckAction(input).pipe(
      Effect.provideService(NukoGh, {
        run: () => Effect.fail(new NukoGhError({ message: "gh failed: not logged in" })),
      }),
    );
    assert.isFalse(result.autoMerge);
    assert.include(result.reasons[0] ?? "", "could not be read");
    assert.deepStrictEqual(result.proof, input.proof);
  }),
);

const merged =
  (
    parents: Record<string, ReadonlyArray<string>>,
    pull: {
      readonly commits?: number;
      readonly into?: string;
      readonly merged?: boolean;
      readonly head?: string;
      readonly compareFails?: boolean;
      readonly commitFails?: boolean;
      readonly compareStatus?: string;
    } = {},
  ) =>
  (args: ReadonlyArray<string>) => {
    const endpoint = args[1] ?? "";
    if (endpoint === "repos/acme/web/pulls/88") {
      return JSON.stringify({
        merged: pull.merged ?? true,
        merge_commit_sha: pull.merged === false ? null : MERGE,
        commits: pull.commits ?? 1,
        base: { ref: pull.into ?? "main" },
        head: { sha: pull.head ?? HEAD },
      });
    }
    const commit = /\/commits\/([0-9a-f]{40})$/.exec(endpoint)?.[1];
    if (commit !== undefined) {
      if (pull.commitFails === true) throw new Error("HTTP 502");
      return JSON.stringify({ parents: (parents[commit] ?? []).map((sha) => ({ sha })) });
    }
    if (endpoint.includes("/compare/")) {
      if (pull.compareFails === true) throw new Error("HTTP 502");
      if (pull.compareStatus !== undefined) {
        return JSON.stringify({ status: pull.compareStatus, ahead_by: 0, commits: [] });
      }
      return JSON.stringify({
        status: "ahead",
        ahead_by: 1,
        commits: [{ sha: LANDED, commit: { message: "fix: other change\n\nbody" } }],
      });
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };

const recheck = {
  pullRequestUrl: input.pullRequestUrl,
  headSha: HEAD,
  baseSha: BASE,
  baseRef: "main",
};
const run = (answer: (args: ReadonlyArray<string>) => string) =>
  nukoBotMergeRecheckAction(recheck).pipe(withGh(answer).provide);

it.effect(
  "confirms clean merges and squashes on the checked base, and flags base drift or force-push",
  () =>
    Effect.gen(function* () {
      const asMerged = yield* run(merged({ [MERGE]: [BASE, HEAD] }));
      assert.isFalse(asMerged.baseMoved);
      assert.include(asMerged.next, "Report it merged");

      const squash = (answer: (args: ReadonlyArray<string>) => string) =>
        nukoBotMergeRecheckAction({ ...recheck, method: "squash" }).pipe(withGh(answer).provide);
      assert.isFalse((yield* squash(merged({ [MERGE]: [BASE] }, { commits: 2 }))).baseMoved);

      const moved = yield* run(merged({ [MERGE]: [LANDED, HEAD] }));
      assert.isTrue(moved.baseMoved);
      assert.deepStrictEqual(moved.landedBetween, [
        { sha: LANDED.slice(0, 12), title: "fix: other change" },
      ]);
      assert.include(moved.next, "Do not revert it yourself");

      const forcePushed = yield* run(
        merged({ [MERGE]: [LANDED, HEAD] }, { compareStatus: "behind" }),
      );
      assert.isTrue(forcePushed.baseMoved);
      assert.isNull(forcePushed.landedCount);
      assert.include(forcePushed.next, "force-pushed after the check");

      const compareDown = yield* run(merged({ [MERGE]: [LANDED, HEAD] }, { compareFails: true }));
      assert.isTrue(compareDown.baseMoved);
      assert.isNull(compareDown.landedCount);
      assert.include(compareDown.next, "that list is unavailable");
    }),
);

it.effect("flags retargeted branches, changed heads, and ambiguous multi-commit rebases", () =>
  Effect.gen(function* () {
    const second = "e".repeat(40);
    const rebased = yield* run(merged({ [MERGE]: [second], [second]: [BASE] }, { commits: 2 }));
    assert.isNull(rebased.baseMoved);
    assert.include(rebased.next, "could not be worked out");
    assert.deepStrictEqual(rebased.landedBetween, []);

    const retargeted = yield* run(merged({ [MERGE]: [BASE, HEAD] }, { into: "release" }));
    assert.include(retargeted.next, "not main, the branch the check allowed");

    const newer = "f".repeat(40);
    const changedHead = yield* run(merged({ [MERGE]: [BASE, newer] }, { head: newer }));
    assert.strictEqual(changedHead.mergedHead, newer);
    assert.include(changedHead.next, "the head the check approved");

    const unreadableCommit = yield* run(merged({}, { head: newer, commitFails: true }));
    assert.isTrue(unreadableCommit.merged);
    assert.isNull(unreadableCommit.baseMoved);
    assert.include(unreadableCommit.next, "the head the check approved");
  }),
);

it.effect("handles queued merges, GitHub outages, and lagging merge confirmations safely", () =>
  Effect.gen(function* () {
    const queued = yield* run(merged({}, { merged: false }));
    assert.isFalse(queued.merged);
    assert.include(queued.next, 'watch_pull_request on it with until "merged"');

    const down = yield* nukoBotMergeRecheckAction(recheck).pipe(
      Effect.provideService(NukoGh, {
        run: () => Effect.fail(new NukoGhError({ message: "gh failed: HTTP 503" })),
      }),
    );
    assert.isNull(down.merged);
    assert.include(down.next, "neither the merge nor its base is confirmed");

    const confirmedDown = yield* nukoBotMergeRecheckAction({ ...recheck, merged: true }).pipe(
      Effect.provideService(NukoGh, {
        run: () => Effect.fail(new NukoGhError({ message: "gh failed: HTTP 503" })),
      }),
    );
    assert.isTrue(confirmedDown.merged);
    assert.include(confirmedDown.next, "report it merged with its base and head unverified");

    const lagging = yield* nukoBotMergeRecheckAction({ ...recheck, merged: true }).pipe(
      withGh(merged({}, { merged: false })).provide,
      Effect.provideService(NukoMergeLagRetryDelaysMs, [0, 0]),
    );
    assert.isTrue(lagging.merged);
    assert.include(lagging.next, "GitHub does not show it yet");

    // When GitHub lags on the first read and catches up on retry, one tool call resolves it.
    let pullReads = 0;
    const delayed = withGh((args) => {
      const endpoint = args[1] ?? "";
      if (endpoint.includes("/pulls/")) {
        pullReads += 1;
        if (pullReads === 1) return merged({}, { merged: false })(args);
      }
      return merged({ [MERGE]: [BASE, HEAD] })(args);
    });
    const recovered = yield* nukoBotMergeRecheckAction({ ...recheck, merged: true }).pipe(
      delayed.provide,
      Effect.provideService(NukoMergeLagRetryDelaysMs, [0, 0]),
    );
    assert.isTrue(recovered.merged);
    assert.isFalse(recovered.baseMoved);
    assert.strictEqual(pullReads, 2);
    assert.include(recovered.next, "Report it merged");

    // If attempt 1 already confirmed a wrong target branch without a merge SHA, a failed retry
    // must never discard that evidence.
    let mismatchReads = 0;
    const mismatchThenFail = withGh((args) => {
      mismatchReads += 1;
      if (mismatchReads === 1) {
        return JSON.stringify({
          merged: true,
          merge_commit_sha: null,
          commits: 1,
          base: { ref: "release" },
          head: { sha: HEAD },
        });
      }
      throw new Error(`HTTP 503 on ${args.join(" ")}`);
    });
    const mismatch = yield* nukoBotMergeRecheckAction({ ...recheck, merged: true }).pipe(
      mismatchThenFail.provide,
      Effect.provideService(NukoMergeLagRetryDelaysMs, [0, 0]),
    );
    assert.strictEqual(mismatchReads, 1);
    assert.include(mismatch.next, "not main, the branch the check allowed");
  }),
);

it.effect(
  "keeps GitHub Actions workflow PRs gated behind manual approval, rejects stale file-list head refs, and allows normal deleted-file parent refs",
  () =>
    Effect.gen(function* () {
      const makeGh = (filesList: ReadonlyArray<Record<string, unknown>>) =>
        withGh((args) => {
          if (args[1] === "graphql") {
            return args.some((arg) => arg.startsWith("expression="))
              ? JSON.stringify({ data: { repository: { object: null } } })
              : facts;
          }
          const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
          if (endpoint.includes("/files")) return JSON.stringify([filesList]);
          if (endpoint.endsWith("/permissions")) return "true\n";
          if (endpoint.includes("/workflows")) return "2\n";
          throw new Error(`unexpected gh ${args.join(" ")}`);
        });

      // Executable GitHub Actions workflow files ALWAYS wait for Julio.
      const workflowPr = yield* nukoBotMergeCheckAction(input).pipe(
        makeGh([
          {
            filename: ".github/workflows/ci.yml",
            additions: 1,
            deletions: 1,
            contents_url: `https://api.github.com/repos/acme/web/contents/.github/workflows/ci.yml?ref=${HEAD}`,
          },
        ]).provide,
      );
      assert.isFalse(workflowPr.autoMerge);

      // Unpinned /pulls/88/files carrying another head SHA in contents_url MUST fail closed.
      const staleRefSha = yield* nukoBotMergeCheckAction(input).pipe(
        makeGh([
          {
            filename: "docs/README.md",
            additions: 1,
            deletions: 0,
            contents_url: `https://api.github.com/repos/acme/web/contents/docs/README.md?ref=${"9".repeat(40)}`,
          },
        ]).provide,
      );
      assert.isFalse(staleRefSha.autoMerge);

      // Normal deleted file carrying parent commit ref in raw_url/contents_url MUST NOT fail as a head change.
      const normalDeletion = yield* nukoBotMergeCheckAction(input).pipe(
        makeGh([
          {
            filename: "docs/obsolete.md",
            status: "removed",
            additions: 0,
            deletions: 12,
            raw_url: `https://github.com/acme/web/raw/${BASE}/docs/obsolete.md`,
            contents_url: `https://api.github.com/repos/acme/web/contents/docs/obsolete.md?ref=${BASE}`,
          },
        ]).provide,
      );
      assert.isTrue(normalDeletion.autoMerge);
    }),
);

it.effect(
  "resolves server-attested task merge grants from lineage bundles and OpenWork across machines",
  () =>
    Effect.gen(function* () {
      const botId = ThreadId.make("bot-jwc");
      const workerId = ThreadId.make("worker-release-ota");
      const subagentId = ThreadId.make("subagent-release-ota");
      const remoteEnv = EnvironmentId.make("env-buypower");
      const store = createConstitutionStore();
      setConstitutionStoreForTest(store);
      try {
        const releaseGrant = deriveTaskGrantFromOwnerTurn({
          byJulio: true,
          originBotThreadId: botId,
          originRunId: "run-julio-1",
          grantedAtMs: 1_000,
          ownerMessage: "Yes, port the fix into release/16.0.0-ota-2 and ship it.",
        })!;
        yield* store.issueChildBundle({
          childThreadId: workerId,
          parentThreadId: botId,
          parentIsBot: true,
          parentName: "JWC",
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

        // Subagent inherits Julio's release branch grant -> autoMerge = true!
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
        assert.strictEqual(allowed.grantStatus, "julio_task");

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
        assert.match(routineRefused.reasons.join(" "), /Julio did not ask/);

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

it.effect(
  "allows the chief of staff to decide when only unrequested blocks, while keeping every other gate intact",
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

      // 1. Chief passes when "Julio did not ask for this work" is the only reason left.
      const chiefAllowed = yield* runCheck({ scope: chiefScope });
      assert.isTrue(chiefAllowed.autoMerge);
      assert.strictEqual(chiefAllowed.grantStatus, "chief_of_staff");
      assert.deepStrictEqual(chiefAllowed.reasons, []);
      assert.include(chiefAllowed.next, "chief of staff");
      assert.isTrue(seenIncludeAllBots[0]);

      // 2. Non-chief Bot still gets Julio's Yes / No for the same unrequested PR.
      const regularBlocked = yield* runCheck({ scope: regularScope });
      assert.isFalse(regularBlocked.autoMerge);
      assert.strictEqual(regularBlocked.grantStatus, "unrequested");
      assert.match(regularBlocked.reasons.join(" "), /Julio did not ask/);
      assert.isFalse(seenIncludeAllBots[1]);

      // 3. Every sensitive area still blocks the chief, including Julio-only exemptions.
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
          byJulio: true,
          originBotThreadId: regularBotId,
          originRunId: "run-live-hold",
          grantedAtMs: 9_000,
          ownerMessage: "Hold off and don't merge this PR.",
        })!;
        yield* store.issueChildBundle({
          childThreadId: heldWorkerId,
          parentThreadId: regularBotId,
          parentIsBot: true,
          parentName: "Miami Web AI",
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
                      parentName: "Miami Web AI",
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
