import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { NukoGh, NukoGhError } from "./github.ts";
import {
  alreadyEndedWatchNext,
  PullRequestsToolkit,
} from "../../mcp/toolkits/pullRequests/tools.ts";
import { nukoBotMergeCheckAction, nukoBotMergeRecheckAction } from "./tools.ts";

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
        headRefOid: "3f2a9c1d0e4b5a6978877665544332211aabbccd",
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

/** Answers `gh` like GitHub would for one pull request that changes `path`. */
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
  reviewedSha: "3f2a9c1d0e4b5a6978877665544332211aabbccd",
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
    // One query for the pull request, one for the policy at its base commit, the file list, and
    // the two Actions reads.
    assert.strictEqual(billing.calls.length, 5);
    assert.isTrue(billing.calls.some((args) => args.includes(`expression=${BASE}:.github`)));

    const footer = withGh(answers("apps/web/src/components/Footer.tsx"));
    const allowed = yield* nukoBotMergeCheckAction(input).pipe(footer.provide);
    assert.isTrue(allowed.autoMerge);
    assert.include(allowed.next, "merged, installed and verified");
    assert.strictEqual(allowed.pullRequest.headSha, "3f2a9c1d0e4b5a6978877665544332211aabbccd");
    assert.strictEqual(allowed.pullRequest.baseSha, BASE);
    assert.strictEqual(allowed.pullRequest.baseRef, "main");
    assert.include(allowed.next, "t3_bot_merge_recheck");
  }),
);

it.effect("requires review if GitHub cannot read the base's merge policy", () =>
  Effect.gen(function* () {
    const footer = answers("apps/server/src/components/Footer.ts");
    const mock = withGh((args) => {
      if (args.includes(`expression=${BASE}:.github`)) throw new Error("Timed out reading policy");
      return footer(args);
    });
    const result = yield* nukoBotMergeCheckAction(input).pipe(mock.provide);
    assert.isFalse(result.autoMerge);
    assert.match(result.reasons.join(" "), /could not verify/);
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
        if (args.some((arg) => arg === `after=c1`)) {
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

it.effect(
  "asks for the file list only once the base is read, so a retarget cannot split them",
  () =>
    Effect.gen(function* () {
      let baseRead = false;
      let filesAskedFirst = false;
      const answer = answers("apps/web/src/components/Footer.tsx");
      yield* nukoBotMergeCheckAction(input).pipe(
        Effect.provideService(NukoGh, {
          // Like gh, nothing happens until the effect runs; the answer arrives a tick later.
          run: (args) =>
            Effect.suspend(() => {
              const facts =
                args[1] === "graphql" && !args.some((arg) => arg.startsWith("expression="));
              if (args.some((arg) => arg.includes("/files")) && !baseRead) filesAskedFirst = true;
              return Effect.yieldNow.pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    if (facts) baseRead = true;
                    return answer(args);
                  }),
                ),
              );
            }),
        }),
      );
      assert.isTrue(baseRead);
      assert.isFalse(filesAskedFirst);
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

/** GitHub after the merge: `parents` of each commit, by sha. */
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

it.effect("finds a merge or squash commit sitting on the base the check saw", () =>
  Effect.gen(function* () {
    const asMerged = yield* run(merged({ [MERGE]: [BASE, HEAD] }));
    assert.isFalse(asMerged.baseMoved);
    assert.include(asMerged.next, "Report it merged");
    const asSquash = yield* run(merged({ [MERGE]: [BASE] }, { commits: 3 }));
    assert.isFalse(asSquash.baseMoved);
  }),
);

it.effect("flags a merge onto a base that moved after the check, with what landed", () =>
  Effect.gen(function* () {
    const result = yield* run(merged({ [MERGE]: [LANDED, HEAD] }));
    assert.isTrue(result.baseMoved);
    assert.strictEqual(result.landedCount, 1);
    assert.deepStrictEqual(result.landedBetween, [
      { sha: LANDED.slice(0, 12), title: "fix: other change" },
    ]);
    assert.include(result.next, "Do not revert it yourself");
    // A one-commit pull request squashed onto a moved base is no doubt either.
    assert.isTrue((yield* run(merged({ [MERGE]: [LANDED] }))).baseMoved);
  }),
);

it.effect("never calls a rebase of several commits clean, and flags a retargeted merge", () =>
  Effect.gen(function* () {
    const second = "e".repeat(40);
    const rebased = yield* run(merged({ [MERGE]: [second], [second]: [BASE] }, { commits: 2 }));
    assert.isNull(rebased.baseMoved);
    assert.include(rebased.next, "could not be worked out");
    // The commit under it may be the pull request's own: no list to mislead Julio.
    assert.deepStrictEqual(rebased.landedBetween, []);
    assert.strictEqual(rebased.landedCount, 0);

    // Retargeted to release, even if release has since become the default branch.
    const retargeted = yield* run(merged({ [MERGE]: [BASE, HEAD] }, { into: "release" }));
    assert.include(retargeted.next, "not main, the branch the check allowed");
  }),
);

it.effect(
  "asks to check again once a queued merge lands, and claims nothing GitHub did not say",
  () =>
    Effect.gen(function* () {
      const queued = yield* run(merged({}, { merged: false }));
      assert.isFalse(queued.merged);
      assert.include(
        queued.next,
        "run t3_bot_merge_recheck again with the same headSha, baseSha, baseRef and method",
      );
      assert.include(queued.next, 'watch_pull_request on it with until "merged"');
      assert.include(
        queued.next,
        "already merged, run that recheck right away, before you end your turn",
      );

      const down = yield* nukoBotMergeRecheckAction(recheck).pipe(
        Effect.provideService(NukoGh, {
          run: () => Effect.fail(new NukoGhError({ message: "gh failed: HTTP 503" })),
        }),
      );
      assert.isNull(down.merged);
      assert.notInclude(down.next, "changed after the check");
      assert.include(down.next, "neither the merge nor its base is confirmed");
    }),
);

it.effect("flags a deferred merge that took a newer head than the one the check approved", () =>
  Effect.gen(function* () {
    const newer = "f".repeat(40);
    const result = yield* run(merged({ [MERGE]: [BASE, newer] }, { head: newer }));
    assert.isFalse(result.baseMoved);
    assert.strictEqual(result.mergedHead, newer);
    assert.notInclude(result.next, "The approved head merged");
    assert.include(result.next, "not 3f2a9c1d0e4b, the head the check approved");
    assert.include(result.next, "Do not revert it yourself");
  }),
);

it.effect("says the landed list is unavailable when GitHub's compare fails", () =>
  Effect.gen(function* () {
    const result = yield* run(merged({ [MERGE]: [LANDED, HEAD] }, { compareFails: true }));
    assert.isTrue(result.baseMoved);
    assert.isNull(result.landedCount);
    assert.deepStrictEqual(result.landedBetween, []);
    assert.include(result.next, "that list is unavailable");
    assert.notInclude(result.next, "these commits landed");
  }),
);

it.effect("keeps a confirmed newer head when the merge commit cannot be read", () =>
  Effect.gen(function* () {
    const newer = "f".repeat(40);
    const result = yield* run(merged({}, { head: newer, commitFails: true }));
    assert.isTrue(result.merged);
    assert.isNull(result.baseMoved);
    assert.strictEqual(result.mergedHead, newer);
    assert.include(result.next, "the head the check approved");
    assert.notInclude(result.next, "neither the merge nor its base is confirmed");
    // The approved head with an unreadable merge commit: merged, base unknown, to Julio.
    const unknownBase = yield* run(merged({}, { commitFails: true }));
    assert.include(unknownBase.next, "could not be worked out");
  }),
);

it.effect("flags a base force-pushed back between the check and the merge", () =>
  Effect.gen(function* () {
    const result = yield* run(merged({ [MERGE]: [LANDED, HEAD] }, { compareStatus: "behind" }));
    assert.isTrue(result.baseMoved);
    assert.isNull(result.landedCount);
    assert.include(result.next, "force-pushed after the check");
    assert.notInclude(result.next, "these commits landed");
  }),
);

it.effect("keeps a merge GitHub confirmed before it named the merge commit", () =>
  Effect.gen(function* () {
    const result = yield* run((args) => {
      if (args[1] === "repos/acme/web/pulls/88") {
        return JSON.stringify({
          merged: true,
          merge_commit_sha: null,
          commits: 1,
          base: { ref: "main" },
          head: { sha: HEAD },
        });
      }
      throw new Error(`unexpected gh ${args.join(" ")}`);
    });
    assert.isTrue(result.merged);
    assert.isNull(result.mergeCommit);
    assert.isNull(result.baseMoved);
    assert.include(result.next, "GitHub did not return the merge commit");
    assert.notInclude(result.next, "watch_pull_request");
  }),
);

it.effect("judges a squash of several commits by the commit it sits on", () =>
  Effect.gen(function* () {
    const squash = (answer: (args: ReadonlyArray<string>) => string) =>
      nukoBotMergeRecheckAction({ ...recheck, method: "squash" }).pipe(withGh(answer).provide);
    // Two commits squashed right onto the checked base: clean.
    const onBase = yield* squash(merged({ [MERGE]: [BASE] }, { commits: 2 }));
    assert.isFalse(onBase.baseMoved);
    assert.include(onBase.next, "Report it merged");
    // Main moved first: the squash sits on the new base, and what landed is listed.
    const moved = yield* squash(merged({ [MERGE]: [LANDED] }, { commits: 2 }));
    assert.isTrue(moved.baseMoved);
    assert.deepStrictEqual(moved.landedBetween, [
      { sha: LANDED.slice(0, 12), title: "fix: other change" },
    ]);
    // Without the method, the same history may be a rebase: unknown, to Julio.
    const unsure = yield* run(merged({ [MERGE]: [LANDED] }, { commits: 2 }));
    assert.isNull(unsure.baseMoved);
  }),
);

it.effect("keeps a merge pull_request_merge confirmed when GitHub can't confirm it yet", () =>
  Effect.gen(function* () {
    const confirmed = { ...recheck, merged: true };
    const down = yield* nukoBotMergeRecheckAction(confirmed).pipe(
      Effect.provideService(NukoGh, {
        run: () => Effect.fail(new NukoGhError({ message: "gh failed: HTTP 503" })),
      }),
    );
    assert.isTrue(down.merged);
    assert.include(down.next, "report it merged with its base and head unverified");
    assert.notInclude(down.next, "do not report it merged");
    // GitHub lags behind the merge it just made: still merged, check again.
    const lagging = yield* nukoBotMergeRecheckAction(confirmed).pipe(
      withGh(merged({}, { merged: false })).provide,
    );
    assert.isTrue(lagging.merged);
    assert.include(lagging.next, "GitHub does not show it yet");
    assert.notInclude(lagging.next, "watch_pull_request");
  }),
);

it("has a watch on a pull request that already merged finish its recheck first", () => {
  // The recheck says to watch a queued merge; if it merged in between, the watch registers no
  // wake, so its answer must not end the turn before the recheck runs.
  const next = alreadyEndedWatchNext("merged");
  assert.include(next, "First do what you were going to do when it merged");
  assert.include(next, "recheck after a merge");
});

it("lets the watch answer's next come before ending the turn", () => {
  const watch = PullRequestsToolkit.tools.watch_pull_request;
  assert.include(watch.description ?? "", "do what its next says when it has one");
  assert.notInclude(watch.description ?? "", "After this call, end your turn.");
});
