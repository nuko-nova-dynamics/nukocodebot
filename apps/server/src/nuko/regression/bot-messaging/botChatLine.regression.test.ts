/**
 * Protected regression tests: the owner's reply stays visible in a Bot's chat when a worker or peer steers into the run.
 */
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2TurnItem,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  botId,
  runId,
  iso,
  userItem,
  assistantItem,
  notificationItem,
  sendItem,
  settled,
  world,
} from "../../botChatLine.testkit.ts";

// Regression for #630: https://github.com/nuko-nova-dynamics/nuko/pull/630
it.effect(
  "#630 keeps the Bot's sidebar line on its reply to Alex when a worker steers into an unanswered human run",
  () =>
    Effect.gen(function* () {
      const { reactor, config } = world({
        turnItems: [
          userItem("alex-1441", 1_000, "Figure it out - who is it", { ordinal: 1 }),
          userItem("worker-1441", 2_000, "No. No reader signed in.", {
            ordinal: 2,
            createdBy: "agent",
            creationSource: "mcp",
            linkedSender: {
              environmentId: EnvironmentId.make("env:build-box"),
              threadId: ThreadId.make("mcp:launch:audit-lead"),
              title: "Example Church facts audit",
            },
          }),
          assistantItem("reply-1441", 3_000, "It's Google Play reviewing the new Android build.", {
            ordinal: 3,
          }),
        ],
      });
      yield* reactor.onRunSettled(settled);
      assert.deepStrictEqual(config().chatLine, {
        at: iso(3_000),
        text: "It's Google Play reviewing the new Android build.",
      });

      // Restarting after the worker steer before the Bot replied must still inherit human ownership.
      const resumedRunId = RunId.make("run-1441-resumed");
      const resumedWorld = world({
        runs: [
          { id: runId, ordinal: 2, userMessageId: MessageId.make("alex-1441") },
          {
            id: resumedRunId,
            ordinal: 3,
            restartContinuationOfRunId: runId,
            userMessageId: MessageId.make("message:restart-continuation:run-2"),
          },
        ],
        turnItemsByRun: {
          [runId]: [
            userItem("alex-1441", 1_000, "Figure it out - who is it", { ordinal: 1 }),
            userItem("worker-1441", 2_000, "No. No reader signed in.", {
              ordinal: 2,
              createdBy: "agent",
              creationSource: "mcp",
              linkedSender: {
                environmentId: EnvironmentId.make("env:build-box"),
                threadId: ThreadId.make("mcp:launch:audit-lead"),
                title: "Example Church facts audit",
              },
            }),
          ],
          [resumedRunId]: [
            userItem("message:restart-continuation:run-2", 3_000, "Continue where you left off.", {
              runId: resumedRunId,
              ordinal: 1,
              createdBy: "agent",
              creationSource: "server",
            }),
            assistantItem(
              "reply-1441-resumed",
              4_000,
              "It's Google Play reviewing the new Android build.",
              { runId: resumedRunId, ordinal: 2 },
            ),
          ],
        },
      });
      yield* resumedWorld.reactor.onRunSettled({
        type: "thread.run_settled",
        threadId: botId,
        runId: resumedRunId,
      });
      assert.deepStrictEqual(resumedWorld.config().chatLine, {
        at: iso(4_000),
        text: "It's Google Play reviewing the new Android build.",
      });

      // When Alex was already answered via send_to_user before a restart, a linked worker steer in
      // the resumed run must NOT overwrite Alex's sidebar line with a private worker wrap-up.
      const answeredCutRun = RunId.make("run-answered-cut");
      const answeredResumedRun = RunId.make("run-answered-resumed");
      const answeredWorld = world({
        runs: [
          { id: answeredCutRun, ordinal: 4, userMessageId: MessageId.make("alex-answered") },
          {
            id: answeredResumedRun,
            ordinal: 5,
            restartContinuationOfRunId: answeredCutRun,
            userMessageId: MessageId.make("message:restart-continuation:run-answered-cut"),
          },
        ],
        initialChatLine: { at: iso(2_000), text: "Both items are moving." },
        turnItemsByRun: {
          [answeredCutRun]: [
            userItem("alex-answered", 1_000, "Did you get it?", {
              runId: answeredCutRun,
              ordinal: 1,
            }),
            {
              ...sendItem("sent-before-restart", 2_000, "Both items are moving."),
              runId: answeredCutRun,
              ordinal: 2,
            } as unknown as OrchestrationV2TurnItem,
          ],
          [answeredResumedRun]: [
            userItem(
              "message:restart-continuation:run-answered-cut",
              3_000,
              "Continue where you left off.",
              {
                runId: answeredResumedRun,
                ordinal: 1,
                createdBy: "agent",
                creationSource: "server",
              },
            ),
            userItem("worker-after-restart", 4_000, "Reader 13 finished.", {
              runId: answeredResumedRun,
              ordinal: 2,
              createdBy: "agent",
              creationSource: "mcp",
              linkedSender: {
                environmentId: EnvironmentId.make("env:build-box"),
                threadId: ThreadId.make("mcp:launch:audit-lead"),
                title: "Example Church facts audit",
              },
            }),
            assistantItem("private-worker-wrap", 5_000, "Logged reader 13 internally.", {
              runId: answeredResumedRun,
              ordinal: 3,
            }),
          ],
        },
      });
      yield* answeredWorld.reactor.onRunSettled({
        type: "thread.run_settled",
        threadId: botId,
        runId: answeredResumedRun,
      });
      assert.deepStrictEqual(answeredWorld.config().chatLine, {
        at: iso(2_000),
        text: "Both items are moving.",
      });

      // A human-origin background wake that restarts and is steered by a linked worker must not
      // treat the wake as an unanswered human turn, so the worker wrap-up stays private.
      const bgHumanRun = RunId.make("run-bg-human");
      const bgWakeRun = RunId.make("run-bg-wake");
      const bgResumedRun = RunId.make("run-bg-resumed");
      const bgWorld = world({
        runs: [
          { id: bgHumanRun, ordinal: 6, userMessageId: MessageId.make("alex-bg") },
          {
            id: bgWakeRun,
            ordinal: 7,
            backgroundContinuationOfRunId: bgHumanRun,
          },
          {
            id: bgResumedRun,
            ordinal: 8,
            restartContinuationOfRunId: bgWakeRun,
            userMessageId: MessageId.make("message:restart-continuation:run-bg-wake"),
          },
        ],
        initialChatLine: { at: iso(2_000), text: "Watching the deploy." },
        turnItemsByRun: {
          [bgHumanRun]: [
            userItem("alex-bg", 1_000, "Watch the deploy.", {
              runId: bgHumanRun,
              ordinal: 1,
            }),
            assistantItem("reply-bg-human", 2_000, "Watching the deploy.", {
              runId: bgHumanRun,
              ordinal: 2,
            }),
          ],
          [bgWakeRun]: [
            notificationItem("bg-wake-note", 3_000, "Background command finished", {
              runId: bgWakeRun,
              ordinal: 1,
            }),
          ],
          [bgResumedRun]: [
            userItem(
              "message:restart-continuation:run-bg-wake",
              4_000,
              "Continue where you left off.",
              {
                runId: bgResumedRun,
                ordinal: 1,
                createdBy: "agent",
                creationSource: "server",
              },
            ),
            userItem("worker-after-bg-restart", 5_000, "Audit chunk 2 finished.", {
              runId: bgResumedRun,
              ordinal: 2,
              createdBy: "agent",
              creationSource: "mcp",
              linkedSender: {
                environmentId: EnvironmentId.make("env:build-box"),
                threadId: ThreadId.make("mcp:launch:audit-lead"),
                title: "Example Church facts audit",
              },
            }),
            assistantItem("private-bg-worker-wrap", 6_000, "Logged audit chunk 2 internally.", {
              runId: bgResumedRun,
              ordinal: 3,
            }),
          ],
        },
      });
      yield* bgWorld.reactor.onRunSettled({
        type: "thread.run_settled",
        threadId: botId,
        runId: bgResumedRun,
      });
      assert.deepStrictEqual(bgWorld.config().chatLine, {
        at: iso(2_000),
        text: "Watching the deploy.",
      });

      // Backfill repairs a pre-fix chatLine polluted by a background wake or settled-turn restart notice.
      const repairHumanRun = RunId.make("run-repair-human");
      const repairBgRun = RunId.make("run-repair-bg");
      const repairSettledRestartRun = RunId.make("run-repair-settled-restart");
      const repairWorld = world({
        runs: [
          { id: repairHumanRun, ordinal: 1, userMessageId: MessageId.make("alex-install") },
          {
            id: repairBgRun,
            ordinal: 2,
            backgroundContinuationOfRunId: repairHumanRun,
            userMessageId: MessageId.make("bg-wake-install"),
          },
          {
            id: repairSettledRestartRun,
            ordinal: 3,
            restartContinuationOfRunId: repairHumanRun,
            userMessageId: MessageId.make(`message:restart-continuation:${repairHumanRun}`),
          },
        ],
        initialChatLine: {
          at: iso(5_000),
          text: "I'd already told Alex it was installing, so I'm not sending a separate message.",
        },
        turnItemsByRun: {
          [repairHumanRun]: [
            userItem("alex-install", 1_000, "Install the update.", {
              runId: repairHumanRun,
              ordinal: 1,
            }),
            assistantItem("reply-install", 2_000, "Update is installing now.", {
              runId: repairHumanRun,
              ordinal: 2,
            }),
          ],
          [repairBgRun]: [
            notificationItem("bg-install-done", 3_000, "Background command finished", {
              runId: repairBgRun,
              ordinal: 1,
            }),
            assistantItem("bg-private-note", 3_500, "Private check note about Alex.", {
              runId: repairBgRun,
              ordinal: 2,
            }),
          ],
          [repairSettledRestartRun]: [
            notificationItem(
              `turn-item:message:message%3Arestart-continuation%3A${encodeURIComponent(repairHumanRun)}`,
              4_000,
              "T3 Code restarted and stopped background work",
              {
                runId: repairSettledRestartRun,
                ordinal: 1,
              },
            ),
            assistantItem(
              "restart-private-note",
              5_000,
              "I'd already told Alex it was installing, so I'm not sending a separate message.",
              {
                runId: repairSettledRestartRun,
                ordinal: 2,
              },
            ),
          ],
        },
      });
      yield* repairWorld.reactor.backfill();
      assert.deepStrictEqual(repairWorld.config().chatLine, {
        at: iso(2_000),
        text: "Update is installing now.",
      });

      // Backfill still repairs a polluted chatLine even after >10 silent routine runs push it past the latest-10 cap.
      const silentRoutineRuns = Array.from({ length: 12 }, (_, idx) => {
        const ordinal = idx + 4;
        const t = (ordinal + 10) * 10_000;
        return {
          id: RunId.make(`run-silent-routine-${ordinal}`),
          ordinal,
          userMessageId: MessageId.make(`routine-wake:silent:${ordinal}`),
          requestedAt: DateTime.makeUnsafe(t),
          startedAt: DateTime.makeUnsafe(t),
          completedAt: DateTime.makeUnsafe(t + 1_000),
        };
      });
      const deepRepairWorld = world({
        runs: [
          {
            id: repairHumanRun,
            ordinal: 1,
            userMessageId: MessageId.make("alex-install"),
            requestedAt: DateTime.makeUnsafe(1_000),
            startedAt: DateTime.makeUnsafe(1_000),
            completedAt: DateTime.makeUnsafe(2_000),
          },
          {
            id: repairSettledRestartRun,
            ordinal: 2,
            restartContinuationOfRunId: repairHumanRun,
            userMessageId: MessageId.make(`message:restart-continuation:${repairHumanRun}`),
            requestedAt: DateTime.makeUnsafe(4_000),
            startedAt: DateTime.makeUnsafe(4_000),
            completedAt: DateTime.makeUnsafe(5_000),
          },
          ...silentRoutineRuns,
        ],
        initialChatLine: {
          at: iso(5_000),
          text: "I'd already told Alex it was installing, so I'm not sending a separate message.",
        },
        turnItemsByRun: {
          [repairHumanRun]: [
            userItem("alex-install", 1_000, "Install the update.", {
              runId: repairHumanRun,
              ordinal: 1,
            }),
            assistantItem("reply-install", 2_000, "Update is installing now.", {
              runId: repairHumanRun,
              ordinal: 2,
            }),
          ],
          [repairSettledRestartRun]: [
            notificationItem(
              `turn-item:message:message%3Arestart-continuation%3A${encodeURIComponent(repairHumanRun)}`,
              4_000,
              "T3 Code restarted and stopped background work",
              {
                runId: repairSettledRestartRun,
                ordinal: 1,
              },
            ),
            assistantItem(
              "restart-private-note",
              5_000,
              "I'd already told Alex it was installing, so I'm not sending a separate message.",
              {
                runId: repairSettledRestartRun,
                ordinal: 2,
              },
            ),
          ],
          ...Object.fromEntries(silentRoutineRuns.map((r) => [r.id, []])),
        },
      });
      yield* deepRepairWorld.reactor.backfill();
      assert.deepStrictEqual(deepRepairWorld.config().chatLine, {
        at: iso(2_000),
        text: "Update is installing now.",
      });

      // 10th-newest run took >5s to finish and leaked, while the 11th run holds the valid replacement.
      const nineSilentRuns = Array.from({ length: 9 }, (_, idx) => {
        const ordinal = idx + 3;
        const t = (ordinal + 10) * 10_000;
        return {
          id: RunId.make(`run-nine-silent-${ordinal}`),
          ordinal,
          userMessageId: MessageId.make(`routine-wake:nine:${ordinal}`),
          requestedAt: DateTime.makeUnsafe(t),
          startedAt: DateTime.makeUnsafe(t),
          completedAt: DateTime.makeUnsafe(t + 1_000),
        };
      });
      const boundaryLeakWorld = world({
        runs: [
          {
            id: repairHumanRun,
            ordinal: 1,
            userMessageId: MessageId.make("alex-install"),
            requestedAt: DateTime.makeUnsafe(1_000),
            startedAt: DateTime.makeUnsafe(1_000),
            completedAt: DateTime.makeUnsafe(2_000),
          },
          {
            id: repairSettledRestartRun,
            ordinal: 2,
            restartContinuationOfRunId: repairHumanRun,
            userMessageId: MessageId.make(`message:restart-continuation:${repairHumanRun}`),
            requestedAt: DateTime.makeUnsafe(3_000),
            startedAt: DateTime.makeUnsafe(3_000),
            completedAt: DateTime.makeUnsafe(20_000),
          },
          ...nineSilentRuns,
        ],
        initialChatLine: {
          at: iso(20_000),
          text: "Slow settled-restart private note.",
        },
        turnItemsByRun: {
          [repairHumanRun]: [
            userItem("alex-install", 1_000, "Install the update.", {
              runId: repairHumanRun,
              ordinal: 1,
            }),
            assistantItem("reply-install", 2_000, "Update is installing now.", {
              runId: repairHumanRun,
              ordinal: 2,
            }),
          ],
          [repairSettledRestartRun]: [
            notificationItem(
              `turn-item:message:message%3Arestart-continuation%3A${encodeURIComponent(repairHumanRun)}`,
              3_000,
              "T3 Code restarted and stopped background work",
              { runId: repairSettledRestartRun, ordinal: 1 },
            ),
            assistantItem("slow-private-note", 20_000, "Slow settled-restart private note.", {
              runId: repairSettledRestartRun,
              ordinal: 2,
            }),
          ],
          ...Object.fromEntries(nineSilentRuns.map((r) => [r.id, []])),
        },
      });
      yield* boundaryLeakWorld.reactor.backfill();
      assert.deepStrictEqual(boundaryLeakWorld.config().chatLine, {
        at: iso(2_000),
        text: "Update is installing now.",
      });

      // A mid-turn restart of a settled-restart wake inherits no human ownership and is also repaired.
      const chainedRestartRun = RunId.make("run-repair-chained-restart");
      const chainedRestartWorld = world({
        runs: [
          {
            id: repairHumanRun,
            ordinal: 1,
            userMessageId: MessageId.make("alex-install"),
            requestedAt: DateTime.makeUnsafe(1_000),
            startedAt: DateTime.makeUnsafe(1_000),
            completedAt: DateTime.makeUnsafe(2_000),
          },
          {
            id: repairSettledRestartRun,
            ordinal: 2,
            restartContinuationOfRunId: repairHumanRun,
            userMessageId: MessageId.make(`message:restart-continuation:${repairHumanRun}`),
            requestedAt: DateTime.makeUnsafe(4_000),
            startedAt: DateTime.makeUnsafe(4_000),
            completedAt: DateTime.makeUnsafe(5_000),
          },
          {
            id: chainedRestartRun,
            ordinal: 3,
            restartContinuationOfRunId: repairSettledRestartRun,
            userMessageId: MessageId.make(
              `message:restart-continuation:${repairSettledRestartRun}`,
            ),
            requestedAt: DateTime.makeUnsafe(6_000),
            startedAt: DateTime.makeUnsafe(6_000),
            completedAt: DateTime.makeUnsafe(7_000),
          },
        ],
        initialChatLine: {
          at: iso(7_000),
          text: "Finished the restarted private wake.",
        },
        turnItemsByRun: {
          [repairHumanRun]: [
            userItem("alex-install", 1_000, "Install the update.", {
              runId: repairHumanRun,
              ordinal: 1,
            }),
            assistantItem("reply-install", 2_000, "Update is installing now.", {
              runId: repairHumanRun,
              ordinal: 2,
            }),
          ],
          [repairSettledRestartRun]: [
            notificationItem(
              `turn-item:message:message%3Arestart-continuation%3A${encodeURIComponent(repairHumanRun)}`,
              4_000,
              "T3 Code restarted and stopped background work",
              { runId: repairSettledRestartRun, ordinal: 1 },
            ),
          ],
          [chainedRestartRun]: [
            notificationItem(
              `turn-item:message:message%3Arestart-continuation%3A${encodeURIComponent(repairSettledRestartRun)}`,
              6_000,
              "T3 Code restarted mid-turn and resumed",
              { runId: chainedRestartRun, ordinal: 1 },
            ),
            assistantItem("chained-private-note", 7_000, "Finished the restarted private wake.", {
              runId: chainedRestartRun,
              ordinal: 2,
            }),
          ],
        },
      });
      yield* chainedRestartWorld.reactor.backfill();
      assert.deepStrictEqual(chainedRestartWorld.config().chatLine, {
        at: iso(2_000),
        text: "Update is installing now.",
      });
    }),
);
