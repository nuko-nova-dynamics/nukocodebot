import {
  CommandId,
  isBotChatMessage,
  nukoIsBot,
  type NukoBotChatLine,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { nukoIsJulioMessage } from "./julioMessage.ts";
import { nukoRunHumanReplies, nukoStoredPreview } from "./notifications/messagedKind.ts";

// A thread never changes role, so whether it is a Bot is read once per thread.
const KNOWN_THREADS_LIMIT = 2_000;

type UserMessageItem = Extract<OrchestrationV2TurnItem, { type: "user_message" }>;

interface ShownLine {
  readonly key: string;
  readonly at: number;
  readonly text: string;
  readonly byUser: boolean;
}

const newest = (lines: ReadonlyArray<ShownLine | null>): ShownLine | null =>
  lines.reduce<ShownLine | null>(
    (best, line) => (line !== null && (best === null || line.at >= best.at) ? line : best),
    null,
  );

const itemAt = (item: OrchestrationV2TurnItem) =>
  DateTime.toEpochMillis(item.startedAt ?? item.updatedAt);

/** What the Bot sent with `send_to_user`, which its chat shows as soon as the tool completes. */
const sentLine = (item: OrchestrationV2TurnItem): ShownLine | null => {
  if (item.type !== "dynamic_tool" || item.status !== "completed") return null;
  const text = sentMessageFromToolItem({ toolName: item.toolName, output: item.output });
  if (text === undefined) return null;
  return {
    key: `sent:${item.id}`,
    at: DateTime.toEpochMillis(item.completedAt ?? item.updatedAt),
    text,
    byUser: false,
  };
};

/**
 * Keeps each Bot's `chatLine` on the newest line its chat shows, by the chat's rules: a message
 * once it enters the chat (not while queued), a `send_to_user`, and a chat turn's final reply once
 * it ends. The config's update keeps the newer line, so late or repeated events are harmless.
 */
export const makeNukoBotChatLine = (
  engine: Orchestrator.OrchestratorV2["Service"],
  projections: ProjectionStore.ProjectionStoreV2["Service"],
) => {
  const isBot = new Map<ThreadId, boolean>();
  const written = new Map<ThreadId, string>();

  const botConfig = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (isBot.get(threadId) === false) return null;
    const thread = yield* projections.findThread(threadId).pipe(Effect.orElseSucceed(() => null));
    const bot = nukoIsBot(thread, true);
    if (isBot.size >= KNOWN_THREADS_LIMIT) isBot.clear();
    isBot.set(threadId, bot);
    return bot ? thread.botConfig : null;
  });

  /** The server's first message to a new Bot, written for the Bot; the chat hides it. */
  const isSetupPrompt = Effect.fnUntraced(function* (item: UserMessageItem) {
    if (
      item.runId === null ||
      item.creationSource !== "server" ||
      item.inputIntent !== "turn_start" ||
      item.senderThreadId !== undefined ||
      item.linkedSender !== undefined
    )
      return false;
    const firstRunId = item.runId;
    const { runs = [] } = yield* projections
      .getThreadRecords(item.threadId, ["runs"], { runIds: [firstRunId] })
      .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
    return runs.some((run) => run.id === firstRunId && run.ordinal === 1);
  });

  /** A user message once the chat shows it: in its turn, and from Julio or another agent. */
  const userLine = Effect.fnUntraced(function* (item: OrchestrationV2TurnItem) {
    if (item.type !== "user_message" || item.status !== "completed") return null;
    const sender = { ...item, id: item.messageId, createdBy: item.createdBy ?? "user" };
    if (!isBotChatMessage(sender) || (yield* isSetupPrompt(item))) return null;
    // A stored item can leave out the body its message holds.
    const text =
      item.context?.guest?.text ??
      (item.textOmitted === true
        ? (yield* projections
            .getThreadRecords(item.threadId, ["messages"], { messageIds: [item.messageId] })
            .pipe(Effect.orElseSucceed(() => ({ messages: [] })))).messages?.find(
            (message) => message.id === item.messageId,
          )?.text
        : item.text);
    if (text === undefined) return null;
    return {
      key: `user:${item.id}`,
      at: itemAt(item),
      text,
      byUser: nukoIsJulioMessage(sender),
    } satisfies ShownLine;
  });

  const write = Effect.fnUntraced(function* (threadId: ThreadId, line: ShownLine | null) {
    if (line === null || written.get(threadId) === line.key) return;
    const config = yield* botConfig(threadId);
    if (config === null) return;
    if (config.chatLine !== undefined && Date.parse(config.chatLine.at) > line.at) return;
    written.set(threadId, line.key);
    const text = nukoStoredPreview(line.text);
    const chatLine: NukoBotChatLine = {
      at: DateTime.formatIso(DateTime.makeUnsafe(line.at)),
      ...(text === null ? {} : { text }),
      ...(line.byUser ? { byUser: true as const } : {}),
    };
    yield* engine.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`nuko-bot-chat-line:${threadId}:${line.key}`),
      threadId,
      nukoBotChain: { chatLine },
    });
  });

  /**
   * The newest line one run put in the chat: its chat messages and sends, and once it ended, its
   * final reply when a chat message started or joined it.
   */
  const runLine = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId, ended: boolean) {
    const { turnItems = [] } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunId: runId,
      turnItemTypes: ["user_message", "dynamic_tool"],
      turnItemStatuses: ["completed"],
    });
    const users: Array<ShownLine | null> = [];
    for (const item of turnItems) users.push(yield* userLine(item));
    const chatRun = turnItems.some(
      (item) =>
        item.type === "user_message" &&
        isBotChatMessage({ ...item, id: item.messageId, createdBy: item.createdBy ?? "user" }),
    );
    let reply: ShownLine | null = null;
    if (ended && chatRun) {
      const { messages = [] } = yield* projections.getThreadRecords(threadId, ["messages"], {
        messageRunIds: [runId],
        messageRoles: ["assistant"],
      });
      const runUsers = turnItems.flatMap((item) =>
        item.type === "user_message"
          ? [
              {
                id: item.messageId,
                createdBy: item.createdBy ?? "user",
                scheduledTaskId: item.scheduledTaskId,
                senderThreadId: item.senderThreadId,
                linkedSender: item.linkedSender,
                createdAt: item.startedAt ?? item.updatedAt,
              },
            ]
          : [],
      );
      const last = nukoRunHumanReplies(runUsers[0], runUsers, messages).at(-1);
      if (last !== undefined)
        reply = {
          key: `reply:${last.id ?? last.at}`,
          at: last.at,
          text: last.text,
          byUser: false,
        };
    }
    return newest([...users, ...turnItems.map(sentLine), reply]);
  });

  // Untraced: runs for every domain event, and nearly all return at the type check.
  const onEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    if (event.type !== "turn-item.updated") return;
    const item = event.payload;
    if (item.type !== "user_message" && item.type !== "dynamic_tool") return;
    if (item.status !== "completed" || isBot.get(item.threadId) === false) return;
    yield* write(
      item.threadId,
      item.type === "user_message" ? yield* userLine(item) : sentLine(item),
    );
  });

  /** A run's final reply enters the chat when the run ends. */
  const onRunSettled = Effect.fnUntraced(function* (event: {
    readonly type: string;
    readonly threadId: ThreadId | null;
    readonly runId?: RunId | undefined;
  }) {
    if (event.type !== "thread.run_settled" || event.threadId === null || !event.runId) return;
    if ((yield* botConfig(event.threadId)) === null) return;
    yield* write(event.threadId, yield* runLine(event.threadId, event.runId, true));
  });

  /**
   * Bots without a line yet, such as every Bot after an upgrade, take theirs from their latest
   * run, so a row does not wait for the next message to catch up.
   */
  const backfill = Effect.fnUntraced(function* () {
    const bots = yield* projections.listBots();
    for (const { threadId } of bots) {
      const config = yield* botConfig(threadId);
      if (config === null || config.chatLine !== undefined) continue;
      const shell = yield* projections
        .getThreadShell(threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell?.latestRunId == null) continue;
      const ended = shell.activeRunId !== shell.latestRunId;
      yield* write(threadId, yield* runLine(threadId, shell.latestRunId, ended)).pipe(
        Effect.ignoreCause({ log: true }),
      );
    }
  });

  return { onEvent, onRunSettled, backfill };
};
