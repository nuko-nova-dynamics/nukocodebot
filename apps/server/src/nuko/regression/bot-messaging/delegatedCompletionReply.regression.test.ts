import { assert, it } from "@effect/vitest";
import { MessageId, ScheduledTaskId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { botChatRunIds } from "@t3tools/contracts/bots";
import type { NukoBotChainUpdate } from "@t3tools/contracts/nuko";
import type {
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as BotService from "../../../bots/BotService.ts";
import { bot as botConfig, recoverEnds, setupWorker } from "../../../bots/BotService.testkit.ts";
import { provideBots } from "../../../bots/BotTestkit.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import { makeNukoBotChatLine } from "../../botChatLine.ts";
import {
  botId,
  makeAssistantItem,
  makeMemoryProjectionStore,
  makeMessage,
  seedProjectionTables,
} from "../../notifications/durableBotReplies.testkit.ts";
import { nukoLoadRunHumanReplies, nukoMessaged } from "../../notifications/messagedKind.ts";
import {
  makeNukoUserDeliveryProcessor,
  nukoStageUserDeliveries,
} from "../../notifications/userDeliveryOutbox.ts";
import { readNukoChatRunIds } from "../../nukoChatRunIds.ts";

const routine = {
  createdBy: "agent",
  creationSource: "server",
  scheduledTaskId: ScheduledTaskId.make("scheduled-task:hotels"),
} as const;

const delegates = (
  bot: ThreadId,
  child: ThreadId,
  task: string,
  result: string,
): ReadonlyArray<Steps> => [
  Story.when(Thread.delegate(bot, task, { as: child, completionWake: "always" })),
  Story.turnStarts(child),
  Story.emit(Provider.turnCompleted(bot)),
  Story.emit(Provider.assistantMessage(child, result)),
  Story.emit(Provider.turnCompleted(child)),
  Story.turnStarts(bot, new RegExp(result)),
];

const continuesWithThreadSend = (
  bot: ThreadId,
  child: ThreadId,
  task: string,
  result: string,
): ReadonlyArray<Steps> => [
  Story.when(
    Thread.send(child, task, { createdBy: "agent", creationSource: "mcp", senderThreadId: bot }),
  ),
  Story.turnStarts(child),
  Story.emit(Provider.turnCompleted(bot)),
  Story.emit(Provider.assistantMessage(child, result)),
  Story.emit(Provider.turnCompleted(child)),
  Story.turnStarts(bot, new RegExp(result)),
];

const startsTurn = (bot: ThreadId, prompt: string): ReadonlyArray<Steps> => [
  Story.when(Thread.create(bot, { bot: true }), Thread.send(bot, prompt)),
  Story.turnStarts(bot),
];

const replies = (bot: ThreadId, text: string): ReadonlyArray<Steps> => [
  Story.emit(Provider.assistantMessage(bot, text)),
  Story.emit(Provider.turnCompleted(bot)),
];

const recordsOf = Effect.fnUntraced(function* (
  bot: ThreadId,
  name: string,
  ...steps: ReadonlyArray<Steps>
) {
  let recorded: OrchestrationV2ThreadProjection | undefined;
  yield* Story.make({ name })(
    ...steps,
    Story.projection(bot, (projection) => {
      recorded = projection;
    }),
  );
  return recorded!;
});

const shownFor = Effect.fnUntraced(function* (
  projection: OrchestrationV2ThreadProjection,
  reply: string,
) {
  const { runs, messages, turnItems } = projection;
  const run = runs.find((candidate) =>
    messages.some((message) => message.runId === candidate.id && message.text === reply),
  )!;
  const starter = messages.find((message) => message.id === run.userMessageId)!;
  const sql = yield* SqlClient.SqlClient;
  yield* seedProjectionTables(sql, { runs, messages });
  const store = makeMemoryProjectionStore({
    runs,
    messages,
    turnItems,
    botConfig: { enabled: true, muteChildren: false },
  });
  const messaged = yield* nukoMessaged(store as never, botId, run.id, starter);
  let previewLine = null as string | null;
  yield* makeNukoBotChatLine(
    {
      dispatch: (command: { readonly nukoBotChain: NukoBotChainUpdate }) =>
        Effect.sync(() => {
          previewLine = command.nukoBotChain.chatLine?.text ?? null;
        }),
    } as never,
    { ...store, findThread: store.getThreadShell } as never,
  ).onRunSettled({ type: "thread.run_settled", threadId: botId, runId: run.id });
  return {
    inServerChat: (yield* readNukoChatRunIds(sql, botId, [run.id])).includes(run.id),
    inClientChat: botChatRunIds(projection).has(run.id),
    notified: (yield* nukoLoadRunHumanReplies(store as never, botId, run.id, starter)).map(
      ({ text }) => text,
    ),
    priority: messaged.nukoBotChain.messagedPriority,
    previewLine,
  };
});

const shown = (reply: string) => ({
  inServerChat: true,
  inClientChat: true,
  notified: [reply],
  priority: "reply" as const,
  previewLine: reply,
});

const hidden = {
  inServerChat: false,
  inClientChat: false,
  notified: [],
  priority: null,
  previewLine: null,
};

it.layer(Layer.fresh(SqlitePersistence.layerMemory))(
  "the reply of a turn that a finished delegated task started",
  (it) => {
    // Regression for #245
    it.effect("#245 reaches the owner when his turn delegated the work, and down the chain", () =>
      Effect.gen(function* () {
        const bot = Thread.ref("bot-hotels");
        const records = yield* recordsOf(
          bot,
          "owner-delegates",
          ...startsTurn(bot, "Compare the two hotels"),
          ...delegates(bot, Thread.ref("prices"), "Read the prices", "PRICES_READ"),
          Story.emit(Provider.assistantMessage(bot, "The Palm is cheaper.")),
          ...delegates(bot, Thread.ref("parking"), "Read the parking rules", "PARKING_READ"),
          ...replies(bot, "Only the Palm has parking."),
        );
        assert.deepEqual(
          yield* shownFor(records, "The Palm is cheaper."),
          shown("The Palm is cheaper."),
        );
        assert.deepEqual(
          yield* shownFor(records, "Only the Palm has parking."),
          shown("Only the Palm has parking."),
        );
      }),
    );

    // Regression for #245
    it.effect(
      "#245 follows the turn that sent the child its work, not the one that created it",
      () =>
        Effect.gen(function* () {
          const bot = Thread.ref("bot-hotels");
          const child = Thread.ref("prices");
          const records = yield* recordsOf(
            bot,
            "child-continued",
            Story.when(
              Thread.create(bot, { bot: true }),
              Thread.send(bot, "Check the hotel prices", routine),
            ),
            Story.turnStarts(bot),
            ...delegates(bot, child, "Read the prices", "PRICES_READ"),
            ...replies(bot, "No price changed."),
            Story.when(Thread.send(bot, "Does either have a pool?")),
            Story.turnStarts(bot),
            ...continuesWithThreadSend(bot, child, "Look for a pool", "POOL_FOUND"),
            ...replies(bot, "The Palm has a pool."),
            Story.when(Thread.send(bot, "Check the hotel prices again", routine)),
            Story.turnStarts(bot),
            ...continuesWithThreadSend(bot, child, "Read the prices again", "PRICES_REREAD"),
            ...replies(bot, "Still no change."),
          );
          assert.deepEqual(yield* shownFor(records, "No price changed."), hidden);
          assert.deepEqual(
            yield* shownFor(records, "The Palm has a pool."),
            shown("The Palm has a pool."),
          );
          assert.deepEqual(yield* shownFor(records, "Still no change."), hidden);
        }),
    );

    // Regression for #245
    it.effect("#245 notifies once when the turn ends, and never for one that ended before", () =>
      Effect.gen(function* () {
        const bot = Thread.ref("bot-hotels");
        const { runs, messages, turnItems } = yield* recordsOf(
          bot,
          "delivery",
          ...startsTurn(bot, "Compare the two hotels"),
          ...delegates(bot, Thread.ref("prices"), "Read the prices", "PRICES_READ"),
          ...replies(bot, "The Palm is cheaper."),
        );
        const ended = runs.at(-1)!;
        const sql = yield* SqlClient.SqlClient;
        const store = makeMemoryProjectionStore({
          runs,
          messages,
          turnItems,
          botConfig: { enabled: true, muteChildren: false },
        });
        const messagedAt: Array<string> = [];
        const processor = makeNukoUserDeliveryProcessor({
          sql,
          engine: {
            dispatch: (command: { readonly botMessagedAt?: string }) =>
              Effect.sync(() => {
                if (command.botMessagedAt !== undefined) messagedAt.push(command.botMessagedAt);
              }),
          } as never,
          projections: store as never,
        });
        const completes = nukoStageUserDeliveries(sql, [
          {
            event: { type: "run.updated", threadId: botId, payload: ended },
          } as unknown as OrchestrationV2StoredEvent,
        ]);

        yield* seedProjectionTables(sql, { runs, messages });
        yield* completes;
        yield* processor.flush();
        assert.deepEqual(messagedAt, []);

        yield* seedProjectionTables(sql, {
          runs: runs.with(ended.ordinal - 1, { ...ended, status: "running", completedAt: null }),
          messages,
        });
        yield* completes;
        yield* processor.flush();
        yield* processor.flush();
        assert.lengthOf(messagedAt, 1);
      }),
    );
  },
);

// Regression for #245
it.effect("#245 a restart does not report a reply from before it as new", () => {
  const { orchestration, worker: thread, record } = setupWorker();
  thread.botConfig = botConfig;
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    const asked = yield* record(1, "owner", "Reading the prices.");
    const ended = yield* record(2, "delegated", "The Palm is cheaper.");
    const turn = orchestration.workerRuns.get(ended.runId)!;
    turn.messages = turn.messages.map((message) =>
      message.delegatedCompletion === undefined
        ? message
        : {
            ...message,
            delegatedCompletion: { ...message.delegatedCompletion, parentRunId: asked.runId },
          },
    );
    turn.turnItems = [
      makeAssistantItem(
        makeMessage(MessageId.make("palm"), ended.runId, "assistant", "The Palm is cheaper.", 0),
        1,
      ),
    ];
    const reports = () =>
      orchestration.dispatched.filter(
        (command) =>
          command.type === "thread.metadata.update" && command.botMessagedAt !== undefined,
      ).length;

    const otherWorkEndsAfterRestart = () => {
      thread.pendingBackgroundTasks = [];
    };
    otherWorkEndsAfterRestart();
    yield* recoverEnds(bots);
    assert.strictEqual(reports(), 0);
    yield* bots.handleMilestone(ended);
    assert.strictEqual(reports(), 1);
  }).pipe(provideBots(orchestration));
});
