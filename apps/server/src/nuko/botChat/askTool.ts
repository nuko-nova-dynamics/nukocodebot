import {
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { nukoIsBot, nukoReportsUpTo } from "@t3tools/contracts/nuko";
import {
  NUKO_BOT_QUESTION_MAX_CHARS,
  NUKO_BOT_QUESTION_OPTIONS_MAX,
  NUKO_BOT_DRAFT_ATTACHMENTS_MAX,
  NUKO_BOT_DRAFT_RECIPIENTS_MAX,
  NUKO_BOT_DRAFT_SUBJECT_MAX_CHARS,
  NukoBotDraft,
  type NukoBotQuestionAnswer as NukoBotQuestionAnswerValue,
  NukoBotQuestionId,
  NukoBotQuestionOption,
  NukoChatOutputFields,
} from "@t3tools/contracts/nuko/botChat";
import { nukoToolText } from "@t3tools/contracts/nuko/toolText";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoGuardSendToUser } from "../botCompaction.ts";
import { nukoGuardAlreadyHandledAsk } from "../alreadyHandled/hooks.ts";
import { nukoGuardBotAsk } from "../constitution/preAction.ts";
import { holdsSecret } from "../memory/secrets.ts";
import { mcpFailure, requireBotCaller } from "../mcpHelpers.ts";
import {
  NukoAskSourceHolder,
  nukoAskSourceKey,
  nukoSharedSeenFrom,
  nukoSubjectCardFirst,
  nukoDraftSubjectKey,
  nukoNextQuestionKey,
  nukoSubjectKey,
  type NukoSharedCard,
  type NukoStoredAskSource,
  type NukoSubjectCardThere,
} from "./askSource.ts";
import { nukoCardSubject, nukoEarlierCardText } from "./cardSubject.ts";
import { NukoBotChat, nukoQuestionHoldsSecret, nukoSubjectCardOf } from "./BotChatService.ts";
import { NukoQuestionDelivery, nukoQuestionAnswerText } from "./questions.ts";
import { findOpenQuestionLike, isOwnerOnlyCardRow } from "./store.ts";
import { ownerWords, renderOwnerText } from "../owner.ts";
import { NukoDraftMail } from "../behest/draftMail.ts";
import {
  nukoDraftAddress,
  nukoDraftEditOf,
  nukoDraftSendBlock,
  nukoDraftToLine,
} from "@t3tools/shared/nuko/draftCard";

const AskOption = NukoBotQuestionOption.annotate({
  description: "label: a short choice, such as Yes, test it. detail: optional, one line on it.",
});

const AskAddresses = Schema.Array(
  Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(320)),
).check(Schema.isMaxLength(NUKO_BOT_DRAFT_RECIPIENTS_MAX));
const AskRef = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500));

/** The draft a Bot passes: like `NukoBotDraft`, with Behest ids where the card shows names. */
const AskDraft = Schema.Struct({
  kind: NukoBotDraft.fields.kind,
  to: Schema.optional(NukoBotDraft.fields.to),
  from: Schema.optional(
    Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(320)),
  ).annotate({
    description:
      "An email without mail: the address you send it from, such as support@example.com.",
  }),
  subject: NukoBotDraft.fields.subject,
  body: NukoBotDraft.fields.body,
  mail: Schema.optional(
    Schema.Struct({
      from: Schema.optional(AskRef).annotate({
        description:
          "The Behest mailbox id it goes out from (whoami). A reply goes from its thread's mailbox, so leave it out there.",
      }),
      to: Schema.optional(AskAddresses),
      cc: Schema.optional(AskAddresses),
      bcc: Schema.optional(AskAddresses),
      attachments: Schema.optional(
        Schema.Array(
          Schema.Union([
            Schema.Struct({
              uploadId: AskRef,
              name: Schema.optional(Schema.String.check(Schema.isMaxLength(255))),
            }),
            Schema.Struct({
              messageId: AskRef,
              attachmentId: AskRef,
              name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
            }),
          ]),
        ).check(Schema.isMaxLength(NUKO_BOT_DRAFT_ATTACHMENTS_MAX)),
      ).annotate({
        description:
          "Files: an uploadId from behest attachments upload, or a file a mail carries (messageId, attachmentId, name).",
      }),
      replyTo: Schema.optional(Schema.Struct({ threadId: AskRef })).annotate({
        description:
          "A reply in this Behest thread, to its latest message, which the card shows. It goes to that message's sender with Re: and its subject, so to and subject are left out; add others with cc.",
      }),
    }),
  ).annotate({
    description:
      "Email only, for mail Nuko sends through Behest: from (mailbox id), to, cc, bcc, attachments, and replyTo.",
  }),
});
type AskDraft = typeof AskDraft.Type;

const Parameters = Schema.Struct({
  question: nukoToolText(NUKO_BOT_QUESTION_MAX_CHARS, {
    description: "One question with the plain context {{owner}} needs to answer it.",
  }),
  options: Schema.Array(AskOption)
    .check(Schema.isMinLength(2), Schema.isMaxLength(NUKO_BOT_QUESTION_OPTIONS_MAX))
    .annotate({ description: "2 to 6 choices, most likely first." }),
  multiSelect: Schema.optional(Schema.Boolean).annotate({
    description:
      "true when more than one option can be right at once, such as which features to show or which files to keep; {{owner}} ticks any number and presses Send. Leave it out for one decision.",
  }),
  source: Schema.optional(
    Schema.Struct({
      threadId: ThreadId,
      requestId: RuntimeRequestId,
      environmentId: Schema.optional(EnvironmentId),
    }),
  ).annotate({
    description:
      "When you bring a worker's pending question (t3_pending_request) to {{owner}}: its threadId, requestId, and environmentId when it is on another machine. Use the worker's option labels. {{Their}} answer goes to the worker, an answer in the worker's thread closes the card, and a second card for it, from any Bot, is refused.",
  }),
  subject: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(500))).annotate({
    description:
      "When the question is about an email, message, issue or PR: its id, such as the mail's Behest thread id, a WhatsApp message id, or the issue or PR URL. If another Bot, here or on a linked machine, already asks {{owner}} about it, your card is refused and {{their}} answer on that card comes to you too.",
  }),
  draft: Schema.optional(AskDraft).annotate({
    description:
      "When you ask to send an email or message you wrote: kind, to, subject (emails), body. The card shows it for {{owner}} to edit, with the options Send and Discard. For an email from a Behest mailbox, add mail instead of to: Nuko then sends it through Behest when {{they}} {{verb:presses|press}} Send, exactly as {{they}} left it, and tells you how it went; never send it yourself. For an email you send another way (such as Resend), give from and to without mail. Without mail, Send reaches you with the text to send exactly as written.",
  }),
  overrideAlreadyHandled: Schema.optional(Schema.Boolean).annotate({
    description:
      "Set true to post this card even when a recent {{owner}} thread matched this topic.",
  }),
});

/** A card with a draft answers Send or Discard, in this order. */
const DRAFT_OPTIONS: ReadonlyArray<NukoBotQuestionOption> = [
  { label: "Send" },
  { label: "Discard" },
];

const SharedCard = Schema.Struct({
  questionId: Schema.String,
  bot: Schema.String,
  machine: Schema.optional(Schema.String),
}).annotate({
  description: "The other Bot's card that asks {{owner}} this; {{their}} answer comes to you.",
});

/** Listed to Bots only, like upstream's t3_bot_ tools. */
export const NukoBotAsk = Tool.make("t3_bot_ask", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Ask {{owner}} a decision that is {{theirs}} as a question card in your chat, from any turn, including one a watch update or routine started. {{They}} {{verb:taps|tap}} one of your 2 to 6 options, or {{verb:ticks|tick}} several when you set multiSelect, or {{verb:types|type}} {{their}} own answer, now or later; several cards can be open at once, and each stays open until {{they}} {{verb:answers|answer}}. {{Their}} answer reaches you as {{their}} own message quoting the question. The card is the question: do not repeat it in your reply or with send_to_user, and do not wait for the answer.",
  parameters: Parameters,
  success: Schema.Struct({
    next: Schema.String,
    sharedCard: Schema.optional(SharedCard),
    ...NukoChatOutputFields,
  }),
})
  .annotate(Tool.Title, "Ask {{owner}} a question")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const failure = mcpFailure;

const loadLiveBotRoster = Effect.fn("Nuko.botAsk.liveBotRoster")(function* (
  callerId: ThreadId,
  callerShell: OrchestrationV2ThreadShell,
  bots: Pick<BotService.BotService["Service"], "otherBots">,
  threads: Pick<ThreadManagementService.ThreadManagementService["Service"], "getThreadShell">,
) {
  const others = yield* bots.otherBots(callerId).pipe(Effect.orElseSucceed(() => []));
  const shells = yield* Effect.forEach(
    others,
    ({ threadId: id }) => threads.getThreadShell(id).pipe(Effect.orElseSucceed(() => null)),
    { concurrency: 8 },
  );
  const liveOthers = shells
    .filter((candidate) => nukoIsBot(candidate))
    .filter((candidate) => candidate.archivedAt === null && candidate.deletedAt === null);
  return { liveOthers, roster: [callerShell, ...liveOthers] };
});

const decodeDraft = Schema.decodeUnknownEffect(NukoBotDraft);
// One line each on the card: the summary of the mail it answers.
const flat = (text: string | undefined, max: number) =>
  text === undefined ? undefined : text.replace(/\s+/gu, " ").trim().slice(0, max);

/**
 * The draft as the card stores it. With mail, the From mailbox is checked with the Bot's Behest
 * and the one-line `to` is written from the recipients, so the card shows what will go.
 */
const nukoAskDraft = Effect.fn("Nuko.botAsk.draft")(function* (callerId: ThreadId, ask: AskDraft) {
  const subject = ask.subject;
  if (ask.mail === undefined) {
    if (ask.to === undefined || ask.to.trim() === "") {
      return yield* failure("Give the draft's to, or mail for an email sent through Behest.");
    }
    if (ask.kind !== "email" && ask.from !== undefined) {
      return yield* failure("Only an email takes from.");
    }
    const from = ask.from === undefined ? null : nukoDraftAddress(ask.from);
    if (ask.kind === "email" && from === null) {
      return yield* failure("Give from, the email address you send it from.");
    }
    return yield* decodeDraft({
      kind: ask.kind,
      to: ask.to,
      ...(from === null ? {} : { from }),
      ...(subject === undefined && ask.kind !== "email" ? {} : { subject: subject ?? "" }),
      body: ask.body,
    }).pipe(Effect.mapError((error) => failure(`The draft is not valid: ${error.message}`)));
  }
  const mail = ask.mail;
  if (ask.kind !== "email") return yield* failure("Only an email takes mail.");
  if (ask.from !== undefined) return yield* failure("With mail, give mail.from instead of from.");
  const sender = yield* Effect.serviceOption(NukoDraftMail);
  if (Option.isNone(sender)) {
    return yield* failure("This server cannot send email through Behest. Leave out mail.");
  }
  const reply =
    mail.replyTo === undefined
      ? null
      : yield* sender.value
          .pinReply(callerId, mail.replyTo.threadId)
          .pipe(Effect.mapError((reason) => failure(reason)));
  if (reply !== null && mail.from !== undefined && mail.from !== reply.mailbox.mailboxId) {
    return yield* failure(
      `A reply goes from its thread's mailbox, ${reply.mailbox.mailboxId} (${reply.mailbox.address}).`,
    );
  }
  if (reply === null && mail.from === undefined) {
    return yield* failure("Give mail.from, the Behest mailbox id it goes out from.");
  }
  const from =
    reply !== null
      ? reply.mailbox
      : yield* sender.value
          .fromMailbox(callerId, mail.from!)
          .pipe(Effect.mapError((reason) => failure(reason)));
  const addresses = (list: ReadonlyArray<string> | undefined) => {
    const out: string[] = [];
    for (const raw of list ?? []) {
      const address = nukoDraftAddress(raw);
      if (address === null) return raw;
      out.push(address);
    }
    return out;
  };
  // A reply goes to whom Behest's reply goes: the card shows them, and they cannot change.
  const to = reply === null ? addresses(mail.to) : [...reply.to];
  const cc = addresses(mail.cc);
  const bcc = addresses(mail.bcc);
  for (const list of [to, cc, bcc]) {
    if (typeof list === "string") return yield* failure(`${list} is not an email address.`);
  }
  const lists = { to: to as string[], cc: cc as string[], bcc: bcc as string[] };
  const attachments = (mail.attachments ?? []).map((file) =>
    "uploadId" in file
      ? {
          name: file.name ?? file.uploadId.slice(file.uploadId.lastIndexOf("/") + 1),
          file: { type: "behest-upload" as const, uploadId: file.uploadId },
        }
      : {
          name: file.name,
          file: {
            type: "behest-message" as const,
            messageId: file.messageId,
            attachmentId: file.attachmentId,
          },
        },
  );
  const context =
    reply === null || mail.replyTo === undefined
      ? undefined
      : {
          mode: "reply" as const,
          threadId: mail.replyTo.threadId,
          messageId: reply.messageId,
          ...(reply.from === "" ? {} : { from: flat(reply.from, 320) }),
          ...(reply.subject === "" ? {} : { subject: flat(reply.subject, 300) }),
          ...(reply.sentAt === "" ? {} : { sentAt: reply.sentAt }),
          ...(reply.excerpt === "" ? {} : { excerpt: reply.excerpt.trim().slice(0, 1_000) }),
        };
  // Behest's reply subject, which the card shows and the owner cannot change.
  const replySubject =
    reply === null
      ? null
      : /^\s*re\s*:/iu.test(reply.subject)
        ? reply.subject
        : `Re: ${reply.subject}`;
  if (
    replySubject !== null &&
    (replySubject.length > NUKO_BOT_DRAFT_SUBJECT_MAX_CHARS ||
      /[\r\n\u0085\u2028\u2029]/u.test(replySubject))
  ) {
    return yield* failure(
      "This thread's subject is too long or not one line, so a card cannot show it as it goes. Write a new email instead.",
    );
  }
  const draft = yield* decodeDraft({
    kind: "email",
    to: nukoDraftToLine(lists),
    // A reply's subject exactly as Behest sends it; a new email's as the Bot wrote it, one line.
    subject: replySubject ?? flat(subject ?? "", 300) ?? "",
    body: ask.body,
    mail: {
      from,
      to: lists.to,
      ...(lists.cc.length === 0 ? {} : { cc: lists.cc }),
      ...(lists.bcc.length === 0 ? {} : { bcc: lists.bcc }),
      ...(attachments.length === 0 ? {} : { attachments }),
      ...(context === undefined ? {} : { context }),
    },
  }).pipe(Effect.mapError((error) => failure(`The draft is not valid: ${error.message}`)));
  const blocked = nukoDraftSendBlock(draft, nukoDraftEditOf(draft));
  if (blocked !== null) return yield* failure(`The draft cannot be sent as it is: ${blocked}.`);
  return draft;
});

export const nukoBotAskAction = Effect.fn("Nuko.botAsk")(function* (input: typeof Parameters.Type) {
  const { callerId } = yield* requireBotCaller(
    `Only a Bot asks ${ownerWords().name} with a question card.`,
  );
  // A pre-compaction flush turn posts no card, as it sends no message; a dream's wake only lists it.
  const { suppressUrgent: listOnly } = yield* nukoGuardSendToUser;
  const chat = yield* Effect.serviceOption(NukoBotChat);
  if (Option.isNone(chat)) return yield* failure("This server cannot show question cards.");
  if (input.draft !== undefined && (input.multiSelect === true || input.source !== undefined)) {
    return yield* failure("A draft card takes one choice and no source.");
  }
  const draft = input.draft === undefined ? undefined : yield* nukoAskDraft(callerId, input.draft);
  const options = (draft === undefined ? input.options : DRAFT_OPTIONS).map((option) => ({
    label: option.label.trim(),
    ...(option.detail === undefined || option.detail.trim() === ""
      ? {}
      : { detail: option.detail.trim() }),
  }));
  if (options.some((option) => option.label === "")) {
    return yield* failure("Give every option a label.");
  }
  const labels = new Set(options.map((option) => option.label.toLowerCase()));
  if (labels.size !== options.length) return yield* failure("Give each option its own label.");
  if (input.source !== undefined && input.subject !== undefined) {
    return yield* failure(
      "Pass source for a worker's question or subject for an outside item, not both.",
    );
  }
  const subjectKey = input.subject === undefined ? undefined : nukoSubjectKey(input.subject);
  if (subjectKey === null) return yield* failure("Give subject the item's id.");
  const about =
    draft !== undefined || input.source !== undefined
      ? { key: subjectKey }
      : nukoCardSubject({
          key: subjectKey,
          subject: input.subject,
          question: input.question,
          options,
        });
  if ("numberWithoutRepository" in about) {
    return yield* failure(
      `That subject names pull request ${about.numberWithoutRepository} without its repository. Give its URL as subject.`,
    );
  }
  yield* nukoGuardBotAsk({ botThreadId: callerId, question: input.question, options });
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const port = (yield* NukoAskSourceHolder).port;
  const titleOf = (botThreadId: ThreadId) =>
    threads.getThreadShell(botThreadId).pipe(
      Effect.map((shell) => shell?.title ?? "another Bot"),
      Effect.orElseSucceed(() => "another Bot"),
    );
  /** This Bot follows another Bot's card about the subject instead of asking its own. */
  const follow = Effect.fnUntraced(function* (
    shared: NukoSharedCard,
    answered: boolean,
    opts?: {
      readonly answeredBy?: { readonly botThreadId: ThreadId; readonly name: string } | undefined;
      readonly canChiefAnswer?: boolean | undefined;
      readonly earlier?: string | undefined;
    },
  ): Effect.fn.Return<
    {
      readonly next: string;
      readonly sharedCard: typeof SharedCard.Type;
      readonly nukoChat?: never;
    },
    OrchestratorMcpFailure
  > {
    yield* chat.value.subjects
      .follow(callerId, subject!, shared, input.question)
      .pipe(Effect.mapError((error) => failure(error.message)));
    const where = shared.machine === undefined ? "" : ` on ${shared.machine}`;
    const owner = ownerWords();
    return {
      next: answered
        ? opts?.answeredBy !== undefined
          ? `${opts.answeredBy.name} (chief of staff) already answered this on ${shared.owner}'s card${where} (questionId ${shared.questionId}); that answer comes to you too. Do not ask it again or another way.${opts.earlier ?? ""}`
          : `${owner.Name} already answered this on ${shared.owner}'s card${where} (questionId ${shared.questionId}); ${owner.their} answer comes to you as ${owner.their} message. Do not ask it again or another way.${opts?.earlier ?? ""}`
        : opts?.canChiefAnswer === true
          ? `${owner.Name} is already asked about this on ${shared.owner}'s card${where} (questionId ${shared.questionId}). As chief of staff, you can answer it directly with t3_bot_question_answer (questionId ${shared.questionId}), or wait for ${owner.their} answer. Do not ask it again or another way.${opts.earlier ?? ""}`
          : `${owner.Name} is already asked about this on ${shared.owner}'s card${where} (questionId ${shared.questionId}); ${owner.their} answer comes to you too, as ${owner.their} message. Do not ask it again or another way.${opts?.earlier ?? ""}`,
      sharedCard: {
        questionId: shared.questionId,
        bot: shared.owner,
        ...(shared.machine === undefined ? {} : { machine: shared.machine }),
      },
    };
  });
  const sharedThere = (there: NukoSubjectCardThere): NukoSharedCard => ({
    environmentId: there.environmentId,
    machine: there.machine,
    questionId: there.card.questionId,
    owner: there.card.owner,
  });
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const orderOf = (there: NukoSubjectCardThere) => ({
    status: there.card.status,
    createdAt: there.card.createdAt,
    order: `${there.environmentId}:${there.card.questionId}`,
  });
  const firstOf = (cards: ReadonlyArray<NukoSubjectCardThere>) =>
    cards.reduce<NukoSubjectCardThere | undefined>(
      (first, there) =>
        first === undefined || nukoSubjectCardFirst(orderOf(there), orderOf(first)) ? there : first,
      undefined,
    );
  /** The Bot was archived or removed: its open card can never be answered. */
  const retired = (botThreadId: ThreadId) =>
    threads.getThreadShell(botThreadId).pipe(
      Effect.map(
        (shell) =>
          shell === null ||
          (shell.deletedAt ?? null) !== null ||
          (shell.archivedAt ?? null) !== null,
      ),
      Effect.orElseSucceed(() => false),
    );
  const retire = (questionId: string) =>
    chat.value.subjects.retire(questionId).pipe(Effect.mapError((error) => failure(error.message)));
  const foundThere = new Map<string, NukoSubjectCardThere & { readonly justFound: boolean }>();
  const cardThere = Effect.fnUntraced(function* (key: string) {
    const known = foundThere.get(key);
    if (known !== undefined) return known;
    // A linked machine's card: as it offered it here (it may have no link back), or found now.
    const offered = yield* chat.value.subjects
      .remote(key)
      .pipe(Effect.mapError((error) => failure(error.message)));
    const found =
      port?.findSubject === undefined
        ? { cards: [], reached: [] }
        : yield* port.findSubject(callerId, key);
    // A machine that answered just now says what it holds; an offer is for those that did not.
    const unreached = offered.filter((there) => !found.reached.includes(there.environmentId));
    const first = firstOf([...unreached, ...found.cards]);
    if (first === undefined) return undefined;
    const there = { ...first, justFound: found.cards.includes(first) };
    foundThere.set(key, there);
    return there;
  });
  const heldByAnotherQuestion = Effect.fnUntraced(function* (key: string) {
    const here = yield* chat.value.subjects
      .card(key)
      .pipe(Effect.mapError((error) => failure(error.message)));
    const held = here ?? (yield* cardThere(key))?.card;
    return held !== undefined && held.question.trim() !== input.question.trim();
  });
  const nextKey =
    about.key === undefined || draft !== undefined
      ? undefined
      : nukoNextQuestionKey(about.key, input.question);
  const askedAsNextQuestion = (key: string) =>
    chat.value.subjects.card(key).pipe(
      Effect.mapError((error) => failure(error.message)),
      Effect.flatMap((here) =>
        here === null
          ? Effect.map(cardThere(key), (there) => there !== undefined)
          : Effect.succeed(true),
      ),
    );
  const isNextQuestion =
    about.key !== undefined &&
    nextKey !== undefined &&
    ((yield* askedAsNextQuestion(nextKey)) ||
      (input.overrideAlreadyHandled === true && (yield* heldByAnotherQuestion(about.key))));
  if (isNextQuestion) {
    const { waiting, end } = chat.value.subjects;
    const waitedOnTheOtherCardForThisOnly = (yield* waiting.pipe(
      Effect.mapError((error) => failure(error.message)),
    )).filter(
      (row) =>
        row.botThreadId === callerId &&
        row.subjectKey === about.key &&
        row.question === input.question.trim(),
    );
    yield* Effect.forEach(waitedOnTheOtherCardForThisOnly, end, { discard: true }).pipe(
      Effect.mapError((error) => failure(error.message)),
    );
  }
  // A draft is its own approval: an earlier answer about the mail must not stand in for it.
  const subject =
    about.key === undefined
      ? undefined
      : draft !== undefined
        ? nukoDraftSubjectKey(about.key, draft)
        : isNextQuestion
          ? nextKey
          : about.key;
  const earlierOn = (card: Parameters<typeof nukoEarlierCardText>[0] | null) =>
    card === null || draft !== undefined ? "" : nukoEarlierCardText(card);
  let existingLocalSubject = false;
  if (subject !== undefined) {
    const subjects = chat.value.subjects;
    let here = yield* subjects
      .card(subject)
      .pipe(Effect.mapError((error) => failure(error.message)));
    if (here !== null && here.status === "open" && (yield* retired(here.botThreadId))) {
      yield* retire(here.questionId);
      here = null;
    }
    if (here !== null) {
      existingLocalSubject = true;
    }
    if (here === null) {
      const first = yield* cardThere(subject);
      if (first !== undefined) {
        // Kept here as found, so its answer arrives even if its machine cannot be reached later.
        if (first.justFound) {
          const { justFound: _, ...found } = first;
          yield* subjects
            .mirror(found, subject)
            .pipe(Effect.mapError((error) => failure(error.message)));
        }
        return yield* follow(sharedThere(first), first.card.status === "answered", {
          answeredBy: first.card.answeredBy,
          earlier: earlierOn(first.card),
        });
      }
    }
  }
  let source: NukoStoredAskSource | undefined;
  if (input.source !== undefined) {
    if (port === undefined) return yield* failure("This server cannot read worker questions.");
    const target = {
      environmentId: input.source.environmentId ?? scope.environmentId,
      threadId: input.source.threadId,
      requestId: input.source.requestId,
    };
    const read = yield* port
      .read(callerId, target, true)
      .pipe(
        Effect.mapError(() =>
          failure("Could not reach the worker's machine to read that question. Try again."),
        ),
      );
    if (read.kind === "settled") {
      return {
        next: `That worker question is no longer pending: it was answered or closed. Do not ask ${ownerWords().name} about it.`,
      };
    }
    source = { ...target, title: read.title, questions: read.questions };
  }
  // Skip when subscribing to an existing local subject card or retrying an identical open card.
  let existingOpenSameCard = existingLocalSubject;
  if (
    !existingOpenSameCard &&
    input.source === undefined &&
    input.overrideAlreadyHandled !== true
  ) {
    const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
    if (Option.isSome(sqlOpt)) {
      const openLike = yield* findOpenQuestionLike(
        sqlOpt.value,
        callerId,
        input.question,
        options,
        input.multiSelect === true,
        draft,
      ).pipe(Effect.orElseSucceed(() => null));
      if (openLike !== null && openLike.source_key === (subject ?? null)) {
        existingOpenSameCard = true;
      }
    }
  }
  if (!existingOpenSameCard) {
    yield* nukoGuardAlreadyHandledAsk({
      question: input.question,
      draftSubject: draft?.kind === "email" ? draft.subject : undefined,
      draftBody: draft?.body,
      isWorkerSource: input.source !== undefined,
      overrideAlreadyHandled: input.overrideAlreadyHandled,
    });
  }
  // The card draws at this turn's tool result; the turn is stored so a lost result is noticed.
  const shell = yield* threads.getThreadShell(callerId).pipe(Effect.orElseSucceed(() => null));
  const askSourceKey = source !== undefined ? nukoAskSourceKey(source) : (subject ?? null);
  const ownerOnlyCard = isOwnerOnlyCardRow({
    draft_json: draft === undefined ? null : "draft",
    source_key: askSourceKey,
  });
  let chiefReview: { readonly id: ThreadId; readonly name: string } | undefined;
  if (
    !ownerOnlyCard &&
    !nukoQuestionHoldsSecret(input.question, options) &&
    nukoIsBot(shell) &&
    shell.archivedAt === null &&
    shell.deletedAt === null &&
    shell.botConfig.chief !== true
  ) {
    const botsOpt = yield* Effect.serviceOption(BotService.BotService);
    if (Option.isSome(botsOpt)) {
      const { liveOthers, roster } = yield* loadLiveBotRoster(
        callerId,
        shell,
        botsOpt.value,
        threads,
      );
      const chief = liveOthers.find(
        (candidate) =>
          candidate.botConfig.chief === true && nukoReportsUpTo(callerId, candidate.id, roster),
      );
      if (chief !== undefined) {
        chiefReview = { id: chief.id, name: chief.title.trim() || "Chief of staff" };
      }
    }
  }
  const askOnce = chat.value
    .ask({
      botThreadId: callerId,
      question: input.question,
      options,
      ...(input.multiSelect === true ? { multiSelect: true } : {}),
      ...(draft === undefined ? {} : { draft: draft }),
      runId: shell?.activeRunId ?? null,
      listOnly,
      ...(source === undefined ? {} : { source }),
      ...(subject === undefined ? {} : { subject }),
      // The owner hears of a card about a subject once linked machines did not make it give way.
      ...(subject === undefined ? {} : { holdAnnounce: true }),
      ...(chiefReview === undefined ? {} : { chiefReviewBotId: chiefReview.id }),
    })
    .pipe(Effect.mapError((error) => failure(error.message)));
  let asked = yield* askOnce;
  // Another Bot's card holds the subject, but that Bot is gone: close it and ask again.
  if (
    subject !== undefined &&
    asked.relayedBy !== undefined &&
    asked.relayedBy.botThreadId !== callerId &&
    !asked.relayedBy.answered &&
    (yield* retired(asked.relayedBy.botThreadId))
  ) {
    yield* retire(asked.questionId);
    asked = yield* askOnce;
  }
  const { questionId, drawn, relayedBy, card } = asked;
  if (relayedBy !== undefined) {
    const name = yield* titleOf(relayedBy.botThreadId);
    if (subject !== undefined) {
      const earlier = earlierOn(
        yield* chat.value.delivery.find(questionId).pipe(Effect.orElseSucceed(() => null)),
      );
      if (relayedBy.botThreadId !== callerId) {
        let canChiefAnswer = false;
        if (
          !relayedBy.answered &&
          relayedBy.ownerOnly !== true &&
          nukoIsBot(shell) &&
          shell.archivedAt === null &&
          shell.deletedAt === null &&
          shell.botConfig.chief === true
        ) {
          const botsOpt = yield* Effect.serviceOption(BotService.BotService);
          if (Option.isSome(botsOpt)) {
            const { roster } = yield* loadLiveBotRoster(callerId, shell, botsOpt.value, threads);
            canChiefAnswer = nukoReportsUpTo(relayedBy.botThreadId, callerId, roster);
          }
        }
        return yield* follow({ questionId, owner: name }, relayedBy.answered, {
          answeredBy: relayedBy.answeredBy,
          canChiefAnswer,
          earlier,
        });
      }
      const owner = ownerWords();
      return {
        next:
          relayedBy.answeredBy !== undefined
            ? `${relayedBy.answeredBy.name} (chief of staff) already answered this on your card (questionId ${questionId}); that answer reaches you as a message. Do not ask it again.${earlier}`
            : `${owner.Name} already answered this on your card (questionId ${questionId}); ${owner.their} answer reaches you as ${owner.their} message. Do not ask it again.${earlier}`,
      };
    }
    const owner = ownerWords();
    return {
      next: relayedBy.answered
        ? relayedBy.botThreadId === callerId
          ? relayedBy.answeredBy !== undefined
            ? `${relayedBy.answeredBy.name} (chief of staff) already answered this worker question on your card (questionId ${questionId}); that answer reaches you as a message. Do not ask it again.`
            : `${owner.Name} already answered this worker question on your card (questionId ${questionId}); ${owner.their} answer reaches you as ${owner.their} message. Do not ask it again.`
          : relayedBy.answeredBy !== undefined
            ? `${relayedBy.answeredBy.name} (chief of staff) already answered this worker question on ${name}'s card. Do not ask it again.`
            : `${owner.Name} already answered this worker question on ${name}'s card. Do not ask it again.`
        : `This worker question is already with ${owner.name} on ${name}'s card (questionId ${questionId}); ${owner.their} answer goes to the worker from there. Do not ask it again or another way.`,
    };
  }
  if (subject !== undefined && card === undefined && !drawn) {
    // Linked machines learn of the new card now; one whose card was asked at the same moment and
    // comes first answers with it, and this card gives way.
    const mine = yield* chat.value.delivery
      .find(questionId)
      .pipe(Effect.mapError((error) => failure(error.message)));
    if (mine !== null && port?.offerSubject !== undefined) {
      const standing = yield* port.offerSubject(
        callerId,
        subject,
        nukoSubjectCardOf(mine, yield* titleOf(callerId)),
      );
      const first = firstOf(standing);
      if (first !== undefined) {
        // Kept here first, so its answer arrives even if its machine cannot be reached later.
        yield* chat.value.subjects.mirror(first, subject).pipe(
          Effect.andThen(chat.value.subjects.yieldTo(questionId, sharedThere(first))),
          Effect.mapError((error) => failure(error.message)),
        );
      }
    }
    // Given way, here or by a linked machine's offer that came in meanwhile.
    const now = yield* chat.value.delivery
      .find(questionId)
      .pipe(Effect.mapError((error) => failure(error.message)));
    if (now?.movedTo != null) {
      const { movedTo } = now;
      const standing =
        movedTo.environmentId === undefined
          ? null
          : yield* chat.value.subjects
              .remoteById(movedTo.environmentId, movedTo.questionId)
              .pipe(Effect.orElseSucceed(() => null));
      return yield* follow(
        nukoSharedSeenFrom(movedTo, { questionId, owner: "" }, scope.environmentId),
        false,
        { earlier: earlierOn(standing) },
      );
    }
    yield* chat.value.announce(questionId).pipe(Effect.mapError((error) => failure(error.message)));
  }
  const ownCardAsksAnother =
    subject !== undefined && card !== undefined && card.question.trim() !== input.question.trim()
      ? earlierOn(card)
      : "";
  if (drawn) {
    return {
      next: `${renderOwnerText(
        "That question is already open on a card in your chat; {{owner's}} answer arrives as {{their}} message. Do not ask it again.",
      )}${ownCardAsksAnother}`,
    };
  }
  // A card asked before draws as it was stored: the owner's tap is read against those options.
  const shown = card ?? {
    question: input.question,
    options,
    multiSelect: input.multiSelect,
    draft: draft,
  };
  return {
    nukoChat: {
      kind: "question" as const,
      questionId,
      question: shown.question,
      options: shown.options,
      ...(shown.multiSelect === true ? { multiSelect: true } : {}),
      ...(shown.draft === undefined ? {} : { draft: shown.draft }),
    },
    next:
      card === undefined && chiefReview !== undefined
        ? `${chiefReview.name} (chief of staff) sees this card first and will handle it or pass it to ${ownerWords().name}; the answer arrives as a message. Do not repeat the question.`
        : `${renderOwnerText(
            "{{Owner}} sees the card in your chat; {{their}} answer arrives as {{their}} message. Do not repeat the question.",
          )}${ownCardAsksAnother}`,
  };
});

export const nukoBotAskHandler = McpToolAccess.actsAsCaller(nukoBotAskAction);

const CloseParameters = Schema.Struct({
  questionId: NukoBotQuestionId.annotate({
    description:
      "The open card's questionId, from t3_bot_ask or openQuestions in t3_bot_memory_read.",
  }),
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(300)).annotate({
    description:
      "Short reason the card is no longer open, such as that {{owner}} answered in chat or the question no longer applies.",
  }),
});

/** Listed to Bots only, like t3_bot_ask and t3_bot_open_work_close. */
export const NukoBotQuestionClose = Tool.make("t3_bot_question_close", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Close one of your open question cards with a short reason when {{owner}} answered it in plain chat or the question no longer applies. {{Owner}} decides; never use this to make a decision for {{them}}.",
  parameters: CloseParameters,
  success: Schema.Struct({ closed: Schema.Boolean, next: Schema.String }),
})
  .annotate(Tool.Title, "Close a question card")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

export const nukoBotQuestionCloseAction = Effect.fn("Nuko.botQuestionClose")(function* (
  input: typeof CloseParameters.Type,
) {
  const { callerId } = yield* requireBotCaller("Only a Bot closes its own question cards.");
  const chat = yield* Effect.serviceOption(NukoBotChat);
  if (Option.isNone(chat)) return yield* failure("This server cannot manage question cards.");
  const { closed, question } = yield* chat.value
    .closeQuestion({
      botThreadId: callerId,
      questionId: input.questionId,
      reason: input.reason,
    })
    .pipe(Effect.mapError((error) => failure(error.message)));
  if (closed) {
    return { closed: true, next: "Closed the question card." };
  }
  return {
    closed: false,
    next:
      question.closed !== undefined
        ? "That question card is already closed."
        : question.answeredBy !== undefined
          ? `${question.answeredBy.name} (chief of staff) already answered that question card.`
          : `${ownerWords().Name} already answered that question card.`,
  };
});

export const nukoBotQuestionCloseHandler = McpToolAccess.actsAsCaller(nukoBotQuestionCloseAction);

const OptionChoice = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThan(NUKO_BOT_QUESTION_OPTIONS_MAX),
);

const AnswerParameters = Schema.Struct({
  questionId: NukoBotQuestionId.annotate({
    description:
      "The open card's questionId, from reportsOpenQuestions in t3_bot_memory_read or t3_bot_ask.",
  }),
  option: Schema.optional(OptionChoice).annotate({
    description: "0-based index of the chosen option on a single-choice card.",
  }),
  options: Schema.optional(
    Schema.Array(OptionChoice).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(NUKO_BOT_QUESTION_OPTIONS_MAX),
    ),
  ).annotate({
    description: "0-based indices of the chosen options on a multiSelect card.",
  }),
  text: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(4000))).annotate({
    description:
      "Plain-text answer (alone, or alongside options on a multiSelect card). Never include secrets.",
  }),
  escalate: Schema.optional(Schema.Boolean).annotate({
    description:
      "Set true to pass this card to {{owner}} instead of answering it yourself, when the decision is outside {{their}} standing rules.",
  }),
});

/** Chief-of-staff Bot answers an open decision card from a Bot that reports to it. */
export const NukoBotQuestionAnswer = Tool.make("t3_bot_question_answer", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Chief of staff only: answer an open decision card from a Bot that reports to you (reportsOpenQuestions in t3_bot_memory_read), except owner-only cards (draft sends and safety cards). The card closes showing your name, and the answer goes to the asking Bot as your chief-of-staff decision. Pass escalate: true instead of an answer to send a decision outside {{owner's}} standing rules to {{owner}} immediately.",
  parameters: AnswerParameters,
  success: Schema.Struct({ answered: Schema.Boolean, next: Schema.String }),
})
  .annotate(Tool.Title, "Answer a reporting Bot's question card")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const parseChiefAnswer = (
  input: typeof AnswerParameters.Type,
): Effect.Effect<NukoBotQuestionAnswerValue, OrchestratorMcpFailure> => {
  if (input.option !== undefined && input.options !== undefined) {
    return Effect.fail(failure("Pass either option or options, not both."));
  }
  if (input.option !== undefined && input.text !== undefined) {
    return Effect.fail(failure("Pass either option or text, not both."));
  }
  if (input.text !== undefined && holdsSecret(input.text)) {
    return Effect.fail(
      failure("Do not put secrets or credentials in a question card answer.", "capability_denied"),
    );
  }
  if (input.option !== undefined) return Effect.succeed({ option: input.option });
  if (input.options !== undefined) {
    return Effect.succeed(
      input.text === undefined
        ? { options: input.options }
        : { options: input.options, text: input.text },
    );
  }
  if (input.text !== undefined) return Effect.succeed({ text: input.text });
  return Effect.fail(failure("Pass option, options, or text to answer the question card."));
};

export const nukoBotQuestionAnswerAction = Effect.fn("Nuko.botQuestionAnswer")(function* (
  input: typeof AnswerParameters.Type,
) {
  const { callerId } = yield* requireBotCaller(
    "Only the chief-of-staff Bot can answer another Bot's question card.",
  );
  const parsed =
    input.escalate === true
      ? input.option !== undefined || input.options !== undefined || input.text !== undefined
        ? yield* failure("Pass escalate alone, without option, options, or text.")
        : ({ kind: "escalate" } as const)
      : ({ kind: "answer", answer: yield* parseChiefAnswer(input) } as const);
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const bots = yield* BotService.BotService;
  const caller = yield* threads.getThreadShell(callerId).pipe(Effect.orElseSucceed(() => null));
  if (
    !nukoIsBot(caller) ||
    caller.archivedAt !== null ||
    caller.deletedAt !== null ||
    caller.botConfig.chief !== true
  ) {
    return yield* failure(
      "Only the chief-of-staff Bot can answer another Bot's question card.",
      "capability_denied",
    );
  }
  const chat = yield* Effect.serviceOption(NukoBotChat);
  const delivery = yield* Effect.serviceOption(NukoQuestionDelivery);
  if (Option.isNone(chat)) {
    return yield* failure("This server cannot answer question cards.");
  }
  const card = yield* chat.value.delivery
    .find(input.questionId)
    .pipe(Effect.mapError((error) => failure(error.message)));
  if (card === null || card.shared !== null) {
    return yield* failure("That question card was not found.");
  }
  const owner = ownerWords();
  if (card.botThreadId === callerId) {
    return yield* failure(
      `Only ${owner.name} can answer your own question cards.`,
      "capability_denied",
    );
  }
  const { liveOthers, roster } = yield* loadLiveBotRoster(callerId, caller, bots, threads);
  if (!nukoReportsUpTo(card.botThreadId, callerId, roster)) {
    return yield* failure(
      "You can only answer question cards for live Bots that report to you.",
      "capability_denied",
    );
  }
  if (card.ownerOnly || nukoQuestionHoldsSecret(card.question, card.options)) {
    return yield* failure(`Only ${owner.name} can answer this card.`, "capability_denied");
  }
  if (card.announcePending) {
    return yield* failure(
      "That question card is still syncing across linked machines; wait a moment and try again.",
    );
  }
  if (card.closed) {
    return { answered: false, next: "That question card is already closed." };
  }
  if (card.status !== "open") {
    return {
      answered: false,
      next:
        card.answeredBy !== null
          ? `${card.answeredBy.name} (chief of staff) already answered that question card.`
          : `${owner.Name} already answered that question card.`,
    };
  }
  const askingBot = liveOthers.find((candidate) => candidate.id === card.botThreadId);
  const askingName = askingBot?.title.trim() || "the Bot";
  if (parsed.kind === "escalate") {
    const escalated = yield* chat.value
      .escalateToOwner(input.questionId)
      .pipe(Effect.mapError((error) => failure(error.message)));
    return {
      answered: false,
      next: escalated
        ? `Passed ${askingName}'s card (questionId ${input.questionId}) to ${owner.name}.`
        : `${askingName}'s card (questionId ${input.questionId}) is already with ${owner.name}.`,
    };
  }
  if (card.escalatedAt !== null && card.escalatedBy !== "time") {
    return yield* failure(
      `That card was already passed to ${owner.name}; only ${owner.name} can answer it now.`,
      "capability_denied",
    );
  }
  if (Option.isNone(delivery)) {
    return yield* failure("This server cannot answer question cards.");
  }
  if (holdsSecret(nukoQuestionAnswerText(card.question, card.options, parsed.answer))) {
    return yield* failure(
      "Do not put secrets or credentials in a question card answer.",
      "capability_denied",
    );
  }
  const chiefName = caller.title.trim() || "Chief of staff";
  const { accepted, question } = yield* delivery.value
    .answerAsBot({
      threadId: card.botThreadId,
      questionId: input.questionId,
      answer: parsed.answer,
      answeredBy: { botThreadId: callerId, name: chiefName },
    })
    .pipe(Effect.mapError((error) => failure(error.message)));
  if (!accepted) {
    return {
      answered: false,
      next:
        question.closed !== undefined
          ? "That question card is already closed."
          : question.answeredBy !== undefined
            ? `${question.answeredBy.name} (chief of staff) already answered that question card.`
            : `${owner.Name} already answered that question card.`,
    };
  }
  return {
    answered: true,
    next: `Answered ${askingName}'s card (questionId ${input.questionId}). The card is closed and the answer will be delivered to ${askingName} as your chief-of-staff decision.`,
  };
});

export const nukoBotQuestionAnswerHandler = McpToolAccess.actsAsCaller(nukoBotQuestionAnswerAction);
