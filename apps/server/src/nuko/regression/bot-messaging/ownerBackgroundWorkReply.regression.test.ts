import { assert, it } from "@effect/vitest";
import { MessageId, RunId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { botChatRunIds } from "@t3tools/contracts/bots";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Notification,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import { readNukoChatRunIds } from "../../nukoChatRunIds.ts";
import { nukoLoadRunHumanReplies, nukoMessaged } from "../../notifications/messagedKind.ts";
import {
  at,
  botId,
  makeAssistantItem,
  makeMemoryProjectionStore,
  makeMessage,
  makeRun,
  makeUserItem,
  seedProjectionTables,
} from "../../notifications/durableBotReplies.testkit.ts";

const ended = (summary: string): OrchestrationV2Notification => ({
  source: { kind: "subagent" },
  outcome: "completed",
  summary,
});

const wake = (
  id: string,
  runId: RunId,
  offsetMs: number,
  notification: OrchestrationV2Notification,
): OrchestrationV2ConversationMessage =>
  makeMessage(MessageId.make(id), runId, "user", "Background task completed.", offsetMs, {
    createdBy: "agent",
    creationSource: "provider",
    notification,
  });

const wakeItem = (message: OrchestrationV2ConversationMessage): OrchestrationV2TurnItem =>
  ({
    id: TurnItemId.make(`item:${message.id}`),
    threadId: botId,
    runId: message.runId,
    ordinal: 1,
    type: "notification",
    status: "completed",
    source: message.notification!.source,
    outcome: message.notification!.outcome,
    summary: message.notification!.summary,
    startedAt: message.createdAt,
    completedAt: message.createdAt,
    updatedAt: message.createdAt,
  }) as unknown as OrchestrationV2TurnItem;

interface Turn {
  readonly run: OrchestrationV2Run;
  readonly starter: OrchestrationV2ConversationMessage;
  readonly reply: OrchestrationV2ConversationMessage;
}

const turn = (
  name: string,
  ordinal: number,
  starter: (runId: RunId, offsetMs: number) => OrchestrationV2ConversationMessage,
  reply: string,
  fields: Partial<OrchestrationV2Run> = {},
): Turn => {
  const runId = RunId.make(`run:owner-bg:${name}`);
  const offsetMs = ordinal * 60_000;
  const message = starter(runId, offsetMs);
  return {
    run: makeRun(runId, ordinal, message.id, {
      completedAt: at(offsetMs + 30_000),
      ...fields,
    }),
    starter: message,
    reply: makeMessage(
      MessageId.make(`msg:owner-bg:${name}:reply`),
      runId,
      "assistant",
      reply,
      offsetMs + 30_000,
    ),
  };
};

const observe = Effect.fnUntraced(function* (turns: ReadonlyArray<Turn>) {
  const sql = yield* SqlClient.SqlClient;
  const runs = turns.map((entry) => entry.run);
  const messages = turns.flatMap((entry) => [entry.starter, entry.reply]);
  yield* seedProjectionTables(sql, { runs, messages });
  const store = makeMemoryProjectionStore({
    runs,
    messages,
    turnItems: turns.flatMap((entry) => [
      entry.starter.notification === undefined
        ? makeUserItem(entry.starter, 1)
        : wakeItem(entry.starter),
      makeAssistantItem(entry.reply, 2),
    ]),
    botConfig: { enabled: true, muteChildren: false },
  });
  const serverChatRuns = new Set(
    yield* readNukoChatRunIds(
      sql,
      botId,
      runs.map((run) => run.id),
    ),
  );
  const clientChatRuns = botChatRunIds({
    messages,
    runs,
    nukoChatRunIds: [...serverChatRuns],
  });
  return Effect.fnUntraced(function* (entry: Turn) {
    const replies = yield* nukoLoadRunHumanReplies(
      store as never,
      botId,
      entry.run.id,
      entry.starter,
    );
    const messaged = yield* nukoMessaged(store as never, botId, entry.run.id, entry.starter);
    return {
      inServerChat: serverChatRuns.has(entry.run.id),
      inClientChat: clientChatRuns.has(entry.run.id),
      replies: replies.map((reply) => reply.text),
      priority: messaged.nukoBotChain.messagedPriority,
    };
  });
});

const ownerTurn = turn(
  "owner",
  1,
  (runId, offsetMs) =>
    makeMessage(
      MessageId.make("msg:owner-bg:owner"),
      runId,
      "user",
      "Let's explore Stripe Connect",
      offsetMs,
      { createdBy: "user", creationSource: "web" },
    ),
  "A research agent is reading Stripe's current docs now.",
);

it.layer(Layer.fresh(SqlitePersistence.layerMemory))(
  "replies from background work the owner asked for",
  (it) => {
    // Regression for #117
    it.effect(
      "#117 shows the owner the turn his background work's ending wakes, and its follow-up",
      () =>
        Effect.gen(function* () {
          const result = turn(
            "result",
            2,
            (runId, offsetMs) =>
              wake(
                "msg:owner-bg:result",
                runId,
                offsetMs,
                ended('Subagent "Research Stripe Connect facts" finished'),
              ),
            "I've rewritten the handout around Stripe Connect.",
            { backgroundContinuationOfRunId: ownerTurn.run.id },
          );
          const followUp = turn(
            "follow-up",
            3,
            (runId, offsetMs) =>
              wake("msg:owner-bg:follow-up", runId, offsetMs, {
                source: { kind: "command" },
                outcome: "failed",
                summary: 'Command "pricing check" failed',
              }),
            "The pricing check failed, so the fees on the handout are from Stripe's docs.",
            { backgroundContinuationOfRunId: result.run.id },
          );
          const seen = yield* observe([ownerTurn, result, followUp]);

          for (const entry of [result, followUp]) {
            const shown = yield* seen(entry);
            assert.isTrue(shown.inServerChat);
            assert.isTrue(shown.inClientChat);
            assert.deepEqual(shown.replies, [entry.reply.text]);
            assert.strictEqual(shown.priority, "reply");
          }
        }),
    );

    // Regression for #117
    it.effect("#117 keeps turns from watches, routines and progress updates private", () =>
      Effect.gen(function* () {
        const progress = turn(
          "progress",
          2,
          (runId, offsetMs) =>
            wake("msg:owner-bg:progress", runId, offsetMs, {
              source: { kind: "monitor" },
              outcome: "updated",
              summary: 'Monitor "deploy log" reported new output',
            }),
          "The deploy is still running.",
          { backgroundContinuationOfRunId: ownerTurn.run.id },
        );
        const watch = turn(
          "watch",
          3,
          (runId, offsetMs) =>
            makeMessage(
              MessageId.make("msg:owner-bg:watch"),
              runId,
              "user",
              "Watch update: your worker finished.",
              offsetMs,
              {
                createdBy: "agent",
                creationSource: "server",
                notification: ended('Worker "Fix the invoice page" finished'),
              },
            ),
          "The invoice worker is done; nothing for Alex yet.",
        );
        const routine = turn(
          "routine",
          4,
          (runId, offsetMs) =>
            makeMessage(
              MessageId.make("routine-wake:mail:1"),
              runId,
              "user",
              "Routine Mail watch needs attention",
              offsetMs,
              {
                createdBy: "agent",
                creationSource: "server",
                scheduledTaskId: "scheduled-task:mail" as never,
              },
            ),
          "One receipt, nothing Alex needs.",
        );
        const seen = yield* observe([ownerTurn, progress, watch, routine]);

        for (const entry of [progress, watch, routine]) {
          const shown = yield* seen(entry);
          assert.isFalse(shown.inServerChat, entry.run.id);
          assert.isFalse(shown.inClientChat, entry.run.id);
          assert.deepEqual(shown.replies, [], entry.run.id);
          assert.isNull(shown.priority, entry.run.id);
        }
      }),
    );

    // Regression for #117
    it.effect("#117 keeps the turn private when the background work began in a private turn", () =>
      Effect.gen(function* () {
        const routine = turn(
          "private-routine",
          1,
          (runId, offsetMs) =>
            makeMessage(
              MessageId.make("routine-wake:sentry:1"),
              runId,
              "user",
              "Routine Sentry watch needs attention",
              offsetMs,
              {
                createdBy: "agent",
                creationSource: "server",
                scheduledTaskId: "scheduled-task:sentry" as never,
              },
            ),
          "Started a subagent to read the Sentry issue.",
        );
        const routineResult = turn(
          "private-routine-result",
          2,
          (runId, offsetMs) =>
            wake(
              "msg:owner-bg:private-routine-result",
              runId,
              offsetMs,
              ended('Subagent "Read the Sentry issue" finished'),
            ),
          "The Sentry issue is a known flake; nothing for Alex.",
          { backgroundContinuationOfRunId: routine.run.id },
        );
        const seen = yield* observe([routine, routineResult]);

        const shown = yield* seen(routineResult);
        assert.isFalse(shown.inServerChat);
        assert.isFalse(shown.inClientChat);
        assert.deepEqual(shown.replies, []);
        assert.isNull(shown.priority);
      }),
    );
  },
);
