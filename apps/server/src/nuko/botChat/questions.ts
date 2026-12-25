import { CommandId, type MessageId, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import {
  NukoBotChatError,
  type NukoBotDraft,
  type NukoBotQuestionAnswer,
  type NukoBotQuestionOption,
  type NukoQuestionAnswerInput,
  type NukoQuestionDismissInput,
  type NukoQuestionReplyInput,
  type NukoQuestionRetryInput,
} from "@t3tools/contracts/nuko/botChat";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { nukoOptionLetter } from "@t3tools/shared/nuko/chatCards";
import { nukoChatEventFromToolItem } from "@t3tools/shared/nuko/chatEvent";
import {
  isPullRequestWatchTask,
  pendingBackgroundTurnItems,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoIsBackgroundWorkRefusal } from "../backgroundWorkRefusal.ts";
import {
  nukoChiefQuestionWakeMessageId,
  nukoDraftReplyMessageId,
  nukoQuestionAnswerMessageId,
} from "./answerMessage.ts";
import type { NukoQueuedChiefNotice } from "./chiefNotice.ts";
import { earlierAnswersText } from "./earlierAnswers.ts";
import {
  NukoAskSourceHolder,
  type NukoAskSourcePort,
  type NukoSubjectCard,
  type NukoSubjectCardThere,
  nukoAnswersForSource,
  nukoSharedSeenFrom,
  nukoSubjectOfKey,
} from "./askSource.ts";
import {
  NUKO_ACTIVE_RUN_STATUSES,
  nukoAnswerTaken,
  nukoIsSteer,
  nukoRunPromptFate,
  nukoRunPromptTaker,
} from "./answerTaken.ts";
import { nukoStopRequestedSince } from "./stopHeld.ts";
import {
  NUKO_CHIEF_REVIEW_UNREAD_MS,
  NukoBotChat,
  type NukoStoredQuestion,
  nukoQuestionHoldsSecret,
  nukoSubjectCardOf,
} from "./BotChatService.ts";
import type { QuestionMailRecord, QuestionMailState } from "./store.ts";
import { NukoDraftMail, type NukoDraftMailPort, type NukoMailStep } from "../behest/draftMail.ts";
import { ownerWords, renderOwnerText } from "../owner.ts";
import { parseRsiCardSourceKey, type RsiCardKind } from "../rsi/approvalCards.ts";
import { RsiService } from "../rsi/RsiService.ts";

/**
 * How long an answer may wait for something no stored event ends (its send to commit, or a held
 * message on an idle Bot to start) before its card says it did not arrive.
 */
export const NUKO_ANSWER_DELIVERY_WAIT_MS = 15 * 60_000;
const SCAN_EVERY_MS = 30_000;
const LOOK_SPACING_MS = 250;
const NUKO_SOURCE_ANSWER_WAIT_MS = 10 * 60_000;
const SOURCE_CALL_TIMEOUT = "15 seconds";
const NUKO_MAIL_SEND_WAIT_MS = 10 * 60_000;
const SHARED_FOLLOW_MAX_MS = 7 * 24 * 60 * 60_000;
const PLACE_WITHOUT_RUN_AFTER_MS = 2 * 60_000;

const quote = (text: string) =>
  text
    .split(/\r\n|[\r\n\u0085\u2028\u2029]/u)
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");

function nukoSentDraftText(
  sent: NukoBotDraft,
  asked: NukoBotDraft | null,
  mail: NukoMailOutcome | null,
): string {
  const what = sent.kind === "email" ? "email" : "message";
  const owner = ownerWords();
  const edited =
    asked !== null &&
    (asked.subject !== sent.subject ||
      asked.body !== sent.body ||
      JSON.stringify(asked.mail ?? null) !== JSON.stringify(sent.mail ?? null));
  const act =
    mail !== null
      ? nukoMailOutcomeText(mail, edited)
      : asked === null
        ? sent.mail === undefined
          ? `The Bot whose card showed it sends it; do not send it yourself.`
          : `Nuko sends it through Behest for the Bot whose card showed it; do not send it yourself.`
        : edited
          ? `${owner.Name} edited it. Send it exactly as written below, once.`
          : `${owner.Name} did not change it. Send it exactly as written below, once.`;
  const fields =
    sent.mail === undefined
      ? `${sent.from === undefined ? "" : `From: ${sent.from}\n`}To: ${sent.to}`
      : [
          `From: ${sent.mail.from.address}`,
          ...(sent.mail.to.length === 0 ? [] : [`To: ${sent.mail.to.join(", ")}`]),
          ...((sent.mail.cc ?? []).length === 0 ? [] : [`Cc: ${sent.mail.cc!.join(", ")}`]),
          ...((sent.mail.bcc ?? []).length === 0 ? [] : [`Bcc: ${sent.mail.bcc!.join(", ")}`]),
          ...((sent.mail.attachments ?? []).length === 0
            ? []
            : [`Files: ${sent.mail.attachments!.map((file) => file.name).join(", ")}`]),
        ].join("\n");
  const subject = sent.subject === undefined ? "" : `\nSubject: ${sent.subject}`;
  const asJson = /\r|[\u0085\u2028\u2029]/u.test(sent.body);
  const how = !asJson
    ? ""
    : asked === null || mail !== null
      ? " Its body is the JSON string below."
      : " Its body is the JSON string below: decode it and send exactly that text.";
  const body = asJson
    ? `Body (JSON): ${JSON.stringify(sent.body).replace(
        /[\u0085\u2028\u2029]/gu,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
      )}`
    : sent.body;
  const exact = `${fields}${subject}\n\n${body}`
    .split(/\r\n|[\r\n\u0085\u2028\u2029]/u)
    .map((line) => (line === "" ? ">" : `> ${line}`))
    .join("\n");
  return `${quote(`Nuko: ${owner.Name} pressed Send on this ${what}. ${act}${how}`)}\n${exact}`;
}

/** Where an email Nuko sent for a draft card ended in Behest, for the Bot that asked. */
export interface NukoMailOutcome {
  readonly state: "sent" | "held" | "failed" | "unsure";
  readonly reason?: string;
}

const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim().slice(0, 300);

function nukoMailOutcomeText(mail: NukoMailOutcome, edited: boolean): string {
  const owner = ownerWords();
  const changes = edited ? `${owner.Name} edited it, and ` : "";
  const why = mail.reason === undefined ? "" : ` (${oneLine(mail.reason)})`;
  switch (mail.state) {
    case "sent":
      return `${changes}Nuko sent it through Behest as written below. It is gone: do not send it again.`;
    case "held":
      return `${changes}Nuko gave it to Behest, which holds it for an approval${why}; Behest sends it once approved. Do not send it again or another way.`;
    case "failed":
      return `${changes}Nuko could not send it through Behest${why}. It did not go out. Do not send it yourself or another way; tell ${owner.them} why in one line.`;
    case "unsure":
      return `${changes}Nuko asked Behest to send it, but Behest did not confirm${why}, so it may have gone. Do not send it again; ask ${owner.them} to check the Sent folder.`;
  }
}

const nukoMailOutcome = (question: NukoStoredQuestion): NukoMailOutcome | null => {
  const state = question.mailState;
  if (state !== "sent" && state !== "held" && state !== "failed" && state !== "unsure") {
    return null;
  }
  const reason = question.mailRecord.reason;
  return reason === undefined ? { state } : { state, reason };
};

/**
 * the owner's message to the Bot. Everything the Bot wrote (the question and the options he picked) is
 * quoted, so none of it reads as his words; only the options' letters or what he typed are his.
 */
export function nukoQuestionAnswerText(
  question: string,
  options: ReadonlyArray<NukoBotQuestionOption>,
  answer: NukoBotQuestionAnswer,
  /** Nuko's own line, quoted after his answer: what became of a relayed worker question. */
  note?: string,
  /** The draft the card asked to send, as the Bot wrote it. */
  draft: NukoBotDraft | null = null,
  /** Where the email Nuko sent for it ended, when Nuko sent it. */
  mail: NukoMailOutcome | null = null,
): string {
  const noted = note === undefined ? "" : `\n\n${quote(`Nuko: ${note}`)}`;
  if (!("option" in answer) && !("options" in answer)) {
    return `${quote(question)}\n\n${answer.text.trim()}${noted}`;
  }
  const indexes = "option" in answer ? [answer.option] : answer.options;
  const picked = indexes.map((index) => {
    const letter = nukoOptionLetter(index);
    const option = options[index];
    return option?.detail === undefined
      ? `${letter}. ${option?.label ?? ""}`
      : `${letter}. ${option.label}\n${option.detail}`;
  });
  const letters = indexes.map(nukoOptionLetter).join(", ");
  const typed = "options" in answer && answer.text !== undefined ? answer.text.trim() : "";
  const own = typed === "" ? letters : `${letters}\n\n${typed}`;
  const sent =
    "option" in answer && answer.draft !== undefined
      ? `\n\n${nukoSentDraftText(answer.draft, draft, mail)}`
      : "";
  return `${quote(question)}\n>\n${quote(picked.join("\n"))}\n\n${own}${sent}${noted}`;
}

function nukoDraftReplyText(question: string, questionId: string, text: string): string {
  const owner = ownerWords();
  const note = `Nuko: ${owner.Name} replied to this draft card (questionId ${questionId}) without pressing Send. Nothing went out, and the card is still open. Do what ${owner.they} ${owner.verb("asks", "ask")}. To show ${owner.them} a revised draft, close this card with t3_bot_question_close, then post the new draft with t3_bot_ask. Send nothing until ${owner.they} ${owner.verb("presses", "press")} Send on a card.`;
  return `${quote(question)}\n\n${text.trim()}\n\n${quote(note)}`;
}

function nukoChiefQuestionWakeText(
  botName: string,
  card: Pick<NukoStoredQuestion, "questionId" | "question" | "options" | "multiSelect">,
  earlier: string,
): string {
  const owner = ownerWords();
  const optionLines = card.options
    .map((option, index) => {
      const base = `${index}. ${option.label}`;
      return option.detail === undefined ? base : `${base} (${option.detail})`;
    })
    .join("\n");
  const mode = card.multiSelect ? " (multi-select: pass options)" : " (single-choice: pass option)";
  return [
    `${botName} posted a decision card (questionId ${card.questionId}) for chief-of-staff review before it goes to ${owner.name}:`,
    "",
    quote(card.question),
    "",
    `Options${mode}:`,
    quote(optionLines),
    "",
    ...(earlier === "" ? [] : [earlier, ""]),
    `If ${owner.possessive} standing rules cover this decision, answer it now with t3_bot_question_answer (questionId ${card.questionId}). If it is outside ${owner.their} standing rules and needs ${owner.them}, pass it to ${owner.them} with t3_bot_question_answer (questionId ${card.questionId}, escalate: true). Do not call send_to_user unless ${owner.name} needs to hear from you separately.`,
  ].join("\n");
}
function nukoSourceNote(question: NukoStoredQuestion): string | undefined {
  const { shared } = question;
  if (shared !== null) {
    const where = shared.machine === undefined ? "" : ` on ${shared.machine}`;
    const subject =
      question.subjectKey === null ? "" : ` (${nukoSubjectOfKey(question.subjectKey)})`;
    const owner = ownerWords();
    if (question.answeredBy !== null) {
      return `${question.answeredBy.name} (chief of staff) answered this on ${shared.owner}'s card${where}, which asked about the same item you asked about${subject}. ${shared.owner} got this answer too; leave its part to it, and do not ask ${owner.them} again.`;
    }
    return `${owner.Name} answered this on ${shared.owner}'s card${where}, which asked ${owner.them} about the same item you asked about${subject}. ${shared.owner} got this answer too; leave its part to it, and do not ask ${owner.them} again.`;
  }
  const { source, answer } = question;
  if (source === null || answer === null) return undefined;
  const where = `${source.title ?? "the worker's thread"} (threadId ${source.threadId}, environmentId ${source.environmentId})`;
  switch (question.sourceState) {
    case "sent":
      return `sent this answer to the worker's question in ${where}. Do not answer that question again.`;
    case "settled":
      return `the worker's question in ${where} was already answered or closed, so this answer did not go to it.`;
    case "unsure":
      return `tried to send this answer to the worker's question in ${where}, but its machine did not confirm it, so it is not known whether the worker got it. Read that thread first, and answer the question with t3_pending_request only if it is still pending.`;
    case "manual": {
      const mapped = nukoAnswersForSource(source.questions, question.options, answer);
      const reason = "reason" in mapped ? mapped.reason : "the worker's machine did not take it";
      return `could not send this answer to the worker's question in ${where} (${reason}). Answer it yourself with t3_pending_request (action respond, requestId ${source.requestId}).`;
    }
    default:
      return undefined;
  }
}

const nukoOwnTurnNote = () =>
  renderOwnerText(
    "you already read this answer in the turn before. It counts as {{owner's}} own message now, so do what a tool refused or held then, after checking that it is not done yet and that {{owner}} wrote nothing against it since. If you started a worker because of this answer, send it one short follow-up, so its work counts as {{owner's}} order. Do not ask {{owner}} again, and do not repeat what you already told {{them}}.",
  );

type Projections = Pick<
  ProjectionStore.ProjectionStoreV2["Service"],
  | "findThread"
  | "getMessagesById"
  | "getRun"
  | "getThreadRecords"
  | "hasRunInterruptRequest"
  | "findFirstManualContinuation"
>;

interface Deps {
  readonly chat: NukoBotChat["Service"];
  readonly projections: Projections;
  readonly dispatch: ThreadManagementService.ThreadManagementServiceShape["dispatch"];
  readonly continuationPending: (runId: RunId) => Effect.Effect<boolean>;
  readonly stopRequestedSince: ReturnType<typeof nukoStopRequestedSince>;
  readonly sources?: () => NukoAskSourcePort | undefined;
  readonly sql?: SqlClient.SqlClient;
  readonly titleOf?: (botThreadId: ThreadId) => Effect.Effect<string>;
  readonly earlierAnswers?: (question: NukoStoredQuestion) => Effect.Effect<string>;
  readonly mail?: () => NukoDraftMailPort | undefined;
  readonly rsiApproval?: (input: {
    readonly kind: RsiCardKind;
    readonly botThreadId: ThreadId;
    readonly improvementId: string;
    readonly questionId: string;
    readonly revision: number;
    readonly answer: NukoBotQuestionAnswer;
  }) => Effect.Effect<string | undefined>;
  readonly rsiDismiss?: (input: {
    readonly kind: RsiCardKind;
    readonly botThreadId: ThreadId;
    readonly improvementId: string;
    readonly questionId: string;
    readonly revision: number;
  }) => Effect.Effect<void>;
}

type Seen =
  | { readonly kind: "missing" }
  | { readonly kind: "queued"; readonly run: OrchestrationV2Run }
  | { readonly kind: "starting" }
  | { readonly kind: "delivered" }
  | { readonly kind: "dead"; readonly run?: OrchestrationV2Run };

const gone = (thread: OrchestrationV2AppThread | null): thread is null =>
  thread === null || thread.deletedAt !== null || thread.archivedAt !== null;

const cannotAnswer = () =>
  new NukoBotChatError({ message: "This Bot can no longer take answers." });

/**
 * Delivers answers from what is stored, never from what a send returned, so a restart continues it.
 * One look at a time per Bot: a second would take an email still being sent for one a restart cut off.
 */
export const makeNukoQuestionDelivery = Effect.fn("Nuko.questionDelivery")(function* (deps: Deps) {
  const { chat, projections, dispatch } = deps;
  const since = yield* Clock.currentTimeMillis;
  const looks = yield* Queue.sliding<void>(1);
  let watched: ReadonlySet<ThreadId> = new Set();
  const bots = new Map<ThreadId, { readonly lock: Semaphore.Semaphore; lookWaits: boolean }>();
  const botOf = (threadId: ThreadId) => {
    const bot = bots.get(threadId) ?? { lock: Semaphore.makeUnsafe(1), lookWaits: false };
    bots.set(threadId, bot);
    return bot;
  };
  const oneAtATimePerBot = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    { threadId }: { readonly threadId: ThreadId },
  ) => effect.pipe(botOf(threadId).lock.withPermits(1));

  const see = Effect.fn("Nuko.questionDelivery.see")(function* (question: NukoStoredQuestion) {
    const threadId = question.botThreadId;
    const messageId = nukoQuestionAnswerMessageId(question.questionId, question.attempt);
    const read = projections
      .getMessagesById(threadId, [messageId])
      .pipe(Effect.map((messages) => messages.get(messageId)));
    const message = yield* read;
    if (message === undefined) return { kind: "missing" } satisfies Seen;
    const run =
      message.runId === null ? undefined : yield* projections.getRun(threadId, message.runId);
    if (run === undefined) return { kind: "starting" } satisfies Seen;
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_message"],
      turnItemRunIds: [run.id],
    });
    const item = turnItems.find(
      (candidate) => candidate.type === "user_message" && candidate.messageId === messageId,
    );
    if (item?.type === "user_message" && nukoIsSteer(item)) {
      if (yield* nukoAnswerTaken(projections, threadId, item, run)) {
        return { kind: "delivered" } satisfies Seen;
      }
      return { kind: item.status === "pending" ? "starting" : "dead" } satisfies Seen;
    }
    if (run.status === "queued") return { kind: "queued", run } satisfies Seen;
    const seen = yield* seeRun(threadId, run);
    const movedOn = (yield* read)?.runId !== run.id;
    return movedOn ? ({ kind: "starting" } satisfies Seen) : seen;
  });

  const seeRun = Effect.fnUntraced(function* (threadId: ThreadId, run: OrchestrationV2Run) {
    const fate = yield* nukoRunPromptFate(projections, threadId, run);
    if (fate === "taken") return { kind: "delivered" } satisfies Seen;
    if (fate === "waiting") return { kind: "starting" } satisfies Seen;
    return { kind: "dead", run } satisfies Seen;
  });

  const send = Effect.fn("Nuko.questionDelivery.send")(function* (
    question: NukoStoredQuestion,
    answer: NukoBotQuestionAnswer,
    extraNote: string | undefined,
    busy: boolean,
  ) {
    const messageId = nukoQuestionAnswerMessageId(question.questionId, question.attempt);
    const baseNote = question.ownTurn ? nukoOwnTurnNote() : (extraNote ?? nukoSourceNote(question));
    const note =
      question.answeredBy === null
        ? baseNote
        : baseNote === undefined
          ? `${question.answeredBy.name} (chief of staff) answered this decision card for ${ownerWords().name}.`
          : question.shared !== null
            ? baseNote
            : `${question.answeredBy.name} (chief of staff) answered this decision card for ${ownerWords().name}. ${baseNote}`;
    const message = {
      type: "message.dispatch" as const,
      commandId: CommandId.make(messageId),
      threadId: question.botThreadId,
      messageId,
      text: nukoQuestionAnswerText(
        question.question,
        question.options,
        answer,
        note,
        question.draft,
        nukoMailOutcome(question),
      ),
      attachments: [],
      dispatchMode: { type: "queue_after_active" as const },
      ...(question.answeredBy === null
        ? {
            createdBy: "user" as const,
            creationSource: question.answerSource,
          }
        : {
            createdBy: "agent" as const,
            creationSource: "server" as const,
            senderThreadId: question.answeredBy.botThreadId,
            nukoBotTurn: { bot: question.answeredBy.name, actsForMe: true as const },
          }),
    };
    const queue = dispatch({
      ...message,
      explicitQueue: true,
      ...(question.ownTurn && question.answeredAt !== null
        ? { nukoOwnTurnFrom: question.answeredAt }
        : {}),
    });
    if (!busy || question.ownTurn) return yield* queue;
    const deliveryIntent = question.answeredBy === null ? "auto" : "steer";
    return yield* dispatch({ ...message, deliveryIntent }).pipe(
      Effect.catchTags({ OrchestratorSteerBlockedByQuestionError: () => queue }),
    );
  });

  const turns = Effect.fn("Nuko.questionDelivery.turns")(function* (threadId: ThreadId) {
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      runStatuses: NUKO_ACTIVE_RUN_STATUSES,
      includeLatestExecutedRun: true,
    });
    const latest = latestExecutedRun(runs);
    return {
      busy: runs.some((run) => NUKO_ACTIVE_RUN_STATUSES.includes(run.status)),
      latest,
      continuing: latest !== null && (yield* deps.continuationPending(latest.id)),
    };
  });

  const mayStart = Effect.fn("Nuko.questionDelivery.mayStart")(function* (
    threadId: ThreadId,
    latest: OrchestrationV2Run | null,
  ) {
    if (latest === null) return true;
    if (latest.status === "failed") return false;
    return !(yield* projections.hasRunInterruptRequest(threadId, latest.id));
  });

  const refusedForBackgroundWork = Effect.fn("Nuko.questionDelivery.refusedForBackgroundWork")(
    function* (threadId: ThreadId, run: OrchestrationV2Run) {
      if (run.status !== "failed") return null;
      const failed = yield* projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemRunIds: [run.id],
        turnItemTypes: ["error"],
      });
      const failure = latestRootProviderFailure(run, failed.turnItems ?? []);
      if (!nukoIsBackgroundWorkRefusal(failure?.message)) return null;
      const work = yield* projections.getThreadRecords(
        threadId,
        ["turnItems", "providerThreads", "runs"],
        {
          turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
          turnItemStatuses: ["pending", "running", "waiting"],
          runStatuses: ["rolled_back"],
          ...(run.providerThreadId === null ? {} : { providerThreadIds: [run.providerThreadId] }),
        },
      );
      return {
        working:
          (work.providerThreads ?? []).some((providerThread) =>
            (providerThread.pendingBackgroundTasks ?? []).some(
              (task) => !isPullRequestWatchTask(task),
            ),
          ) ||
          pendingBackgroundTurnItems({
            turnItems: work.turnItems ?? [],
            runs: work.runs ?? [],
          }).some((item) => item.type !== "subagent" || item.origin !== "app_owned"),
      };
    },
  );

  const stoppedSince = (question: NukoStoredQuestion) =>
    deps.stopRequestedSince(question.botThreadId, question.deliverySince);

  const forward = Effect.fn("Nuko.questionDelivery.forward")(function* (
    question: NukoStoredQuestion,
  ) {
    if (question.source === null || question.answer === null) return question;
    const port = deps.sources?.();
    const mapped = nukoAnswersForSource(
      question.source.questions,
      question.options,
      question.answer,
    );
    let to: "sent" | "settled" | "unsure" | "manual" | undefined;
    const triedBefore = question.sourceState === "tried";
    if (port === undefined || "reason" in mapped) {
      to = "manual";
    } else {
      if (!triedBefore) yield* chat.delivery.sourceMove(question, "tried", ["pending"]);
      const sent = yield* port
        .respond(
          question.botThreadId,
          question.source,
          mapped.answers,
          question.answeredBy ?? undefined,
        )
        .pipe(
          Effect.timeoutOrElse({
            duration: SOURCE_CALL_TIMEOUT,
            orElse: () => Effect.fail("unreachable" as const),
          }),
          Effect.exit,
        );
      if (Exit.isSuccess(sent)) to = "sent";
      else {
        const failed = Cause.findErrorOption(sent.cause);
        const reason = Option.getOrElse(failed, () => "unreachable" as const);
        const now = yield* Clock.currentTimeMillis;
        to =
          reason === "unreachable" &&
          now - Math.max(question.deliverySince, since) < NUKO_SOURCE_ANSWER_WAIT_MS
            ? undefined
            : triedBefore
              ? "unsure"
              : reason === "settled"
                ? "settled"
                : "manual";
      }
    }
    if (to === undefined) return null;
    yield* chat.delivery.sourceMove(question, to);
    return (yield* chat.delivery.find(question.questionId)) ?? question;
  });

  const sendMail = Effect.fn("Nuko.questionDelivery.sendMail")(function* (
    question: NukoStoredQuestion,
  ) {
    const draft =
      question.answer !== null && "option" in question.answer ? question.answer.draft : undefined;
    const record = question.mailRecord;
    const move = (
      from: ReadonlyArray<QuestionMailState>,
      to: QuestionMailState,
      next: QuestionMailRecord,
    ) => chat.delivery.mailMove(question, from, to, next);
    const settled = (step: NukoMailStep, sent: QuestionMailRecord) =>
      step.kind === "done"
        ? move(["sending"], "sent", {
            ...sent,
            ...(step.id === null ? {} : { messageId: step.id }),
          })
        : step.kind === "held"
          ? move(["sending"], "held", {
              ...sent,
              ...(step.heldId === null ? {} : { heldId: step.heldId }),
              reason: step.reason,
            })
          : step.kind === "refused"
            ? move(["sending"], "failed", { ...sent, reason: step.reason })
            : move(["sending"], "unsure", { ...sent, reason: step.reason });
    const port = deps.mail?.();
    const waited = Effect.map(
      Clock.currentTimeMillis,
      (now) => now - Math.max(question.deliverySince, since) >= NUKO_MAIL_SEND_WAIT_MS,
    );
    if (draft?.mail === undefined || port === undefined) {
      yield* move(["pending", "sending"], "failed", {
        ...record,
        reason: "This server cannot send email through Behest.",
      });
    } else if (question.mailState === "pending") {
      const prepared = yield* port.prepare(question.botThreadId, question.questionId, draft);
      if (prepared.kind === "ready") {
        if (!(yield* move(["pending"], "sending", record))) return null;
        yield* settled(
          yield* port.send(question.botThreadId, question.questionId, draft, prepared.files),
          record,
        );
      } else if (prepared.kind === "unreachable") {
        if (!(yield* waited)) return null;
        yield* move(["pending"], "failed", { ...record, reason: prepared.reason });
      } else {
        yield* move(["pending"], "failed", {
          ...record,
          reason: "reason" in prepared ? prepared.reason : "Behest did not take the files.",
        });
      }
    } else {
      // A send went out and the server stopped before Behest answered: it may have gone, and
      // Behest has no way to send it at most once again, so it is never repeated.
      yield* move(["sending"], "unsure", { ...record, reason: "Behest did not confirm the send." });
    }
    return yield* chat.delivery.find(question.questionId);
  });

  const isOverdue = (question: NukoStoredQuestion) =>
    Effect.map(
      Clock.currentTimeMillis,
      (now) => now - Math.max(question.deliverySince, since) >= NUKO_ANSWER_DELIVERY_WAIT_MS,
    );

  const deliver = Effect.fn("Nuko.questionDelivery.deliver")(function* (asked: NukoStoredQuestion) {
    if (asked.delivery === null || asked.delivery === "delivered") return;
    let question = asked;
    while (
      question.answeredBy === null &&
      (question.mailState === "pending" || question.mailState === "sending")
    ) {
      const next = yield* sendMail(question);
      if (next === null) return "not handed over";
      question = next;
    }
    if (question.sourceState === "pending" || question.sourceState === "tried") {
      const forwarded = yield* forward(question);
      if (forwarded === null) return "not handed over";
      question = forwarded;
    }
    const live = question.delivery !== "failed";
    const now = yield* Clock.currentTimeMillis;
    const overdue = yield* isOverdue(question);
    const fail = chat.delivery.move(question, ["pending", "sent"], "failed");
    const thread = yield* projections.findThread(question.botThreadId);
    if (gone(thread)) return live && overdue ? yield* fail : undefined;
    let seen = yield* see(question);
    if (seen.kind === "missing" && question.delivery === "pending") {
      if (question.answer === null) return yield* fail;
      let rsiNote: string | undefined;
      const rsiCard = parseRsiCardSourceKey(question.sourceKey);
      if (
        question.answeredBy === null &&
        !question.ownTurn &&
        rsiCard !== null &&
        deps.rsiApproval !== undefined
      ) {
        rsiNote = yield* deps
          .rsiApproval({
            kind: rsiCard.kind,
            botThreadId: question.botThreadId,
            improvementId: rsiCard.improvementId,
            questionId: question.questionId,
            revision: rsiCard.revision,
            answer: question.answer,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not apply RSI approval card answer.", {
                questionId: question.questionId,
                improvementId: rsiCard.improvementId,
                cause,
              }).pipe(Effect.as(undefined)),
            ),
          );
      }
      const bot = yield* turns(question.botThreadId);
      if (bot.continuing) return overdue ? yield* fail : "not handed over";
      if (yield* stoppedSince(question)) return yield* fail;
      const sent = yield* Effect.exit(send(question, question.answer, rsiNote, bot.busy));
      seen = yield* see(question);
      if (seen.kind === "missing") {
        if (overdue || (Exit.isFailure(sent) && Cause.hasFails(sent.cause))) return yield* fail;
        return Exit.isFailure(sent) ? "not handed over" : undefined;
      }
    }
    switch (seen.kind) {
      case "missing":
        return yield* fail;
      case "delivered":
        return yield* chat.delivery.move(question, ["pending", "sent", "failed"], "delivered");
      case "dead": {
        const refused =
          live && seen.run !== undefined
            ? yield* refusedForBackgroundWork(question.botThreadId, seen.run)
            : null;
        if (refused === null) return yield* fail;
        if (refused.working || (yield* turns(question.botThreadId)).busy) return "not handed over";
        if (question.startRequested || (yield* stoppedSince(question))) return yield* fail;
        yield* chat.delivery.rearm(question, question.attempt + 1, ["pending", "sent"]);
        yield* lookSoon;
        return "not handed over";
      }
      case "starting":
        return yield* chat.delivery.move(question, ["pending", "failed"], "sent");
      case "queued": {
        if (!live) return;
        yield* chat.delivery.move(question, ["pending"], "sent");
        const bot = yield* turns(question.botThreadId);
        if (bot.busy) return;
        if (bot.continuing) return overdue ? yield* fail : undefined;
        const stoppedAfterAnswer = yield* stoppedSince(question);
        const start =
          seen.run.queueHeld === true &&
          !stoppedAfterAnswer &&
          (question.startRequested ||
            (bot.latest?.status !== "failed" && seen.run.nukoHeldBy !== "owner"));
        if (!start) return overdue ? yield* fail : undefined;
        const started = yield* Effect.exit(
          dispatch({
            type: "queued-run.start",
            commandId: CommandId.make(`nuko-question-start:${seen.run.id}:${now}`),
            threadId: question.botThreadId,
            runId: seen.run.id,
            ...(question.startRequested ? {} : { nukoBy: "server" as const }),
          }),
        );
        if (Exit.isSuccess(started)) return;
        yield* Effect.logWarning("Could not start a question card's held answer.", {
          questionId: question.questionId,
          cause: started.cause,
        });
        if (overdue) yield* fail;
      }
    }
  });

  const place = Effect.fn("Nuko.questionDelivery.place")(function* (question: NukoStoredQuestion) {
    const threadId = question.botThreadId;
    if ((yield* projections.findThread(threadId)) === null) {
      return yield* chat.delivery.place(question, "composer");
    }
    if (question.askedRunId === null) {
      if (parseRsiCardSourceKey(question.sourceKey) !== null) {
        yield* chat.delivery.place(question, "composer");
        return;
      }
      const age = (yield* Clock.currentTimeMillis) - Date.parse(question.createdAt);
      if (age >= PLACE_WITHOUT_RUN_AFTER_MS) yield* chat.delivery.place(question, "composer");
      return;
    }
    const runId = RunId.make(question.askedRunId);
    const run = yield* projections.getRun(threadId, runId);
    if (question.anchor === "timeline") {
      if (run === undefined || run.status === "rolled_back") {
        yield* chat.delivery.place(question, "composer");
      }
      return;
    }
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunId: runId,
      turnItemTypes: ["dynamic_tool"],
      turnItemStatuses: ["completed"],
    });
    const drawn = turnItems.some((item) => {
      if (item.type !== "dynamic_tool") return false;
      const event = nukoChatEventFromToolItem({
        toolName: item.toolName,
        output: compactDynamicToolOutput(item.output, item.toolName),
      });
      return event?.kind === "question" && event.questionId === question.questionId;
    });
    if (drawn) return yield* chat.delivery.place(question, "timeline");
    if (
      run === undefined ||
      (run.status !== "queued" && !NUKO_ACTIVE_RUN_STATUSES.includes(run.status))
    ) {
      yield* chat.delivery.place(question, "composer");
    }
  });

  const quietly = <A, E>(effect: Effect.Effect<A, E>, questionId: string) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not look at a question card.", { questionId, cause }),
      ),
    );

  const followShared = Effect.fn("Nuko.questionDelivery.followShared")(function* (here: boolean) {
    const port = deps.sources?.();
    const waiting = (yield* chat.subjects.waiting).filter(
      (row) => row.shared !== null && (row.shared.environmentId === undefined) === here,
    );
    yield* Effect.forEach(
      waiting,
      Effect.fn("Nuko.questionDelivery.followSharedRow")(
        function* (row) {
          const shared = row.shared!;
          let card: NukoSubjectCard | null;
          if (shared.environmentId === undefined) {
            let followed = yield* chat.subjects.cardById(shared.questionId);
            if (
              followed?.status === "open" &&
              gone(yield* projections.findThread(followed.botThreadId))
            ) {
              yield* chat.subjects.retire(followed.questionId);
              followed = yield* chat.subjects.cardById(shared.questionId);
            }
            card = followed === null ? null : nukoSubjectCardOf(followed, shared.owner);
          } else {
            const read =
              port?.readSubjectCard === undefined
                ? Option.none()
                : yield* port
                    .readSubjectCard(row.botThreadId, shared.environmentId, shared.questionId)
                    .pipe(Effect.option);
            if (Option.isSome(read)) card = read.value;
            else {
              card = yield* chat.subjects.remoteById(shared.environmentId, shared.questionId);
              if (card === null) {
                const age = (yield* Clock.currentTimeMillis) - Date.parse(row.createdAt);
                if (age > SHARED_FOLLOW_MAX_MS) yield* chat.subjects.end(row);
                return;
              }
            }
          }
          if (card?.status === "closed" && card.movedTo !== undefined) {
            yield* chat.subjects.refollow(
              row,
              nukoSharedSeenFrom(card.movedTo, shared, port?.environmentId),
            );
            return;
          }
          if (card === null || card.status === "closed") {
            yield* chat.subjects.end({ ...row, closing: card?.closing ?? null });
            return;
          }
          if (card.status !== "answered" || card.answer === undefined) return;
          yield* chat.subjects.share(row, {
            question: card.question,
            options: card.options,
            multiSelect: card.multiSelect,
            answer: card.answer,
            answerSource: card.answerSource ?? "web",
            ...(card.answeredBy === undefined ? {} : { answeredBy: card.answeredBy }),
          });
        },
        (effect, row) => quietly(effect, row.questionId),
      ),
      { concurrency: 4, discard: true },
    );
  });

  const withdrawNotice = ({ chiefId, runId }: NukoQueuedChiefNotice) =>
    dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make(`nuko-chief-question-withdraw:${runId}`),
      threadId: chiefId,
      runId,
    });

  const followNotice = Effect.fnUntraced(function* (chiefId: ThreadId, wakeId: MessageId) {
    const message = (yield* projections.getMessagesById(chiefId, [wakeId])).get(wakeId);
    if (message === undefined) return undefined;
    const initialRun =
      message.runId === null ? undefined : yield* projections.getRun(chiefId, message.runId);
    if (initialRun === undefined) return { readBy: undefined, run: undefined };
    const joinedATurn = initialRun.status !== "queued" && initialRun.userMessageId !== wakeId;
    const { turnItems } = joinedATurn
      ? yield* projections.getThreadRecords(chiefId, ["turnItems"], {
          turnItemTypes: ["notification"],
          turnItemRunIds: [initialRun.id],
        })
      : { turnItems: [] };
    const joined = turnItems.find(
      (item) => item.id === derive.userTurnItem({ messageId: wakeId }),
    )?.status;
    if (joinedATurn && (joined === undefined || joined === "pending"))
      return { readBy: undefined, run: undefined };
    const readerOf = (carrier: OrchestrationV2Run) =>
      joinedATurn
        ? Effect.succeed(joined === "completed" ? initialRun.id : undefined)
        : nukoRunPromptTaker(projections, chiefId, carrier).pipe(Effect.map((turn) => turn?.id));
    let run: OrchestrationV2Run = initialRun;
    let readBy: string | undefined = yield* readerOf(initialRun);
    const seen = new Set<RunId>([run.id]);
    while (run.status !== "queued" && !NUKO_ACTIVE_RUN_STATUSES.includes(run.status)) {
      if (yield* deps.continuationPending(run.id)) return { readBy, run: undefined };
      const currentId = run.id;
      const { runs: threadRuns } = yield* projections.getThreadRecords(chiefId, ["runs"]);
      const direct = threadRuns
        .filter(
          (candidate) =>
            candidate.restartContinuationOfRunId === currentId ||
            candidate.manualContinuationOfRunId === currentId,
        )
        .toSorted((left, right) => (left.ordinal ?? 0) - (right.ordinal ?? 0))
        .at(-1);
      const next: OrchestrationV2Run | undefined =
        direct ?? (yield* projections.findFirstManualContinuation(chiefId, currentId));
      if (next === undefined || seen.has(next.id)) break;
      seen.add(next.id);
      run = next;
      readBy ??= yield* readerOf(run);
    }
    return { readBy, run };
  });

  const reviewForChief = Effect.fn("Nuko.questionDelivery.reviewForChief")(function* (
    question: NukoStoredQuestion,
  ) {
    const chiefId = question.chiefReviewBotId;
    if (chiefId === null || question.status !== "open" || question.announcePending) return;
    const asking = yield* projections.findThread(question.botThreadId);
    if (gone(asking)) {
      yield* chat.delivery.closeSettled(question, "Its Bot was archived or removed");
      return;
    }
    if (question.ownerOnly || nukoQuestionHoldsSecret(question.question, question.options)) {
      yield* chat.escalateToOwner(question.questionId);
      return;
    }
    const chief = yield* projections.findThread(chiefId);
    if (gone(chief) || !nukoIsBot(chief) || chief.botConfig.chief !== true) {
      yield* chat.escalateToOwner(question.questionId);
      return;
    }
    const wakeId = nukoChiefQuestionWakeMessageId(question.questionId);
    const notice = yield* followNotice(chiefId, wakeId);
    const readBy = notice?.readBy ?? null;
    const untilMs = question.chiefReviewUntil === null ? 0 : Date.parse(question.chiefReviewUntil);
    const deadlineMs =
      readBy !== null
        ? untilMs
        : Math.max(untilMs, Date.parse(question.createdAt) + NUKO_CHIEF_REVIEW_UNREAD_MS);
    const now = yield* Clock.currentTimeMillis;
    const newReader = readBy !== null && readBy !== question.chiefReceivedBy;
    if (newReader) yield* chat.chiefReceived(question.questionId, readBy);
    else if (Number.isNaN(deadlineMs) || now >= deadlineMs) {
      yield* chat.escalateToOwner(question.questionId, "time");
      return;
    } else if (readBy === null && question.chiefReceivedBy !== null)
      yield* chat.chiefLostNotice(question.questionId);
    if (notice === undefined) {
      const botName = yield* deps.titleOf?.(question.botThreadId) ?? Effect.succeed("a Bot");
      const earlier = yield* deps.earlierAnswers?.(question) ?? Effect.succeed("");
      const sent = yield* Effect.exit(
        dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(wakeId),
          threadId: chiefId,
          messageId: wakeId,
          text: nukoChiefQuestionWakeText(botName, question, earlier),
          notification: {
            source: { kind: "system", launchedThreadId: question.botThreadId },
            outcome: "updated",
            summary: `${botName} posted a decision card for your review.`,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          explicitQueue: true,
          createdBy: "agent",
          creationSource: "server",
        }),
      );
      if (Exit.isFailure(sent) && Cause.hasFails(sent.cause)) {
        yield* chat.escalateToOwner(question.questionId);
      }
      return;
    }
    const run = notice.run;
    if (run === undefined) return;
    if (run.status === "queued") {
      const bot = yield* turns(chiefId);
      if (bot.busy || bot.continuing) return;
      if (run.queueHeld === true) {
        if (!(yield* mayStart(chiefId, bot.latest))) {
          yield* chat.escalateToOwner(question.questionId);
          return;
        }
        const started = yield* Effect.exit(
          dispatch({
            type: "queued-run.start",
            commandId: CommandId.make(`nuko-chief-question-start:${run.id}:${now}`),
            threadId: chiefId,
            runId: run.id,
            nukoBy: "server",
          }),
        );
        if (Exit.isFailure(started) && Cause.hasFails(started.cause)) {
          yield* chat.escalateToOwner(question.questionId);
        }
      }
      return;
    }
    if (NUKO_ACTIVE_RUN_STATUSES.includes(run.status)) return;
    if (run.status === "failed") {
      const refused = yield* refusedForBackgroundWork(chiefId, run);
      if (refused?.working === true) return;
    }
    const fresh = yield* chat.delivery.find(question.questionId);
    if (fresh !== null && fresh.status === "open" && fresh.chiefReviewBotId !== null) {
      yield* chat.escalateToOwner(question.questionId);
    }
  });

  const lookAtBot = Effect.fn("Nuko.questionDelivery.lookAtBot")(function* (threadId: ThreadId) {
    const work = yield* chat.delivery.work;
    for (const question of work.answers) {
      if (question.botThreadId !== threadId) continue;
      const outcome = yield* Effect.exit(deliver(question));
      if (Exit.isSuccess(outcome)) {
        if (outcome.value === "not handed over" && !question.ownTurn) break;
        continue;
      }
      yield* quietly(outcome, question.questionId);
      if (question.delivery !== "pending") continue;
      if (!(yield* isOverdue(question))) {
        if (question.ownTurn) continue;
        break;
      }
      yield* chat.delivery.move(question, ["pending"], "failed");
    }
    for (const question of work.unplaced)
      if (question.botThreadId === threadId) yield* quietly(place(question), question.questionId);
    const inReview = work.chiefReview.filter((card) => card.chiefReviewBotId === threadId);
    for (const question of inReview) yield* quietly(reviewForChief(question), question.questionId);
    const { noticesNoLongerInReview } = inReview.length > 0 ? yield* chat.delivery.work : work;
    for (const notice of noticesNoLongerInReview)
      if (notice.chiefId === threadId) yield* quietly(withdrawNotice(notice), notice.runId);
  });

  const deliverIfFirst = Effect.fn("Nuko.questionDelivery.deliverIfFirst")(
    function* (question: NukoStoredQuestion) {
      const { answers } = yield* chat.delivery.work;
      for (const earlier of answers) {
        if (earlier.questionId === question.questionId) break;
        const mayHoldItBack =
          earlier.botThreadId === question.botThreadId &&
          earlier.delivery !== "failed" &&
          !earlier.ownTurn;
        if (!mayHoldItBack) continue;
        const { kind } = yield* see(earlier);
        if (kind === "missing" || kind === "dead") return;
      }
      yield* deliver(question);
    },
    (delivered, { botThreadId }) =>
      delivered.pipe(botOf(botThreadId).lock.withPermitsIfAvailable(1)),
  );

  const lookUnlessOneWaits = (threadId: ThreadId) =>
    Effect.suspend(() => {
      const bot = botOf(threadId);
      if (bot.lookWaits) return Effect.void;
      bot.lookWaits = true;
      const noLongerWaits = Effect.sync(() => {
        bot.lookWaits = false;
      });
      return noLongerWaits.pipe(
        Effect.andThen(lookAtBot(threadId)),
        (look) => oneAtATimePerBot(look, { threadId }),
        Effect.onInterrupt(() => noLongerWaits),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not look at a Bot's question cards.", { threadId, cause }),
        ),
      );
    });

  const lookPerBot = Effect.gen(function* () {
    yield* followShared(true).pipe(
      Effect.andThen(chat.announceStale),
      Effect.catchCause((cause) => Effect.logWarning("Could not look at shared cards.", { cause })),
    );
    const work = yield* chat.delivery.work;
    watched = new Set([
      ...work.answers.map((question) => question.botThreadId),
      ...work.unplaced.map((question) => question.botThreadId),
      ...work.chiefReview.flatMap((question) =>
        question.chiefReviewBotId === null
          ? [question.botThreadId]
          : [question.botThreadId, question.chiefReviewBotId],
      ),
      ...work.noticesNoLongerInReview.map((notice) => notice.chiefId),
    ]);
    return [...watched].map(lookUnlessOneWaits);
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not look at question cards.", { cause }).pipe(Effect.as([])),
    ),
  );
  const reconcile = Effect.flatMap(lookPerBot, (botLooks) =>
    Effect.all(botLooks, { concurrency: "unbounded", discard: true }),
  );

  const settleSources = Effect.gen(function* () {
    const port = deps.sources?.();
    if (port === undefined) return;
    const open = yield* chat.delivery.openSourced;
    yield* Effect.forEach(
      open,
      Effect.fnUntraced(function* (question) {
        const source = question.source;
        if (source === null) return;
        const read = yield* port.read(question.botThreadId, source).pipe(
          Effect.timeoutOrElse({
            duration: SOURCE_CALL_TIMEOUT,
            orElse: () => Effect.fail("unreachable" as const),
          }),
          Effect.option,
        );
        if (Option.isNone(read) || read.value.kind !== "settled") return;
        const name = source.title ?? "the worker's thread";
        yield* quietly(
          chat.delivery.closeSettled(
            question,
            read.value.answered ? `Answered in ${name}` : `No longer open in ${name}`,
          ),
          question.questionId,
        );
      }),
      { concurrency: 4, discard: true },
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not check relayed worker questions.", { cause }),
    ),
  );

  const lookSoon = Queue.offer(looks, undefined).pipe(Effect.asVoid);

  const mirrorStandingAtomic = (
    sql: SqlClient.SqlClient,
    there: NukoSubjectCardThere,
    subjectKey: string,
    offeredAt: string,
  ) =>
    sql`
      INSERT INTO nuko_bot_questions
        (question_id, bot_thread_id, created_at, question, options_json, status, anchor,
          source_key, answered_at, shared_json)
      VALUES (${`remote:${there.environmentId}:${there.card.questionId}`}, '', ${there.card.createdAt},
        '', '[]', 'remote', 'composer', ${subjectKey}, ${offeredAt}, ${JSON.stringify(there)})
      ON CONFLICT (question_id) DO UPDATE SET
        shared_json = excluded.shared_json, answered_at = excluded.answered_at
      WHERE nuko_bot_questions.status = 'remote'
        AND (
          json_extract(nuko_bot_questions.shared_json, '$.card.status') = 'open'
          OR (
            ${there.card.status} = 'answered'
            AND json_extract(nuko_bot_questions.shared_json, '$.card.status') IS NOT 'answered'
          )
        )
    `.pipe(Effect.asVoid);

  const offerSubjects = Effect.gen(function* () {
    const port = deps.sources?.();
    if (port?.offerSubject === undefined && port?.offerSubjects === undefined) return;
    const offered = yield* chat.subjects.offered;
    const subjectCards = offered.filter(
      (question): question is NukoStoredQuestion & { readonly subjectKey: string } =>
        question.subjectKey !== null,
    );
    const applyStanding = Effect.fnUntraced(function* (
      question: NukoStoredQuestion & { readonly subjectKey: string },
      standing: ReadonlyArray<NukoSubjectCardThere>,
    ) {
      const [first] = standing;
      if (first === undefined || question.status !== "open") return;
      if (deps.sql !== undefined) {
        const offeredAt = DateTime.formatIso(yield* DateTime.now);
        yield* mirrorStandingAtomic(deps.sql, first, question.subjectKey, offeredAt);
      } else {
        const existing = yield* chat.subjects.remoteById(
          first.environmentId,
          first.card.questionId,
        );
        if (
          existing === null ||
          existing.status === "open" ||
          (first.card.status === "answered" && existing.status !== "answered")
        ) {
          yield* chat.subjects.mirror(first, question.subjectKey);
        }
      }
      yield* chat.subjects.yieldTo(question.questionId, {
        environmentId: first.environmentId,
        machine: first.machine,
        questionId: first.card.questionId,
        owner: first.card.owner,
      });
    });

    if (port.offerSubjects !== undefined) {
      const titles = new Map<ThreadId, string>();
      const questionsById = new Map<string, NukoStoredQuestion & { readonly subjectKey: string }>();
      const offers: Array<{
        readonly botThreadId: ThreadId;
        readonly subjectKey: string;
        readonly card: NukoSubjectCard;
      }> = [];
      for (const question of subjectCards) {
        let owner = titles.get(question.botThreadId);
        if (owner === undefined) {
          owner = yield* deps.titleOf?.(question.botThreadId) ?? Effect.succeed("a Bot");
          titles.set(question.botThreadId, owner);
        }
        questionsById.set(question.questionId, question);
        offers.push({
          botThreadId: question.botThreadId,
          subjectKey: question.subjectKey,
          card: nukoSubjectCardOf(question, owner),
        });
      }
      const applied = new Set<string>();
      const standingById = yield* port.offerSubjects(offers, (questionId, standing) => {
        const question = questionsById.get(questionId);
        if (question === undefined) return Effect.void;
        applied.add(questionId);
        return quietly(applyStanding(question, standing), questionId);
      });
      for (const [questionId, standing] of standingById) {
        if (applied.has(questionId) || standing.length === 0) continue;
        const question = questionsById.get(questionId);
        if (question === undefined) continue;
        yield* quietly(applyStanding(question, standing), questionId);
      }
      return;
    }

    yield* Effect.forEach(
      subjectCards,
      Effect.fn("Nuko.questionDelivery.offerSubject")(
        function* (question) {
          const owner = yield* deps.titleOf?.(question.botThreadId) ?? Effect.succeed("a Bot");
          const standing = yield* port.offerSubject!(
            question.botThreadId,
            question.subjectKey,
            nukoSubjectCardOf(question, owner),
          );
          yield* applyStanding(question, standing);
        },
        (effect, question) => quietly(effect, question.questionId),
      ),
      { concurrency: 4, discard: true },
    );
  }).pipe(Effect.withSpan("Nuko.questionDelivery.offerSubjects"));

  const followLinkedShared = followShared(false).pipe(
    Effect.andThen(offerSubjects),
    Effect.andThen(lookSoon),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not check shared cards on linked machines.", { cause }),
    ),
  );

  const answer = Effect.fn("Nuko.questionDelivery.answer")(function* (
    input: NukoQuestionAnswerInput,
  ) {
    const thread = yield* projections
      .findThread(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (gone(thread)) return yield* cannotAnswer();
    const recorded = yield* chat.recordAnswer({
      threadId: input.threadId,
      questionId: input.questionId,
      answer: input.answer,
      source: input.client === "ios" || input.client === "android" ? "mobile" : "web",
    });
    const question = yield* chat.delivery
      .find(input.questionId)
      .pipe(Effect.orElseSucceed(() => null));
    const goesAtOnce =
      question !== null &&
      question.mailState === null &&
      question.sourceState === null &&
      parseRsiCardSourceKey(question.sourceKey) === null;
    if (goesAtOnce) yield* quietly(deliverIfFirst(question), question.questionId);
    yield* lookSoon;
    return recorded;
  });

  const answerAsBot = Effect.fn("Nuko.questionDelivery.answerAsBot")(function* (input: {
    readonly threadId: ThreadId;
    readonly questionId: string;
    readonly answer: NukoBotQuestionAnswer;
    readonly answeredBy: { readonly botThreadId: ThreadId; readonly name: string };
  }) {
    const thread = yield* projections
      .findThread(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (gone(thread)) return yield* cannotAnswer();
    const recorded = yield* chat.recordAnswer({
      threadId: input.threadId,
      questionId: input.questionId,
      answer: input.answer,
      source: "web",
      answeredBy: input.answeredBy,
    });
    yield* lookSoon;
    return recorded;
  });

  const retry = Effect.fn("Nuko.questionDelivery.retry")(
    function* (input: NukoQuestionRetryInput) {
      const question = yield* chat.delivery.find(input.questionId);
      if (question === null || question.botThreadId !== input.threadId) {
        return yield* new NukoBotChatError({ message: "That question is not this Bot's." });
      }
      if (question.delivery === "failed") {
        const thread = yield* projections
          .findThread(input.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (gone(thread)) return yield* cannotAnswer();
        const seen = yield* see(question).pipe(
          Effect.mapError(
            // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this message
            () => new NukoBotChatError({ message: "Could not check your answer. Try again." }),
          ),
        );
        const next =
          seen.kind === "missing" || seen.kind === "dead" ? question.attempt + 1 : question.attempt;
        yield* chat.delivery.rearm(question, next);
        const armed = yield* chat.delivery.find(input.questionId);
        if (armed !== null) yield* quietly(deliver(armed), armed.questionId);
        watched = new Set([...watched, input.threadId]);
      }
      const state = yield* chat.questionState(input.questionId);
      if (state === null) return yield* new NukoBotChatError({ message: "That question is gone." });
      return state;
    },
    oneAtATimePerBot,
    Effect.uninterruptible,
  );

  const dismiss = Effect.fn("Nuko.questionDelivery.dismiss")(
    function* (input: NukoQuestionDismissInput) {
      const question = yield* chat.delivery.find(input.questionId);
      if (question === null || question.botThreadId !== input.threadId) {
        return yield* new NukoBotChatError({ message: "That question is not this Bot's." });
      }
      if (question.delivery === "failed") {
        const check = () =>
          see(question).pipe(
            Effect.mapError(
              // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this message
              () => new NukoBotChatError({ message: "Could not check your answer. Try again." }),
            ),
          );
        let seen = yield* check();
        if (seen.kind === "queued") {
          yield* Effect.exit(
            dispatch({
              type: "queued-run.cancel",
              commandId: CommandId.make(
                `nuko-question-dismiss:${question.questionId}:${question.attempt}`,
              ),
              threadId: question.botThreadId,
              runId: seen.run.id,
            }),
          );
          seen = yield* check();
          if (seen.kind === "queued") {
            return yield* new NukoBotChatError({
              message: "Could not cancel the queued answer. Try again.",
            });
          }
        }
        if (seen.kind === "delivered" || seen.kind === "starting") {
          yield* chat.delivery.move(
            question,
            ["failed"],
            seen.kind === "delivered" ? "delivered" : "sent",
          );
          const state = yield* chat.questionState(input.questionId);
          if (state === null) {
            return yield* new NukoBotChatError({ message: "That question is gone." });
          }
          return state;
        }
      }
      const dismissed = yield* chat.dismissQuestion(input);
      const rsiCard = parseRsiCardSourceKey(question.sourceKey);
      if (rsiCard !== null && dismissed.closed?.by === "owner" && deps.rsiDismiss !== undefined) {
        yield* deps
          .rsiDismiss({
            kind: rsiCard.kind,
            botThreadId: question.botThreadId,
            improvementId: rsiCard.improvementId,
            questionId: question.questionId,
            revision: rsiCard.revision,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not settle dismissed RSI approval card.", {
                questionId: question.questionId,
                improvementId: rsiCard.improvementId,
                cause,
              }),
            ),
          );
      }
      return dismissed;
    },
    oneAtATimePerBot,
    Effect.uninterruptible,
  );

  const reply = Effect.fn("Nuko.questionDelivery.reply")(function* (input: NukoQuestionReplyInput) {
    const question = yield* chat.delivery.find(input.questionId);
    if (question === null || question.botThreadId !== input.threadId) {
      return yield* new NukoBotChatError({ message: "That question is not this Bot's." });
    }
    if (question.draft === null) {
      return yield* new NukoBotChatError({ message: "Only a draft card takes a reply." });
    }
    const current = chat.questionState(input.questionId).pipe(
      Effect.filterOrFail(
        (state) => state !== null,
        () => new NukoBotChatError({ message: "That question is gone." }),
      ),
    );
    const now = yield* Clock.currentTimeMillis;
    const messageId = nukoDraftReplyMessageId(question.questionId, input.replyId ?? now);
    if (input.replyId !== undefined) {
      const arrived = yield* projections.getMessagesById(question.botThreadId, [messageId]).pipe(
        Effect.mapError(
          // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this message
          () => new NukoBotChatError({ message: "Your reply did not go through. Try again." }),
        ),
      );
      if (arrived.has(messageId)) return yield* current;
    }
    if (question.answer !== null || question.closed) {
      return yield* new NukoBotChatError({ message: "That draft card is no longer open." });
    }
    const thread = yield* projections
      .findThread(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (gone(thread)) return yield* cannotAnswer();
    const send = (commandId: string) =>
      dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(commandId),
        threadId: question.botThreadId,
        messageId,
        text: nukoDraftReplyText(question.question, question.questionId, input.text),
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        explicitQueue: true,
        createdBy: "user",
        creationSource: input.client === "ios" || input.client === "android" ? "mobile" : "web",
      });
    yield* send(messageId).pipe(
      Effect.catchTags({
        OrchestratorCommandPreviouslyRejectedError: () => send(`${messageId}:${now}`),
      }),
      Effect.mapError(
        // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this message
        () => new NukoBotChatError({ message: "Your reply did not go through. Try again." }),
      ),
    );
    return yield* current;
  });

  const onDomainEvent = (event: OrchestrationV2DomainEvent) =>
    (event.type === "run.updated" ||
      event.type === "run.created" ||
      event.type === "provider-turn.updated") &&
    watched.has(event.threadId)
      ? lookSoon
      : Effect.void;

  const follow = Effect.gen(function* () {
    yield* Effect.forkScoped(
      Stream.runForEach(chat.asked, (asked) => {
        watched = new Set([...watched, asked.botThreadId]);
        return Effect.void;
      }),
    );
    yield* Effect.forkScoped(
      Stream.runForEach(chat.chiefReview, (question) => {
        watched = new Set([
          ...watched,
          question.botThreadId,
          ...(question.chiefReviewBotId === null ? [] : [question.chiefReviewBotId]),
        ]);
        return lookSoon;
      }),
    );
    yield* Effect.forkScoped(
      Stream.runForEach(chat.ownTurns, (question) => {
        watched = new Set([...watched, question.botThreadId]);
        return lookSoon;
      }),
    );
    yield* Effect.forkScoped(
      Effect.forever(
        settleSources.pipe(
          Effect.andThen(followLinkedShared),
          Effect.andThen(Effect.sleep(SCAN_EVERY_MS)),
        ),
      ),
    );
    yield* Effect.forkScoped(
      Effect.forever(chat.forgetRetiredRules.pipe(Effect.andThen(Effect.sleep(SCAN_EVERY_MS)))),
    );
    return yield* Effect.forever(
      lookPerBot.pipe(
        Effect.flatMap((botLooks) =>
          Effect.forEach(botLooks, (botLook) => Effect.forkScoped(botLook), { discard: true }),
        ),
        Effect.andThen(Effect.sleep(LOOK_SPACING_MS)),
        Effect.andThen(Queue.take(looks).pipe(Effect.timeoutOption(SCAN_EVERY_MS))),
      ),
    );
  }).pipe(Effect.scoped);

  return {
    answer,
    answerAsBot,
    retry,
    dismiss,
    reply,
    reconcile,
    settleSources,
    followLinkedShared,
    onDomainEvent,
    follow,
    card: (questionId: string) =>
      chat.questionState(questionId).pipe(
        Effect.timeout("2 seconds"),
        Effect.map((card) => card ?? undefined),
        Effect.orElseSucceed(() => undefined),
      ),
  };
});

export class NukoQuestionDelivery extends Context.Service<
  NukoQuestionDelivery,
  Effect.Success<ReturnType<typeof makeNukoQuestionDelivery>>
>()("t3/nuko/botChat/questions/NukoQuestionDelivery") {}

export const nukoContinuationPending =
  (outbox: Pick<EffectOutbox.EffectOutboxV2Shape, "get">) => (runId: RunId) =>
    outbox.get(`effect:restart-continuation:${runId}`).pipe(
      Effect.map(
        Option.match({
          onNone: () => false,
          onSome: ({ status }) => status === "pending" || status === "running",
        }),
      ),
      Effect.orElseSucceed(() => true),
    );

export const layer = Layer.effect(
  NukoQuestionDelivery,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const sources = yield* NukoAskSourceHolder;
    const mail = yield* Effect.serviceOption(NukoDraftMail);
    const rsi = yield* Effect.serviceOption(RsiService);
    const sql = yield* SqlClient.SqlClient;
    return yield* makeNukoQuestionDelivery({
      sources: () => sources.port,
      sql,
      mail: () => Option.getOrUndefined(Option.map(mail, (service) => service.port)),
      ...(Option.isNone(rsi)
        ? {}
        : {
            rsiApproval: (input) =>
              rsi.value.applyApprovalCardAnswer(input).pipe(Effect.map((res) => res.note)),
            rsiDismiss: (input) => rsi.value.dismissApprovalCard(input).pipe(Effect.asVoid),
          }),
      chat: yield* NukoBotChat,
      projections: yield* ProjectionStore.ProjectionStoreV2,
      dispatch: threads.dispatch,
      continuationPending: nukoContinuationPending(yield* EffectOutbox.EffectOutboxV2),
      stopRequestedSince: nukoStopRequestedSince(sql),
      titleOf: (botThreadId) =>
        threads.getThreadShell(botThreadId).pipe(
          Effect.map((shell) => shell?.title ?? "a Bot"),
          Effect.orElseSucceed(() => "a Bot"),
        ),
      earlierAnswers: ({ botThreadId, question }) =>
        Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
          earlierAnswersText(sql, { botThreadId, question, nowMs }),
        ),
    });
  }),
).pipe(Layer.provide(EffectOutbox.layer));
