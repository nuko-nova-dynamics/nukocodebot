/** Shared fixtures for botChatLine.test.ts and its moved regression tests. */
import { MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { applyNukoBotChainUpdate, type NukoBotChainUpdate } from "@t3tools/contracts/nuko";
import type { NukoBotQuestion } from "@t3tools/contracts/nuko/botChat";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { makeNukoBotChatLine } from "./botChatLine.ts";

export const botId = ThreadId.make("bot-ada");

export const workerId = ThreadId.make("worker-1");

export const runId = RunId.make("run-2");

export const firstRunId = RunId.make("run-1");

export const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

export const userItem = (
  id: string,
  at: number,
  text: string,
  fields: Record<string, unknown> = {},
): OrchestrationV2TurnItem =>
  ({
    id: TurnItemId.make(`item-${id}`),
    type: "user_message",
    messageId: MessageId.make(id),
    threadId: botId,
    runId,
    nodeId: null,
    text,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    inputIntent: "steer",
    status: "completed",
    startedAt: DateTime.makeUnsafe(at),
    updatedAt: DateTime.makeUnsafe(at),
    ...fields,
  }) as unknown as OrchestrationV2TurnItem;

export const assistantItem = (
  id: string,
  at: number,
  text: string,
  fields: Record<string, unknown> = {},
): OrchestrationV2TurnItem =>
  ({
    id: TurnItemId.make(`item-${id}`),
    type: "assistant_message",
    messageId: MessageId.make(id),
    threadId: botId,
    runId,
    nodeId: null,
    text,
    streaming: false,
    status: "completed",
    startedAt: DateTime.makeUnsafe(at),
    completedAt: DateTime.makeUnsafe(at),
    updatedAt: DateTime.makeUnsafe(at),
    ...fields,
  }) as unknown as OrchestrationV2TurnItem;

export const notificationItem = (
  id: string,
  at: number,
  summary: string,
  fields: Record<string, unknown> = {},
): OrchestrationV2TurnItem =>
  ({
    id: TurnItemId.make(`item-${id}`),
    type: "notification",
    threadId: botId,
    runId,
    nodeId: null,
    status: "completed",
    source: { kind: "system" },
    outcome: "updated",
    summary,
    startedAt: DateTime.makeUnsafe(at),
    completedAt: DateTime.makeUnsafe(at),
    updatedAt: DateTime.makeUnsafe(at),
    ...fields,
  }) as unknown as OrchestrationV2TurnItem;

export const sendItem = (id: string, at: number, message: string): OrchestrationV2TurnItem =>
  ({
    id: TurnItemId.make(id),
    type: "dynamic_tool",
    status: "completed",
    threadId: botId,
    runId,
    toolName: "mcp__t3-code__send_to_user",
    output: { sentMessage: message },
    startedAt: DateTime.makeUnsafe(at),
    completedAt: DateTime.makeUnsafe(at),
    updatedAt: DateTime.makeUnsafe(at),
  }) as unknown as OrchestrationV2TurnItem;

export const updated = (item: OrchestrationV2TurnItem): OrchestrationV2DomainEvent =>
  ({ type: "turn-item.updated", threadId: item.threadId, payload: item }) as never;

export const settled = { type: "thread.run_settled", threadId: botId, runId };

/** One Bot and one worker; `turnItems` and `replies` are what the store holds for `runId`. */
export const world = (
  input: {
    readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly turnItemsByRun?: Readonly<Record<string, ReadonlyArray<OrchestrationV2TurnItem>>>;
    readonly runs?: ReadonlyArray<{
      readonly id: RunId;
      readonly ordinal: number;
      readonly userMessageId?: MessageId;
      readonly restartContinuationOfRunId?: RunId;
      readonly nukoVisibility?: "private" | "owner_final_only" | "owner";
      readonly backgroundContinuationOfRunId?: RunId;
      readonly requestedAt?: DateTime.Utc;
      readonly startedAt?: DateTime.Utc | null;
      readonly completedAt?: DateTime.Utc | null;
    }>;
    readonly replies?: ReadonlyArray<{ readonly at: number; readonly text: string }>;
    readonly activeRunId?: RunId | null;
    readonly initialChatLine?: {
      readonly at: string;
      readonly text?: string;
      readonly byUser?: true;
    };
    readonly initialMessagedAt?: string;
    readonly initialMessagePreview?: string;
    readonly seenCommandIds?: ReadonlySet<string>;
    readonly cards?: ReadonlyArray<NukoBotQuestion>;
  } = {},
) => {
  const lines: Array<unknown> = [];
  const seen = new Set<string>(input.seenCommandIds);
  let config: Record<string, unknown> = {
    enabled: true,
    muteChildren: false,
    ...(input.initialChatLine === undefined ? {} : { chatLine: input.initialChatLine }),
    ...(input.initialMessagedAt === undefined ? {} : { messagedAt: input.initialMessagedAt }),
    ...(input.initialMessagePreview === undefined
      ? {}
      : { messagePreview: input.initialMessagePreview }),
  };
  const reactor = makeNukoBotChatLine(
    {
      dispatch: (command: {
        commandId: string;
        botMessagedAt?: string;
        nukoBotChain: NukoBotChainUpdate;
      }) =>
        Effect.sync(() => {
          // Simulate orchestrator receipt deduplication: repeated commandIds are no-ops.
          if (seen.has(command.commandId)) return;
          seen.add(command.commandId);
          if (command.nukoBotChain.chatLine !== undefined)
            lines.push(command.nukoBotChain.chatLine);
          config = applyNukoBotChainUpdate(config, command.nukoBotChain);
        }),
    } as never,
    {
      findThread: (threadId: ThreadId) =>
        Effect.sync(() => ({
          botConfig: threadId === botId ? config : null,
          lineage: { parentThreadId: null },
        })),
      listBots: () => Effect.succeed([{ threadId: botId, title: "Ada" }]),
      getThreadShell: () =>
        Effect.succeed({ latestRunId: runId, activeRunId: input.activeRunId ?? null }),
      getThreadRecords: (
        _threadId: ThreadId,
        fields: ReadonlyArray<string>,
        filter: {
          readonly runIds?: ReadonlyArray<RunId>;
          readonly latestRunLimit?: number;
          readonly turnItemRunId?: RunId;
        } = {},
      ) =>
        Effect.succeed(
          fields[0] === "runs"
            ? {
                runs: (() => {
                  const filtered = (input.runs ?? [{ id: firstRunId, ordinal: 1 }]).filter(
                    (run) => filter.runIds === undefined || filter.runIds.includes(run.id),
                  );
                  return filter.latestRunLimit === undefined
                    ? filtered
                    : [...filtered]
                        .sort((left, right) => right.ordinal - left.ordinal)
                        .slice(0, filter.latestRunLimit);
                })(),
              }
            : fields[0] === "turnItems"
              ? {
                  turnItems:
                    filter.turnItemRunId !== undefined &&
                    input.turnItemsByRun?.[filter.turnItemRunId] !== undefined
                      ? input.turnItemsByRun[filter.turnItemRunId]!
                      : (input.turnItems ?? []),
                }
              : {
                  messages: (input.replies ?? []).map((reply, index) => ({
                    id: MessageId.make(`reply-${index}`),
                    role: "assistant",
                    text: reply.text,
                    createdAt: DateTime.makeUnsafe(reply.at),
                  })),
                },
        ),
    } as never,
    (questionId) => Effect.succeed(input.cards?.find((card) => card.questionId === questionId)),
  );
  return { lines, reactor, config: () => config };
};
