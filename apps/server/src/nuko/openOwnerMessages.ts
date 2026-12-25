import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { isNativeMaintenanceCommand } from "../orchestration-v2/CommandPolicy.ts";
import type { EventSinkV2Shape } from "../orchestration-v2/EventSink.ts";
import { nukoDrawnQuestionIdOfTurnItem } from "../orchestration-v2/nukoQuestionCards.ts";
import type { ProjectionRecords } from "../orchestration-v2/ProjectionStore.ts";
import { runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import { restartStopRequested } from "../orchestration-v2/RestartContinuation.ts";
import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";
import { isServerPreCompactionFlushMessage } from "./botCompaction.ts";
import { nukoClip } from "./botChat/clip.ts";
import { nukoAnswerTurnItemTypes, nukoRunAnswerText } from "./botChat/replyToSender.ts";
import { nukoContinues, nukoTurnRunIds } from "./botChat/sharedTurn.ts";
import { ownerWords, renderOwnerText } from "./owner.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";
import { nukoIsOwnersNextMessage, nukoIsOwnersOwnStop } from "./ownerRunsNext.ts";

type Threads = Pick<ThreadManagementServiceShape, "getThreadShell" | "getThreadRecords">;
type Message = OrchestrationV2ConversationMessage;

const CLAUDE_CODE_FILLER_AFTER_A_CUT = /^no response requested\.?$/iu;

const MEMORY_IS_SAVED = /^flushed\.?$/iu;

const isAnswer = (text: string | undefined) =>
  text !== undefined &&
  text.trim() !== "" &&
  !CLAUDE_CODE_FILLER_AFTER_A_CUT.test(text.trim()) &&
  !MEMORY_IS_SAVED.test(text.trim());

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

export const nukoOpenOwnerMessages = Effect.fn("Nuko.openOwnerMessages")(function* (
  threads: Pick<Threads, "getThreadRecords">,
  threadId: ThreadId,
  runs: ReadonlyArray<OrchestrationV2Run>,
  last: OrchestrationV2Run,
) {
  const runIds = nukoTurnRunIds(runs, last).toReversed();
  const turn = runIds.flatMap((id) => runs.find((run) => run.id === id) ?? []);
  const records = yield* threads.getThreadRecords(
    threadId,
    ["messages", "turnItems", "providerTurns"],
    {
      messageRunIds: runIds,
      turnItemRunIds: runIds,
      turnItemTypes: [...nukoAnswerTurnItemTypes, "user_message"],
      providerTurnAttemptIds: turn.flatMap(({ activeAttemptId }) => activeAttemptId ?? []),
    },
  );
  return turn.flatMap((run, index) =>
    records.messages
      .flatMap((message) => {
        if (
          message.runId !== run.id ||
          message.role !== "user" ||
          !nukoIsOwnerMessage(message) ||
          message.idleCompaction !== undefined ||
          isNativeMaintenanceCommand(message)
        )
          return [];
        const joined = records.turnItems.find(
          (item) =>
            item.type === "user_message" &&
            item.messageId === message.id &&
            (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer"),
        );
        if (joined !== undefined)
          return joined.status === "completed" ? [{ message, at: joined.ordinal }] : [];
        const onlyResumesATurn = nukoContinues(run) !== undefined;
        return onlyResumesATurn ? [] : [{ message, at: -Infinity }];
      })
      .toSorted((left, right) => left.at - right.at)
      .filter(
        ({ at }) =>
          !answersAfter(run, at, records) &&
          !turn.slice(index + 1).some((later) => answersAfter(later, -Infinity, records)),
      )
      .map(({ message }) => message),
  );
});

const listed = (messages: ReadonlyArray<Message>, shownOfEach: number) =>
  messages
    .map(
      ({ text }) =>
        `- "${nukoClip(text.replace(/\s+/gu, " "), shownOfEach) || "(attachments only)"}"`,
    )
    .join("\n");

const nukoOpenOwnerMessagesNote = (messages: ReadonlyArray<Message>) =>
  messages.length === 0
    ? ""
    : `\n\n${ownerWords().Name} has no final answer from you yet to:\n${listed(messages, 4_000)}\nAnswer in this turn, even if this chat says that no response was requested. If you already answered one with send_to_user, do not repeat it.`;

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

const onlyTheOwnersPart = () =>
  renderOwnerText(
    " That turn was saving memory when {{owner}} wrote. The memory save is over: do not continue or repeat it, and do not reply FLUSHED. Only finish what {{owner}} asked, and end with the answer to {{owner}}.",
  );

export const nukoOwedAfterRestart = Effect.fn("Nuko.owedAfterRestart")(function* (
  threads: Pick<Threads, "getThreadRecords">,
  threadId: ThreadId,
  runs: ReadonlyArray<OrchestrationV2Run>,
  source: OrchestrationV2Run,
  { settled, lostWork }: { readonly settled: boolean; readonly lostWork: boolean },
) {
  const open = settled ? [] : yield* nukoOpenOwnerMessages(threads, threadId, runs, source);
  const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
    messageIds: [resumedFrom(runs, source).userMessageId],
  });
  const savedMemory = messages.some(isServerPreCompactionFlushMessage);
  const lostOwnersWork = lostWork && (source.nukoVisibility ?? "private") !== "private";
  if (savedMemory && open.length === 0 && !lostOwnersWork) return undefined;
  return `${savedMemory ? onlyTheOwnersPart() : ""}${nukoOpenOwnerMessagesNote(open)}`;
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
      turnItemTypes: ["run_interrupt_request"],
      turnItemStatuses: ["completed"],
    })
    .pipe(
      Effect.map(({ turnItems }) =>
        turnItems.some(
          (item) =>
            item.type === "run_interrupt_request" &&
            !nukoIsOwnersOwnStop(item) &&
            !nukoIsOwnersNextMessage(item),
        ),
      ),
    );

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
  const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"], {});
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
  const open = yield* nukoOpenOwnerMessages(threads, threadId, runs, run);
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
