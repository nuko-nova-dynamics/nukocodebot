import { assert, it } from "@effect/vitest";
import {
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { makeNukoBotProgress } from "./botProgress.ts";

const botId = ThreadId.make("bot-ada");
const peerId = ThreadId.make("bot-miami");
const workerId = ThreadId.make("worker-1");
const runId = RunId.make("run-1");

let count = 0;
const assistantSays = (
  threadId: ThreadId,
  text: string,
  streaming = false,
  id?: MessageId,
): OrchestrationV2DomainEvent => {
  count += 1;
  return {
    type: "message.updated",
    threadId,
    payload: {
      id: id ?? MessageId.make(`message-${count}`),
      threadId,
      runId,
      nodeId: null,
      role: "assistant",
      text,
      attachments: [],
      streaming,
      createdAt: DateTime.makeUnsafe(count),
      updatedAt: DateTime.makeUnsafe(count),
    },
  } as unknown as OrchestrationV2DomainEvent;
};

const world = (
  turnItems: ReadonlyArray<OrchestrationV2TurnItem> = [],
  extra?: {
    readonly turnItemsByRun?: Readonly<Record<string, ReadonlyArray<OrchestrationV2TurnItem>>>;
    readonly runs?: ReadonlyArray<{
      readonly id: RunId;
      readonly restartContinuationOfRunId?: RunId;
    }>;
  },
) => {
  const dispatched: Array<{ readonly nukoBotChain: unknown }> = [];
  let progress: { runId: RunId; text: string } | undefined;
  let currentTurnItems = turnItems;
  const progressOf = makeNukoBotProgress(
    {
      dispatch: (command: { nukoBotChain: { progress: typeof progress | null } }) =>
        Effect.sync(() => {
          dispatched.push(command);
          progress = command.nukoBotChain.progress ?? undefined;
        }),
    } as never,
    {
      findThread: (threadId: ThreadId) =>
        Effect.sync(() => ({
          botConfig:
            threadId === botId
              ? { enabled: true, muteChildren: false, ...(progress ? { progress } : {}) }
              : null,
          lineage: { parentThreadId: null },
        })),
      getThreadRecords: (
        _threadId: ThreadId,
        fields: ReadonlyArray<string>,
        filter?: { readonly runIds?: ReadonlyArray<RunId>; readonly turnItemRunId?: RunId },
      ) =>
        Effect.sync(() => {
          if (fields[0] === "runs") {
            return {
              runs: (extra?.runs ?? []).filter(
                (run) => filter?.runIds === undefined || filter.runIds.includes(run.id),
              ),
            };
          }
          if (
            filter?.turnItemRunId !== undefined &&
            extra?.turnItemsByRun?.[filter.turnItemRunId] !== undefined
          ) {
            return { turnItems: extra.turnItemsByRun[filter.turnItemRunId]! };
          }
          return { turnItems: currentTurnItems };
        }),
    } as never,
  );
  return {
    dispatched,
    progress: progressOf,
    setTurnItems: (next: ReadonlyArray<OrchestrationV2TurnItem>) => {
      currentTurnItems = next;
    },
  };
};

it.effect(
  "puts a Bot's latest finished progress line on its config once, and clears it on settle",
  () =>
    Effect.gen(function* () {
      const { dispatched, progress } = world();
      yield* progress.onEvent(
        assistantSays(botId, "Reading the logs.\n\nChecking the **build**", true),
      );
      yield* progress.onEvent(assistantSays(workerId, "Running the tests."));
      yield* progress.onEvent(assistantSays(botId, "Reading the logs.\n\nChecking the **build**"));
      yield* progress.onEvent(assistantSays(botId, "Checking the build"));
      // A line that looks like a secret never reaches the config every client receives.
      yield* progress.onEvent(assistantSays(botId, "Using token ghp_abcdefghijklmnopqrstuvwx"));
      yield* progress.onRunSettled({ type: "thread.run_settled", threadId: botId, runId });
      yield* progress.onRunSettled({ type: "thread.run_settled", threadId: botId, runId });
      assert.deepStrictEqual(
        dispatched.map((command) => command.nukoBotChain),
        [{ progress: { runId, text: "Checking the build" } }, { progress: null }],
      );
    }),
);

it.effect("keeps Bot-to-Bot DM, group chat, and peer-steered replies off progress", () =>
  Effect.gen(function* () {
    const peerItem = {
      id: TurnItemId.make("item-peer"),
      type: "user_message",
      messageId: MessageId.make("peer-1"),
      threadId: botId,
      runId,
      ordinal: 1,
      status: "completed",
      createdBy: "agent",
      senderThreadId: peerId,
      text: "Check my mail watch.",
    } as unknown as OrchestrationV2TurnItem;
    const { dispatched, progress, setTurnItems } = world([peerItem]);
    yield* progress.onEvent(assistantSays(botId, "Nothing needs doing on my side either."));
    assert.deepStrictEqual(dispatched, []);

    // Named group chat turns stay out of progress as well.
    setTurnItems([
      {
        id: TurnItemId.make("item-group"),
        type: "user_message",
        messageId: MessageId.make("group-1"),
        threadId: botId,
        runId,
        ordinal: 1,
        status: "completed",
        createdBy: "agent",
        nukoBotGroup: { groupId: "life-chat", groupName: "Life chat", hop: 0 },
        text: "Dinner plans?",
      } as unknown as OrchestrationV2TurnItem,
    ]);
    yield* progress.onEvent(assistantSays(botId, "Replying in Life chat."));
    assert.deepStrictEqual(dispatched, []);

    // A human-started run writes progress until a peer steer takes over the segment.
    const humanItem = {
      id: TurnItemId.make("item-human"),
      type: "user_message",
      messageId: MessageId.make("human-1"),
      threadId: botId,
      runId,
      ordinal: 1,
      status: "completed",
      createdBy: "user",
      text: "Status?",
    } as unknown as OrchestrationV2TurnItem;
    setTurnItems([humanItem]);
    yield* progress.onEvent(assistantSays(botId, "Checking staging."));
    setTurnItems([humanItem, { ...peerItem, ordinal: 3 }]);
    yield* progress.onEvent(assistantSays(botId, "Peer-only answer."));
    assert.deepStrictEqual(
      dispatched.map((command) => command.nukoBotChain),
      [{ progress: { runId, text: "Checking staging." } }],
    );
  }),
);

it.effect(
  "suppresses progress for restart continuations of peer runs and nuko-bot-reply watch notifications",
  () =>
    Effect.gen(function* () {
      const peerOriginRunId = RunId.make("run-peer-origin");
      const resumed = world([], {
        runs: [{ id: runId, restartContinuationOfRunId: peerOriginRunId }, { id: peerOriginRunId }],
        turnItemsByRun: {
          [runId]: [
            {
              id: TurnItemId.make("item-restart"),
              type: "notification",
              threadId: botId,
              runId,
              ordinal: 1,
              status: "completed",
              source: { kind: "system" },
              outcome: "updated",
              summary: "T3 Code restarted and resumed this turn",
            } as unknown as OrchestrationV2TurnItem,
          ],
          [peerOriginRunId]: [
            {
              id: TurnItemId.make("item-peer-origin"),
              type: "user_message",
              messageId: MessageId.make("peer-origin"),
              threadId: botId,
              runId: peerOriginRunId,
              ordinal: 1,
              status: "completed",
              createdBy: "agent",
              senderThreadId: peerId,
              text: "Check my mail watch.",
            } as unknown as OrchestrationV2TurnItem,
          ],
        },
      });
      yield* resumed.progress.onEvent(assistantSays(botId, "Resumed peer work."));
      assert.deepStrictEqual(resumed.dispatched, []);

      // `replyToSender` broader-mode watch update carries `nuko-bot-reply:` in its turn item id.
      const watchReply = world([
        {
          id: TurnItemId.make(`turn-item:message:nuko-bot-reply%3A${peerOriginRunId}%3A${botId}`),
          type: "notification",
          threadId: botId,
          runId,
          ordinal: 1,
          status: "completed",
          source: { kind: "system" },
          outcome: "updated",
          summary: "Miami Web AI answered",
        } as unknown as OrchestrationV2TurnItem,
      ]);
      yield* watchReply.progress.onEvent(assistantSays(botId, "Processing peer answer."));
      assert.deepStrictEqual(watchReply.dispatched, []);
    }),
);

it.effect(
  "records short tool status phrases on running tool turn items without leaking bodies",
  () =>
    Effect.gen(function* () {
      const { dispatched, progress } = world();
      const toolEvent = (
        id: string,
        status: "running" | "completed",
        toolName: string,
        input: unknown,
      ): OrchestrationV2DomainEvent =>
        ({
          type: "turn-item.updated",
          threadId: botId,
          payload: {
            id: TurnItemId.make(id),
            type: "dynamic_tool",
            threadId: botId,
            runId,
            ordinal: 2,
            status,
            title: null,
            toolName,
            input,
            updatedAt: DateTime.makeUnsafe(++count),
          },
        }) as unknown as OrchestrationV2DomainEvent;

      yield* progress.onEvent(
        toolEvent("item-1", "running", "mcp__t3-code__pull_request_read", { number: 512 }),
      );
      yield* progress.onEvent(
        toolEvent("item-1", "completed", "mcp__t3-code__pull_request_read", { number: 512 }),
      );
      yield* progress.onEvent(
        toolEvent("item-2", "running", "mcp__behest__postmaster", {
          args: ["behest", "draft", "create", "--text=Private mail body"],
        }),
      );
      yield* progress.onEvent(
        toolEvent("item-3", "running", "mcp__t3-code__t3_bot_message", {
          bot: "Scout",
          message: "secret",
        }),
      );

      assert.deepStrictEqual(
        dispatched.map((item) => item.nukoBotChain),
        [
          { progress: { runId, text: "Reading PR #512" } },
          { progress: { runId, text: "Drafting a reply" } },
          { progress: { runId, text: "Messaging Scout" } },
        ],
      );
    }),
);
