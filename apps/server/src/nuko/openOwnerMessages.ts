import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isBotTextWithoutContent } from "@t3tools/contracts/bots";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { isNativeMaintenanceCommand } from "../orchestration-v2/CommandPolicy.ts";
import type { EventSinkV2Shape } from "../orchestration-v2/EventSink.ts";
import { nukoDrawnQuestionIdOfTurnItem } from "../orchestration-v2/nukoQuestionCards.ts";
import {
  delegatedCompletionText,
  threadMessageReference,
} from "../orchestration-v2/NotificationMailbox.ts";
import type { ProjectionRecords } from "../orchestration-v2/ProjectionStore.ts";
import { runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import { restartStopRequested } from "../orchestration-v2/RestartContinuation.ts";
import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";
import { isServerPreCompactionFlushMessage } from "./botCompaction.ts";
import { nukoClip } from "./botChat/clip.ts";
import { nukoAnswerTurnItemTypes, nukoRunAnswerText } from "./botChat/replyToSender.ts";
import { nukoContinues, nukoIsSameTurn, nukoTurnRunIds } from "./botChat/sharedTurn.ts";
import { ownerWords, renderOwnerText } from "./owner.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";
import {
  NUKO_AGENT_FORCE_STOP_REASON,
  NUKO_FORCE_STOP_REASON,
  nukoIsOwnersNextMessage,
  nukoIsOwnersOwnStop,
} from "./ownerRunsNext.ts";
import { nukoCameWithTheStart } from "./readWithTheStart.ts";

type Threads = Pick<ThreadManagementServiceShape, "getThreadShell" | "getThreadRecords">;
type Message = OrchestrationV2ConversationMessage;

const MEMORY_IS_SAVED = /^flushed\.?$/iu;

const isAnswer = (text: string | undefined) =>
  text !== undefined && !isBotTextWithoutContent(text) && !MEMORY_IS_SAVED.test(text.trim());

const reachedOwner = (item: OrchestrationV2TurnItem) =>
  item.type === "dynamic_tool" &&
  item.status === "completed" &&
  (sentMessageFromToolItem(item) !== undefined || nukoDrawnQuestionIdOfTurnItem(item) !== null);

const answersAfter = (
  run: OrchestrationV2Run,
  after: number,
  {
    messages,
    turnItems,
    providerTurns,
  }: ProjectionRecords<"messages" | "turnItems" | "providerTurns">,
) => {
  const items = turnItems.filter((item) => item.runId === run.id && item.ordinal > after);
  const wasCut =
    run.status !== "completed" &&
    !providerTurns.some(
      (turn) => turn.runAttemptId === run.activeAttemptId && turn.status === "completed",
    );
  if (wasCut)
    return items.some(
      (item) =>
        item.type === "assistant_message" &&
        item.status === "completed" &&
        item.phase === "final_answer" &&
        item.delivery !== "async" &&
        isAnswer(item.text),
    );
  const written = new Set(
    items.flatMap((item) => (item.type === "assistant_message" ? [item.messageId] : [])),
  );
  return (
    items.some(reachedOwner) ||
    isAnswer(
      nukoRunAnswerText(
        run.id,
        messages.filter(({ id }) => written.has(id)),
        items,
      ),
    )
  );
};

const runsWhoseTurnRan = Effect.fn("Nuko.runsWhoseTurnRan")(function* (
  threads: Pick<Threads, "getThreadRecords">,
  threadId: ThreadId,
  attemptRunIds: ReadonlyArray<RunId>,
) {
  if (attemptRunIds.length === 0) return new Set<RunId>();
  const { attempts } = yield* threads.getThreadRecords(threadId, ["attempts"], { attemptRunIds });
  const { providerTurns } = yield* threads.getThreadRecords(threadId, ["providerTurns"], {
    providerTurnAttemptIds: attempts.flatMap(({ id, reason }) =>
      reason === "steering_restart" ? [] : [id],
    ),
  });
  const ran = new Set(
    providerTurns.flatMap(({ status, promptDropped, runAttemptId }) =>
      status === "pending" || promptDropped === true ? [] : [runAttemptId],
    ),
  );
  return new Set(attempts.flatMap(({ id, runId }) => (ran.has(id) ? [runId] : [])));
});

const joinedItsTurn = (
  item: OrchestrationV2TurnItem | undefined,
  message: Message,
  run: OrchestrationV2Run,
) =>
  item?.type === "user_message"
    ? item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer"
    : item?.type === "notification" && message.id !== run.userMessageId;

const RESUME_PROMPT = "message:restart-continuation:";

const startedBefore = (run: OrchestrationV2Run, next: OrchestrationV2Run) => {
  if (run.startedAt === null || next.startedAt === null) return false;
  const gap = DateTime.toEpochMillis(next.startedAt) - DateTime.toEpochMillis(run.startedAt);
  return gap > 0 || (gap === 0 && run.ordinal < next.ordinal);
};

const withWhatTheOwnerReplaced = Effect.fn("Nuko.withWhatTheOwnerReplaced")(function* (
  threads: Pick<Threads, "getThreadRecords">,
  threadId: ThreadId,
  runs: ReadonlyArray<OrchestrationV2Run>,
  turnRunIds: ReadonlyArray<RunId>,
) {
  const runIds = [...turnRunIds];
  for (;;) {
    const first = runs.find(({ id }) => id === runIds.at(-1));
    if (first?.nukoInLine !== true) return runIds;
    const replaced = runs
      .filter((run) => !runIds.includes(run.id) && startedBefore(run, first))
      .toSorted((left, right) => (startedBefore(left, right) ? -1 : 1))
      .at(-1);
    if (replaced?.status !== "interrupted") return runIds;
    const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["run_interrupt_request"],
      turnItemRunIds: [replaced.id],
    });
    const forTheNextMessage = turnItems.some(
      (item) =>
        item.type === "run_interrupt_request" &&
        item.status !== "cancelled" &&
        nukoIsOwnersNextMessage(item),
    );
    if (!forTheNextMessage) return runIds;
    runIds.push(...nukoTurnRunIds(runs, replaced));
  }
});

const nukoOpenMessages = Effect.fn("Nuko.openMessages")(function* (
  threads: Pick<Threads, "getThreadRecords">,
  threadId: ThreadId,
  runs: ReadonlyArray<OrchestrationV2Run>,
  last: OrchestrationV2Run,
  whose: "the owner's" | "everyone's",
) {
  const turnRunIds = nukoTurnRunIds(runs, last);
  const runIds = (
    whose === "everyone's"
      ? yield* withWhatTheOwnerReplaced(threads, threadId, runs, turnRunIds)
      : turnRunIds
  ).toReversed();
  const turn = runIds.flatMap((id) => runs.find((run) => run.id === id) ?? []);
  const records = yield* threads.getThreadRecords(
    threadId,
    ["messages", "turnItems", "providerTurns"],
    {
      messageRunIds: runIds,
      turnItemRunIds: runIds,
      turnItemTypes: [...nukoAnswerTurnItemTypes, "user_message", "notification"],
      providerTurnAttemptIds: turn.flatMap(({ activeAttemptId }) => activeAttemptId ?? []),
    },
  );
  const unmarked = records.turnItems.flatMap((item) =>
    nukoCameWithTheStart(item) && item.runId !== null ? [item.runId] : [],
  );
  const ran = yield* runsWhoseTurnRan(threads, threadId, [...new Set(unmarked)]);
  const taken = turn.flatMap((run, index) =>
    records.messages
      .flatMap((message) => {
        const byOwner = nukoIsOwnerMessage(message);
        if (
          message.runId !== run.id ||
          message.role !== "user" ||
          (!byOwner && whose === "the owner's") ||
          message.idleCompaction !== undefined ||
          message.id.startsWith(RESUME_PROMPT) ||
          isServerPreCompactionFlushMessage(message) ||
          isNativeMaintenanceCommand(message)
        )
          return [];
        const itemId = IdAllocator.derive.userTurnItem({ messageId: message.id });
        const item = records.turnItems.find(({ id }) => id === itemId);
        const found = {
          message,
          byOwner,
          run,
          later: turn.slice(index + 1),
        };
        if (item !== undefined && joinedItsTurn(item, message, run))
          return item.status === "completed" || (nukoCameWithTheStart(item) && ran.has(run.id))
            ? [{ ...found, at: item.ordinal }]
            : [];
        const onlyResumesATurn =
          nukoContinues(run) !== undefined &&
          (byOwner || run.backgroundContinuationOfRunId === undefined);
        return onlyResumesATurn ? [] : [{ ...found, at: -Infinity }];
      })
      .toSorted((left, right) => left.at - right.at),
  );
  const open = taken.filter(
    ({ run, at, later }) =>
      !answersAfter(run, at, records) &&
      !later.some((next) => answersAfter(next, -Infinity, records)),
  );
  const messagesOf = (owner: boolean) =>
    open.flatMap(({ byOwner, message }) => (byOwner === owner ? [message] : []));
  return { ofOwner: messagesOf(true), ofOthers: messagesOf(false) };
});

const quoted = ({ text }: Message, shown: number) =>
  `"${nukoClip(text.replace(/\s+/gu, " "), shown) || "(attachments only)"}"`;

const listed = (messages: ReadonlyArray<Message>, shownOfEach: number) =>
  messages.map((message) => `- ${quoted(message, shownOfEach)}`).join("\n");

const howToReadInFull = (message: Message) =>
  message.delegatedCompletion !== undefined
    ? delegatedCompletionText(message.delegatedCompletion.taskIds)
    : message.notification === undefined
      ? `${threadMessageReference(message)}. If it comes back cut (textTruncated), call it again with textOffset=nextTextOffset.`
      : undefined;

const senderOf = ({
  nukoAnswerBy: _answerBy,
  nukoOwnWorker: _ownWorker,
  nukoNeedsAnswer: _needsAnswer,
  ...message
}: Message) => withMessageSenderNote(message, "").trim();

const listedForTheAgent = (messages: ReadonlyArray<Message>, shownOfEach: number) =>
  messages
    .map((message) => {
      const inFull = howToReadInFull(message);
      const sender = senderOf(message);
      const text =
        message.text.length <= shownOfEach || inFull === undefined
          ? quoted(message, Infinity)
          : `${quoted(message, shownOfEach)} This one is shortened. ${inFull}`;
      return `- ${sender === "" ? "" : `${sender} `}${text}`;
    })
    .join("\n");

const EVEN_IF_CLOSED = "even if this chat says that no response was requested";

const openMessagesNote = ({
  ofOwner,
  ofOthers,
}: Effect.Success<ReturnType<typeof nukoOpenMessages>>) => {
  const owner =
    ofOwner.length === 0
      ? ""
      : `\n\n${ownerWords().Name} has no final answer from you yet to:\n${listedForTheAgent(ofOwner, 4_000)}\nAnswer in this turn, ${EVEN_IF_CLOSED}. If you already answered one with send_to_user, do not repeat it.`;
  const others =
    ofOthers.length === 0
      ? ""
      : `\n\nThis reached you before the cut, and no final answer from you followed:\n${listedForTheAgent(ofOthers, 1_000)}\nAct on it in this turn, ${EVEN_IF_CLOSED}. You may already have started on it, so check what took effect before you send, pay, post, merge or repeat anything.`;
  return `${owner}${others}`;
};

const resumedFrom = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
): OrchestrationV2Run => {
  const earlier =
    run.restartBackgroundWorkOnly === true
      ? undefined
      : runs.find(
          ({ id }) => id === (run.restartContinuationOfRunId ?? run.usageLimitContinuationOfRunId),
        );
  return earlier === undefined ? run : resumedFrom(runs, earlier);
};

const MEMORY_SAVE_IS_OVER =
  "The memory save is over: do not continue or repeat it, and do not reply FLUSHED.";

const onlyTheOwnersPart = () =>
  renderOwnerText(
    ` That turn was saving memory when {{owner}} wrote. ${MEMORY_SAVE_IS_OVER} Only finish what {{owner}} asked, and end with the answer to {{owner}}.`,
  );

export const nukoOwedAfterRestart = Effect.fn("Nuko.owedAfterRestart")(function* (
  threads: Pick<Threads, "getThreadRecords">,
  threadId: ThreadId,
  runs: ReadonlyArray<OrchestrationV2Run>,
  source: OrchestrationV2Run,
  { settled, lostWork }: { readonly settled: boolean; readonly lostWork: boolean },
) {
  const open = settled
    ? { ofOwner: [], ofOthers: [] }
    : yield* nukoOpenMessages(threads, threadId, runs, source, "everyone's");
  const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
    messageIds: [resumedFrom(runs, source).userMessageId],
  });
  const savedMemory = messages.some(isServerPreCompactionFlushMessage);
  const lostOwnersWork = lostWork && (source.nukoVisibility ?? "private") !== "private";
  const ownersPart = open.ofOwner.length > 0 || lostOwnersWork;
  if (savedMemory && open.ofOthers.length === 0 && !ownersPart) return undefined;
  const savedMemoryNote =
    ownersPart && open.ofOthers.length === 0
      ? onlyTheOwnersPart()
      : ` That turn was saving memory. ${MEMORY_SAVE_IS_OVER}`;
  return `${savedMemory ? savedMemoryNote : ""}${openMessagesNote(open)}`;
});

export const NUKO_UNANSWERED_SIGNAL = "nuko-owner-unanswered";

const anotherAgentStopped = (
  threads: Pick<Threads, "getThreadRecords">,
  threadId: ThreadId,
  runId: RunId,
) =>
  threads
    .getThreadRecords(threadId, ["turnItems"], {
      turnItemRunIds: [runId],
      turnItemTypes: ["run_interrupt_request", "run_interrupt_result"],
    })
    .pipe(
      Effect.map(({ turnItems }) => {
        const asked = turnItems.flatMap((item) =>
          item.type === "run_interrupt_request" && item.status === "completed" ? [item] : [],
        );
        const wasForcedBy = (reason: string) =>
          turnItems.some((item) => item.type === "run_interrupt_result" && item.message === reason);
        if (wasForcedBy(NUKO_FORCE_STOP_REASON)) return false;
        return asked.length === 0
          ? wasForcedBy(NUKO_AGENT_FORCE_STOP_REASON)
          : asked.some((item) => !nukoIsOwnersOwnStop(item) && !nukoIsOwnersNextMessage(item));
      }),
    );

const LATEST_RUNS = 100;

export const nukoRunsOfTurn = Effect.fnUntraced(function* (
  threads: Pick<Threads, "getThreadRecords">,
  threadId: ThreadId,
  runId: RunId,
) {
  const latest = yield* threads.getThreadRecords(threadId, ["runs"], {
    latestRunLimit: LATEST_RUNS,
  });
  let run = latest.runs.find(({ id }) => id === runId);
  if (run === undefined) return yield* threads.getThreadRecords(threadId, ["runs"], {});
  const runs = [...latest.runs];
  for (let earlierId = nukoContinues(run); earlierId !== undefined;) {
    let earlier = runs.find(({ id }) => id === earlierId);
    if (earlier === undefined) {
      const older = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [earlierId] });
      earlier = older.runs.find(({ id }) => id === earlierId);
      if (earlier === undefined) break;
      runs.unshift(earlier);
    }
    if (earlier.ordinal >= run.ordinal || !nukoIsSameTurn(earlier, run)) break;
    run = earlier;
    earlierId = nukoContinues(run);
  }
  return { ...latest, runs };
});

export const nukoWasCutShort = ({ status }: Pick<OrchestrationV2Run, "status">) =>
  status === "interrupted" || status === "cancelled";

export const nukoRunsThatTookTheirMessage = Effect.fnUntraced(function* (
  threads: Pick<Threads, "getThreadRecords">,
  threadId: ThreadId,
  attemptRunIds: ReadonlyArray<RunId>,
) {
  if (attemptRunIds.length === 0) return new Set<RunId>();
  const { attempts } = yield* threads.getThreadRecords(threadId, ["attempts"], { attemptRunIds });
  const sinceItWasReplaced = attempts.filter(
    ({ runId, attemptOrdinal }) =>
      !attempts.some(
        (later) =>
          later.runId === runId &&
          later.reason === "steering_restart" &&
          later.attemptOrdinal > attemptOrdinal,
      ),
  );
  const { providerTurns } = yield* threads.getThreadRecords(threadId, ["providerTurns"], {
    providerTurnAttemptIds: sinceItWasReplaced.map(({ id }) => id),
  });
  const took = new Set(
    providerTurns.flatMap(({ status, promptDropped, runAttemptId }) =>
      status === "pending" || promptDropped === true ? [] : [runAttemptId],
    ),
  );
  return new Set(sinceItWasReplaced.flatMap(({ id, runId }) => (took.has(id) ? [runId] : [])));
});

const COMES_BACK_AT_MOST = 3;

export const nukoUnansweredByAnAgentsStop = Effect.fn("Nuko.unansweredByAnAgentsStop")(function* (
  threads: Threads,
  threadId: ThreadId,
  runId: RunId,
) {
  const bot = yield* threads.getThreadShell(threadId);
  if (!nukoIsBot(bot) || bot.deletedAt !== null || bot.archivedAt !== null) return [];
  if (!(yield* anotherAgentStopped(threads, threadId, runId))) return [];
  const { runs } = yield* nukoRunsOfTurn(threads, threadId, runId);
  const run = runs.find(({ id }) => id === runId);
  if (run === undefined || !nukoWasCutShort(run)) return [];
  if (runs.some((later) => nukoContinues(later) === runId)) return [];
  const { ofOwner: open } = yield* nukoOpenMessages(threads, threadId, runs, run, "the owner's");
  if (open.length === 0) return [];
  const openedBy = (message: Message) =>
    runs.find(({ id, userMessageId }) => id === message.runId && userMessageId === message.id);
  const took = yield* nukoRunsThatTookTheirMessage(
    threads,
    threadId,
    open.flatMap((message) => openedBy(message)?.id ?? []),
  );
  const ofOwner = open.flatMap((message) => {
    const opened = openedBy(message);
    const neverReachedTheAgent = opened !== undefined && !took.has(opened.id);
    if (neverReachedTheAgent) return [message];
    const { nukoCutsByAgents = 0 } = message;
    return nukoCutsByAgents < COMES_BACK_AT_MOST
      ? [{ ...message, nukoCutsByAgents: nukoCutsByAgents + 1 }]
      : [];
  });
  const byItem = new Map(
    ofOwner.map((message) => [IdAllocator.derive.userTurnItem({ messageId: message.id }), message]),
  );
  const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
    turnItemRunIds: [...new Set(ofOwner.flatMap((message) => message.runId ?? []))],
    turnItemTypes: ["user_message"],
  });
  return turnItems.flatMap((item) => {
    const message = byItem.get(item.id);
    if (item.type !== "user_message" || message === undefined) return [];
    const unread = { inputIntent: "steer", status: "pending", completedAt: null } as const;
    return [{ message, item: { ...item, ...unread } }];
  });
});

export const nukoOpenOwnerMessages = Effect.fn("Nuko.openOwnerMessages")(function* (
  threads: Threads,
  threadId: ThreadId,
  runs: ReadonlyArray<OrchestrationV2Run>,
  last: OrchestrationV2Run,
) {
  const { ofOwner } = yield* nukoOpenMessages(threads, threadId, runs, last, "the owner's");
  if (ofOwner.length === 0 || !nukoWasCutShort(last)) return ofOwner;
  const comeBack = yield* nukoUnansweredByAnAgentsStop(threads, threadId, last.id);
  return ofOwner.filter(({ id }) => !comeBack.some(({ message }) => message.id === id));
});

export const nukoShowOpenOwnerMessages = Effect.fn("Nuko.showOpenOwnerMessages")(function* (
  threads: Threads,
  eventSink: Pick<EventSinkV2Shape, "write">,
  ids: Pick<IdAllocator.IdAllocatorV2["Service"], "allocate">,
  threadId: ThreadId,
  runId: RunId,
) {
  const bot = yield* threads.getThreadShell(threadId);
  if (!nukoIsBot(bot) || bot.deletedAt !== null || bot.archivedAt !== null) return;
  const { runs: ended } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
  const run = ended.find(({ id }) => id === runId);
  if (run === undefined) return;
  const wasNeverCut = run.status === "completed" && nukoContinues(run) === undefined;
  if (wasNeverCut) return;
  const { thread, runs } = yield* nukoRunsOfTurn(threads, threadId, runId);
  if (runs.some((later) => nukoContinues(later) === runId)) return;
  const turnIds = new Set(nukoTurnRunIds(runs, run));
  const resumed = runs.some(
    ({ id, restartContinuationOfRunId }) =>
      turnIds.has(id) && restartContinuationOfRunId !== undefined,
  );
  const stoppedByAnother = yield* anotherAgentStopped(threads, threadId, runId);
  const endedForGood =
    run.status === "cancelled" ||
    (run.status === "interrupted" && stoppedByAnother) ||
    (resumed &&
      runOutcome(run) === "completed" &&
      !backgroundWorkHoldsCompletion(
        (bot.pendingBackgroundTasks ?? []).filter(
          (task) => task.runId === undefined || turnIds.has(task.runId),
        ),
      ));
  if (!endedForGood) return;
  const { ofOwner: open } = yield* nukoOpenMessages(threads, threadId, runs, run, "the owner's");
  if (open.length === 0) return;
  if (!stoppedByAnother && (yield* restartStopRequested(threads.getThreadRecords, thread, run)))
    return;
  const now = yield* DateTime.now;
  yield* eventSink.write({
    events: [
      {
        id: yield* ids.allocate.event({ threadId }),
        type: "turn-item.updated",
        threadId,
        runId,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: {
          id: IdAllocator.derive.runSignalTurnItem({ runId, signal: NUKO_UNANSWERED_SIGNAL }),
          threadId,
          runId,
          nodeId: null,
          providerThreadId: run.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          status: "completed",
          title: "Not answered yet",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "system_notice",
          level: "warning",
          message: `Not answered yet, because ${stoppedByAnother ? "another Bot or worker stopped this turn" : "this turn was cut short"}:\n${listed(open, 300)}\nWrite to ${bot.title} again to get an answer.`,
          nukoBotTool: true,
        },
      },
    ],
  });
});
