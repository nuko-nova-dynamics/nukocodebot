import { nukoIsBot } from "@t3tools/contracts";
import {
  CommandId,
  type MilestoneEvent,
  type OrchestrationV2Notification,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { nukoChangeApprovalQuestions } from "./approvalQuestions.ts";

/**
 * The watch update a Bot gets when one of its workers waits on a permission approval. Upstream's
 * says Julio answers it in the Bot's chat; in Nuko the Bot answers it with t3_bot_approval.
 */
export const nukoWorkerApprovalWake = (thread: string | null, threadId: string | null): string =>
  `${thread}: waits for an approval. Read it with t3_bot_approval (action list) and answer it (threadId ${threadId}), or ask Julio first if it is his call.`;

/** Milestones the Bot wake reactor hears beyond upstream's: an approval a Bot asked about ending. */
export const NUKO_WAKE_MILESTONES = ["thread.input_resolved"] as const satisfies ReadonlyArray<
  MilestoneEvent["type"]
>;

type InputResolved = Extract<MilestoneEvent, { readonly type: "thread.input_resolved" }>;

/** The watch update for an approval the Bot handed to Julio, once it is answered or lapses. */
export const nukoAnsweredWake = (
  thread: string | null,
  event: InputResolved,
  isWorker: boolean,
): string => {
  const outcome =
    event.resolution === "resolved"
      ? "was answered"
      : event.resolution === "expired"
        ? "lapsed"
        : "was cancelled";
  return isWorker
    ? `${thread}: the approval you asked Julio about ${outcome}. It is no longer yours to answer; follow the thread from here.`
    : `${thread}: an approval ${outcome}.`;
};

export const nukoAnsweredNotification = (
  name: string,
  detail: string,
): OrchestrationV2Notification => ({
  source: { kind: "system" },
  outcome: "updated",
  summary: `${name}'s approval was answered`,
  detail,
});

/**
 * Whether `event` is an approval a Bot asked Julio about being answered, lapsing or cancelled.
 * Such an event wakes the Bot, which waits for it; its question closes here, so the list never
 * labels a later request with it.
 */
export const nukoWakesOnAnswer = Effect.fnUntraced(function* <E, R>(
  event: MilestoneEvent,
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
  threads: {
    readonly dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<unknown, E, R>;
  },
) {
  if (event.type !== "thread.input_resolved" || event.kind !== "approval") return false;
  if (event.threadId === null) return false;
  const worker = yield* projectionStore
    .findThread(event.threadId)
    .pipe(Effect.orElseSucceed(() => null));
  const botId = worker?.groupedUnderThreadId;
  if (botId == null) return false;
  const isAnswered = (question: { readonly threadId: string; readonly requestId: string }) =>
    question.threadId === event.threadId && question.requestId === event.requestId;
  let asked = false;
  yield* nukoChangeApprovalQuestions(
    projectionStore.findThread(botId).pipe(
      Effect.map((bot) => (nukoIsBot(bot) ? (bot.botConfig.approvalQuestions ?? []) : [])),
      Effect.orElseSucceed(() => []),
    ),
    (rest) =>
      threads.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`nuko-approval-answered:${event.id}`),
        threadId: botId,
        nukoApprovalQuestions: rest,
      }),
    (questions) => {
      asked = questions.some(isAnswered);
      return questions.filter((question) => !isAnswered(question));
    },
  ).pipe(Effect.ignoreCause({ log: true }));
  return asked;
});
