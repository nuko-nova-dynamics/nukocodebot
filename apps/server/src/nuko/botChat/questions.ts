import {
  CommandId,
  NukoBotChatError,
  type NukoBotDraft,
  type NukoBotQuestionAnswer,
  type NukoBotQuestionOption,
  type NukoQuestionAnswerInput,
  type NukoQuestionDismissInput,
  type NukoQuestionRetryInput,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  RunId,
  type ThreadId,
} from "@t3tools/contracts";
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
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { NUKO_BACKGROUND_WORK_REFUSAL_MESSAGE } from "../backgroundWorkRefusal.ts";
import { nukoQuestionAnswerMessageId } from "./answerMessage.ts";
import {
  NukoAskSourceHolder,
  type NukoAskSourcePort,
  type NukoSubjectCard,
  nukoAnswersForSource,
  nukoSharedSeenFrom,
  nukoSubjectOfKey,
} from "./askSource.ts";
import {
  NUKO_ACTIVE_RUN_STATUSES,
  nukoAnswerTaken,
  nukoIsSteer,
  nukoRunPromptFate,
} from "./answerTaken.ts";
import { nukoStopRequestedSince } from "./stopHeld.ts";
import { NukoBotChat, type NukoStoredQuestion, nukoSubjectCardOf } from "./BotChatService.ts";
import type { QuestionMailRecord, QuestionMailState } from "./store.ts";
import { NukoDraftMail, type NukoDraftMailPort, type NukoMailStep } from "../behest/draftMail.ts";
import { ownerWords } from "../owner.ts";
import { parseRsiCardSourceKey, type RsiCardKind } from "../rsi/approvalCards.ts";
import { RsiService } from "../rsi/RsiService.ts";

/**
 * How long an answer may wait for something no stored event ends (its send to commit, or a held
 * message on an idle Bot to start) before its card says it did not arrive.
 */
export const NUKO_ANSWER_DELIVERY_WAIT_MS = 15 * 60_000;
/** How often stored answers are looked at again; an event of their Bot's thread looks sooner. */
const SCAN_EVERY_MS = 30_000;
/** Bursts of events from one running turn become one look. */
const LOOK_SPACING_MS = 250;
/**
 * How long the owner's answer tries to reach a relayed worker question before the Bot answers it:
 * room for a machine that wakes up, inside the Bot's own wait for the answer.
 */
const NUKO_SOURCE_ANSWER_WAIT_MS = 10 * 60_000;
/** One read or answer of a worker question on another machine. */
const SOURCE_CALL_TIMEOUT = "15 seconds";
/** How long an approved email keeps trying to reach Behest before it fails without going out. */
const NUKO_MAIL_SEND_WAIT_MS = 10 * 60_000;
/** A Bot stops following another Bot's card that no look could read for this long. */
const SHARED_FOLLOW_MAX_MS = 7 * 24 * 60 * 60_000;
/** A card whose asking turn is unknown is drawn above the composer after this long. */
const PLACE_WITHOUT_RUN_AFTER_MS = 2 * 60_000;

const quote = (text: string) =>
  text
    .split(/\r\n|[\r\n\u0085\u2028\u2029]/u)
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");

/**
 * The draft the owner sent from a card, quoted after his answer: the Bot wrote most of it, so none of
 * it may read as his words, and the Bot sends it as written.
 */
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
  // Only the Bot whose card drew the draft sends it; a Bot that followed that card does not. An
  // email with mail fields goes out from Nuko itself, so no Bot sends it.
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
      ? `To: ${sent.to}`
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
  // Nuko's line picks the form before any of the draft, so nothing in the draft can change it. A
  // body with only "\n" breaks is quoted line by line, trailing spaces too; quoting would turn
  // other breaks into "\n", so such a body goes once, as a JSON string that keeps them.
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

/** The outcome of the email a card's Send asked Nuko to send, once it settled; null for none. */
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
  // The detail is part of what the owner chose, such as "Staging only".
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

/** What became of the worker question a card relays, for the Bot that hears the owner's answer. */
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
  /** Restart recovery still plans to continue this run, so nothing else should start first. */
  readonly continuationPending: (runId: RunId) => Effect.Effect<boolean>;
  readonly stopRequestedSince: ReturnType<typeof nukoStopRequestedSince>;
  /** Reads and answers the worker questions cards relay; absent where nothing can reach them. */
  readonly sources?: () => NukoAskSourcePort | undefined;
  /** A Bot's name, for its cards offered to linked machines. */
  readonly titleOf?: (botThreadId: ThreadId) => Effect.Effect<string>;
  /** Sends the emails the owner approves on draft cards through Behest; absent without it. */
  readonly mail?: () => NukoDraftMailPort | undefined;
  /** Applies or rejects/rolls back an RSI approval or rollback card answer before informing the Bot. */
  readonly rsiApproval?: (input: {
    readonly kind: RsiCardKind;
    readonly botThreadId: ThreadId;
    readonly improvementId: string;
    readonly questionId: string;
    readonly revision: number;
    readonly answer: NukoBotQuestionAnswer;
  }) => Effect.Effect<string | undefined>;
  /** Settles a pending RSI approval card when the owner dismisses it. */
  readonly rsiDismiss?: (input: {
    readonly kind: RsiCardKind;
    readonly botThreadId: ThreadId;
    readonly improvementId: string;
    readonly questionId: string;
    readonly revision: number;
  }) => Effect.Effect<void>;
}

/** What the Bot's thread holds of one attempt to deliver an answer. */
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
 * Delivers the owner's answers to question cards. Each look reads the card's row and the Bot's thread
 * and acts on what is stored, never on what a send returned, so a look after a restart continues
 * where the last one stopped. See docs/internals/bots.md for when it looks.
 */
export const makeNukoQuestionDelivery = Effect.fn("Nuko.questionDelivery")(function* (deps: Deps) {
  const { chat, projections, dispatch } = deps;
  // What was due while the server was down gets its time again from this start.
  const since = yield* Clock.currentTimeMillis;
  const lock = yield* Semaphore.make(1);
  const looks = yield* Queue.sliding<void>(1);
  // Threads with an undelivered answer or an unplaced card; their events look sooner.
  let watched: ReadonlySet<ThreadId> = new Set();

  const see = Effect.fn("Nuko.questionDelivery.see")(function* (question: NukoStoredQuestion) {
    const threadId = question.botThreadId;
    const messageId = nukoQuestionAnswerMessageId(question.questionId, question.attempt);
    const message = (yield* projections.getMessagesById(threadId, [messageId])).get(messageId);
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
    // Promoted to steer a running turn.
    if (item?.type === "user_message" && nukoIsSteer(item)) {
      if (yield* nukoAnswerTaken(projections, threadId, item, run)) {
        return { kind: "delivered" } satisfies Seen;
      }
      return { kind: item.status === "pending" ? "starting" : "dead" } satisfies Seen;
    }
    if (run.status === "queued") return { kind: "queued", run } satisfies Seen;
    return yield* seeRun(threadId, run);
  });

  /** Whether a started run, or a run continuing it, carried the answer to the Bot. */
  const seeRun = Effect.fnUntraced(function* (threadId: ThreadId, run: OrchestrationV2Run) {
    const fate = yield* nukoRunPromptFate(projections, threadId, run);
    if (fate === "taken") return { kind: "delivered" } satisfies Seen;
    if (fate === "waiting") return { kind: "starting" } satisfies Seen;
    return { kind: "dead", run } satisfies Seen;
  });

  const send = (
    question: NukoStoredQuestion,
    answer: NukoBotQuestionAnswer,
    extraNote?: string,
  ) => {
    const messageId = nukoQuestionAnswerMessageId(question.questionId, question.attempt);
    const baseNote = extraNote ?? nukoSourceNote(question);
    const note =
      question.answeredBy === null
        ? baseNote
        : baseNote === undefined
          ? `${question.answeredBy.name} (chief of staff) answered this decision card for ${ownerWords().name}.`
          : question.shared !== null
            ? baseNote
            : `${question.answeredBy.name} (chief of staff) answered this decision card for ${ownerWords().name}. ${baseNote}`;
    return dispatch({
      type: "message.dispatch",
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
      // Behind a running turn; an idle Bot starts it at once.
      dispatchMode: { type: "queue_after_active" },
      explicitQueue: true,
      ...(question.answeredBy === null
        ? {
            // His own message from the app he used, so the Bot's rules read it as his words.
            createdBy: "user" as const,
            creationSource: question.answerSource,
          }
        : {
            // Delivered as a server-attested chief-of-staff Bot turn, never as the owner's own message.
            createdBy: "agent" as const,
            creationSource: "server" as const,
            senderThreadId: question.answeredBy.botThreadId,
            nukoBotTurn: { bot: question.answeredBy.name, actsForMe: true as const },
          }),
    });
  };

  /** The Bot's running turn, if any, and the turn that ran last. */
  const turns = Effect.fn("Nuko.questionDelivery.turns")(function* (threadId: ThreadId) {
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      runStatuses: NUKO_ACTIVE_RUN_STATUSES,
      includeLatestExecutedRun: true,
    });
    const latest = latestExecutedRun(runs);
    return {
      busy: runs.some((run) => NUKO_ACTIVE_RUN_STATUSES.includes(run.status)),
      latest,
      // Restart recovery runs the cut turn first; an answer started before it would make the
      // continuation see a newer turn and skip the cut work.
      continuing: latest !== null && (yield* deps.continuationPending(latest.id)),
    };
  });

  /** A held message on an idle Bot starts, unless the Bot's backup model or the owner has the queue. */
  const mayStart = Effect.fn("Nuko.questionDelivery.mayStart")(function* (
    threadId: ThreadId,
    latest: OrchestrationV2Run | null,
  ) {
    if (latest === null) return true;
    // A failed turn holds the queue for the Bot's backup model or for the owner.
    if (latest.status === "failed") return false;
    return !(yield* projections.hasRunInterruptRequest(threadId, latest.id));
  });

  /**
   * Claude refused the answer because starting it would end background work the Bot runs. It
   * waits while that work runs; null: it was refused for another reason.
   */
  const refusedForBackgroundWork = Effect.fn("Nuko.questionDelivery.refusedForBackgroundWork")(
    function* (threadId: ThreadId, run: OrchestrationV2Run) {
      if (run.status !== "failed") return null;
      const failed = yield* projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemRunIds: [run.id],
        turnItemTypes: ["error"],
      });
      const failure = latestRootProviderFailure(run, failed.turnItems ?? []);
      if (failure?.message !== NUKO_BACKGROUND_WORK_REFUSAL_MESSAGE) return null;
      // Claude's roster, and the commands and native subagents still running after their turn.
      const work = yield* projections.getThreadRecords(
        threadId,
        ["turnItems", "providerThreads", "runs"],
        {
          turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
          turnItemStatuses: ["pending", "running", "waiting"],
          // A rewind leaves its runs' items behind; they are not running.
          runStatuses: ["rolled_back"],
          // Only the process that refused it: a delegated child's work never blocks it.
          ...(run.providerThreadId === null ? {} : { providerThreadIds: [run.providerThreadId] }),
        },
      );
      return {
        working:
          // A PR watch stays listed after Claude's own work ends, and never blocks a new process.
          (work.providerThreads ?? []).some((providerThread) =>
            (providerThread.pendingBackgroundTasks ?? []).some(
              (task) => !isPullRequestWatchTask(task),
            ),
          ) ||
          // A delegated task runs in its own thread, so it never blocks this one's process.
          pendingBackgroundTurnItems({
            turnItems: work.turnItems ?? [],
            runs: work.runs ?? [],
          }).some((item) => item.type !== "subagent" || item.origin !== "app_owned"),
      };
    },
  );

  /** The owner pressed Stop after he answered or pressed Send again: Stop held this answer too. */
  const stoppedSince = (question: NukoStoredQuestion) =>
    deps.stopRequestedSince(question.botThreadId, question.deliverySince);

  /**
   * the owner's answer to a card that relays a worker question goes to that worker first, so the Bot
   * hears what became of it. Null: the worker's machine did not answer yet; the next look tries.
   */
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
    // A send already went out with no known result: a settled question may be this answer's doing.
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
            : // After a send with no known result, any end leaves it unknown whether it arrived.
              triedBefore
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

  /**
   * The email the owner approved goes out through Behest before the Bot hears of it, one step per
   * look: saved as a draft, then that draft sent. A step with no answer is never repeated once it
   * may have sent mail. Null: not settled yet; the next look tries again.
   */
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
    /** Where a send that went out ended; it moves on only from `sending`. */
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
        // Stored before the send goes, so a send cut off by a restart is never sent again.
        if (!(yield* move(["pending"], "sending", record))) return null;
        yield* settled(
          yield* port.send(question.botThreadId, question.questionId, draft, prepared.files),
          record,
        );
      } else if (prepared.kind === "unreachable") {
        // Nothing went out yet, so a later look may try again.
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

  const deliver = Effect.fn("Nuko.questionDelivery.deliver")(function* (asked: NukoStoredQuestion) {
    if (asked.delivery === null || asked.delivery === "delivered") return;
    let question = asked;
    // Each pass moves the email one step on, or stops this look. Only owner answers send mail.
    while (
      question.answeredBy === null &&
      (question.mailState === "pending" || question.mailState === "sending")
    ) {
      const next = yield* sendMail(question);
      if (next === null) return;
      question = next;
    }
    if (question.sourceState === "pending" || question.sourceState === "tried") {
      const forwarded = yield* forward(question);
      if (forwarded === null) return;
      question = forwarded;
    }
    const live = question.delivery !== "failed";
    const now = yield* Clock.currentTimeMillis;
    const overdue = now - Math.max(question.deliverySince, since) >= NUKO_ANSWER_DELIVERY_WAIT_MS;
    const fail = chat.delivery.move(question, ["pending", "sent"], "failed");
    const thread = yield* projections.findThread(question.botThreadId);
    if (gone(thread)) return live && overdue ? yield* fail : undefined;
    let seen = yield* see(question);
    if (seen.kind === "missing" && question.delivery === "pending") {
      if (question.answer === null) return yield* fail;
      let rsiNote: string | undefined;
      const rsiCard = parseRsiCardSourceKey(question.sourceKey);
      if (question.answeredBy === null && rsiCard !== null && deps.rsiApproval !== undefined) {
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
      if (bot.continuing) return overdue ? yield* fail : undefined;
      // Sent now, it would start on the Bot he stopped; Send again is his to press.
      if (yield* stoppedSince(question)) return yield* fail;
      const sent = yield* Effect.exit(send(question, question.answer, rsiNote));
      seen = yield* see(question);
      // Refused: the same command would be refused again. Unknown (the send died): the next look
      // repeats it, until the wait is over.
      if (seen.kind === "missing") {
        if (overdue || (Exit.isFailure(sent) && Cause.hasFails(sent.cause))) yield* fail;
        return;
      }
    }
    switch (seen.kind) {
      case "missing":
        // The message was there and is gone, for example rolled back with its turn.
        return yield* fail;
      case "delivered":
        return yield* chat.delivery.move(question, ["pending", "sent", "failed"], "delivered");
      case "dead": {
        const refused =
          live && seen.run !== undefined
            ? yield* refusedForBackgroundWork(question.botThreadId, seen.run)
            : null;
        if (refused === null) return yield* fail;
        // Held, not failed, so the card shows no Send again while the work runs.
        if (refused.working || (yield* turns(question.botThreadId)).busy) return;
        // Once: an attempt Send again or this retry started ends at Send again, as other failures do.
        // A Stop since the answer holds it for Send again too.
        if (question.startRequested || (yield* stoppedSince(question))) return yield* fail;
        // The work ended: the answer goes again as its next attempt, as Send again sends it.
        yield* chat.delivery.rearm(question, question.attempt + 1, ["pending", "sent"]);
        return yield* lookSoon;
      }
      case "starting":
        // A failed card's message runs after all, for example once the owner resumed the queue.
        return yield* chat.delivery.move(question, ["pending", "failed"], "sent");
      case "queued": {
        if (!live) return;
        yield* chat.delivery.move(question, ["pending"], "sent");
        const bot = yield* turns(question.botThreadId);
        // Behind a running turn: its end, or the restart that cuts it, is the next look.
        if (bot.busy) return;
        if (bot.continuing) return overdue ? yield* fail : undefined;
        const start =
          seen.run.queueHeld === true &&
          !(yield* stoppedSince(question)) &&
          // Send again asks for the held answer whatever ran before it.
          (question.startRequested || (yield* mayStart(question.botThreadId, bot.latest)));
        if (!start) return overdue ? yield* fail : undefined;
        const started = yield* Effect.exit(
          dispatch({
            type: "queued-run.start",
            // A refused start is kept by its id, so each try is its own command.
            commandId: CommandId.make(`nuko-question-start:${seen.run.id}:${now}`),
            threadId: question.botThreadId,
            runId: seen.run.id,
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

  /** Where the card draws: at its asking turn's tool result, or above the composer without one. */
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
    // The run first: once it ended, a result it saved is already there to find.
    const run = yield* projections.getRun(threadId, runId);
    // A rewind past the asking turn hides its result, so an open card moves above the composer.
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
      // Stored results are raw MCP results; clients read the compacted copy, and so does this.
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

  /**
   * A Bot whose card about a subject was refused for another Bot's card follows that card: once
   * The owner answers it, his answer goes to this Bot too; once it ends unanswered, nothing does.
   * `here` follows cards on this server; otherwise those on linked machines, which may sleep.
   */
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
            // Its Bot was archived or removed: the card can never be answered.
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
              // No link there: the card as its machine last offered it here.
              card = yield* chat.subjects.remoteById(shared.environmentId, shared.questionId);
              if (card === null) {
                // Its machine was unlinked or never woke up: nothing will ever come.
                const age = (yield* Clock.currentTimeMillis) - Date.parse(row.createdAt);
                if (age > SHARED_FOLLOW_MAX_MS) yield* chat.subjects.end(row);
                return;
              }
            }
          }
          if (card?.status === "closed" && card.movedTo !== undefined) {
            // It gave way to another Bot's card about the subject: follow that one.
            yield* chat.subjects.refollow(
              row,
              nukoSharedSeenFrom(card.movedTo, shared, port?.environmentId),
            );
            return;
          }
          if (card === null || card.status === "closed") {
            yield* chat.subjects.end(row);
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

  /** One look at every stored answer that has not arrived and every card without a place. */
  const reconcile = Effect.gen(function* () {
    yield* followShared(true).pipe(
      Effect.andThen(chat.announceStale),
      Effect.catchCause((cause) => Effect.logWarning("Could not look at shared cards.", { cause })),
    );
    const work = yield* chat.delivery.work;
    watched = new Set([...work.answers, ...work.unplaced].map((question) => question.botThreadId));
    for (const question of work.answers) yield* quietly(deliver(question), question.questionId);
    for (const question of work.unplaced) yield* quietly(place(question), question.questionId);
  }).pipe(
    lock.withPermits(1),
    Effect.catchCause((cause) => Effect.logWarning("Could not look at question cards.", { cause })),
  );

  /**
   * Closes each open card whose worker question was answered or closed where it was asked, such as
   * in the worker's own thread or on another server's card. Outside the lock: it reads other
   * machines, and closing an open card races nothing the lock guards.
   */
  const settleSources = Effect.gen(function* () {
    const port = deps.sources?.();
    if (port === undefined) return;
    const open = yield* chat.delivery.openSourced;
    // A few at once, so one sleeping machine does not hold up the others.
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

  /** Cards on linked machines that Bots here follow; an answer found there is delivered now. */
  /**
   * Offers this server's cards about a subject to every linked machine, so their Bots follow them
   * and get the owner's answer with no link back here; a card a machine there answers with comes
   * first, and this one gives way to it.
   */
  const offerSubjects = Effect.gen(function* () {
    const port = deps.sources?.();
    if (port?.offerSubject === undefined) return;
    const offered = yield* chat.subjects.offered;
    yield* Effect.forEach(
      offered,
      Effect.fn("Nuko.questionDelivery.offerSubject")(
        function* (question) {
          if (question.subjectKey === null) return;
          const owner = yield* deps.titleOf?.(question.botThreadId) ?? Effect.succeed("a Bot");
          const standing = yield* port.offerSubject!(
            question.botThreadId,
            question.subjectKey,
            nukoSubjectCardOf(question, owner),
          );
          const [first] = standing;
          if (first === undefined || question.status !== "open") return;
          // Kept here first, so its answer arrives even if its machine cannot be reached later.
          yield* chat.subjects.mirror(first, question.subjectKey);
          yield* chat.subjects.yieldTo(question.questionId, {
            environmentId: first.environmentId,
            machine: first.machine,
            questionId: first.card.questionId,
            owner: first.card.owner,
          });
        },
        (effect, question) => quietly(effect, question.questionId),
      ),
      { concurrency: 4, discard: true },
    );
  });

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
    // The row now owns the delivery; this only makes the next look happen now.
    yield* lookSoon;
    return recorded;
  });

  /** Chief-of-staff Bot answers an eligible open card for a reporting Bot. */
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

  /** Send again on a card whose answer did not arrive: the stored answer, never a new one. */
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
        // A message still in the Bot's thread is sent, not copied; one that is gone gets a new one.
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
    lock.withPermits(1),
    Effect.uninterruptible,
  );

  /** The owner dismisses an open or failed card; cancels a still-queued failed answer before closing. */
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
      if (rsiCard !== null && dismissed.closed?.by === "julio" && deps.rsiDismiss !== undefined) {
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
    lock.withPermits(1),
    Effect.uninterruptible,
  );

  // Untraced: runs for every domain event, and nearly all return at the type check.
  const onDomainEvent = (event: OrchestrationV2DomainEvent) =>
    (event.type === "run.updated" ||
      event.type === "run.created" ||
      event.type === "provider-turn.updated") &&
    watched.has(event.threadId)
      ? lookSoon
      : Effect.void;

  /** Startup's look, then one per change or timer tick, for as long as the server runs. */
  const follow = Effect.gen(function* () {
    yield* Effect.forkScoped(
      Stream.runForEach(chat.asked, (asked) => {
        watched = new Set([...watched, asked.botThreadId]);
        return Effect.void;
      }),
    );
    // Its own loop: reads of other machines never hold up delivering answers to Bots.
    yield* Effect.forkScoped(
      Effect.forever(
        settleSources.pipe(
          Effect.andThen(followLinkedShared),
          Effect.andThen(Effect.sleep(SCAN_EVERY_MS)),
        ),
      ),
    );
    return yield* Effect.forever(
      reconcile.pipe(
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
    reconcile,
    settleSources,
    followLinkedShared,
    onDomainEvent,
    follow,
  };
});

/** the owner's answers to question cards, and their delivery to the Bots that asked. */
export class NukoQuestionDelivery extends Context.Service<
  NukoQuestionDelivery,
  Effect.Success<ReturnType<typeof makeNukoQuestionDelivery>>
>()("t3/nuko/botChat/questions/NukoQuestionDelivery") {}

/** Whether restart recovery still plans to continue a run, read from its stored effect. */
export const nukoContinuationPending =
  (outbox: Pick<EffectOutbox.EffectOutboxV2Shape, "get">) => (runId: RunId) =>
    outbox.get(`effect:restart-continuation:${runId}`).pipe(
      Effect.map(
        Option.match({
          onNone: () => false,
          onSome: ({ status }) => status === "pending" || status === "running",
        }),
      ),
      // Unknown: wait, and read again at the next look.
      Effect.orElseSucceed(() => true),
    );

export const layer = Layer.effect(
  NukoQuestionDelivery,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const sources = yield* NukoAskSourceHolder;
    const mail = yield* Effect.serviceOption(NukoDraftMail);
    const rsi = yield* Effect.serviceOption(RsiService);
    return yield* makeNukoQuestionDelivery({
      sources: () => sources.port,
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
      stopRequestedSince: nukoStopRequestedSince(yield* SqlClient.SqlClient),
      titleOf: (botThreadId) =>
        threads.getThreadShell(botThreadId).pipe(
          Effect.map((shell) => shell?.title ?? "a Bot"),
          Effect.orElseSucceed(() => "a Bot"),
        ),
    });
  }),
).pipe(Layer.provide(EffectOutbox.layer));
