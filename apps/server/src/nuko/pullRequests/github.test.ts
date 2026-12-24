import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  clearImmutableBlobCache,
  getImmutableBlobCacheStats,
  NukoGh,
  NukoGhError,
  parseGithubRepoSlug,
  projectOpenPullRequests,
  pullRequestFacts,
  pullRequestProgress,
} from "./github.ts";

const BASE_A = "a".repeat(40);
const BASE_B = "b".repeat(40);
const HEAD_1 = "1".repeat(40);
const HEAD_2 = "2".repeat(40);

const makeFactsResponse = (baseSha: string, headSha: string) =>
  JSON.stringify({
    data: {
      repository: {
        isPrivate: true,
        defaultBranchRef: { name: "main" },
        pullRequest: {
          url: "https://github.com/acme/web/pull/42",
          title: "Update convex schema",
          body: "",
          state: "OPEN",
          isDraft: false,
          mergeable: "MERGEABLE",
          headRefOid: headSha,
          baseRefName: "main",
          changedFiles: 1,
          isMergeQueueEnabled: false,
          baseRef: { target: { oid: baseSha, checkSuites: { nodes: [] }, status: null } },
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
                          name: "CI",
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

const makeTreeResponse = (fileName: string, text: string) =>
  JSON.stringify({
    data: {
      repository: {
        object: {
          entries: [
            {
              name: fileName,
              type: "blob",
              mode: 0o100644,
              object: { text },
            },
          ],
        },
      },
    },
  });

describe("github.ts immutable commit-SHA blob cache and batched project PR lookup", () => {
  it("parses GitHub HTTPS and SSH remote URLs and rejects non-GitHub remotes", () => {
    assert.strictEqual(parseGithubRepoSlug("https://github.com/acme/web.git"), "acme/web");
    assert.strictEqual(parseGithubRepoSlug("https://github.com/acme/web/"), "acme/web");
    assert.strictEqual(parseGithubRepoSlug("git@github.com:acme/web.git"), "acme/web");
    assert.strictEqual(parseGithubRepoSlug("ssh://git@github.com/acme/web.git"), "acme/web");
    assert.isNull(parseGithubRepoSlug("https://gitlab.com/acme/web.git"));
    assert.isNull(parseGithubRepoSlug("/local/path/repo"));
  });

  it.effect(
    "caches policy and schema blobs by immutable (repo, commitSha, path), misses on SHA change, and never caches transient errors",
    () =>
      Effect.gen(function* () {
        let baseSha = BASE_A;
        let headSha = HEAD_1;
        let failPolicyOnce = true;
        const blobCalls: Array<string> = [];

        const ghService = {
          run: (args: ReadonlyArray<string>) =>
            Effect.suspend(() => {
              const exprArg = args.find((arg) => arg.startsWith("expression="));
              if (exprArg !== undefined) {
                const expr = exprArg.slice("expression=".length);
                blobCalls.push(expr);
                if (expr.endsWith(":.github")) {
                  if (failPolicyOnce) {
                    failPolicyOnce = false;
                    return Effect.fail(new NukoGhError({ message: "gh transient 502" }));
                  }
                  return Effect.succeed(
                    makeTreeResponse(
                      "nuko-merge.json",
                      JSON.stringify({ localChecks: ["vp test"] }),
                    ),
                  );
                }
                if (expr.endsWith(":convex")) {
                  const text = expr.startsWith(baseSha)
                    ? 'import { defineSchema, defineTable } from "convex/server";\nexport default defineSchema({ users: defineTable({}) });\n'
                    : 'import { defineSchema, defineTable } from "convex/server";\n// safe comment\nexport default defineSchema({ users: defineTable({}) });\n';
                  return Effect.succeed(makeTreeResponse("schema.ts", text));
                }
              }
              if (args[1] === "graphql") {
                return Effect.succeed(makeFactsResponse(baseSha, headSha));
              }
              const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
              if (endpoint.includes("/files")) {
                return Effect.succeed(
                  JSON.stringify([[{ filename: "convex/schema.ts", additions: 1, deletions: 0 }]]),
                );
              }
              if (endpoint.endsWith("/permissions")) return Effect.succeed("true\n");
              if (endpoint.includes("/workflows")) return Effect.succeed("1\n");
              return Effect.fail(new NukoGhError({ message: `unexpected ${args.join(" ")}` }));
            }),
        };

        // Call 1: policy read transiently fails (NOT cached); base & head schema blobs succeed (cached).
        const first = yield* pullRequestFacts("https://github.com/acme/web/pull/42").pipe(
          Effect.provideService(NukoGh, ghService),
        );
        assert.strictEqual(first.localChecksPolicy._tag, "unreadable");
        assert.strictEqual(first.convexSchemaSafety, "comment_only");
        assert.strictEqual(blobCalls.length, 3);

        // Call 2 (same SHAs): policy retries & succeeds (now cached); both schema blobs HIT cache (0 repeat calls)!
        const second = yield* pullRequestFacts("https://github.com/acme/web/pull/42").pipe(
          Effect.provideService(NukoGh, ghService),
        );
        assert.strictEqual(second.localChecksPolicy._tag, "present");
        assert.strictEqual(second.convexSchemaSafety, "comment_only");
        assert.strictEqual(blobCalls.length, 4);

        // Call 3 (same SHAs): ALL 3 immutable blob reads (policy + base schema + head schema) HIT cache -> 0 new blob calls!
        const third = yield* pullRequestFacts("https://github.com/acme/web/pull/42").pipe(
          Effect.provideService(NukoGh, ghService),
        );
        assert.strictEqual(third.localChecksPolicy._tag, "present");
        assert.strictEqual(blobCalls.length, 4);
        assert.isAtLeast(getImmutableBlobCacheStats(ghService).hits, 5);

        // Call 4 (force-push changes headSha): policy & base schema still hit cache, ONLY new headSha misses!
        headSha = HEAD_2;
        yield* pullRequestFacts("https://github.com/acme/web/pull/42").pipe(
          Effect.provideService(NukoGh, ghService),
        );
        assert.strictEqual(blobCalls.length, 5);
        assert.strictEqual(blobCalls.at(-1), `${HEAD_2}:convex`);

        // Call 5 (base branch moves to BASE_B): policy + base schema miss, head schema hits!
        baseSha = BASE_B;
        yield* pullRequestFacts("https://github.com/acme/web/pull/42").pipe(
          Effect.provideService(NukoGh, ghService),
        );
        assert.strictEqual(blobCalls.length, 7);

        clearImmutableBlobCache(ghService);
        assert.strictEqual(getImmutableBlobCacheStats(ghService).size, 0);

        // Tree lookup returning null (commit/dir missing) must NEVER be cached as absence;
        // absence proven by an actual returned tree object ({ entries: [...] }) IS cached.
        let nullTreeCalls = 0;
        let returnReturnedTree = false;
        const nullTreeGh = {
          run: (args: ReadonlyArray<string>) =>
            Effect.suspend(() => {
              const exprArg = args.find((arg) => arg.startsWith("expression="));
              if (exprArg !== undefined) {
                nullTreeCalls += 1;
                if (!returnReturnedTree) {
                  return Effect.succeed(JSON.stringify({ data: { repository: { object: null } } }));
                }
                return Effect.succeed(
                  JSON.stringify({
                    data: {
                      repository: {
                        object: {
                          entries: [
                            {
                              name: "other.json",
                              type: "blob",
                              mode: 0o100644,
                              object: { text: "{}" },
                            },
                          ],
                        },
                      },
                    },
                  }),
                );
              }
              if (args[1] === "graphql") {
                return Effect.succeed(makeFactsResponse(BASE_A, HEAD_1));
              }
              const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
              if (endpoint.includes("/files")) return Effect.succeed("[]");
              if (endpoint.endsWith("/permissions")) return Effect.succeed("true\n");
              if (endpoint.includes("/workflows")) return Effect.succeed("1\n");
              return Effect.fail(new NukoGhError({ message: `unexpected ${args.join(" ")}` }));
            }),
        };
        const rNull1 = yield* pullRequestFacts("https://github.com/acme/web/pull/42").pipe(
          Effect.provideService(NukoGh, nullTreeGh),
        );
        const rNull2 = yield* pullRequestFacts("https://github.com/acme/web/pull/42").pipe(
          Effect.provideService(NukoGh, nullTreeGh),
        );
        assert.strictEqual(rNull1.localChecksPolicy._tag, "absent");
        assert.strictEqual(rNull2.localChecksPolicy._tag, "absent");
        assert.strictEqual(nullTreeCalls, 2);

        // Once a tree object is returned proving absence, subsequent lookups hit cache!
        returnReturnedTree = true;
        yield* pullRequestFacts("https://github.com/acme/web/pull/42").pipe(
          Effect.provideService(NukoGh, nullTreeGh),
        );
        yield* pullRequestFacts("https://github.com/acme/web/pull/42").pipe(
          Effect.provideService(NukoGh, nullTreeGh),
        );
        assert.strictEqual(nullTreeCalls, 3);
      }),
  );

  it.effect(
    "batches open pull requests across multiple project repos in one GraphQL call and marks incomplete repos fail-closed",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const ghService = {
          run: () => {
            calls += 1;
            return Effect.succeed(
              JSON.stringify({
                data: {
                  r0: {
                    nameWithOwner: "acme/api",
                    isPrivate: true,
                    pullRequests: {
                      totalCount: 1,
                      nodes: [
                        {
                          url: "https://github.com/acme/api/pull/7",
                          number: 7,
                          title: "Fix auth",
                          isDraft: false,
                          mergeable: "MERGEABLE",
                          reviewDecision: "APPROVED",
                          updatedAt: "2026-12-09T10:00:00Z",
                          headRefOid: HEAD_1,
                          author: { login: "teammate" },
                          reviewRequests: {
                            totalCount: 3,
                            pageInfo: { hasNextPage: false },
                            nodes: [
                              { requestedReviewer: { __typename: "User", login: "alice" } },
                              {
                                requestedReviewer: {
                                  __typename: "Team",
                                  combinedSlug: "acme/core",
                                },
                              },
                              {
                                requestedReviewer: {
                                  __typename: "EnterpriseTeam",
                                  slug: "security-reviewers",
                                },
                              },
                            ],
                          },
                          comments: {
                            totalCount: 2,
                            pageInfo: { hasNextPage: false },
                            nodes: [
                              { id: "c1", updatedAt: "2026-12-09T09:10:00Z" },
                              { id: "c2", updatedAt: "2026-12-09T09:50:00Z" },
                            ],
                          },
                          reviews: {
                            totalCount: 2,
                            pageInfo: { hasNextPage: false },
                            nodes: [
                              { id: "rev1", updatedAt: "2026-12-09T09:20:00Z", state: "COMMENTED" },
                              { id: "rev2", updatedAt: "2026-12-09T09:55:00Z", state: "APPROVED" },
                            ],
                          },
                          commits: {
                            nodes: [
                              {
                                commit: {
                                  statusCheckRollup: {
                                    state: "SUCCESS",
                                    contexts: {
                                      pageInfo: { hasNextPage: false },
                                      nodes: [
                                        {
                                          __typename: "CheckRun",
                                          name: "test",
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
                      ],
                    },
                  },
                  r1: {
                    nameWithOwner: "acme/web",
                    isPrivate: false,
                    pullRequests: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] },
                  },
                },
              }),
            );
          },
        };
        const result = yield* projectOpenPullRequests(["acme/web", "acme/api", "ACME/API"]).pipe(
          Effect.provideService(NukoGh, ghService),
        );
        assert.strictEqual(calls, 1);
        assert.isTrue(result.complete);
        assert.strictEqual(result.total, 1);
        assert.strictEqual(result.open[0]?.author, "teammate");
        assert.strictEqual(result.open[0]?.commentCount, 2);
        assert.strictEqual(result.open[0]?.reviewCount, 2);
        assert.strictEqual(result.open[0]?.headSha, HEAD_1);
        assert.deepStrictEqual(result.open[0]?.reviewRequests, [
          "alice",
          "enterprise-team:security-reviewers",
          "team:acme/core",
        ]);
        assert.deepStrictEqual(result.open[0]?.checkContexts, [
          { name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
        ]);
        assert.strictEqual(result.open[0]?.latestCommentUpdatedAt, "2026-12-09T09:50:00Z");
        assert.strictEqual(result.open[0]?.latestReviewUpdatedAt, "2026-12-09T09:55:00Z");
        assert.isString(result.open[0]?.commentsDigest);
        assert.isString(result.open[0]?.reviewsDigest);

        // Editing an EARLIER comment or EARLIER review (still older than latestCommentUpdatedAt /
        // latestReviewUpdatedAt) MUST change commentsDigest / reviewsDigest!
        const makeEditedPrResponse = (opts: {
          readonly c1UpdatedAt?: string;
          readonly rev1UpdatedAt?: string;
          readonly rev1State?: string;
          readonly reviewRequests?: unknown;
          readonly commentsHasNextPage?: boolean;
          readonly reviewsHasNextPage?: boolean;
        }) =>
          JSON.stringify({
            data: {
              r0: {
                nameWithOwner: "acme/api",
                isPrivate: true,
                pullRequests: {
                  totalCount: 1,
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      url: "https://github.com/acme/api/pull/7",
                      number: 7,
                      title: "Fix auth",
                      isDraft: false,
                      mergeable: "MERGEABLE",
                      reviewDecision: "APPROVED",
                      updatedAt: "2026-12-09T10:00:00Z",
                      headRefOid: HEAD_1,
                      author: { login: "teammate" },
                      reviewRequests: opts.reviewRequests ?? {
                        totalCount: 1,
                        pageInfo: { hasNextPage: false },
                        nodes: [
                          {
                            requestedReviewer: {
                              __typename: "EnterpriseTeam",
                              slug: "security-reviewers",
                            },
                          },
                        ],
                      },
                      comments: {
                        totalCount: opts.commentsHasNextPage ? 55 : 2,
                        pageInfo: { hasNextPage: opts.commentsHasNextPage ?? false },
                        nodes: [
                          { id: "c1", updatedAt: opts.c1UpdatedAt ?? "2026-12-09T09:10:00Z" },
                          { id: "c2", updatedAt: "2026-12-09T09:50:00Z" },
                        ],
                      },
                      reviews: {
                        totalCount: opts.reviewsHasNextPage ? 55 : 2,
                        pageInfo: { hasNextPage: opts.reviewsHasNextPage ?? false },
                        nodes: [
                          {
                            id: "rev1",
                            updatedAt: opts.rev1UpdatedAt ?? "2026-12-09T09:20:00Z",
                            state: opts.rev1State ?? "COMMENTED",
                          },
                          { id: "rev2", updatedAt: "2026-12-09T09:55:00Z", state: "APPROVED" },
                        ],
                      },
                      commits: {
                        nodes: [
                          {
                            commit: {
                              statusCheckRollup: {
                                state: "SUCCESS",
                                contexts: { pageInfo: { hasNextPage: false }, nodes: [] },
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          });

        const baseRes = yield* projectOpenPullRequests(["acme/api"]).pipe(
          Effect.provideService(NukoGh, { run: () => Effect.succeed(makeEditedPrResponse({})) }),
        );
        assert.isTrue(baseRes.complete);

        const editedEarlierComment = yield* projectOpenPullRequests(["acme/api"]).pipe(
          Effect.provideService(NukoGh, {
            run: () =>
              Effect.succeed(makeEditedPrResponse({ c1UpdatedAt: "2026-12-09T09:30:00Z" })),
          }),
        );
        assert.isTrue(editedEarlierComment.complete);
        assert.strictEqual(
          editedEarlierComment.open[0]?.latestCommentUpdatedAt,
          baseRes.open[0]?.latestCommentUpdatedAt,
        );
        assert.notStrictEqual(
          editedEarlierComment.open[0]?.commentsDigest,
          baseRes.open[0]?.commentsDigest,
        );

        const editedEarlierReview = yield* projectOpenPullRequests(["acme/api"]).pipe(
          Effect.provideService(NukoGh, {
            run: () =>
              Effect.succeed(
                makeEditedPrResponse({
                  rev1UpdatedAt: "2026-12-09T09:40:00Z",
                  rev1State: "CHANGES_REQUESTED",
                }),
              ),
          }),
        );
        assert.isTrue(editedEarlierReview.complete);
        assert.strictEqual(
          editedEarlierReview.open[0]?.latestReviewUpdatedAt,
          baseRes.open[0]?.latestReviewUpdatedAt,
        );
        assert.notStrictEqual(
          editedEarlierReview.open[0]?.reviewsDigest,
          baseRes.open[0]?.reviewsDigest,
        );

        // Unrepresentable / unknown requestedReviewer node (e.g. unknown __typename or empty EnterpriseTeam)
        // MUST mark complete = false fail-closed.
        const unknownReviewerRes = yield* projectOpenPullRequests(["acme/api"]).pipe(
          Effect.provideService(NukoGh, {
            run: () =>
              Effect.succeed(
                makeEditedPrResponse({
                  reviewRequests: {
                    totalCount: 1,
                    pageInfo: { hasNextPage: false },
                    nodes: [{ requestedReviewer: { __typename: "UnknownReviewerType" } }],
                  },
                }),
              ),
          }),
        );
        assert.isFalse(unknownReviewerRes.complete);

        // Truncated comment or review connections MUST mark complete = false fail-closed.
        const truncatedCommentsRes = yield* projectOpenPullRequests(["acme/api"]).pipe(
          Effect.provideService(NukoGh, {
            run: () => Effect.succeed(makeEditedPrResponse({ commentsHasNextPage: true })),
          }),
        );
        assert.isFalse(truncatedCommentsRes.complete);

        const truncatedReviewsRes = yield* projectOpenPullRequests(["acme/api"]).pipe(
          Effect.provideService(NukoGh, {
            run: () => Effect.succeed(makeEditedPrResponse({ reviewsHasNextPage: true })),
          }),
        );
        assert.isFalse(truncatedReviewsRes.complete);

        // Null PR node in nodes array must NOT count toward completeness (fail closed!).
        const incompleteNullNodeGh = {
          run: () =>
            Effect.succeed(
              JSON.stringify({
                data: {
                  r0: {
                    nameWithOwner: "acme/api",
                    isPrivate: true,
                    pullRequests: {
                      totalCount: 2,
                      pageInfo: { hasNextPage: false },
                      nodes: [
                        null,
                        {
                          url: "https://github.com/acme/api/pull/7",
                          number: 7,
                          title: "Fix auth",
                          isDraft: false,
                          mergeable: "MERGEABLE",
                          reviewDecision: "APPROVED",
                          updatedAt: "2026-12-09T10:00:00Z",
                          headRefOid: HEAD_1,
                          author: { login: "teammate" },
                          comments: { totalCount: 0, nodes: [] },
                          reviews: { totalCount: 0, nodes: [] },
                          commits: { nodes: [] },
                        },
                      ],
                    },
                  },
                },
              }),
            ),
        };
        const incompleteResult = yield* projectOpenPullRequests(["acme/api"]).pipe(
          Effect.provideService(NukoGh, incompleteNullNodeGh),
        );
        assert.isFalse(incompleteResult.complete);
      }),
  );
});

it.effect("reads whether every check on a pull request's head commit has finished", () =>
  Effect.gen(function* () {
    const answer = (rollup: unknown) => ({
      run: () =>
        Effect.succeed(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  state: "OPEN",
                  commits: { nodes: [{ commit: { oid: HEAD_1, statusCheckRollup: rollup } }] },
                },
              },
            },
          }),
        ),
    });
    const read = (rollup: unknown) =>
      pullRequestProgress("https://github.com/acme/app/pull/12").pipe(
        Effect.provideService(NukoGh, answer(rollup)),
      );
    const contexts = (checkRuns: Record<string, number>) => ({
      checkRunCountsByState: Object.entries(checkRuns).map(([state, n]) => ({ state, count: n })),
      statusContextCountsByState: [{ state: "SUCCESS", count: 1 }],
    });

    // GitHub reports FAILURE as soon as one check fails, while others still run.
    const stillRunning = yield* read({
      state: "FAILURE",
      contexts: contexts({ FAILURE: 1, IN_PROGRESS: 1 }),
    });
    assert.isFalse(stillRunning.checksDone);
    const finished = yield* read({
      state: "FAILURE",
      contexts: contexts({ FAILURE: 1, SUCCESS: 140 }),
    });
    assert.isTrue(finished.checksDone);
    const run = (number: number, conclusion: string) => ({
      __typename: "CheckRun",
      name: "lint",
      status: "COMPLETED",
      conclusion,
      checkSuite: {
        workflowRun: {
          runNumber: number,
          runAttempt: 1,
          event: "pull_request",
          workflow: { databaseId: 7 },
        },
      },
    });
    const twice = (hasNextPage: boolean) => ({
      state: "FAILURE",
      contexts: {
        ...contexts({ CANCELLED: 1, SUCCESS: 1 }),
        pageInfo: { hasNextPage },
        nodes: [run(1, "CANCELLED"), run(2, "SUCCESS")],
      },
    });
    assert.strictEqual((yield* read(twice(false))).checks, "SUCCESS");
    assert.strictEqual((yield* read(twice(true))).checks, "FAILURE");
    const noChecks = yield* read(null);
    assert.deepStrictEqual(noChecks, {
      state: "OPEN",
      checks: null,
      checksDone: false,
      cancelledAt: null,
      endedAt: null,
    });
    const at = "2026-12-24T07:00:00Z";
    const results = (...conclusions: ReadonlyArray<string>) =>
      read({
        state: "FAILURE",
        contexts: {
          pageInfo: { hasNextPage: false },
          nodes: conclusions.map((conclusion, index) => ({
            ...run(index + 1, conclusion),
            completedAt: at,
          })),
        },
      }).pipe(Effect.map(({ checks, cancelledAt }) => [checks, cancelledAt]));
    assert.deepStrictEqual(yield* results("SUCCESS", "CANCELLED"), ["SUCCESS", null]);
    assert.deepStrictEqual(yield* results("FAILURE", "CANCELLED"), ["FAILURE", null]);
    assert.deepStrictEqual(yield* results("CANCELLED"), ["SUCCESS", at]);

    const pageOf = (hasNextPage: boolean, ...nodes: ReadonlyArray<unknown>) => ({
      ...contexts({ CANCELLED: 1, SUCCESS: 1 }),
      pageInfo: { hasNextPage, endCursor: hasNextPage ? "next" : null },
      nodes,
    });
    const paged = yield* pullRequestProgress("https://github.com/acme/app/pull/12").pipe(
      Effect.provideService(NukoGh, {
        run: (args) =>
          args.includes("after=next")
            ? Effect.succeed(
                JSON.stringify({
                  data: {
                    repository: {
                      object: { statusCheckRollup: { contexts: pageOf(false, run(1, "SUCCESS")) } },
                    },
                  },
                }),
              )
            : answer({
                state: "FAILURE",
                contexts: pageOf(true, run(2, "CANCELLED")),
              }).run(),
      }),
    );
    assert.strictEqual(paged.checks, "SUCCESS");
  }),
);
