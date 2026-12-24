import {
  CommandId,
  type NukoApprovalQuestion,
  nukoIsBot,
  type OrchestrationV2Command,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { nukoApprovalButton, type NukoTypedDecision } from "./approvalButton.ts";
import { NukoAskSourceHolder } from "./botChat/askSource.ts";
import { pruneLinkedApprovalQuestions } from "./botApprovalTool.ts";
import { ownerWords } from "./owner.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";
import { nukoLeaveNotice } from "./undeliveredAnswer.ts";

type Message = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

const SHORTEST_TIME_TO_READ_AND_TYPE_MS = 2_000;
const DELIVERY_WATCH = "15 minutes";

export const nukoTypedDecision = (text: string): NukoTypedDecision | undefined => {
  const word = /^(yes|no)[.!]?$/i.exec(text.trim())?.[1]?.toLowerCase();
  return word === undefined ? undefined : word === "yes" ? "accept" : "decline";
};

const isOnlyTheOwnersWords = (message: Message) =>
  nukoIsOwnerMessage(message) &&
  message.guestMessageId === undefined &&
  message.sourcePlanRef === undefined &&
  message.attachments.length === 0 &&
  (message.context?.records.length ?? 0) === 0;

const theOneOpenQuestion = Effect.fn("Nuko.theOneOpenQuestion")(function* (
  botId: ThreadId,
  writtenAt: number,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const sql = yield* SqlClient.SqlClient;
  const bot = yield* threads.getThreadShell(botId);
  if (!nukoIsBot(bot) || bot.deletedAt !== null || bot.archivedAt !== null) return undefined;
  const { approvalQuestions = [], openWork = [] } = bot.botConfig;
  const [asked] = approvalQuestions;
  if (asked === undefined || approvalQuestions.length > 1) return undefined;
  if (writtenAt < Date.parse(asked.askedAt) + SHORTEST_TIME_TO_READ_AND_TYPE_MS) return undefined;
  if (openWork.some((work) => work.state === "needsInput" && work.threadId !== asked.threadId))
    return undefined;
  const somethingElseIsOpen = yield* sql`
    SELECT 1 FROM nuko_bot_questions WHERE bot_thread_id = ${botId} AND status = 'open'
    UNION ALL
    SELECT 1 FROM nuko_instruction_proposals WHERE bot_thread_id = ${botId} AND status = 'open'
    UNION ALL
    SELECT 1 FROM nuko_routines WHERE bot_thread_id = ${botId} AND pending_json IS NOT NULL
    UNION ALL
    SELECT 1
    FROM orchestration_v2_projection_runtime_requests AS request
    JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = request.thread_id
    WHERE request.status = 'pending' AND thread.deleted_at IS NULL AND thread.archived_at IS NULL
      AND (
        thread.thread_id = ${botId}
        OR json_extract(thread.payload_json, '$.groupedUnderThreadId') = ${botId}
      )
      AND NOT (
        ${asked.environmentId === undefined ? 1 : 0} = 1
        AND request.thread_id = ${asked.threadId}
        AND request.runtime_request_id = ${asked.requestId}
      )
    LIMIT 1
  `;
  return somethingElseIsOpen.length > 0 ? undefined : asked;
});

const tellItChangedNothing = Effect.fn("Nuko.tellTypedAnswerChangedNothing")(function* (
  message: Message,
  { threadId, environmentId }: NukoApprovalQuestion,
  why: "not-taken" | "ended-before",
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const owner = ownerWords();
  const typed = `"${message.text.trim()}"`;
  const [summary, what] =
    why === "ended-before"
      ? [
          `Your ${typed} came after that approval had ended`,
          `that approval had already ended, so it changed nothing.`,
        ]
      : [
          `Your ${typed} may not have reached the worker`,
          `it may not have reached that worker. If the approval still waits, ${owner.they} can answer it again.`,
        ];
  const where = environmentId === undefined ? "" : `, environmentId ${environmentId}`;
  yield* nukoLeaveNotice(
    threads,
    message.threadId,
    `nuko-typed-approval-lost:${message.messageId}`,
    summary,
    `${owner.name} typed ${typed} to answer the approval of worker ${threadId}${where}, and ${what} Tell ${owner.them}.`,
  );
});

const answerHere = Effect.fn("Nuko.typedAnswerHere")(function* <A, E, R>(
  message: Message,
  asked: NukoApprovalQuestion,
  decision: NukoTypedDecision,
  press: (command: OrchestrationV2Command) => Effect.Effect<A, E, R>,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const { threadId, requestId } = asked;
  const worker = yield* threads.getThreadShell(threadId);
  if (
    worker === null ||
    worker.deletedAt !== null ||
    worker.archivedAt !== null ||
    worker.groupedUnderThreadId !== message.threadId ||
    (yield* nukoApprovalButton(threadId, requestId, decision)) !== "shown"
  )
    return;
  const commandId = CommandId.make(`nuko-typed-approval:${message.commandId}`);
  const pressed = yield* Effect.exit(
    press({ type: "runtime-request.respond", commandId, threadId, requestId, decision }),
  );
  if (pressed._tag === "Failure") {
    if ((yield* nukoApprovalButton(threadId, requestId, decision)) !== "ended")
      yield* tellItChangedNothing(message, asked, "not-taken");
    return;
  }
  yield* threads.awaitAnswerTaken(commandId).pipe(
    Effect.timeoutOption(DELIVERY_WATCH),
    Effect.flatMap((taken) =>
      Option.getOrElse(taken, () => true)
        ? Effect.void
        : tellItChangedNothing(message, asked, "not-taken"),
    ),
    Effect.ignoreCause({ log: true }),
    Effect.forkDetach,
  );
});

const answerThere = Effect.fn("Nuko.typedAnswerThere")(function* (
  message: Message,
  asked: NukoApprovalQuestion,
  environmentId: NonNullable<NukoApprovalQuestion["environmentId"]>,
  decision: NukoTypedDecision,
) {
  const answerApproval = (yield* NukoAskSourceHolder).port?.answerApproval;
  const { threadId, requestId } = asked;
  const answered =
    answerApproval === undefined
      ? "unreachable"
      : yield* answerApproval(
          message.threadId,
          { environmentId, threadId, requestId },
          decision,
        ).pipe(
          Effect.as("answered" as const),
          Effect.catch((why) => Effect.succeed(why)),
        );
  if (answered === "answered" || answered === "settled")
    yield* pruneLinkedApprovalQuestions(
      message.threadId,
      environmentId,
      threadId,
      [asked],
      new Set(),
    );
  if (answered !== "answered")
    yield* tellItChangedNothing(
      message,
      asked,
      answered === "settled" ? "ended-before" : "not-taken",
    );
});

export const nukoWithTypedApproval = <A, E, R>(
  command: OrchestrationV2Command,
  send: (command: OrchestrationV2Command) => Effect.Effect<A, E, R>,
) => {
  if (command.type !== "message.dispatch") return send(command);
  const { nukoWrittenMsAgo, ...message } = command;
  const decision = nukoTypedDecision(message.text);
  if (
    decision === undefined ||
    nukoWrittenMsAgo === undefined ||
    !isOnlyTheOwnersWords({ ...message, createdBy: "user" })
  )
    return send(message);
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const writtenAt = (yield* Clock.currentTimeMillis) - nukoWrittenMsAgo;
    const asked = (yield* threads.hasReceipt(message.commandId))
      ? undefined
      : yield* theOneOpenQuestion(message.threadId, writtenAt);
    if (asked === undefined) return;
    if (asked.environmentId === undefined) return yield* answerHere(message, asked, decision, send);
    yield* answerThere(message, asked, asked.environmentId, decision).pipe(
      Effect.ignoreCause({ log: true }),
      Effect.forkDetach,
    );
  }).pipe(Effect.ignoreCause({ log: true }), Effect.andThen(send(message)));
};
