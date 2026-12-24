import {
  EventId,
  nukoIsBot,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ModelSelection,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { nukoWithQuotedMentions } from "@t3tools/shared/nuko/typedSkills";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { SqlClient } from "effect/sql/SqlClient";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { queuedRunsInDeliveryOrder } from "../orchestration-v2/QueuedRunOrder.ts";
import { nukoAskerKey, nukoIsHandoff } from "./botChat/sharedTurn.ts";
import { nukoCopyBotTurn } from "./botTurnNote.ts";
import { orderBehindMessages } from "./constitution/carriedOrder.ts";
import { formatOwnerTime } from "./dayReview/time.ts";
import type { LineageTaskGrant } from "./constitution/lineage.ts";
import { isPrivateText } from "./memory/privateText.ts";
import { nukoMessagePrompt } from "./messageSkills.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";

type Message = OrchestrationV2ConversationMessage;
type Run = OrchestrationV2Run;
type UserItem = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;
type Queue = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "messages" | "nodes" | "attempts"
>;

const ROOM_FOR_NOTES_PER_MESSAGE = 2_000;
const STARTS_LIKE_A_COMMAND = /^\s*[/\p{Sc}]/u;

const senderOf = (message: Pick<Message, "senderThreadId" | "linkedSender">) =>
  message.linkedSender === undefined
    ? nukoAskerKey(message.senderThreadId ?? "")
    : nukoAskerKey(message.linkedSender.threadId, message.linkedSender.environmentId);

const answersTheBot = (threadId: ThreadId, { nukoAskingRuns }: Message) =>
  nukoAskingRuns?.some(({ botThreadId }) => botThreadId === threadId) === true;

const isSentByAnotherThread = (threadId: ThreadId, message: Message) =>
  message.role === "user" &&
  message.createdBy === "agent" &&
  message.creationSource === "mcp" &&
  (message.linkedSender !== undefined ||
    (message.senderThreadId !== undefined && message.senderThreadId !== threadId)) &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined &&
  message.scheduledTaskId === undefined &&
  message.idleCompaction === undefined &&
  message.nukoBotGroup === undefined &&
  message.nukoReminderOwnerBotId === undefined &&
  message.context?.guest === undefined;

const mayShareATurn = (threadId: ThreadId, run: Run, message: Message) =>
  isSentByAnotherThread(threadId, message) &&
  !answersTheBot(threadId, message) &&
  !isPrivateText(message.text) &&
  (run.nukoVisibility ?? "private") === "private" &&
  run.nukoAutoBotReply !== true &&
  run.nukoHolder === undefined &&
  run.freshContext !== true &&
  run.outputSchema === undefined;

const nothingPasses = (message: Message) =>
  nukoIsOwnerMessage(message) || STARTS_LIKE_A_COMMAND.test(message.text);

const authorityKey = (message: Message, order: LineageTaskGrant | undefined) => {
  const turn = message.nukoBotTurn ?? message.linkedSender?.nukoBotTurn;
  const { bot: _bot, unattested: _unattested, ownerMessage: _words, ...fromTheOwner } = turn ?? {};
  return JSON.stringify([
    order ?? null,
    Object.keys(fromTheOwner).length === 0 ? null : [senderOf(message), fromTheOwner],
  ]);
};

const authorityOf = (sql: SqlClient, threadId: ThreadId, message: Message) =>
  orderBehindMessages(sql, threadId, [message]).pipe(
    Effect.map((order) => authorityKey(message, order)),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not tell what stands behind a message, so it gets its own turn.", {
        messageId: message.id,
        cause,
      }).pipe(Effect.as(`unknown:${message.id}`)),
    ),
  );

interface NukoAlong {
  readonly run: Run;
  readonly message: Message;
}

export const nukoMessagesAlong = Effect.fn("Nuko.messagesAlong")(function* (
  sql: SqlClient,
  queue: Queue,
  starting: { readonly run: Run; readonly message: Message },
  modelOf: (run: Run) => ModelSelection,
) {
  const { thread } = queue;
  if (
    !nukoIsBot(thread) ||
    STARTS_LIKE_A_COMMAND.test(starting.message.text) ||
    !mayShareATurn(thread.id, starting.run, starting.message)
  )
    return [];
  const messages = new Map(queue.messages.map((message) => [message.id, message]));
  const authority = yield* authorityOf(sql, thread.id, starting.message);
  const waitsBehind = new Set<string>();
  const along: Array<NukoAlong> = [];
  let characters = starting.message.text.length + ROOM_FOR_NOTES_PER_MESSAGE;
  let attachments = starting.message.attachments.length;
  for (const run of queuedRunsInDeliveryOrder(queue)) {
    const message = messages.get(run.userMessageId);
    if (run.id === starting.run.id || message === undefined || run.queueHeld === true) continue;
    if (message.notification !== undefined || message.delegatedCompletion !== undefined) continue;
    if (nothingPasses(message)) break;
    const sender = senderOf(message);
    const fits =
      characters + message.text.length + ROOM_FOR_NOTES_PER_MESSAGE <=
        PROVIDER_SEND_TURN_MAX_INPUT_CHARS &&
      attachments + message.attachments.length <= PROVIDER_SEND_TURN_MAX_ATTACHMENTS;
    if (!fits) break;
    if (
      waitsBehind.has(sender) ||
      !mayShareATurn(thread.id, run, message) ||
      !modelSelectionsEqual(modelOf(run), modelOf(starting.run)) ||
      (yield* authorityOf(sql, thread.id, message)) !== authority
    ) {
      waitsBehind.add(sender);
      continue;
    }
    characters += message.text.length + ROOM_FOR_NOTES_PER_MESSAGE;
    attachments += message.attachments.length;
    along.push({ run, message });
  }
  return along;
});

const cameFromSeveral = (
  messages: ReadonlyArray<Pick<Message, "senderThreadId" | "linkedSender">>,
) => new Set(messages.map(senderOf)).size > 1;

const toldToAnswerEach = <M extends Parameters<typeof nukoIsHandoff>[1]>(
  threadId: ThreadId,
  message: M,
) => (nukoIsHandoff(threadId, message) ? { ...message, nukoAnswerBy: "tool" as const } : message);

const unreadInput = (message: Message) => ({
  createdBy: message.createdBy,
  creationSource: message.creationSource,
  ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
  ...(message.linkedSender === undefined ? {} : { linkedSender: message.linkedSender }),
  ...nukoCopyBotTurn(message),
  id: IdAllocator.derive.userTurnItem({ messageId: message.id }),
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  status: "pending" as const,
  title: null,
  completedAt: null,
  type: "user_message" as const,
  messageId: message.id,
  inputIntent: "promoted_queued_to_steer" as const,
  text: message.text,
  attachments: message.attachments,
  ...(message.context === undefined ? {} : { context: message.context }),
});

export const nukoCameWithTheStart = (item: OrchestrationV2TurnItem | null | undefined): boolean =>
  item?.type === "user_message" &&
  item.inputIntent === "promoted_queued_to_steer" &&
  item.status === "pending" &&
  item.providerTurnId === null;

export const nukoEventsAlong = (
  { thread, nodes, attempts }: Queue,
  starting: { readonly run: Run; readonly message: Message },
  along: ReadonlyArray<NukoAlong>,
  now: DateTime.Utc,
): ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> => {
  if (along.length === 0) return [];
  const threadId = thread.id;
  const several = cameFromSeveral([starting.message, ...along.map(({ message }) => message)]);
  const read = (message: Message): Message => ({
    ...(several ? toldToAnswerEach(threadId, message) : message),
    updatedAt: now,
  });
  const base = {
    threadId,
    providerInstanceId: starting.run.providerInstanceId,
    occurredAt: now,
  };
  const inTheTurn = {
    ...base,
    runId: starting.run.id,
    ...(starting.run.rootNodeId === null ? {} : { nodeId: starting.run.rootNodeId }),
  };
  return [
    ...(several
      ? [{ ...inTheTurn, type: "message.updated" as const, payload: read(starting.message) }]
      : []),
    ...along.flatMap(({ run, message }, index) => {
      const ended = { ...base, runId: run.id };
      const attempt = attempts.find(({ id }) => id === run.activeAttemptId);
      const node = nodes.find(({ id }) => id === run.rootNodeId);
      const over = { status: "cancelled" as const, completedAt: now };
      return [
        {
          ...ended,
          type: "run.updated" as const,
          payload: { ...run, ...over, queuePosition: null },
        },
        ...(attempt === undefined
          ? []
          : [
              {
                ...ended,
                type: "run-attempt.updated" as const,
                payload: { ...attempt, ...over },
              },
            ]),
        ...(node === undefined
          ? []
          : [{ ...ended, type: "node.updated" as const, payload: { ...node, ...over } }]),
        {
          ...inTheTurn,
          type: "message.updated" as const,
          payload: {
            ...read(message),
            runId: starting.run.id,
            nodeId: starting.run.rootNodeId,
          },
        },
        {
          ...inTheTurn,
          type: "turn-item.updated" as const,
          payload: {
            ...unreadInput(message),
            threadId,
            runId: starting.run.id,
            nodeId: starting.run.rootNodeId,
            providerThreadId: starting.run.providerThreadId,
            ordinal: starting.run.ordinal * 100 + 1 + index,
            startedAt: now,
            updatedAt: now,
          },
        },
      ];
    }),
  ];
};

type Store = Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadRecords">;

const nukoUnreadAlong = (store: Store, threadId: ThreadId, runId: RunId) =>
  store
    .getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_message"],
      turnItemStatuses: ["pending"],
      turnItemRunIds: [runId],
    })
    .pipe(
      Effect.map(({ turnItems }) =>
        turnItems
          .flatMap((item): ReadonlyArray<UserItem> =>
            item.type === "user_message" && nukoCameWithTheStart(item) ? [item] : [],
          )
          .toSorted((left, right) => left.ordinal - right.ordinal),
      ),
    );

export const nukoPartsAlong = Effect.fn("Nuko.partsAlong")(function* (
  store: Store,
  threadId: ThreadId,
  runId: RunId,
) {
  const unread = yield* nukoUnreadAlong(store, threadId, runId);
  if (unread.length === 0) return [];
  const { messages } = yield* store.getThreadRecords(threadId, ["messages"], {
    messageIds: unread.map(({ messageId }) => messageId),
  });
  const sentAt = new Map(messages.map(({ id, createdAt }) => [id, createdAt]));
  return unread.map((item) => ({ item, sentAt: sentAt.get(item.messageId) ?? item.updatedAt }));
});

type Part = Pick<
  Message,
  | "createdBy"
  | "creationSource"
  | "senderThreadId"
  | "linkedSender"
  | "text"
  | "attachments"
  | "context"
> &
  Parameters<typeof nukoMessagePrompt>[1] & { readonly sentAt: DateTime.Utc };

export const nukoTogetherPrompt = (
  thread: OrchestrationV2AppThread,
  parts: ReadonlyArray<Part>,
) => {
  const several = cameFromSeveral(parts);
  const bySender = Map.groupBy(parts, senderOf);
  const arrived = `[T3 Code: ${parts.length} messages from ${bySender.size === 1 ? "one thread" : `${bySender.size} threads`} waited for this turn and arrive together. ${several ? "Each thread's messages stand together, oldest first." : "They are in the order they were sent."} Read all of them before you act: a later message replaces what an earlier one of the same thread says about the same thing.]`;
  return nukoWithQuotedMentions((quote) =>
    [
      arrived,
      ...[...bySender.values()].flatMap((sent) =>
        sent.map((part, index) => {
          const place =
            sent.length === 1
              ? ""
              : `, ${index + 1} of ${sent.length} from this thread${index === sent.length - 1 ? ", its newest" : ""}`;
          const said = several
            ? toldToAnswerEach(thread.id, { ...part, role: "user" as const })
            : part;
          return `[T3 Code: sent ${formatOwnerTime(DateTime.formatIso(part.sentAt))}${place}.]\n${nukoMessagePrompt(thread, said, quote)}`;
        }),
      ),
    ].join("\n\n"),
  );
};

export const makeNukoReadWithTheStart = (store: Store) =>
  Effect.fnUntraced(
    function* (events: ReadonlyArray<OrchestrationV2DomainEvent>) {
      const out: Array<OrchestrationV2DomainEvent> = [];
      for (const event of events) {
        out.push(event);
        if (
          event.type !== "provider-turn.updated" ||
          event.runId === undefined ||
          event.payload.promptDropped === true
        )
          continue;
        const unread = yield* nukoUnreadAlong(store, event.threadId, event.runId);
        if (unread.length === 0) continue;
        const { attempts } = yield* store.getThreadRecords(event.threadId, ["attempts"], {
          runIds: [event.runId],
        });
        const attempt = attempts.find(({ id }) => id === event.payload.runAttemptId);
        if (attempt === undefined || attempt.reason === "steering_restart") continue;
        out.push(
          ...unread.map((item) => ({
            id: EventId.make(`${event.id}:nuko-read:${item.messageId}`),
            type: "turn-item.updated" as const,
            threadId: event.threadId,
            runId: event.runId!,
            ...(event.providerInstanceId === undefined
              ? {}
              : { providerInstanceId: event.providerInstanceId }),
            occurredAt: event.occurredAt,
            payload: {
              ...item,
              status: "completed" as const,
              completedAt: event.occurredAt,
              updatedAt: event.occurredAt,
            },
          })),
        );
      }
      return out;
    },
    (effect, events) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Could not mark the messages a turn began with as read.", {
            cause,
          }).pipe(Effect.as(events)),
        ),
      ),
  );
