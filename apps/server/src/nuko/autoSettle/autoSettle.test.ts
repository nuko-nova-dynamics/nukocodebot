import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type OrchestratorMcpThreadReadResult,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { makeBotAutoSettleService } from "./service.ts";
import { evaluateTier0, extractLastSubstantiveReport } from "./tier0.ts";
import { classifyGrayCase, resolveAutoSettleModels } from "./tier1.ts";
import { BOT_A, baseCandidate, NOW_MS } from "./autoSettle.testkit.ts";
import { swapNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";

describe("BotAutoSettle Tier 0", () => {
  it("settles a completed, delivered, quiet Bot worker with merged/no open PRs at Tier 0", () => {
    const decision = evaluateTier0(baseCandidate(), NOW_MS, { sweepBotThreadId: BOT_A });
    assert.strictEqual(decision.action, "settle");
    assert.strictEqual(decision.tier, 0);
  });

  it("settles a NOTHING TO REPORT routine run deterministically at Tier 0", () => {
    const decision = evaluateTier0(
      baseCandidate({
        deliveryKind: "routine",
        routineResultKind: "nothing",
        pullRequests: [],
        finalReportText: "NOTHING TO REPORT",
        substantiveCompletedAt: "2026-12-11T01:25:00.000Z",
        deliveredAt: "2026-12-11T01:25:05.000Z",
      }),
      NOW_MS,
      { sweepBotThreadId: BOT_A },
    );
    assert.strictEqual(decision.action, "settle");
    assert.strictEqual(decision.tier, 0);
    assert.strictEqual(decision.reason, "routine_nothing_to_report_settled");
  });

  it("escalates gray-case reports to Tier 1 only when all hard Tier 0 guards pass", () => {
    const decision = evaluateTier0(
      baseCandidate({
        finalReportText:
          "I've stopped, and you need to decide. PR #701 is green, but Sol round 5 asked for review.",
      }),
      NOW_MS,
      { sweepBotThreadId: BOT_A },
    );
    assert.strictEqual(decision.action, "gray");
    if (decision.action === "gray") {
      assert.strictEqual(decision.matchedSignal, "needs_decision");
    }
  });

  it("reads a report that waits on the owner by name as needing a decision", () => {
    const restore = swapNukoOwner(TEST_OWNER);
    try {
      const decision = evaluateTier0(
        baseCandidate({ finalReportText: "PR #702 is green. It needs Alex's approval to merge." }),
        NOW_MS,
        { sweepBotThreadId: BOT_A },
      );
      assert.strictEqual(decision.action, "gray");
      if (decision.action === "gray") {
        assert.strictEqual(decision.matchedSignal, "needs_decision");
      }
    } finally {
      restore();
    }
  });

  it("reads the owner's first name alone as the owner", () => {
    const restore = swapNukoOwner({ ...TEST_OWNER, name: "Alex Chen" });
    try {
      const decision = evaluateTier0(
        baseCandidate({ finalReportText: "The cutover needs Alex's approval." }),
        NOW_MS,
        { sweepBotThreadId: BOT_A },
      );
      assert.strictEqual(
        decision.action === "gray" ? decision.matchedSignal : undefined,
        "needs_decision",
      );
    } finally {
      restore();
    }
  });

  it("reads an owner name ending in s with a bare apostrophe", () => {
    const restore = swapNukoOwner({ ...TEST_OWNER, name: "James" });
    try {
      const decision = evaluateTier0(
        baseCandidate({ finalReportText: "The cutover needs James' approval." }),
        NOW_MS,
        { sweepBotThreadId: BOT_A },
      );
      assert.strictEqual(
        decision.action === "gray" ? decision.matchedSignal : undefined,
        "needs_decision",
      );
    } finally {
      restore();
    }
  });

  it("does not read another name's approval in a finished report as waiting on the owner", () => {
    const restore = swapNukoOwner(TEST_OWNER);
    try {
      const decision = evaluateTier0(
        baseCandidate({
          finalReportText:
            'I changed the tooltip to say "This needs GitHub\'s approval." All checks passed.',
        }),
        NOW_MS,
        { sweepBotThreadId: BOT_A },
      );
      assert.notStrictEqual(
        decision.action === "gray" ? decision.matchedSignal : undefined,
        "needs_decision",
      );
    } finally {
      restore();
    }
  });

  it("reads past server /compact, and keeps the earlier report with an unclear follow-up", () => {
    const extracted = extractLastSubstantiveReport(
      [
        {
          id: "run-1",
          ordinal: 1,
          status: "completed",
          completedAt: "2026-12-10T18:09:05.000Z",
          userMessageId: "u1",
        },
        {
          id: "run-2",
          ordinal: 2,
          status: "completed",
          completedAt: "2026-12-10T18:10:08.000Z",
          userMessageId: "u2",
        },
        {
          id: "run-3",
          ordinal: 3,
          status: "completed",
          completedAt: "2026-12-10T19:09:28.000Z",
          userMessageId: "u3",
        },
      ],
      [
        {
          id: "u1",
          runId: "run-1",
          role: "user",
          text: "Ship PR C",
          createdBy: "agent",
          creationSource: "mcp",
        },
        {
          id: "a1",
          runId: "run-1",
          role: "assistant",
          text: "PR C is merged as #593 and I've messaged Nico.",
        },
        {
          id: "u2",
          runId: "run-2",
          role: "user",
          text: "Nico finished the turn your message joined. It also answered other requests in it, so read it.",
          createdBy: "agent",
          creationSource: "mcp",
        },
        {
          id: "a2",
          runId: "run-2",
          role: "assistant",
          text: "Nico's reply has nothing for this job.",
        },
        {
          id: "u3",
          runId: "run-3",
          role: "user",
          text: "/compact",
          createdBy: "system",
          creationSource: "server",
        },
      ],
    );
    assert.deepStrictEqual(extracted, {
      substantiveCompletedAt: "2026-12-10T18:10:08.000Z",
      finalReportText:
        "PR C is merged as #593 and I've messaged Nico.\n\nNico's reply has nothing for this job.",
      unclearFollowUp: true,
    });
  });

  it("decides on what a worker wrote after its Bot's automatic answer", () => {
    const decide = (first: string, ...later: ReadonlyArray<string>) => {
      const run = (ordinal: number, completedAt: string) => ({
        id: `run-${ordinal}`,
        ordinal,
        status: "completed",
        completedAt,
        userMessageId: `u${ordinal}`,
      });
      const said = (ordinal: number, role: "user" | "assistant", text: string) => ({
        id: `${role === "user" ? "u" : "a"}${ordinal}`,
        runId: `run-${ordinal}`,
        role,
        text,
        createdBy: "agent",
        creationSource: role === "user" ? "mcp" : "provider",
      });
      const extracted = extractLastSubstantiveReport(
        [first, ...later].map((_, index) =>
          run(
            index + 1,
            index === later.length ? "2026-12-11T01:00:00.000Z" : `2026-12-11T00:1${index}:00.000Z`,
          ),
        ),
        [
          said(1, "user", "Ship it"),
          said(1, "assistant", first),
          ...later.flatMap((text, index) => [
            said(index + 2, "user", "Nico's answer to your message:\n\nGo, merge it."),
            said(index + 2, "assistant", text),
          ]),
        ],
      );
      const at = (iso: string) =>
        evaluateTier0(baseCandidate({ ...extracted, deliveredAt: null }), Date.parse(iso), {
          sweepBotThreadId: BOT_A,
        });
      assert.strictEqual(at("2026-12-11T01:09:00.000Z").reason, "quiet_period_not_elapsed");
      const { action, reason } = at("2026-12-11T01:11:00.000Z");
      return [action, reason];
    };
    const ready = "PR #701 is ready.";
    assert.deepStrictEqual(decide(`${ready} May I merge?`, "Merged, all good."), [
      "settle",
      "worker_reported_and_quiet",
    ]);
    for (const later of [
      "Merged.",
      "The PR is merged, and the deploy is done.",
      "Merged to main and deployed to production.",
      "The fix is released — everything is live.",
      "**The PR is merged** and deployed ✅",
    ])
      assert.strictEqual(decide(ready, later)[0], "settle", later);
    for (const [later, reason] of [
      ["Merged. Please approve the production deploy.", "gray:needs_a_yes"],
      ["Merged. The deployment failed before reaching production.", "gray:reports_a_failure"],
      ["Merged. Someone with access has to flip the switch.", "gray:unclear_follow_up"],
      ["Merged but the switch is yours.", "gray:unclear_follow_up"],
      ["Merged — I need your OK to deploy.", "gray:unclear_follow_up"],
      ["Merged – the copy is still open.", "gray:unclear_follow_up"],
      ["Merged (the deploy waits for a green light).", "gray:unclear_follow_up"],
      ["It is merged once you flip the switch.", "gray:unclear_follow_up"],
      ["I will get it deployed tomorrow.", "gray:unclear_follow_up"],
      ["Merged. I'll have it deployed tonight.", "gray:unclear_follow_up"],
      ["Merged, deployed tomorrow.", "gray:unclear_follow_up"],
      ["Merged, half the tests passed.", "gray:unclear_follow_up"],
      ["Merged, but nothing deployed.", "gray:unclear_follow_up"],
      ["Someone else merged a conflicting fix.", "gray:unclear_follow_up"],
      ["Is it merged", "gray:unclear_follow_up"],
      ["Deployment completed with errors.", "gray:unclear_follow_up"],
      ["Only 3 of 5 tests passed.", "gray:unclear_follow_up"],
      ["Merged. 0 tests passed.", "gray:unclear_follow_up"],
      ["Merged. Zero tests passed.", "gray:unclear_follow_up"],
      ["Merged to main as abdd6e593e. All 40 tests passed.", "gray:unclear_follow_up"],
      ["Done. Tests passed!", "gray:unclear_follow_up"],
      ["PR #701 is merged.", "gray:unclear_follow_up"],
      ["Merged with CI still pending.", "gray:unclear_follow_up"],
      ["Confirm the fix is deployed.", "gray:unclear_follow_up"],
      ["Merged. The tests are finished.", "gray:unclear_follow_up"],
      ["Merged. CI completed.", "gray:unclear_follow_up"],
      ["Merged? Done.", "gray:unclear_follow_up"],
      ["Merged and I'd like your view on the copy.", "gray:unclear_follow_up"],
      ["Merged, but the deploy failed. Which fix do you want?", "gray:asks_something"],
      ["Merged, but the deploy failed.", "gray:reports_a_failure"],
      ["Merged. The deploy is still running.", "gray:still_running"],
      ["Merged. I couldn't reach the server.", "gray:reports_a_failure"],
      ["Thanks.", "gray:unclear_follow_up"],
      ["It isn't merged yet.", "gray:unclear_follow_up"],
      ["Ready to be merged.", "gray:unclear_follow_up"],
      ["I need approval to complete the rollout.", "gray:needs_a_yes"],
      ["Merged, but the deploy failed with HTTP 403.", "gray:reports_a_failure"],
      ["Merged. CI failed on this branch.", "gray:reports_a_failure"],
      ["Merged. The upload failed when I retried it.", "gray:reports_a_failure"],
    ] as const)
      assert.deepStrictEqual(decide(ready, later), ["gray", reason], later);
    assert.deepStrictEqual(decide("Done.", "The migration failed.", "Thanks."), [
      "gray",
      "gray:reports_a_failure",
    ]);
    assert.deepStrictEqual(decide(`${ready} May I merge?`, "Thanks."), [
      "gray",
      "gray:asks_something",
    ]);
  });

  it("does not read a finished report's test counts or old failures as a failure", () => {
    for (const finalReportText of [
      "Merged. 40 tests passed, 0 failed.",
      "Fixed and merged. The new tests fail on main and pass on the branch.",
      "Released. No tests failed.",
      "Merged. The deploy needs no approval.",
      "Fixed. The build failed before this change.",
      "Fixed and merged. The test failed on `main` before and the run fails when the file is missing.",
    ])
      assert.strictEqual(
        evaluateTier0(baseCandidate({ finalReportText }), NOW_MS, { sweepBotThreadId: BOT_A })
          .action,
        "settle",
        finalReportText,
      );
  });
});

describe("BotAutoSettle Tier 1", () => {
  const catalog: ReadonlyArray<ServerProvider> = [
    {
      provider: "opencode",
      instanceId: ProviderInstanceId.make("opencode"),
      driver: "opencode",
      enabled: true,
      models: [{ slug: "opencode/muse-ember-1.1-free" }, { slug: "px/go-deepseek-v4.1-flash" }],
    } as unknown as ServerProvider,
  ];

  it("resolves Muse Ember Free low and DeepSeek V4.1 Flash low from live catalog", () => {
    const resolved = resolveAutoSettleModels(catalog, {});
    assert.strictEqual(resolved.primary?.model, "opencode/muse-ember-1.1-free");
    assert.deepStrictEqual(resolved.primary?.options, [{ id: "variant", value: "low" }]);
    assert.strictEqual(resolved.fallback?.model, "px/go-deepseek-v4.1-flash");
    assert.deepStrictEqual(resolved.fallback?.options, [{ id: "variant", value: "low" }]);
  });

  it.effect(
    "settles high-confidence done, leaves not_done, fails over, and fails safe on error",
    () =>
      Effect.gen(function* () {
        const models = resolveAutoSettleModels(catalog, {});
        const candidate = baseCandidate({
          finalReportText: "I've stopped, and you need to decide on PR #701.",
        });

        const doneDecision = yield* classifyGrayCase(candidate, NOW_MS, "needs_decision", {
          ...models,
          callModel: ({ onUsage }) =>
            Effect.sync(() => {
              onUsage({ inputTokens: 120, outputTokens: 25, reasoningTokens: 10 });
              return {
                findings: [
                  {
                    kind: "done",
                    severity: 92,
                    machine: "laptop",
                    threadId: candidate.threadId,
                    evidence: "PR #701 was merged after the worker asked for a merge decision.",
                    suggestedAction: "none",
                  },
                ],
              };
            }),
        });
        assert.strictEqual(doneDecision.action, "settle");
        assert.strictEqual(doneDecision.tier, 1);
        if (doneDecision.action === "settle") {
          assert.strictEqual(doneDecision.modelUsed, "opencode/muse-ember-1.1-free");
          assert.strictEqual(doneDecision.tokens?.totalTokens, 155);
        }

        // Primary fails -> failover to DeepSeek Flash low returning not_done
        const calls: Array<string> = [];
        const failoverDecision = yield* classifyGrayCase(candidate, NOW_MS, "waiting_on", {
          ...models,
          callModel: ({ modelSelection, onUsage }) => {
            calls.push(modelSelection.model);
            if (calls.length === 1) {
              return Effect.fail({ _tag: "TextGenerationError", message: "boom" } as never);
            }
            onUsage({ inputTokens: 100, outputTokens: 20 });
            return Effect.succeed({
              findings: [
                {
                  kind: "not_done",
                  severity: 95,
                  machine: "laptop",
                  threadId: candidate.threadId,
                  evidence: "Worker is still waiting on external confirmation.",
                  suggestedAction: "none",
                },
              ],
            });
          },
        });
        assert.deepStrictEqual(calls, [
          "opencode/muse-ember-1.1-free",
          "px/go-deepseek-v4.1-flash",
        ]);
        assert.strictEqual(failoverDecision.action, "leave");
        if (failoverDecision.action === "leave") {
          assert.strictEqual(failoverDecision.usedFailover, true);
        }

        // Both fail -> fail safe (never settle!)
        const failSafeDecision = yield* classifyGrayCase(candidate, NOW_MS, "waiting_on", {
          ...models,
          callModel: () => Effect.fail({ _tag: "TextGenerationError", message: "down" } as never),
        });
        assert.strictEqual(failSafeDecision.action, "leave");
        assert.strictEqual(failSafeDecision.reason, "tier1_error_or_timeout_fail_safe");
      }),
  );
});

describe("BotAutoSettleService sweep", () => {
  it.effect("recovers an ungrouped cross-machine MCP launch without a Bot roster", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, payload_json TEXT NOT NULL)`;
      yield* TestClock.setTime(NOW_MS);
      const completedAt = DateTime.makeUnsafe(NOW_MS - 60 * 60_000);
      const settled: string[] = [];
      const wakes: string[] = [];
      const shells = new Map<ThreadId, OrchestrationV2ThreadShell>();
      for (const [name, overrides] of Object.entries({
        relay: {},
        promise: {},
        repeatPromise: {},
        linked: { linkOrigin: { nukoOriginEnvironmentId: "spare-box" } },
        bot: { botConfig: { enabled: true, muteChildren: false } },
        manual: { createdBy: "user" },
        watched: {
          pendingBackgroundTasks: [{ taskId: "pull-request-watch:one", kind: "monitor" }],
        },
        active: { activeRunId: "active" },
        pinned: { pinnedAt: completedAt },
        humanReply: {},
        guest: {},
        linkedBot: { linkOrigin: { nukoBotThreadId: "bot" } },
        moved: { linkOrigin: { adopted: true } },
        delegated: { delegatedFrom: { threadId: "other" } },
      })) {
        const id = ThreadId.make(`mcp:${name}`);
        const shell = {
          id,
          title: name,
          createdBy: "agent",
          creationSource: "mcp",
          lineage: { parentThreadId: null, relationshipToParent: null },
          status: "completed",
          activeRunId: null,
          latestRunId: RunId.make("done"),
          updatedAt: completedAt,
          latestRunCompletedAt: completedAt,
          settledAt: null,
          settledOverride: null,
          deletedAt: null,
          archivedAt: null,
          ...overrides,
        } as unknown as OrchestrationV2ThreadShell;
        shells.set(id, shell);
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${id}, NULL, NULL, ${JSON.stringify(shell)})`;
      }
      const service = yield* makeBotAutoSettleService({ startLoop: false }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("build-box")),
              getDescriptor: Effect.succeed({ label: "build-box" } as never),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({ listBots: () => Effect.succeed([]) }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
              getThreadRecords: (id) =>
                Effect.succeed({
                  runs: [
                    {
                      id: "done",
                      ordinal: 1,
                      status: "completed",
                      completedAt,
                      userMessageId: "start",
                    },
                  ],
                  messages: [
                    {
                      id: "start",
                      role: "user",
                      text: "Run tests",
                      createdBy: "agent",
                      creationSource: "mcp",
                    },
                    ...(id === "mcp:promise" || id === "mcp:repeatPromise"
                      ? [
                          {
                            id: "message:launch-check:worker:prior",
                            role: "user",
                            createdBy: "agent",
                            creationSource: "server",
                            runId: id === "mcp:promise" ? "earlier" : "done",
                            text: "Check again",
                          },
                        ]
                      : []),
                    ...(id === "mcp:guest" || id === "mcp:humanReply"
                      ? [
                          {
                            id: "reply",
                            role: "user",
                            text: "Wait",
                            ...(id === "mcp:guest" ? { context: { guest: {} } } : {}),
                            createdBy: "user",
                            creationSource: "web",
                          },
                        ]
                      : []),
                    {
                      id: "end",
                      role: "assistant",
                      runId: "done",
                      text:
                        id === "mcp:promise" || id === "mcp:repeatPromise" || id === "mcp:linkedBot"
                          ? "I’ll report when tests finish."
                          : "Tests passed.",
                    },
                  ],
                  runtimeRequests: [],
                } as never),
              dispatch: (command) =>
                Effect.sync(() => {
                  if (command.type === "message.dispatch") wakes.push(command.threadId);
                  if (
                    command.type === "thread.auto-settle" &&
                    command.strictAutoSettle &&
                    command.expectedLatestRunId === "done"
                  )
                    settled.push(command.threadId);
                  return { sequence: 1, storedEvents: [] } as never;
                }),
            }),
          ),
        ),
      );
      yield* service.sweep;
      assert.deepStrictEqual(settled.toSorted(), ["mcp:linked", "mcp:relay"]);
      assert.deepStrictEqual(wakes, ["mcp:promise"]);
    }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "settles local reported worker, local routine, and linked reported worker while skipping non-done/other-bot threads",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, payload_json TEXT NOT NULL)`;
        yield* sql`CREATE TABLE nuko_open_work (id TEXT PRIMARY KEY, bot_thread_id TEXT NOT NULL, environment_id TEXT NOT NULL DEFAULT '', thread_id TEXT NOT NULL, state TEXT NOT NULL, outcome TEXT, round INTEGER NOT NULL DEFAULT 1, machine TEXT, ended_at TEXT, changed_at TEXT NOT NULL)`;
        yield* sql`CREATE TABLE nuko_routines (task_id TEXT PRIMARY KEY, bot_thread_id TEXT NOT NULL)`;
        yield* sql`CREATE TABLE nuko_routine_runs (occurrence_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, thread_id TEXT, message_id TEXT, state TEXT NOT NULL, result_kind TEXT, settled_at TEXT, handled_at TEXT)`;

        yield* TestClock.setTime(NOW_MS);

        const botA = ThreadId.make(BOT_A);
        const localWorker = ThreadId.make("mcp:launch:local-done");
        const localRoutine = ThreadId.make("routine-run-1");
        const linkedWorker = ThreadId.make("mcp:launch:linked-done");
        const linkedEnv = EnvironmentId.make("env-laptop");

        const insertThread = (id: string, payload: unknown) =>
          sql`INSERT INTO orchestration_v2_projection_threads (thread_id, deleted_at, archived_at, payload_json) VALUES (${id}, NULL, NULL, ${JSON.stringify(payload)})`;

        yield* insertThread(localWorker, { settledOverride: null, settledAt: null });
        yield* insertThread(localRoutine, { settledOverride: null, settledAt: null });

        yield* sql`INSERT INTO nuko_open_work (id, bot_thread_id, environment_id, thread_id, state, outcome, round, machine, ended_at, changed_at) VALUES ('ow-1', ${botA}, '', ${localWorker}, 'reported', 'completed', 1, 'laptop', '2026-12-11T01:00:00.000Z', '2026-12-11T01:00:00.000Z')`;
        yield* sql`INSERT INTO nuko_open_work (id, bot_thread_id, environment_id, thread_id, state, outcome, round, machine, ended_at, changed_at) VALUES ('ow-2', ${botA}, ${linkedEnv}, ${linkedWorker}, 'reported', 'completed', 1, 'laptop', '2026-12-11T01:00:00.000Z', '2026-12-11T01:00:00.000Z')`;
        yield* sql`INSERT INTO nuko_routines (task_id, bot_thread_id) VALUES ('task-1', ${botA})`;
        yield* sql`INSERT INTO nuko_routine_runs (occurrence_id, task_id, thread_id, message_id, state, result_kind, settled_at, handled_at) VALUES ('occ-1', 'task-1', ${localRoutine}, 'm-routine-start', 'settled', 'nothing', '2026-12-11T01:25:00.000Z', NULL)`;

        const dispatchedLocal: Array<string> = [];
        const forwardedCalls: Array<{
          readonly tool: string;
          readonly threadId: string;
          readonly maxCharsPerItem?: number | undefined;
          readonly expectedLatestRunId?: string | undefined;
          readonly snapshotAt?: string | undefined;
        }> = [];

        const makeShell = (id: ThreadId, title: string): OrchestrationV2ThreadShell =>
          ({
            id,
            projectId: ProjectId.make("proj-1"),
            title,
            createdBy: "agent",
            creationSource: "mcp",
            groupedUnderThreadId: botA,
            linkOrigin: null,
            lineage: { parentThreadId: null, relationshipToParent: null },
            botConfig: null,
            status: "completed",
            activeRunId: null,
            latestRunId: RunId.make(`run-${id}`),
            updatedAt: DateTime.makeUnsafe("2026-12-11T01:00:00.000Z"),
            settledOverride: null,
            settledAt: null,
            pinnedAt: null,
            snoozedUntil: null,
            autoSettleDisabledAt: null,
            pendingBackgroundTasks: [],
            pendingGuestMessageCount: 0,
            blockedOnThreadWait: false,
            pullRequests: [],
            archivedAt: null,
            deletedAt: null,
          }) as unknown as OrchestrationV2ThreadShell;

        const makeRun = (id: ThreadId, userMsgId: string): OrchestrationV2Run =>
          ({
            id: RunId.make(`run-${id}`),
            ordinal: 1,
            status: "completed",
            startedAt: DateTime.makeUnsafe("2026-12-11T00:55:00.000Z"),
            completedAt: DateTime.makeUnsafe("2026-12-11T01:00:00.000Z"),
            userMessageId: userMsgId,
          }) as unknown as OrchestrationV2Run;

        const linkedRead: OrchestratorMcpThreadReadResult = {
          thread: {
            threadId: linkedWorker,
            projectId: ProjectId.make("proj-1"),
            title: "Linked done worker",
            link: "t3-thread://v2/env-laptop/mcp:launch:linked-done",
            createdBy: "agent",
            creationSource: "mcp",
            status: "completed",
            latestRunId: RunId.make("run-linked-1"),
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("claude_px"),
            model: "claude-opus-5-5",
            runtimeMode: "full-access",
            interactionMode: "default",
            linkedPullRequest: null,
            pullRequests: [],
            pullRequestCount: 1,
            openPullRequestCount: 0,
            titleRegeneration: null,
            lastTitleRegeneration: null,
            branch: null,
            worktreePath: null,
            parentThreadId: null,
            relationshipToParent: null,
            runCount: 1,
            itemCount: 2,
            pendingRequestCount: 0,
            archived: false,
            settled: false,
            settledAt: null,
            snoozed: false,
            snoozedUntil: null,
            pinned: false,
            blockedOnThreadWait: false,
            pendingBackgroundTasks: [],
            createdAt: "2026-12-11T00:50:00.000Z",
            updatedAt: "2026-12-11T01:00:00.000Z",
          },
          recentRuns: [
            {
              runId: RunId.make("run-linked-1"),
              ordinal: 1,
              status: "completed",
              providerInstanceId: ProviderInstanceId.make("claude_px"),
              model: "claude-opus-5-5",
              executedModel: "claude-opus-5-5",
              requestedAt: "2026-12-11T00:50:00.000Z",
              startedAt: "2026-12-11T00:50:01.000Z",
              completedAt: "2026-12-11T01:00:00.000Z",
            },
          ],
          items: [
            {
              position: 0,
              visibility: "local",
              sourceThreadId: linkedWorker,
              itemId: "item-1" as never,
              runId: RunId.make("run-linked-1"),
              messageId: "m-linked-1" as never,
              createdBy: "agent",
              creationSource: "mcp",
              type: "user_message",
              status: "completed",
              title: null,
              text: "Do the deploy",
              textTruncated: false,
              updatedAt: "2026-12-11T00:50:00.000Z",
            },
            {
              position: 1,
              visibility: "local",
              sourceThreadId: linkedWorker,
              itemId: "item-2" as never,
              runId: RunId.make("run-linked-1"),
              messageId: "m-linked-2" as never,
              createdBy: "agent",
              creationSource: "provider",
              type: "assistant_message",
              status: "completed",
              title: null,
              text: "Deployed and verified on prod.",
              textTruncated: false,
              updatedAt: "2026-12-11T01:00:00.000Z",
            },
          ],
          nextPosition: null,
          hasMore: false,
        };

        const service = yield* makeBotAutoSettleService({ startLoop: false }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("env-home")),
                getDescriptor: Effect.succeed({ label: "laptop" } as never),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                listBots: () => Effect.succeed([{ threadId: botA } as never]),
                findThread: (id) =>
                  Effect.succeed(
                    id === botA
                      ? ({
                          id: botA,
                          title: "Nico",
                          providerInstanceId: ProviderInstanceId.make("claude_px"),
                          botConfig: { enabled: true },
                          lineage: { parentThreadId: null, relationshipToParent: null },
                          archivedAt: null,
                          deletedAt: null,
                        } as never)
                      : null,
                  ),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell: (id) => Effect.succeed(makeShell(id, `Title ${id}`)),
                getThreadRecords: (id) =>
                  Effect.succeed({
                    runs: [makeRun(id, id === localRoutine ? "m-routine-start" : "m-start")],
                    messages: [
                      {
                        id: id === localRoutine ? "m-routine-start" : "m-start",
                        runId: RunId.make(`run-${id}`),
                        role: "user",
                        text: "Task",
                        createdBy: "agent",
                        creationSource: "mcp",
                      },
                      {
                        id: `a-${id}`,
                        runId: RunId.make(`run-${id}`),
                        role: "assistant",
                        text: id === localRoutine ? "NOTHING TO REPORT" : "Done and verified.",
                        createdBy: "agent",
                        creationSource: "provider",
                      },
                    ],
                    runtimeRequests: [],
                  } as never),
                dispatch: (command) =>
                  Effect.sync(() => {
                    if (command.type === "thread.settle" || command.type === "thread.auto-settle") {
                      dispatchedLocal.push(command.threadId);
                    }
                    return { sequence: 1, storedEvents: [] } as never;
                  }),
              }),
              Layer.mock(PeerLinks.PeerLinks)({
                disabled: undefined,
                get: () =>
                  Effect.succeedSome({
                    environmentId: linkedEnv,
                    label: "laptop",
                    expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
                  } as never),
              }),
              Layer.mock(PeerForwarding.PeerForwarding)({
                call: (_scope, tool, _envId, params) => {
                  const name = (tool as { readonly name: string }).name;
                  const p = params as {
                    readonly threadId: string;
                    readonly maxCharsPerItem?: number;
                    readonly expectedLatestRunId?: string;
                    readonly snapshotAt?: string;
                  };
                  forwardedCalls.push({
                    tool: name,
                    threadId: p.threadId,
                    ...(p.maxCharsPerItem === undefined
                      ? {}
                      : { maxCharsPerItem: p.maxCharsPerItem }),
                    ...(p.expectedLatestRunId === undefined
                      ? {}
                      : { expectedLatestRunId: p.expectedLatestRunId }),
                    ...(p.snapshotAt === undefined ? {} : { snapshotAt: p.snapshotAt }),
                  });
                  if (name === "t3_thread_read") return Effect.succeed(linkedRead as never);
                  return Effect.succeed({ sequence: 1 } as never);
                },
              }),
            ),
          ),
        );

        const summary = yield* service.sweep;
        assert.strictEqual(summary.evaluated, 3);
        assert.strictEqual(summary.settledTier0, 3);
        assert.strictEqual(summary.settledTier1, 0);
        assert.deepStrictEqual(dispatchedLocal, [localWorker, localRoutine]);
        assert.deepStrictEqual(forwardedCalls, [
          { tool: "t3_thread_read", threadId: linkedWorker, maxCharsPerItem: 20_000 },
          {
            tool: "t3_thread_organize",
            threadId: linkedWorker,
            expectedLatestRunId: "run-linked-1",
            snapshotAt: "2026-12-11T01:00:00.000Z",
          },
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "blocks scheduled reminders (not cancelled condition check-backs), expands truncated linked reports, and retries transient Tier 1 failures",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, payload_json TEXT NOT NULL)`;
        yield* sql`CREATE TABLE nuko_open_work (id TEXT PRIMARY KEY, bot_thread_id TEXT NOT NULL, environment_id TEXT NOT NULL DEFAULT '', thread_id TEXT NOT NULL, state TEXT NOT NULL, outcome TEXT, round INTEGER NOT NULL DEFAULT 1, machine TEXT, ended_at TEXT, changed_at TEXT NOT NULL)`;
        yield* sql`CREATE TABLE nuko_thread_reminders (check_back_id TEXT PRIMARY KEY, bot_thread_id TEXT NOT NULL, target_thread_id TEXT NOT NULL, state TEXT NOT NULL, until_json TEXT)`;
        yield* sql`CREATE TABLE nuko_check_backs (check_back_id TEXT PRIMARY KEY, bot_thread_id TEXT NOT NULL, state TEXT NOT NULL, until_json TEXT)`;

        yield* TestClock.setTime(NOW_MS);

        const botA = ThreadId.make(BOT_A);
        const remindedWorker = ThreadId.make("mcp:launch:reminded");
        const cancelledWaitWorker = ThreadId.make("mcp:launch:cancelled-wait");
        const grayRetryWorker = ThreadId.make("mcp:launch:gray-retry");
        const truncatedLinked = ThreadId.make("mcp:launch:truncated-linked");
        const linkedEnv = EnvironmentId.make("env-box-2");

        for (const id of [remindedWorker, cancelledWaitWorker, grayRetryWorker]) {
          yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, deleted_at, archived_at, payload_json) VALUES (${id}, NULL, NULL, '{"settledOverride":null,"settledAt":null}')`;
          yield* sql`INSERT INTO nuko_open_work (id, bot_thread_id, environment_id, thread_id, state, outcome, round, machine, ended_at, changed_at) VALUES (${`ow-${id}`}, ${botA}, '', ${id}, 'reported', 'completed', 1, 'laptop', '2026-12-11T01:00:00.000Z', '2026-12-11T01:00:00.000Z')`;
        }
        yield* sql`INSERT INTO nuko_open_work (id, bot_thread_id, environment_id, thread_id, state, outcome, round, machine, ended_at, changed_at) VALUES ('ow-trunc', ${botA}, ${linkedEnv}, ${truncatedLinked}, 'reported', 'completed', 1, 'box-2', '2026-12-11T01:00:00.000Z', '2026-12-11T01:00:00.000Z')`;
        yield* sql`INSERT INTO nuko_thread_reminders (check_back_id, bot_thread_id, target_thread_id, state) VALUES ('rem-1', ${botA}, ${remindedWorker}, 'scheduled')`;
        yield* sql`INSERT INTO nuko_check_backs (check_back_id, bot_thread_id, state, until_json) VALUES ('cb-1', ${botA}, 'cancelled', ${JSON.stringify({ type: "thread_idle", threadId: cancelledWaitWorker })})`;

        const settledLocal = new Set<string>();
        let tier1Attempts = 0;

        const makeShell = (id: ThreadId): OrchestrationV2ThreadShell =>
          ({
            id,
            projectId: ProjectId.make("proj-1"),
            title: `Worker ${id}`,
            createdBy: "agent",
            creationSource: "mcp",
            groupedUnderThreadId: botA,
            linkOrigin: null,
            lineage: { parentThreadId: null, relationshipToParent: null },
            botConfig: null,
            status: "completed",
            activeRunId: null,
            latestRunId: RunId.make(`run-${id}`),
            updatedAt: DateTime.makeUnsafe("2026-12-11T01:00:00.000Z"),
            settledOverride: settledLocal.has(id) ? "settled" : null,
            settledAt: settledLocal.has(id)
              ? DateTime.makeUnsafe("2026-12-11T01:30:00.000Z")
              : null,
            pinnedAt: null,
            snoozedUntil: null,
            autoSettleDisabledAt: null,
            pendingBackgroundTasks: [],
            pendingGuestMessageCount: 0,
            blockedOnThreadWait: false,
            pullRequests: [],
            archivedAt: null,
            deletedAt: null,
          }) as unknown as OrchestrationV2ThreadShell;

        const settledLinked = new Set<string>();
        let linkedPrLookups = 0;
        const service = yield* makeBotAutoSettleService({
          startLoop: false,
          classifierDeps: {
            primary: {
              instanceId: ProviderInstanceId.make("opencode"),
              model: "opencode/muse-ember-1.1-free",
              options: [{ id: "variant", value: "low" }],
            },
            fallback: null,
            callModel: ({ prompt }) => {
              tier1Attempts += 1;
              if (prompt.includes(truncatedLinked)) {
                const hasMergedPr = prompt.includes("pull/777") && prompt.includes('"merged"');
                return Effect.succeed({
                  findings: [
                    {
                      kind: hasMergedPr ? "done" : "not_done",
                      severity: 95,
                      machine: "box-2",
                      threadId: truncatedLinked,
                      evidence: hasMergedPr
                        ? "Merged PR #777 resolves approval."
                        : "Tail says waiting on approval.",
                      suggestedAction: "none",
                    },
                  ],
                });
              }
              if (tier1Attempts === 1) {
                return Effect.fail({ _tag: "TextGenerationError", message: "transient" } as never);
              }
              return Effect.succeed({
                findings: [
                  {
                    kind: "done",
                    severity: 90,
                    machine: "laptop",
                    threadId: grayRetryWorker,
                    evidence: "Decision resolved.",
                    suggestedAction: "none",
                  },
                ],
              });
            },
          },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("env-home")),
                getDescriptor: Effect.succeed({ label: "laptop" } as never),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                listBots: () => Effect.succeed([{ threadId: botA } as never]),
                findThread: () =>
                  Effect.succeed({
                    id: botA,
                    title: "Nico",
                    providerInstanceId: ProviderInstanceId.make("claude_px"),
                    botConfig: { enabled: true },
                    lineage: { parentThreadId: null, relationshipToParent: null },
                    archivedAt: null,
                    deletedAt: null,
                  } as never),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell: (id) => Effect.succeed(makeShell(id)),
                getThreadRecords: (id) =>
                  Effect.succeed({
                    runs: [
                      {
                        id: RunId.make(`run-${id}`),
                        ordinal: 1,
                        status: "completed",
                        startedAt: DateTime.makeUnsafe("2026-12-11T00:55:00.000Z"),
                        completedAt: DateTime.makeUnsafe("2026-12-11T01:00:00.000Z"),
                        userMessageId: "u-1",
                      },
                    ],
                    messages: [
                      {
                        id: "u-1",
                        runId: RunId.make(`run-${id}`),
                        role: "user",
                        text: "Task",
                        createdBy: "agent",
                        creationSource: "mcp",
                      },
                      {
                        id: `a-${id}`,
                        runId: RunId.make(`run-${id}`),
                        role: "assistant",
                        text:
                          id === grayRetryWorker
                            ? "I've stopped, and you need to decide."
                            : "Completed and verified.",
                        createdBy: "agent",
                        creationSource: "provider",
                      },
                    ],
                    runtimeRequests: [],
                  } as never),
                dispatch: (command) =>
                  Effect.sync(() => {
                    if (command.type === "thread.auto-settle") {
                      settledLocal.add(command.threadId);
                    }
                    return { sequence: 1, storedEvents: [] } as never;
                  }),
              }),
              Layer.mock(PeerLinks.PeerLinks)({
                disabled: undefined,
                get: () =>
                  Effect.succeedSome({
                    environmentId: linkedEnv,
                    label: "box-2",
                    expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
                  } as never),
              }),
              Layer.mock(PeerForwarding.PeerForwarding)({
                call: (_scope, tool, _envId, params) => {
                  const name = (tool as { readonly name: string }).name;
                  const p = params as { readonly textOffset?: number };
                  if (name === "t3_thread_read" && p.textOffset === 50) {
                    return Effect.succeed({
                      items: [
                        {
                          itemId: "item-trunc",
                          text: " Still waiting on Alex's approval before deploying.",
                          textTruncated: false,
                          nextTextOffset: null,
                        },
                      ],
                    } as never);
                  }
                  if (name === "t3_thread_read") {
                    return Effect.succeed({
                      thread: {
                        threadId: truncatedLinked,
                        projectId: ProjectId.make("proj-1"),
                        title: "Long linked report",
                        link: "t3-thread://v2/env-box-2/mcp:launch:truncated-linked",
                        createdBy: "agent",
                        creationSource: "mcp",
                        status: "completed",
                        latestRunId: RunId.make("run-t1"),
                        activeRunId: null,
                        providerInstanceId: ProviderInstanceId.make("claude_px"),
                        model: "claude-opus-5-5",
                        runtimeMode: "full-access",
                        interactionMode: "default",
                        linkedPullRequest: null,
                        pullRequests: [],
                        pullRequestCount: 1,
                        openPullRequestCount: 0,
                        titleRegeneration: null,
                        lastTitleRegeneration: null,
                        branch: null,
                        worktreePath: null,
                        parentThreadId: null,
                        relationshipToParent: null,
                        runCount: 2,
                        itemCount: 3,
                        pendingRequestCount: 0,
                        archived: false,
                        settled: false,
                        settledAt: null,
                        snoozed: false,
                        snoozedUntil: null,
                        pinned: false,
                        blockedOnThreadWait: false,
                        pendingBackgroundTasks: [],
                        createdAt: "2026-12-11T00:50:00.000Z",
                        updatedAt: "2026-12-11T01:00:00.000Z",
                      },
                      recentRuns: [
                        {
                          runId: RunId.make("run-t1"),
                          ordinal: 1,
                          status: "completed",
                          providerInstanceId: ProviderInstanceId.make("claude_px"),
                          model: "claude-opus-5-5",
                          executedModel: "claude-opus-5-5",
                          requestedAt: "2026-12-11T00:50:00.000Z",
                          startedAt: "2026-12-11T00:50:01.000Z",
                          completedAt: "2026-12-11T01:00:00.000Z",
                        },
                      ],
                      items: [
                        {
                          position: 0,
                          visibility: "local",
                          sourceThreadId: truncatedLinked,
                          itemId: "item-u1",
                          runId: RunId.make("run-t1"),
                          messageId: "m-u1",
                          createdBy: "agent",
                          creationSource: "mcp",
                          type: "user_message",
                          status: "completed",
                          title: null,
                          text: "Prepare deploy",
                          textTruncated: false,
                          updatedAt: "2026-12-11T00:50:00.000Z",
                        },
                        {
                          position: 1,
                          visibility: "local",
                          sourceThreadId: truncatedLinked,
                          itemId: "item-trunc",
                          runId: RunId.make("run-t1"),
                          messageId: "m-a1",
                          createdBy: "agent",
                          creationSource: "provider",
                          type: "assistant_message",
                          status: "completed",
                          title: null,
                          text: "Staging checks passed.",
                          textTruncated: true,
                          nextTextOffset: 50,
                          updatedAt: "2026-12-11T01:00:00.000Z",
                        },
                      ],
                      nextPosition: null,
                      hasMore: false,
                    } as never);
                  }
                  if (name === "list_thread_pull_requests") {
                    linkedPrLookups += 1;
                    if (linkedPrLookups === 1) {
                      return Effect.fail(new Error("transient PR lookup failure") as never);
                    }
                    return Effect.succeed({
                      pullRequests: [
                        {
                          url: "https://github.com/org/repo/pull/777",
                          state: "merged",
                          watching: false,
                        },
                      ],
                    } as never);
                  }
                  if (name === "t3_thread_organize") {
                    settledLinked.add((params as { readonly threadId: string }).threadId);
                    return Effect.succeed({ ok: true } as never);
                  }
                  return Effect.fail(new Error(`unexpected tool ${name}`) as never);
                },
              }),
            ),
          ),
        );

        const first = yield* service.sweep;
        assert.isTrue(settledLocal.has(cancelledWaitWorker));
        assert.isFalse(settledLocal.has(remindedWorker));
        assert.isFalse(settledLocal.has(grayRetryWorker));
        assert.isFalse(settledLinked.has(truncatedLinked));
        assert.strictEqual(first.settledTier0, 1);

        const second = yield* service.sweep;
        assert.isTrue(settledLocal.has(grayRetryWorker));
        assert.isTrue(settledLinked.has(truncatedLinked));
        assert.strictEqual(second.settledTier1, 2);
      }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "re-runs Tier 1 for the same run once a merged PR attaches after a not_done verdict",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, payload_json TEXT NOT NULL)`;
        yield* sql`CREATE TABLE nuko_open_work (id TEXT PRIMARY KEY, bot_thread_id TEXT NOT NULL, environment_id TEXT NOT NULL DEFAULT '', thread_id TEXT NOT NULL, state TEXT NOT NULL, outcome TEXT, round INTEGER NOT NULL DEFAULT 1, machine TEXT, ended_at TEXT, changed_at TEXT NOT NULL)`;
        yield* sql`CREATE TABLE nuko_thread_reminders (check_back_id TEXT PRIMARY KEY, bot_thread_id TEXT NOT NULL, target_thread_id TEXT NOT NULL, state TEXT NOT NULL, until_json TEXT)`;
        yield* sql`CREATE TABLE nuko_check_backs (check_back_id TEXT PRIMARY KEY, bot_thread_id TEXT NOT NULL, state TEXT NOT NULL, until_json TEXT)`;

        yield* TestClock.setTime(NOW_MS);

        const botA = ThreadId.make(BOT_A);
        const worker = ThreadId.make("mcp:launch:pr-attaches-later");
        yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, deleted_at, archived_at, payload_json) VALUES (${worker}, NULL, NULL, '{"settledOverride":null,"settledAt":null}')`;
        yield* sql`INSERT INTO nuko_open_work (id, bot_thread_id, environment_id, thread_id, state, outcome, round, machine, ended_at, changed_at) VALUES ('ow-pr-later', ${botA}, '', ${worker}, 'reported', 'completed', 1, 'laptop', '2026-12-11T01:00:00.000Z', '2026-12-11T01:00:00.000Z')`;

        let attached = false;
        let settled = false;
        const verdicts: Array<string> = [];

        const service = yield* makeBotAutoSettleService({
          startLoop: false,
          classifierDeps: {
            primary: {
              instanceId: ProviderInstanceId.make("opencode"),
              model: "opencode/muse-ember-1.1-free",
              options: [{ id: "variant", value: "low" }],
            },
            fallback: null,
            callModel: ({ prompt }) => {
              const merged = prompt.includes("pull/888") && prompt.includes('"merged"');
              verdicts.push(merged ? "done" : "not_done");
              return Effect.succeed({
                findings: [
                  {
                    kind: merged ? "done" : "not_done",
                    severity: 95,
                    machine: "laptop",
                    threadId: worker,
                    evidence: merged ? "PR #888 merged." : "PR #888 not merged yet.",
                    suggestedAction: "none",
                  },
                ],
              });
            },
          },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("env-home")),
                getDescriptor: Effect.succeed({ label: "laptop" } as never),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                listBots: () => Effect.succeed([{ threadId: botA } as never]),
                findThread: () =>
                  Effect.succeed({
                    id: botA,
                    title: "Nico",
                    providerInstanceId: ProviderInstanceId.make("claude_px"),
                    botConfig: { enabled: true },
                    lineage: { parentThreadId: null, relationshipToParent: null },
                    archivedAt: null,
                    deletedAt: null,
                  } as never),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell: (id) =>
                  Effect.succeed({
                    id,
                    projectId: ProjectId.make("proj-1"),
                    title: "Ship the fix",
                    createdBy: "agent",
                    creationSource: "mcp",
                    groupedUnderThreadId: botA,
                    linkOrigin: null,
                    lineage: { parentThreadId: null, relationshipToParent: null },
                    botConfig: null,
                    status: "completed",
                    activeRunId: null,
                    latestRunId: RunId.make("run-pr-later"),
                    updatedAt: DateTime.makeUnsafe("2026-12-11T01:00:00.000Z"),
                    settledOverride: settled ? "settled" : null,
                    settledAt: settled ? DateTime.makeUnsafe("2026-12-11T01:30:00.000Z") : null,
                    pinnedAt: null,
                    snoozedUntil: null,
                    autoSettleDisabledAt: null,
                    pendingBackgroundTasks: [],
                    pendingGuestMessageCount: 0,
                    blockedOnThreadWait: false,
                    pullRequests: attached
                      ? [
                          {
                            url: "https://github.com/org/repo/pull/888",
                            source: "agent",
                            snapshot: {
                              state: "merged",
                              mergedAt: "2026-12-11T01:10:00.000Z",
                              closedAt: "2026-12-11T01:10:00.000Z",
                            },
                          },
                        ]
                      : [],
                    archivedAt: null,
                    deletedAt: null,
                  } as unknown as OrchestrationV2ThreadShell),
                getThreadRecords: () =>
                  Effect.succeed({
                    runs: [
                      {
                        id: RunId.make("run-pr-later"),
                        ordinal: 1,
                        status: "completed",
                        startedAt: DateTime.makeUnsafe("2026-12-11T00:55:00.000Z"),
                        completedAt: DateTime.makeUnsafe("2026-12-11T01:00:00.000Z"),
                        userMessageId: "u-1",
                      },
                    ],
                    messages: [
                      {
                        id: "u-1",
                        runId: RunId.make("run-pr-later"),
                        role: "user",
                        text: "Task",
                        createdBy: "agent",
                        creationSource: "mcp",
                      },
                      {
                        id: "a-1",
                        runId: RunId.make("run-pr-later"),
                        role: "assistant",
                        text: "I've stopped, and you need to decide.",
                        createdBy: "agent",
                        creationSource: "provider",
                      },
                    ],
                    runtimeRequests: [],
                  } as never),
                dispatch: (command) =>
                  Effect.sync(() => {
                    if (command.type === "thread.auto-settle") settled = true;
                    return { sequence: 1, storedEvents: [] } as never;
                  }),
              }),
              Layer.mock(PeerLinks.PeerLinks)({ disabled: "Linked environments are off." }),
              Layer.mock(PeerForwarding.PeerForwarding)({
                call: () => Effect.fail(new Error("no linked calls expected") as never),
              }),
            ),
          ),
        );

        yield* service.sweep;
        assert.isFalse(settled);
        assert.deepStrictEqual(verdicts, ["not_done"]);

        // PR sync attaches the merged PR; the run ID does not change.
        attached = true;
        const second = yield* service.sweep;
        assert.isTrue(settled);
        assert.strictEqual(second.settledTier1, 1);
        assert.deepStrictEqual(verdicts, ["not_done", "done"]);
      }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
