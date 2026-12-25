import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { NukoAskSourceHolder, type NukoAskSourcePort } from "../botChat/askSource.ts";
import { OpenWork } from "../openWork/OpenWorkService.ts";

import { NukoGh, NukoGhError } from "./github.ts";
import { answers, BASE, facts, HEAD, input, withGh } from "./tools.testkit.ts";
import { NukoMergeLagRetryDelaysMs } from "./recheck.ts";
import { nukoBotMergeCheckAction, nukoBotMergeRecheckAction } from "./tools.ts";
import { beforeEach } from "vite-plus/test";
import { setNukoOwner } from "../owner.ts";

// These tests assert the text Alex's installs get.
beforeEach(() => setNukoOwner({ name: "Alex", pronouns: "he" }));

const LANDED = "c".repeat(40);
const MERGE = "d".repeat(40);

it.effect("sends a billing change to Alex with the proof, and lets a footer fix merge", () =>
  Effect.gen(function* () {
    const billing = withGh(answers("apps/server/src/billing/savedCards.ts"));
    const refused = yield* nukoBotMergeCheckAction(input).pipe(billing.provide);
    assert.isFalse(refused.autoMerge);
    assert.match(refused.reasons.join(" "), /billing/);
    assert.deepStrictEqual(refused.proof, input.proof);
    assert.include(refused.next, "Yes / No");
    assert.include(refused.next, "After a yes, merge that head");
    assert.include(refused.next, "t3_bot_merge_recheck");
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

it.effect(
  "asks what an ordered change does that only the owner decides, then follows the answer",
  () =>
    Effect.gen(function* () {
      const check = (
        ownerOnlyEffects: typeof input.ownerOnlyEffects | ["deletes_data"] | undefined,
      ) =>
        nukoBotMergeCheckAction({ ...input, ownerOnlyEffects }).pipe(
          withGh(answers("convex/giving/receipts.ts")).provide,
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env-home"),
            requestNamespace: "mcp",
            thread: { threadId: ThreadId.make("bot-harbor"), bot: true, subagent: false },
          } as unknown as McpInvocationContext.McpInvocationScope),
          Effect.provideService(OpenWork, {
            resolveMergeGrant: () =>
              Effect.succeed({ source: "pr_binding" as const, grant: { kind: "owner" as const } }),
          } as unknown as OpenWork["Service"]),
        );
      const unsaid = yield* check(undefined);
      assert.isFalse(unsaid.autoMerge);
      assert.include(unsaid.toFix?.join(" "), "ownerOnlyEffects");
      assert.include(unsaid.next, "Do not ask Alex yet");
      const held = yield* check(["deletes_data"]);
      assert.isFalse(held.autoMerge);
      assert.include(held.next, "It waits for Alex");
      const allowed = yield* check(["none"]);
      assert.isTrue(allowed.autoMerge);
      assert.strictEqual(allowed.grantStatus, "owner_task");
      assert.include(allowed.next, "tell Alex afterwards in plain words what changed");
    }),
);

it.effect("counts a linked lead's own workers as the lead's work, and no one else's", () =>
  Effect.gen(function* () {
    const lead = ThreadId.make("lead-on-hopper");
    const launchers = new Map([
      ["fix-on-hopper", ThreadId.make("helper-on-hopper")],
      ["helper-on-hopper", lead],
    ]);
    const check = (workerThreadId: ThreadId) =>
      nukoBotMergeCheckAction({
        ...input,
        workerThreadId,
        environmentId: EnvironmentId.make("env-hopper"),
      }).pipe(
        withGh(answers("apps/web/src/components/Footer.tsx")).provide,
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-home"),
          requestNamespace: "mcp",
          thread: { threadId: ThreadId.make("bot-harbor"), bot: true, subagent: false },
        } as unknown as McpInvocationContext.McpInvocationScope),
        Effect.provideService(OpenWork, {
          resolveMergeGrant: ({ workerThreadId: asked }: { workerThreadId?: ThreadId }) =>
            Effect.succeed(
              asked === lead
                ? { source: "worker" as const, grant: { kind: "owner" as const } }
                : { source: "not_found" as const, grant: null },
            ),
        } as unknown as OpenWork["Service"]),
        Effect.provideService(NukoAskSourceHolder, {
          port: {
            launcherOf: (_bot: ThreadId, _machine: EnvironmentId, id: ThreadId) =>
              Effect.succeed(launchers.get(id)),
          } as unknown as NukoAskSourcePort,
        }),
      );
    assert.strictEqual((yield* check(ThreadId.make("fix-on-hopper"))).grantStatus, "owner_task");
    const stranger = yield* check(ThreadId.make("stranger-on-hopper"));
    assert.strictEqual(stranger.grantStatus, "unrequested");
  }),
);

const ci = (
  number: number,
  conclusion: string | null,
  change: {
    readonly name?: string;
    readonly event?: string;
    readonly attempt?: number;
    readonly done?: string;
  } = {},
) => ({
  __typename: "CheckRun",
  name: change.name ?? "lint",
  status: conclusion === null ? "IN_PROGRESS" : "COMPLETED",
  conclusion,
  completedAt: conclusion === null ? null : (change.done ?? `2026-12-24T0${number}:30:00Z`),
  checkSuite: {
    createdAt: `2026-12-24T0${number}:00:00Z`,
    workflowRun: {
      runNumber: number,
      runAttempt: change.attempt ?? 1,
      event: change.event ?? "pull_request",
      workflow: { databaseId: 7 },
    },
  },
});
const status = { __typename: "StatusContext", context: "lint", state: "FAILURE" };
const rust = { name: "Rust" };
const shard = { name: "Test Web ${{ matrix.shard }}" };

it.effect.each([
  ["a newer pass after a cancelled run", [ci(1, "CANCELLED"), ci(2, "SUCCESS")], true],
  ["a newer pass after a failed run", [ci(2, "SUCCESS"), ci(1, "FAILURE")], true],
  ["a newer pass after a failed rerun", [ci(1, "FAILURE", { attempt: 2 }), ci(2, "SUCCESS")], true],
  ["a rerun, which GitHub lists once", [ci(1, "SUCCESS", { attempt: 2 })], true],
  ["one pass", [ci(1, "SUCCESS")], true],
  ["one failure", [ci(1, "FAILURE")], false],
  ["a newer failure", [ci(1, "SUCCESS"), ci(2, "FAILURE")], false],
  ["a newer cancelled run", [ci(1, "SUCCESS"), ci(2, "CANCELLED")], false],
  ["a newer run still going", [ci(1, "SUCCESS"), ci(2, null)], false],
  ["a newer skipped run after a failure", [ci(1, "FAILURE"), ci(2, "SKIPPED")], false],
  [
    "an old run rerun after the newer one",
    [ci(1, "FAILURE", { attempt: 2, done: "2026-12-24T05:00:00Z" }), ci(2, "SUCCESS")],
    false,
  ],
  ["two results of one run", [ci(1, "FAILURE"), ci(1, "SUCCESS")], false],
  [
    "one real result in each run, beside a skipped job of the same name",
    [ci(1, "FAILURE"), ci(1, "SKIPPED"), ci(2, "SUCCESS"), ci(2, "SKIPPED")],
    true,
  ],
  [
    "two real results in the older run",
    [ci(1, "FAILURE"), ci(1, "SUCCESS"), ci(2, "SKIPPED"), ci(2, "SUCCESS")],
    false,
  ],
  [
    "two real results in the newer run",
    [ci(1, "FAILURE"), ci(2, "SUCCESS"), ci(2, "SUCCESS")],
    false,
  ],
  [
    "a replaced run, whose cancelled jobs the complete run skipped or named otherwise",
    [
      ci(1, "CANCELLED"),
      ci(1, "CANCELLED", rust),
      ci(1, "CANCELLED", shard),
      ci(2, "SUCCESS"),
      ci(2, "SKIPPED", rust),
      ci(2, "SUCCESS", { name: "Test Web 1" }),
    ],
    true,
  ],
  [
    "a newest run that was cancelled",
    [ci(1, "SUCCESS"), ci(1, "SKIPPED", rust), ci(2, "CANCELLED"), ci(2, "CANCELLED", rust)],
    false,
  ],
  [
    "a newest run in which one job was cancelled",
    [ci(1, "CANCELLED", rust), ci(2, "SUCCESS"), ci(2, "CANCELLED", rust)],
    false,
  ],
  [
    "a cancelled run after which a run skipped every job",
    [ci(1, "CANCELLED"), ci(1, "CANCELLED", rust), ci(2, "SKIPPED"), ci(2, "SKIPPED", rust)],
    false,
  ],
  [
    "a cancelled run whose finished job the newer run skipped",
    [ci(1, "SUCCESS"), ci(1, "CANCELLED", rust), ci(2, "SKIPPED"), ci(2, "SUCCESS", shard)],
    false,
  ],
  [
    "a replaced run in which a job had failed that the newer run skipped",
    [ci(1, "FAILURE", rust), ci(1, "CANCELLED"), ci(2, "SKIPPED", rust), ci(2, "SUCCESS")],
    false,
  ],
  [
    "an old run rerun after the newer one and then cancelled",
    [ci(1, "CANCELLED", { ...rust, attempt: 2, done: "2026-12-24T05:00:00Z" }), ci(2, "SUCCESS")],
    false,
  ],
  [
    "a replaced run with two jobs of one name, of which the newer run has only one",
    [ci(1, "SUCCESS"), ci(1, "CANCELLED"), ci(2, "SUCCESS")],
    false,
  ],
  [
    "a failure before a cancelled run, both followed by a run that skipped the job",
    [
      ci(1, "SUCCESS"),
      ci(1, "FAILURE", rust),
      ci(2, "SUCCESS"),
      ci(2, "CANCELLED", rust),
      ci(3, "SUCCESS"),
      ci(3, "SKIPPED", rust),
    ],
    false,
  ],
  [
    "a pass after a failed and a cancelled run",
    [ci(1, "FAILURE"), ci(2, "CANCELLED"), ci(3, "SUCCESS")],
    true,
  ],
  [
    "a cancelled run of another event",
    [ci(1, "CANCELLED", { ...rust, event: "push" }), ci(2, "SUCCESS")],
    false,
  ],
  ["runs of different events", [ci(1, "FAILURE", { event: "push" }), ci(2, "SUCCESS")], false],
  ["a commit status by the same name", [status, ci(2, "SUCCESS")], false],
] as const)("reads the newest result of a check: %s", ([, nodes, merges]) =>
  Effect.gen(function* () {
    const parsed = JSON.parse(facts);
    parsed.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts.nodes =
      nodes;
    const gh = withGh((args) =>
      args[1] === "graphql" && !args.some((arg) => arg.startsWith("expression="))
        ? JSON.stringify(parsed)
        : answers("apps/web/src/components/Footer.tsx")(args),
    );
    assert.strictEqual((yield* nukoBotMergeCheckAction(input).pipe(gh.provide)).autoMerge, merges);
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
    assert.include(red.toFix?.join(" "), "Test 101 (failure)");
    assert.include(red.next, "Do not ask Alex yet");
    assert.notInclude(red.next, "t3_bot_ask");
  }),
);

it.effect("sends a pull request GitHub cannot show to Alex, with the proof", () =>
  Effect.gen(function* () {
    const result = yield* nukoBotMergeCheckAction(input).pipe(
      Effect.provideService(NukoGh, {
        run: () => Effect.fail(new NukoGhError({ message: "gh failed: not logged in" })),
      }),
    );
    assert.isFalse(result.autoMerge);
    assert.include(result.reasons[0] ?? "", "could not be read");
    assert.include(result.next, "run this check again");
    assert.notInclude(result.next, "pull_request_merge");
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

      // Executable GitHub Actions workflow files ALWAYS wait for Alex.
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
  "holds every grant path until the regression suite has passed on the head, as the base policy requires",
  () =>
    Effect.gen(function* () {
      const chiefId = ThreadId.make("bot-chief-regression");
      const botId = ThreadId.make("bot-regression");
      const scope = (threadId: ThreadId) =>
        ({
          environmentId: EnvironmentId.make("env-home"),
          requestNamespace: "mcp",
          thread: { threadId, bot: true, subagent: false },
        }) as unknown as McpInvocationContext.McpInvocationScope;
      const threadsService = {
        getThreadShell: (id: ThreadId) =>
          Effect.succeed({
            id,
            lineage: { parentThreadId: null },
            archivedAt: null,
            deletedAt: null,
            botConfig: { chief: id === chiefId },
          }),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"];
      const policy = JSON.stringify({
        data: {
          repository: {
            object: {
              entries: [
                {
                  name: "nuko-merge.json",
                  type: "blob",
                  mode: 33188,
                  object: {
                    text: JSON.stringify({
                      localChecks: ["vp run check:changed"],
                      requiredStatuses: ["nuko/regression-suite"],
                    }),
                  },
                },
              ],
            },
          },
        },
      });
      const withStatus = (state: string | undefined) => {
        const parsed = JSON.parse(facts);
        const nodes = parsed.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup
          .contexts.nodes as Array<Record<string, unknown>>;
        if (state !== undefined)
          nodes.push({ __typename: "StatusContext", context: "nuko/regression-suite", state });
        return JSON.stringify(parsed);
      };
      const gh = (state: string | undefined) => (args: ReadonlyArray<string>) =>
        args[1] === "graphql"
          ? args.some((arg) => arg.startsWith("expression="))
            ? policy
            : withStatus(state)
          : answers("apps/web/src/components/Footer.tsx")(args);
      const binding = (grant: { readonly kind: "owner" | "unrequested" }) =>
        ({
          resolveMergeGrant: () => Effect.succeed({ source: "pr_binding" as const, grant }),
        }) as unknown as OpenWork["Service"];
      const check = (options: {
        readonly caller: ThreadId;
        readonly state: string | undefined;
        readonly openWork?: OpenWork["Service"];
      }) => {
        const action = nukoBotMergeCheckAction({
          ...input,
          // The worker reporting the suite as passed does not count.
          proof: {
            ...input.proof,
            checks: [...input.proof.checks, { name: "nuko/regression-suite", result: "passed" }],
          },
        }).pipe(
          withGh(gh(options.state)).provide,
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope(options.caller)),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threadsService),
        );
        return options.openWork === undefined
          ? action
          : action.pipe(Effect.provideService(OpenWork, options.openWork));
      };

      const paths = [
        { grant: "owner_task", caller: botId, openWork: binding({ kind: "owner" }) },
        { grant: "chief_of_staff", caller: chiefId, openWork: binding({ kind: "unrequested" }) },
        { grant: "standing_only", caller: botId },
        { grant: "unrequested", caller: botId, openWork: binding({ kind: "unrequested" }) },
      ] as const;
      for (const path of paths) {
        for (const [state, shown] of [
          [undefined, "missing"],
          ["PENDING", "pending"],
          ["FAILURE", "failure"],
        ] as const) {
          const refused = yield* check({ ...path, state });
          assert.strictEqual(refused.grantStatus, path.grant);
          assert.isFalse(refused.autoMerge, `${path.grant} with the suite ${shown}`);
          assert.include(
            refused.reasons,
            `The regression suite has not passed on ${HEAD.slice(0, 12)}: nuko/regression-suite is ${shown}. Run \`vp run nuko:regression -- --post-status <full head SHA>\` on a clean checkout of the head, then check again.`,
          );
        }
      }
      // Once GitHub records it on the head, only the grant decides.
      assert.isTrue((yield* check({ ...paths[0], state: "SUCCESS" })).autoMerge);
      assert.isTrue((yield* check({ ...paths[1], state: "SUCCESS" })).autoMerge);
    }),
);
