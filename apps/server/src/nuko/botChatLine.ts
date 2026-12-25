import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { isBotChatMessage } from "@t3tools/contracts/bots";
import { nukoIsBot, type NukoBotChatLine } from "@t3tools/contracts/nuko";
import { nukoQuestionOptions, type NukoBotQuestion } from "@t3tools/contracts/nuko/botChat";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { nukoQuestionAnswerQuestionId, nukoQuestionCardView } from "@t3tools/shared/nuko/chatCards";
import { nukoJobStatusFromToolItem } from "@t3tools/shared/nuko/chatEvent";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { nukoCardOfMessage } from "./botChat/answerMessage.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";
import {
  nukoMessaged,
  nukoLoadRunHumanReplies,
  nukoRunChat,
  nukoRunPeerTextsFromTurnItems,
  nukoStoredPreview,
} from "./notifications/messagedKind.ts";

// A thread never changes role, so whether it is a Bot is read once per thread.
const KNOWN_THREADS_LIMIT = 2_000;

const CARD_ANSWER_LINE = "Answered";

const pickedOptions = (card: NukoBotQuestion | undefined): string => {
  const view = nukoQuestionCardView(card);
  if (card === undefined || view.status !== "answered") return "";
  const options = nukoQuestionOptions(card);
  return view.picked.flatMap((index) => options[index]?.label ?? []).join(", ");
};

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
  if (nukoJobStatusFromToolItem(item) !== undefined) return null;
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
  cardOf: (questionId: string) => Effect.Effect<NukoBotQuestion | undefined> = () =>
    Effect.undefined,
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
    const { runs } = yield* projections
      .getThreadRecords(item.threadId, ["runs"], { runIds: [firstRunId] })
      .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
    return runs.some((run) => run.id === firstRunId && run.ordinal === 1);
  });

  /** A user message once the chat shows it: in its turn, and from the owner or another agent. */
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
    const questionId = nukoQuestionAnswerQuestionId(item.messageId);
    const picked = questionId === null ? "" : pickedOptions(yield* cardOf(questionId));
    return {
      key: `user:${item.id}`,
      at: itemAt(item),
      text: nukoCardOfMessage(item.messageId) === null ? text : picked || CARD_ANSWER_LINE,
      byUser: nukoIsOwnerMessage(sender),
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
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunId: runId,
      turnItemTypes: ["user_message", "dynamic_tool"],
    });
    const users = yield* Effect.forEach(turnItems, userLine);
    let reply: ShownLine | null = null;
    if (ended) {
      const last = (yield* nukoLoadRunHumanReplies(projections, threadId, runId)).at(-1);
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
   * Checks whether an existing `chatLine` or `messagePreview` came from a pre-fix peer
   * message/reply or raw `"Assistant quote"` citation placeholder in the Bot's recent runs, and if
   * so atomically replaces it under the orchestrator's thread lock (`replaceChatLineIfAt` /
   * `replaceMessagePreviewIfAt`) so concurrent live updates can never be clobbered or rolled back.
   */
  const repairPollutedPreview = Effect.fnUntraced(function* (
    threadId: ThreadId,
    activeRunId: RunId | null,
    config: {
      readonly chatLine?: NukoBotChatLine | undefined;
      readonly messagePreview?: string | undefined;
      readonly messagedAt?: string | undefined;
      readonly messagedPriority?: string | undefined;
    },
  ) {
    const existingLine = config.chatLine;
    const existingLineText = existingLine?.text;
    const existingPreview =
      config.messagedPriority === "urgent" ? undefined : config.messagePreview;
    if (existingLineText === undefined && existingPreview === undefined) return;
    const existingAt = existingLine === undefined ? Number.NaN : Date.parse(existingLine.at);
    const existingMessagedAt =
      config.messagedAt === undefined ? Number.NaN : Date.parse(config.messagedAt);
    const { runs: recentRuns } = yield* projections
      .getThreadRecords(threadId, ["runs"], { latestRunLimit: 10 })
      .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
    if (recentRuns.length === 0) return;
    const targets = [existingAt, existingMessagedAt].filter((value) => !Number.isNaN(value));
    const earliestTarget = targets.length === 0 ? Number.NaN : Math.min(...targets);
    const runStartMs = (run: OrchestrationV2Run): number =>
      run.startedAt != null
        ? DateTime.toEpochMillis(run.startedAt)
        : run.requestedAt != null
          ? DateTime.toEpochMillis(run.requestedAt)
          : Number.NaN;
    const runEndMs = (run: OrchestrationV2Run): number =>
      run.completedAt != null ? DateTime.toEpochMillis(run.completedAt) : Number.NaN;
    const recentOrdered = [...recentRuns].sort((left, right) => right.ordinal - left.ordinal);
    const oldestRecent = recentOrdered.at(-1);
    const oldestRecentBound =
      oldestRecent?.startedAt != null ? DateTime.toEpochMillis(oldestRecent.startedAt) : Number.NaN;
    const needsOlderRuns =
      recentRuns.length >= 10 &&
      (Number.isNaN(earliestTarget) ||
        Number.isNaN(oldestRecentBound) ||
        earliestTarget <= oldestRecentBound + 5_000);
    let loadedAllRuns = needsOlderRuns;
    let orderedRuns = needsOlderRuns
      ? [
          ...(yield* projections
            .getThreadRecords(threadId, ["runs"])
            .pipe(Effect.orElseSucceed(() => ({ runs: recentRuns })))).runs,
        ].sort((left, right) => right.ordinal - left.ordinal)
      : recentOrdered;
    const recentIds = new Set(recentOrdered.map((run) => run.id));
    const matchesTargetTimestamp = (run: OrchestrationV2Run): boolean => {
      if (targets.length === 0) return false;
      const requested =
        run.requestedAt != null ? DateTime.toEpochMillis(run.requestedAt) : Number.NaN;
      const start = runStartMs(run);
      const end = runEndMs(run);
      const earliest = [requested, start, end].filter((value) => !Number.isNaN(value));
      if (earliest.length === 0) return false;
      const minAt = Math.min(...earliest) - 5_000;
      const maxAt = Number.isNaN(end) ? Number.POSITIVE_INFINITY : end + 5_000;
      return targets.some((target) => target >= minAt && target <= maxAt);
    };
    const candidateRuns = needsOlderRuns
      ? orderedRuns.filter((run) => recentIds.has(run.id) || matchesTargetTimestamp(run))
      : orderedRuns;
    const maybeRawCitation =
      existingLine?.byUser === true && existingLineText?.includes("Assistant quote") === true;
    let chatLinePolluted = false;
    let messagePreviewPolluted = false;
    let maxPollutedOrdinal = Number.NEGATIVE_INFINITY;
    for (const run of candidateRuns) {
      if (run.nukoVisibility !== undefined) continue;
      const { turnItems } = yield* projections
        .getThreadRecords(threadId, ["turnItems"], {
          turnItemRunId: run.id,
          turnItemTypes: [
            "user_message",
            "assistant_message",
            "dynamic_tool",
            "user_input_request",
            "notification",
          ],
        })
        .pipe(Effect.orElseSucceed(() => ({ turnItems: [] })));
      const omittedIds = turnItems.flatMap((item) =>
        (item.type === "user_message" || item.type === "assistant_message") &&
        item.textOmitted === true
          ? [item.messageId]
          : [],
      );
      const messageTextById =
        omittedIds.length === 0
          ? undefined
          : new Map(
              (yield* projections
                .getThreadRecords(threadId, ["messages"], { messageIds: omittedIds })
                .pipe(Effect.orElseSucceed(() => ({ messages: [] })))).messages.map((message) => [
                message.id,
                message.text,
              ]),
            );
      if (
        !chatLinePolluted &&
        maybeRawCitation &&
        turnItems.some((item) => {
          if (item.type !== "user_message" || item.status !== "completed") return false;
          const raw =
            item.textOmitted === true
              ? (messageTextById?.get(item.messageId) ?? item.text)
              : item.text;
          return raw.includes("t3-citation://v1/") && nukoStoredPreview(raw) !== existingLineText;
        })
      ) {
        chatLinePolluted = true;
      }
      const runCompletedAt =
        run.completedAt != null ? DateTime.toEpochMillis(run.completedAt) : Number.NaN;
      const { shows } = yield* nukoRunChat(projections, threadId, run.id).pipe(
        Effect.orElseSucceed(() => ({ shows: false })),
      );
      const privateReplies = shows
        ? []
        : turnItems.flatMap((item) => {
            if (item.type !== "assistant_message") return [];
            const text =
              item.textOmitted === true
                ? (messageTextById?.get(item.messageId) ?? item.text)
                : item.text;
            if (text.trim() === "") return [];
            return [
              {
                id: item.messageId,
                text,
                at: DateTime.toEpochMillis(item.completedAt ?? item.updatedAt),
                ...(item.startedAt === null
                  ? {}
                  : { startedAt: DateTime.toEpochMillis(item.startedAt) }),
              },
            ];
          });
      const pollutedLines = [
        ...nukoRunPeerTextsFromTurnItems(turnItems, { messageTextById }),
        ...privateReplies,
      ];
      for (const peer of pollutedLines) {
        const peerPreview = nukoStoredPreview(peer.text);
        if (peerPreview === null) continue;
        const minAt = Math.min(peer.startedAt ?? peer.at, peer.at) - 5_000;
        const maxAt =
          Math.max(
            peer.startedAt ?? peer.at,
            peer.at,
            Number.isNaN(runCompletedAt) ? peer.at : runCompletedAt,
          ) + 5_000;
        if (
          !chatLinePolluted &&
          existingLineText !== undefined &&
          peerPreview === existingLineText
        ) {
          if (Number.isNaN(existingAt) || (existingAt >= minAt && existingAt <= maxAt)) {
            chatLinePolluted = true;
            maxPollutedOrdinal = Math.max(maxPollutedOrdinal, run.ordinal);
          }
        }
        if (
          !messagePreviewPolluted &&
          existingPreview !== undefined &&
          config.messagedAt !== undefined &&
          peerPreview === existingPreview &&
          !Number.isNaN(existingMessagedAt) &&
          existingMessagedAt >= minAt &&
          existingMessagedAt <= maxAt
        ) {
          messagePreviewPolluted = true;
          maxPollutedOrdinal = Math.max(maxPollutedOrdinal, run.ordinal);
        }
      }
      if (
        (existingLineText === undefined || chatLinePolluted) &&
        (existingPreview === undefined || messagePreviewPolluted)
      ) {
        break;
      }
    }
    if (!chatLinePolluted && !messagePreviewPolluted) return;

    const initialLoadedAllRuns = loadedAllRuns;
    const ensureAllRunsLoaded = Effect.fnUntraced(function* () {
      if (loadedAllRuns || recentRuns.length < 10) return;
      loadedAllRuns = true;
      const { runs } = yield* projections
        .getThreadRecords(threadId, ["runs"])
        .pipe(Effect.orElseSucceed(() => ({ runs: recentRuns })));
      orderedRuns = [...runs].sort((left, right) => right.ordinal - left.ordinal);
    });
    const replacementRuns =
      initialLoadedAllRuns && Number.isFinite(maxPollutedOrdinal)
        ? orderedRuns.filter((run) => recentIds.has(run.id) || run.ordinal <= maxPollutedOrdinal)
        : orderedRuns;

    if (chatLinePolluted && existingLine !== undefined) {
      let replacementLine: ShownLine | null = null;
      for (const run of replacementRuns) {
        const candidate = yield* runLine(threadId, run.id, activeRunId !== run.id);
        if (candidate !== null) {
          replacementLine = candidate;
          break;
        }
      }
      if (replacementLine === null && !initialLoadedAllRuns && recentRuns.length >= 10) {
        yield* ensureAllRunsLoaded();
        for (const run of orderedRuns) {
          if (recentIds.has(run.id)) continue;
          const candidate = yield* runLine(threadId, run.id, activeRunId !== run.id);
          if (candidate !== null) {
            replacementLine = candidate;
            break;
          }
        }
      }
      const nextChatLine: NukoBotChatLine | null =
        replacementLine === null
          ? null
          : (() => {
              const text = nukoStoredPreview(replacementLine.text);
              return {
                at: DateTime.formatIso(DateTime.makeUnsafe(replacementLine.at)),
                ...(text === null ? {} : { text }),
                ...(replacementLine.byUser ? { byUser: true as const } : {}),
              };
            })();
      written.delete(threadId);
      yield* engine.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`nuko-bot-chat-line-repair:${threadId}:${existingLine.at}`),
        threadId,
        nukoBotChain: {
          chatLine: nextChatLine,
          replaceChatLineIfAt: existingLine.at,
        },
      });
    }

    if (messagePreviewPolluted && config.messagedAt !== undefined) {
      const findPreview = Effect.fnUntraced(function* (
        runsToScan: ReadonlyArray<OrchestrationV2Run>,
      ) {
        for (const run of runsToScan) {
          const startedBy =
            typeof projections.getRunMessage === "function"
              ? yield* projections
                  .getRunMessage(threadId, run.id)
                  .pipe(Effect.orElseSucceed(() => undefined))
              : undefined;
          const preview = (yield* nukoMessaged(projections, threadId, run.id, startedBy).pipe(
            Effect.orElseSucceed(() => ({ nukoBotChain: { messagePreview: null } })),
          )).nukoBotChain.messagePreview;
          if (preview !== null) return preview;
        }
        return null;
      });
      let replacementBotPreview = yield* findPreview(replacementRuns);
      if (replacementBotPreview === null && !initialLoadedAllRuns && recentRuns.length >= 10) {
        yield* ensureAllRunsLoaded();
        replacementBotPreview = yield* findPreview(
          orderedRuns.filter((run) => !recentIds.has(run.id)),
        );
      }
      yield* engine.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(
          `nuko-bot-message-preview-repair:${threadId}:${config.messagedAt}`,
        ),
        threadId,
        nukoBotChain: {
          messagePreview: replacementBotPreview,
          replaceMessagePreviewIfAt: config.messagedAt,
        },
      });
    }
  });

  const clearTypedAnswer = Effect.fnUntraced(function* (threadId: ThreadId, line: NukoBotChatLine) {
    if (line.byUser !== true || line.text === undefined || line.text === CARD_ANSWER_LINE) return;
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_message"],
    });
    const at = Date.parse(line.at);
    const answer = turnItems.find(
      (item) =>
        item.type === "user_message" &&
        nukoCardOfMessage(item.messageId) !== null &&
        itemAt(item) === at,
    );
    if (answer === undefined) return;
    const shown = yield* userLine(answer);
    const text = nukoStoredPreview(shown?.text) ?? CARD_ANSWER_LINE;
    if (text === line.text) return;
    yield* engine.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`nuko-bot-chat-line-answered:${threadId}:${line.at}`),
      threadId,
      nukoBotChain: {
        chatLine: { ...line, text },
        replaceChatLineIfAt: line.at,
      },
    });
  });

  /**
   * Bots without a line yet, such as every Bot after an upgrade, take theirs from their latest
   * run, so a row does not wait for the next message to catch up. Existing lines that came from a
   * pre-fix peer reply or raw citation placeholder are repaired from recent runs.
   */
  const backfill = Effect.fnUntraced(function* () {
    const bots = yield* projections.listBots();
    for (const { threadId } of bots) {
      const config = yield* botConfig(threadId);
      if (config === null) continue;
      const shell = yield* projections
        .getThreadShell(threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell?.latestRunId == null) continue;
      if (config.chatLine !== undefined) {
        yield* clearTypedAnswer(threadId, config.chatLine).pipe(Effect.ignoreCause({ log: true }));
        yield* repairPollutedPreview(threadId, shell.activeRunId, config).pipe(
          Effect.ignoreCause({ log: true }),
        );
        continue;
      }
      const ended = shell.activeRunId !== shell.latestRunId;
      yield* write(threadId, yield* runLine(threadId, shell.latestRunId, ended)).pipe(
        Effect.ignoreCause({ log: true }),
      );
      if (config.messagePreview !== undefined) {
        yield* repairPollutedPreview(threadId, shell.activeRunId, config).pipe(
          Effect.ignoreCause({ log: true }),
        );
      }
    }
  });

  return { onEvent, onRunSettled, backfill };
};
