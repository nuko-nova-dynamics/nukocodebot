import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import {
  EnvironmentId,
  IsoDateTime,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "../baseSchemas.ts";
import { BOT_FILE_MAX_CHARS } from "../bots.ts";
import { NukoApprovalRuleId } from "./approvalRules.ts";
import { NukoBotGroupMember } from "./botGroupChat.ts";
import {
  NukoBotSecretAddInput,
  NukoBotProjectTools,
  NukoBotProjectToolsInput,
  NukoBotToolsInspectInput,
  NukoBotToolsInspection,
  NukoBotToolsMachineInput,
  NukoBotToolsMachineInspection,
  NukoBotToolsMachines,
  NukoBotToolsMachinesInput,
  NukoBotToolTryAgainInput,
  NukoBotWorkerTools,
  NukoBotWorkerToolsInput,
} from "./botTools.ts";
import { NukoOpenWorkDismissRound } from "./openWork.ts";

/**
 * What a Bot did that its chat shows as one line: Nuko's Bot tools put one of these in their
 * result under `nukoChat`, and clients draw it in the Bot's chat. Turns' other tool activity stays
 * hidden there.
 */
export const NUKO_CHAT_OUTPUT_KEY = "nukoChat";

const Line = Schema.String.check(Schema.isMaxLength(300));
const Id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

export const NukoMemorySaveId = Id;
export const NukoInstructionsProposalId = Id;
export const NukoBotQuestionId = Id;

export const NUKO_BOT_QUESTION_MAX_CHARS = 500;
const NUKO_BOT_QUESTION_OPTION_LABEL_MAX_CHARS = 80;
const NUKO_BOT_QUESTION_OPTION_DETAIL_MAX_CHARS = 200;
export const NUKO_BOT_QUESTION_ANSWER_MAX_CHARS = 4_000;
export const NUKO_BOT_QUESTION_OPTIONS_MAX = 6;

// One line each: the answer quotes the label, and a line break could pass for the owner's own words.
const OneLine = Schema.isPattern(/^[^\r\n\u0085\u2028\u2029]*$/u, {
  message: "Keep it on one line.",
});

export const NukoBotQuestionOption = Schema.Struct({
  label: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(NUKO_BOT_QUESTION_OPTION_LABEL_MAX_CHARS),
    OneLine,
  ),
  detail: Schema.optional(
    Schema.String.check(Schema.isMaxLength(NUKO_BOT_QUESTION_OPTION_DETAIL_MAX_CHARS), OneLine),
  ),
});
export type NukoBotQuestionOption = typeof NukoBotQuestionOption.Type;

const NUKO_BOT_DRAFT_TO_MAX_CHARS = 500;
export const NUKO_BOT_DRAFT_SUBJECT_MAX_CHARS = 300;
export const NUKO_BOT_DRAFT_BODY_MAX_CHARS = 4_000;
/** The answer options of a card that carries a draft: Send, then Discard. */
export const NUKO_DRAFT_SEND_OPTION = 0;
export const NUKO_DRAFT_DISCARD_OPTION = 1;

export const NUKO_BOT_DRAFT_RECIPIENTS_MAX = 50;
export const NUKO_BOT_DRAFT_ATTACHMENTS_MAX = 10;
/** Behest takes files up to 25 MB. */
export const NUKO_BOT_DRAFT_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
const NUKO_BOT_DRAFT_EXCERPT_MAX_CHARS = 1_000;

/** One email address, bare or as `Name <address>`. */
const DraftAddress = Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(320), OneLine);
const DraftRef = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500), OneLine);
const DraftRecipients = Schema.Array(DraftAddress).check(
  Schema.isMaxLength(NUKO_BOT_DRAFT_RECIPIENTS_MAX),
);

/** A file on an email draft, and where its bytes are. */
export const NukoBotDraftAttachment = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255), OneLine),
  mimeType: Schema.optional(Schema.String.check(Schema.isMaxLength(255), OneLine)),
  sizeBytes: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  file: Schema.Union([
    /** A file a mail in Behest carries, which the Bot attached. */
    Schema.Struct({
      type: Schema.Literal("behest-message"),
      messageId: DraftRef,
      attachmentId: DraftRef,
    }),
    /** A file the Bot sent to a Behest upload link. */
    Schema.Struct({ type: Schema.Literal("behest-upload"), uploadId: DraftRef }),
    /** A file the owner added on the card, held by this server until the email goes. */
    Schema.Struct({ type: Schema.Literal("nuko"), attachmentId: DraftRef }),
  ]),
});
export type NukoBotDraftAttachment = typeof NukoBotDraftAttachment.Type;

/**
 * The mail fields of an email the server sends through Behest when the owner presses Send. The owner can
 * change the mailbox it goes from, the recipients and the files; never what it replies to.
 */
export const NukoBotDraftMail = Schema.Struct({
  /** The Behest mailbox it goes out from. */
  from: Schema.Struct({ mailboxId: DraftRef, address: DraftAddress }),
  to: DraftRecipients,
  cc: Schema.optional(DraftRecipients),
  bcc: Schema.optional(DraftRecipients),
  attachments: Schema.optional(
    Schema.Array(NukoBotDraftAttachment).check(Schema.isMaxLength(NUKO_BOT_DRAFT_ATTACHMENTS_MAX)),
  ),
  /**
   * A reply in a Behest thread; absent for a new email. The server pins the message it answers
   * (the thread's latest when the card was made) and fills the rest from Behest, so the card
   * shows what it answers.
   */
  context: Schema.optional(
    Schema.Struct({
      mode: Schema.Literal("reply"),
      threadId: Schema.optional(DraftRef),
      messageId: Schema.optional(DraftRef),
      from: Schema.optional(Schema.String.check(Schema.isMaxLength(320), OneLine)),
      subject: Schema.optional(
        Schema.String.check(Schema.isMaxLength(NUKO_BOT_DRAFT_SUBJECT_MAX_CHARS), OneLine),
      ),
      sentAt: Schema.optional(Schema.String.check(Schema.isMaxLength(64), OneLine)),
      excerpt: Schema.optional(
        Schema.String.check(Schema.isMaxLength(NUKO_BOT_DRAFT_EXCERPT_MAX_CHARS)),
      ),
    }),
  ),
});
export type NukoBotDraftMail = typeof NukoBotDraftMail.Type;

/**
 * An email or message a Bot wants to send, shown on its question card for the owner to edit. Send on
 * the card is his approval: it answers the card with the draft as he left it.
 */
export const NukoBotDraft = Schema.Struct({
  kind: Schema.Literals(["email", "message"]),
  /**
   * Who gets it, as one line. With `mail`, the server writes it from `mail.to`; without, the owner
   * cannot change it on the card.
   */
  to: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(NUKO_BOT_DRAFT_TO_MAX_CHARS),
    OneLine,
  ),
  subject: Schema.optional(
    Schema.String.check(Schema.isMaxLength(NUKO_BOT_DRAFT_SUBJECT_MAX_CHARS), OneLine),
  ),
  body: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(NUKO_BOT_DRAFT_BODY_MAX_CHARS),
  ),
  /** An email the server sends through Behest on Send. Absent: the Bot sends it itself. */
  mail: Schema.optional(NukoBotDraftMail),
});
export type NukoBotDraft = typeof NukoBotDraft.Type;

/**
 * Where an email the server sends through Behest stands after Send: `sending` until Behest
 * answers, then `sent`, `held` (it waits for an approval in Behest), `failed` (it did not go), or
 * `unsure` (Behest did not answer, so it may have gone).
 */
export const NukoBotDraftMailState = Schema.Struct({
  state: Schema.Literals(["sending", "sent", "held", "failed", "unsure"]),
  /** Why it failed or waits, in Behest's words. */
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
});
export type NukoBotDraftMailState = typeof NukoBotDraftMailState.Type;

export const NukoBotChatEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("routine"),
    action: Schema.Literals(["created", "changed", "paused", "resumed", "waiting"]),
    routineId: ScheduledTaskId,
    title: Line,
    /** `waiting`: the pending change this card asks about, so a later one does not reuse it. */
    requestedAt: Schema.optional(IsoDateTime),
    requestId: Schema.optional(Id),
  }),
  /** Work handed to another Bot with t3_thread_send or t3_bot_message. */
  Schema.Struct({
    kind: Schema.Literal("handoff"),
    threadId: ThreadId,
    /** Set when the target Bot lives on a linked machine. */
    environmentId: Schema.optional(EnvironmentId),
    name: Line,
    text: Line,
  }),
  /** Message posted to a named Bot-to-Bot group chat with t3_bot_group_message. */
  Schema.Struct({
    kind: Schema.Literal("group_message"),
    groupId: Line,
    groupName: Line,
    members: Schema.Array(NukoBotGroupMember),
    text: Schema.String.check(Schema.isMaxLength(4_000)),
  }),
  /** `saveId` only when the owner started the turn: then the chat offers Undo. */
  Schema.Struct({
    kind: Schema.Literal("memory"),
    memory: Schema.Literals(["own", "shared"]),
    text: Schema.String.check(Schema.isMaxLength(1_000)),
    saveId: Schema.optional(NukoMemorySaveId),
  }),
  /** A change to its own instructions that waits for the owner's Update or Not now. */
  Schema.Struct({
    kind: Schema.Literal("instructions"),
    proposalId: NukoInstructionsProposalId,
    reason: Line,
    /** the owner's own words each time he corrected the Bot on this point, oldest first. */
    corrections: Schema.optional(Schema.Array(Line).check(Schema.isMaxLength(3))),
    /** Update also saves the added lines to shared memory, for every Bot. */
    forAllBots: Schema.optional(Schema.Boolean),
    /** A change to the owner's voice profile, which every Bot reads, instead of the Bot's instructions. */
    target: Schema.optional(Schema.Literal("voice")),
  }),
  /** A proactive suggestion the Bot queued for the owner's Accept or Dismiss. */
  Schema.Struct({
    kind: Schema.Literal("proactive_proposal"),
    proposalId: TrimmedNonEmptyString,
    dedupKey: Line,
    title: Line,
    rationale: Schema.String.check(Schema.isMaxLength(600)),
    proposedAction: Schema.String.check(Schema.isMaxLength(500)),
  }),
  /** A question for the owner with 2 to 6 options; he picks one (or several) or types his own answer. */
  Schema.Struct({
    kind: Schema.Literal("question"),
    questionId: NukoBotQuestionId,
    question: Schema.String.check(Schema.isMaxLength(NUKO_BOT_QUESTION_MAX_CHARS)),
    options: Schema.Array(NukoBotQuestionOption).check(
      Schema.isMinLength(2),
      Schema.isMaxLength(NUKO_BOT_QUESTION_OPTIONS_MAX),
    ),
    multiSelect: Schema.optional(Schema.Boolean),
    /** An email or message to send: the card shows it to edit, with Send and Discard. */
    draft: Schema.optional(NukoBotDraft),
  }),
  /** Workers' actions that one of the owner's saved approval rules approved, with the rule each used. */
  Schema.Struct({
    kind: Schema.Literal("approval_rule"),
    approvals: Schema.Array(
      Schema.Struct({ threadId: ThreadId, title: Line, ruleId: NukoApprovalRuleId }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
  }),
]);
export type NukoBotChatEvent = typeof NukoBotChatEvent.Type;

/** The result field Nuko's Bot tools add; absent when the call changed nothing the owner sees. */
export const NukoChatOutputFields = {
  [NUKO_CHAT_OUTPUT_KEY]: Schema.optional(NukoBotChatEvent),
};

const DiffLine = Schema.String.check(Schema.isMaxLength(BOT_FILE_MAX_CHARS));

export const NukoInstructionsProposal = Schema.Struct({
  proposalId: NukoInstructionsProposalId,
  createdAt: IsoDateTime,
  reason: Schema.String,
  removed: Schema.Array(DiffLine),
  added: Schema.Array(DiffLine),
  /** `outdated`: the instructions changed after the Bot proposed this, so it no longer applies. */
  status: Schema.Literals(["open", "applied", "dismissed", "outdated"]),
  decidedAt: Schema.NullOr(IsoDateTime),
  /** A decided card lists only the start of the change. An open one lists every line. */
  clipped: Schema.optional(Schema.Boolean),
  /** Set when the change drops most of the instructions: `lines` of the `of` non-blank lines. */
  removes: Schema.optional(Schema.Struct({ lines: Schema.Number, of: Schema.Number })),
  forAllBots: Schema.optional(Schema.Boolean),
  target: Schema.optional(Schema.Literal("voice")),
  /** After Update on a card for every Bot: whether shared memory took the rule, and why not. */
  shared: Schema.optional(Schema.Struct({ saved: Schema.Boolean, note: Schema.optional(Line) })),
});
export type NukoInstructionsProposal = typeof NukoInstructionsProposal.Type;

export const NukoMemoryEngineName = Schema.Literals(["hindsight", "honcho", "graphiti"]);

export const NukoMemorySave = Schema.Struct({
  saveId: NukoMemorySaveId,
  status: Schema.Literals(["saved", "removed", "partly_removed"]),
  /** After Undo: the engines that no longer hold it. */
  removed: Schema.Array(NukoMemoryEngineName),
  /** After Undo: the engines that still hold it, and why. */
  kept: Schema.Array(Schema.Struct({ engine: NukoMemoryEngineName, reason: Schema.String })),
});
export type NukoMemorySave = typeof NukoMemorySave.Type;

const OptionIndex = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: NUKO_BOT_QUESTION_OPTIONS_MAX - 1 }),
);
const AnswerText = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(NUKO_BOT_QUESTION_ANSWER_MAX_CHARS),
);

/**
 * the owner's answer to a Bot's question card: an option he tapped (its index), his own words, or on a
 * multiple-choice card the options he ticked, with any words he typed.
 */
export const NukoBotQuestionAnswer = Schema.Union([
  // First: the `text` member alone would also match it and drop the ticked options.
  Schema.Struct({
    options: Schema.Array(OptionIndex).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(NUKO_BOT_QUESTION_OPTIONS_MAX),
    ),
    text: Schema.optional(AnswerText),
  }),
  /**
   * One option. On a draft card, Send carries the draft as the owner left it, which the Bot sends as
   * written; one field, so an invalid draft is refused rather than read as plain Send.
   */
  Schema.Struct({ option: OptionIndex, draft: Schema.optional(NukoBotDraft) }),
  Schema.Struct({ text: AnswerText }),
]);
export type NukoBotQuestionAnswer = typeof NukoBotQuestionAnswer.Type;

/**
 * Whether the owner's answer reached the Bot. `pending`: recorded, his message not in the Bot's thread
 * yet. `sent`: the message waits there. `delivered`: the Bot's provider took the turn that carries
 * it. `failed`: it did not arrive, and the card offers to send it again.
 */
export const NukoBotQuestionDelivery = Schema.Literals(["pending", "sent", "delivered", "failed"]);
export type NukoBotQuestionDelivery = typeof NukoBotQuestionDelivery.Type;

export const NukoBotQuestion = Schema.Struct({
  questionId: NukoBotQuestionId,
  createdAt: IsoDateTime,
  question: Schema.String.check(Schema.isMaxLength(NUKO_BOT_QUESTION_MAX_CHARS)),
  /**
   * The card is drawn from these, so it shows whether or not the chat holds its tool result.
   * Options A to D only: an older app can send no other. Read every option with `nukoQuestionOptions`.
   */
  options: Schema.Array(NukoBotQuestionOption),
  /** Options E and F. Absent from older servers. */
  moreOptions: Schema.optional(Schema.Array(NukoBotQuestionOption)),
  /** The owner may pick several options. */
  multiSelect: Schema.optional(Schema.Boolean),
  status: Schema.Literals(["open", "answered"]),
  /**
   * What an older app can read: the one option he tapped (A to D) or his own words, else null.
   * `picked` holds every option he picked.
   */
  answer: Schema.NullOr(
    Schema.Union([Schema.Struct({ option: OptionIndex }), Schema.Struct({ text: AnswerText })]),
  ),
  /** The email or message the card asks to send, as the Bot wrote it. */
  draft: Schema.optional(NukoBotDraft),
  /** After Send: the draft as the owner sent it, edited or not. */
  sentDraft: Schema.optional(NukoBotDraft),
  /** After Send on an email the server sends: where it stands in Behest. */
  mail: Schema.optional(NukoBotDraftMailState),
  /** Every option the owner picked, in card order. Absent from older servers: read `answer.option`. */
  picked: Schema.optional(Schema.Array(OptionIndex)),
  /** When the chief-of-staff Bot answered the card for the owner. Absent when the owner answered. */
  answeredBy: Schema.optional(
    Schema.Struct({
      botThreadId: ThreadId,
      name: Line,
    }),
  ),
  answeredAt: Schema.NullOr(IsoDateTime),
  /** Null while the card is open. */
  delivery: Schema.NullOr(NukoBotQuestionDelivery),
  /**
   * For older apps: draw the card above the composer. Also true for a card they cannot draw in
   * the chat (multiple choice, or more than 4 options).
   */
  unanchored: Schema.Boolean,
  /** True when the chat holds no tool result for the card. Absent from older servers. */
  aboveComposer: Schema.optional(Schema.Boolean),
  /**
   * Closed without an answer: dismissed by the owner or resolved by the Bot (with a short reason).
   * On the wire `status` stays `"answered"` and `delivery` `"delivered"` so older apps still
   * decode the chat state and stop treating the card as open.
   */
  closed: Schema.optional(
    Schema.Struct({
      by: Schema.Literals(["julio", "bot"]),
      reason: Schema.optional(Line),
    }),
  ),
});
export type NukoBotQuestion = typeof NukoBotQuestion.Type;

export const nukoQuestionOptions = (
  question: Pick<NukoBotQuestion, "options" | "moreOptions">,
): ReadonlyArray<NukoBotQuestionOption> =>
  question.moreOptions === undefined
    ? question.options
    : [...question.options, ...question.moreOptions];

/** A Bot whose question cards wait on the owner: open ones, and answers that did not reach it. */
export const NukoQuestionsWaiting = Schema.Struct({
  threadId: ThreadId,
  count: Schema.Int.check(Schema.isGreaterThan(0)),
  since: IsoDateTime,
  /** How many of them are answers that did not reach the Bot. */
  failed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The Bot's newest open card, so a client can announce one it has not seen; null for none. */
  newest: Schema.NullOr(
    Schema.Struct({
      questionId: NukoBotQuestionId,
      question: Schema.String.check(Schema.isMaxLength(NUKO_BOT_QUESTION_MAX_CHARS)),
      createdAt: IsoDateTime,
      /** Asked in a list-only turn (a nightly dream's wake): listed, never announced. */
      listOnly: Schema.optional(Schema.Boolean),
    }),
  ),
  /** Newest failed-delivery card when `newest` is null, so Needs you names and can dismiss it. */
  failedCard: Schema.optional(
    Schema.Struct({
      questionId: NukoBotQuestionId,
      question: Schema.String.check(Schema.isMaxLength(NUKO_BOT_QUESTION_MAX_CHARS)),
    }),
  ),
});
export type NukoQuestionsWaiting = typeof NukoQuestionsWaiting.Type;

/**
 * A Bot whose proposals wait on the owner, oldest first: open changes to its instructions or voice,
 * and pending suggestions. Ids only, so a client can count them without opening the Bot's chat.
 */
export const NukoProposalsWaiting = Schema.Struct({
  threadId: ThreadId,
  proposals: Schema.Array(
    Schema.Struct({ proposalId: NukoInstructionsProposalId, createdAt: IsoDateTime }),
  ),
  suggestions: Schema.Array(Schema.Struct({ proposalId: Schema.String, createdAt: Schema.String })),
});
export type NukoProposalsWaiting = typeof NukoProposalsWaiting.Type;

export const NukoBotChatStateInput = Schema.Struct({ threadId: ThreadId });
export type NukoBotChatStateInput = typeof NukoBotChatStateInput.Type;

/** What the cards in one Bot's chat need: its proposals and the saves the owner can undo. */
export const NukoBotChatState = Schema.Struct({
  threadId: ThreadId,
  proposals: Schema.Array(NukoInstructionsProposal),
  saves: Schema.Array(NukoMemorySave),
  /** Every open question card, then the newest answered ones. Absent from older servers. */
  questions: Schema.optional(Schema.Array(NukoBotQuestion)),
});
export type NukoBotChatState = typeof NukoBotChatState.Type;

export const NukoQuestionAnswerInput = Schema.Struct({
  threadId: ThreadId,
  questionId: NukoBotQuestionId,
  answer: NukoBotQuestionAnswer,
  /** The app the owner answered from; the answer reaches the Bot as his own message from it. */
  client: Schema.Literals(["desktop", "web", "ios", "android"]),
});
export type NukoQuestionAnswerInput = typeof NukoQuestionAnswerInput.Type;

/** One card, for a card the chat shows that the live state no longer lists. */
export const NukoQuestionStateInput = Schema.Struct({
  threadId: ThreadId,
  questionId: NukoBotQuestionId,
});
export type NukoQuestionStateInput = typeof NukoQuestionStateInput.Type;

/** The mailboxes an email draft card can send from, read from the Bot's Behest. */
export const NukoDraftMailboxesInput = Schema.Struct({
  threadId: ThreadId,
  questionId: NukoBotQuestionId,
});
export type NukoDraftMailboxesInput = typeof NukoDraftMailboxesInput.Type;

export const NukoDraftMailboxes = Schema.Struct({
  mailboxes: Schema.Array(
    Schema.Struct({
      mailboxId: Schema.String,
      address: Schema.String,
      displayName: Schema.optional(Schema.String),
    }),
  ),
});
export type NukoDraftMailboxes = typeof NukoDraftMailboxes.Type;

/** Contacts in the sending mailbox that match what the owner types in To, Cc or Bcc. */
export const NukoDraftContactsInput = Schema.Struct({
  threadId: ThreadId,
  questionId: NukoBotQuestionId,
  mailboxId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  query: Schema.String.check(Schema.isMaxLength(200)),
});
export type NukoDraftContactsInput = typeof NukoDraftContactsInput.Type;

export const NukoDraftContacts = Schema.Struct({
  contacts: Schema.Array(Schema.Struct({ name: Schema.String, address: Schema.String })),
});
export type NukoDraftContacts = typeof NukoDraftContacts.Type;

/** Send again on a card whose answer did not reach the Bot. The stored answer goes out. */
export const NukoQuestionRetryInput = Schema.Struct({
  threadId: ThreadId,
  questionId: NukoBotQuestionId,
});
export type NukoQuestionRetryInput = typeof NukoQuestionRetryInput.Type;

/** The owner dismisses an open or failed question card without sending a message to the Bot. */
export const NukoQuestionDismissInput = Schema.Struct({
  threadId: ThreadId,
  questionId: NukoBotQuestionId,
});
export type NukoQuestionDismissInput = typeof NukoQuestionDismissInput.Type;

/** `accepted`: this answer is the card's. False when the card already had another answer. */
export const NukoQuestionAnswerResult = Schema.Struct({
  accepted: Schema.Boolean,
  question: NukoBotQuestion,
});
export type NukoQuestionAnswerResult = typeof NukoQuestionAnswerResult.Type;

export const NukoProposalDecideInput = Schema.Struct({
  threadId: ThreadId,
  proposalId: NukoInstructionsProposalId,
  decision: Schema.Literals(["update", "dismiss"]),
  /** The card told the owner that Update also saves the rule to shared memory, for every Bot. */
  sharedMemory: Schema.optional(Schema.Boolean),
});
export type NukoProposalDecideInput = typeof NukoProposalDecideInput.Type;

export const NukoMemoryUndoInput = Schema.Struct({
  threadId: ThreadId,
  saveId: NukoMemorySaveId,
});
export type NukoMemoryUndoInput = typeof NukoMemoryUndoInput.Type;

/** The owner dismisses one item of a Bot's open work from his list: it closes without a report. */
export const NukoOpenWorkDismissInput = Schema.Struct({
  threadId: ThreadId,
  itemId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
});
export type NukoOpenWorkDismissInput = typeof NukoOpenWorkDismissInput.Type;

export const NukoListedOpenWorkDismissInput = Schema.Struct({
  ...NukoOpenWorkDismissInput.fields,
  round: NukoOpenWorkDismissRound,
});
export type NukoListedOpenWorkDismissInput = typeof NukoListedOpenWorkDismissInput.Type;

/** These are facts about the stored round, not acknowledgments that the list has updated. */
export const NukoListedOpenWorkDismissStatus = Schema.Literals([
  "dismissed",
  "alreadyDismissed",
  "notAvailable",
]);
export type NukoListedOpenWorkDismissStatus = typeof NukoListedOpenWorkDismissStatus.Type;

/** The app that showed a Bot's `send_to_user` message. */
export const NukoMessageSeenClient = Schema.Literals(["desktop", "web", "ios", "android"]);
export type NukoMessageSeenClient = typeof NukoMessageSeenClient.Type;

/** A client had the message's bubble on screen, in the foreground, with the Bot's chat open. */
export const NukoMessageSeenInput = Schema.Struct({
  threadId: ThreadId,
  /** The `send_to_user` tool item. */
  itemId: TurnItemId,
  client: NukoMessageSeenClient,
  appVersion: Schema.String.check(Schema.isMaxLength(64)),
  /** The client's clock when the bubble became visible. */
  seenAt: IsoDateTime,
});
export type NukoMessageSeenInput = typeof NukoMessageSeenInput.Type;

/** One client's first sight of a message. `recordedAt` is the server's clock. */
export const NukoMessageSeen = Schema.Struct({
  client: NukoMessageSeenClient,
  appVersion: Schema.String,
  /** The paired session's label, such as the machine's name. */
  session: Schema.NullOr(Schema.String),
  seenAt: IsoDateTime,
  recordedAt: IsoDateTime,
});
export type NukoMessageSeen = typeof NukoMessageSeen.Type;

/** On a `t3_thread_read` item for a `send_to_user` call: where and when it was on screen. */
export const NukoMessageSeenFields = {
  seen: Schema.optional(Schema.Array(NukoMessageSeen)),
};

/** A Bot as clients key it: `<environmentId>:<threadId>`. */
const NukoSidebarBotKey = Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(200));
const NukoSidebarBotKeys = Schema.Array(NukoSidebarBotKey).check(Schema.isMaxLength(500));

export const NUKO_SIDEBAR_SECTION_NAME_MAX = 60;

export const NukoSidebarSection = Schema.Struct({
  id: Id,
  name: Schema.String.check(Schema.isMaxLength(NUKO_SIDEBAR_SECTION_NAME_MAX)),
  collapsed: Schema.optional(Schema.Boolean),
  /** Its Bots, top to bottom. */
  bots: NukoSidebarBotKeys,
});
export type NukoSidebarSection = typeof NukoSidebarSection.Type;

/**
 * How the owner arranged the Bot roster: his sections, the order of Bots outside any section, and
 * the Bots he hid. Pins are the threads' own pins. Every server with a Bot keeps a copy and
 * clients show the newest, so a machine that is offline does not lose the arrangement.
 */
export const NukoSidebarLayout = Schema.Struct({
  updatedAt: IsoDateTime,
  sections: Schema.Array(NukoSidebarSection).check(Schema.isMaxLength(50)),
  /** Bots outside any section, in the owner's order. Bots missing here follow in reporting order. */
  unassigned: NukoSidebarBotKeys,
  hidden: NukoSidebarBotKeys,
});
export type NukoSidebarLayout = typeof NukoSidebarLayout.Type;

const canonicalLayout = (layout: NukoSidebarLayout) =>
  JSON.stringify(layout, (_key, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  );

const savedAt = (layout: NukoSidebarLayout) => {
  const at = Date.parse(layout.updatedAt);
  return Number.isNaN(at) ? Number.NEGATIVE_INFINITY : at;
};

/**
 * Orders two copies of the layout: the later save wins, and two saves stamped the same moment on
 * different devices are ordered by their content, so every server and client picks the same one.
 */
export function compareNukoSidebarLayouts(a: NukoSidebarLayout, b: NukoSidebarLayout): number {
  const byTime = savedAt(a) - savedAt(b);
  if (byTime !== 0) return byTime;
  const left = canonicalLayout(a);
  const right = canonicalLayout(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

export const NukoProactiveProposal = Schema.Struct({
  proposalId: Schema.String,
  dedupKey: Schema.String,
  title: Schema.String,
  rationale: Schema.String,
  proposedAction: Schema.String,
  state: Schema.Literals(["pending", "accepted", "dismissed", "withdrawn"]),
  createdAt: Schema.String,
  decidedAt: Schema.NullOr(Schema.String),
});
export type NukoProactiveProposal = typeof NukoProactiveProposal.Type;

export const NukoProactiveProposalsListInput = Schema.Struct({
  threadId: ThreadId,
  includeDecided: Schema.optional(Schema.Boolean),
});
export type NukoProactiveProposalsListInput = typeof NukoProactiveProposalsListInput.Type;

export const NukoProactiveProposalGetInput = Schema.Struct({
  threadId: ThreadId,
  proposalId: TrimmedNonEmptyString,
});
export type NukoProactiveProposalGetInput = typeof NukoProactiveProposalGetInput.Type;

export const NukoProactiveProposalDecideInput = Schema.Struct({
  threadId: ThreadId,
  proposalId: TrimmedNonEmptyString,
  decision: Schema.Literals(["accept", "dismiss"]),
});
export type NukoProactiveProposalDecideInput = typeof NukoProactiveProposalDecideInput.Type;

export class NukoBotChatError extends Schema.TaggedError<NukoBotChatError>()("NukoBotChatError", {
  message: Schema.String,
}) {}

export const NUKO_BOT_CHAT_WS_METHODS = {
  subscribe: "nuko.botChat.subscribe",
  decideProposal: "nuko.botChat.decideProposal",
  listProactiveProposals: "nuko.botChat.listProactiveProposals",
  getProactiveProposal: "nuko.botChat.getProactiveProposal",
  decideProactiveProposal: "nuko.botChat.decideProactiveProposal",
  answerQuestion: "nuko.botChat.answerQuestion",
  retryAnswer: "nuko.botChat.retryAnswer",
  dismissQuestion: "nuko.botChat.dismissQuestion",
  questionsWaiting: "nuko.botChat.questionsWaiting",
  proposalsWaiting: "nuko.botChat.proposalsWaiting",
  undoMemory: "nuko.botChat.undoMemory",
  dismissOpenWork: "nuko.botChat.dismissOpenWork",
  dismissListedOpenWork: "nuko.botChat.dismissListedOpenWork",
  recordSeen: "nuko.botChat.recordSeen",
  sidebarLayout: "nuko.botChat.sidebarLayout",
  setSidebarLayout: "nuko.botChat.setSidebarLayout",
  inspectTools: "nuko.botChat.inspectTools",
  workerTools: "nuko.botChat.workerTools",
  addToolSecret: "nuko.botChat.addToolSecret",
  tryToolAgain: "nuko.botChat.tryToolAgain",
  toolMachines: "nuko.botChat.toolMachines",
  inspectToolsOn: "nuko.botChat.inspectToolsOn",
  projectTools: "nuko.botChat.projectTools",
  questionState: "nuko.botChat.questionState",
  draftMailboxes: "nuko.botChat.draftMailboxes",
  draftContacts: "nuko.botChat.draftContacts",
} as const;

const error = Schema.Union([NukoBotChatError, EnvironmentAuthorizationError]);

export const NUKO_BOT_CHAT_RPCS = [
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.subscribe, {
    payload: NukoBotChatStateInput,
    success: NukoBotChatState,
    error,
    stream: true,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.decideProposal, {
    payload: NukoProposalDecideInput,
    success: NukoInstructionsProposal,
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.listProactiveProposals, {
    payload: NukoProactiveProposalsListInput,
    success: Schema.Struct({
      proposals: Schema.Array(NukoProactiveProposal),
      truncated: Schema.Boolean,
    }),
    error,
    stream: true,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.getProactiveProposal, {
    payload: NukoProactiveProposalGetInput,
    success: Schema.Struct({
      proposal: Schema.NullOr(NukoProactiveProposal),
    }),
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.decideProactiveProposal, {
    payload: NukoProactiveProposalDecideInput,
    success: Schema.Struct({
      proposals: Schema.Array(NukoProactiveProposal),
      proposalId: Schema.String,
      state: Schema.Literals(["accepted", "dismissed"]),
    }),
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.answerQuestion, {
    payload: NukoQuestionAnswerInput,
    success: NukoQuestionAnswerResult,
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.retryAnswer, {
    payload: NukoQuestionRetryInput,
    success: NukoBotQuestion,
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.dismissQuestion, {
    payload: NukoQuestionDismissInput,
    success: NukoBotQuestion,
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.questionsWaiting, {
    payload: Schema.Struct({}),
    success: Schema.Array(NukoQuestionsWaiting),
    error,
    stream: true,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.proposalsWaiting, {
    payload: Schema.Struct({}),
    success: Schema.Array(NukoProposalsWaiting),
    error,
    stream: true,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.undoMemory, {
    payload: NukoMemoryUndoInput,
    success: NukoMemorySave,
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.dismissOpenWork, {
    payload: NukoOpenWorkDismissInput,
    success: Schema.Struct({ closed: Schema.Boolean }),
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.dismissListedOpenWork, {
    payload: NukoListedOpenWorkDismissInput,
    success: Schema.Struct({ status: NukoListedOpenWorkDismissStatus }),
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.recordSeen, {
    payload: NukoMessageSeenInput,
    success: Schema.Void,
    error,
  }),
  /** Null until someone arranges the roster on this server. */
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.sidebarLayout, {
    payload: Schema.Struct({}),
    success: Schema.NullOr(NukoSidebarLayout),
    error,
    stream: true,
  }),
  /** Keeps the newer of the stored layout and this one, and returns what it kept. */
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.setSidebarLayout, {
    payload: NukoSidebarLayout,
    success: NukoSidebarLayout,
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.inspectTools, {
    payload: NukoBotToolsInspectInput,
    success: NukoBotToolsInspection,
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.workerTools, {
    payload: NukoBotWorkerToolsInput,
    success: NukoBotWorkerTools,
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.addToolSecret, {
    payload: NukoBotSecretAddInput,
    success: Schema.Void,
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.tryToolAgain, {
    payload: NukoBotToolTryAgainInput,
    success: Schema.Void,
    error,
  }),
  /** The Bot's machines besides its home, for the chips on Skills & tools. */
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.toolMachines, {
    payload: NukoBotToolsMachinesInput,
    success: NukoBotToolsMachines,
    error,
  }),
  /** The Bot's names as one of those machines sees them, asked over the peer link. */
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.inspectToolsOn, {
    payload: NukoBotToolsMachineInput,
    success: NukoBotToolsMachineInspection,
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.projectTools, {
    payload: NukoBotProjectToolsInput,
    success: NukoBotProjectTools,
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.questionState, {
    payload: NukoQuestionStateInput,
    success: Schema.NullOr(NukoBotQuestion),
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.draftMailboxes, {
    payload: NukoDraftMailboxesInput,
    success: NukoDraftMailboxes,
    error,
  }),
  Rpc.make(NUKO_BOT_CHAT_WS_METHODS.draftContacts, {
    payload: NukoDraftContactsInput,
    success: NukoDraftContacts,
    error,
  }),
] as const;

export const NUKO_BOT_CHAT_CLIENT_GUARDED_RPC_SCOPES = {
  [NUKO_BOT_CHAT_WS_METHODS.decideProposal]: AuthOrchestrationOperateScope,
  [NUKO_BOT_CHAT_WS_METHODS.decideProactiveProposal]: AuthOrchestrationOperateScope,
  [NUKO_BOT_CHAT_WS_METHODS.answerQuestion]: AuthOrchestrationOperateScope,
  [NUKO_BOT_CHAT_WS_METHODS.retryAnswer]: AuthOrchestrationOperateScope,
  [NUKO_BOT_CHAT_WS_METHODS.dismissQuestion]: AuthOrchestrationOperateScope,
  [NUKO_BOT_CHAT_WS_METHODS.undoMemory]: AuthOrchestrationOperateScope,
  [NUKO_BOT_CHAT_WS_METHODS.dismissOpenWork]: AuthOrchestrationOperateScope,
  [NUKO_BOT_CHAT_WS_METHODS.dismissListedOpenWork]: AuthOrchestrationOperateScope,
  // Anyone who can read the chat can say they saw it.
  [NUKO_BOT_CHAT_WS_METHODS.recordSeen]: AuthOrchestrationReadScope,
  [NUKO_BOT_CHAT_WS_METHODS.setSidebarLayout]: AuthOrchestrationOperateScope,
  // The same grant that naming a secret on the Bot needs.
  [NUKO_BOT_CHAT_WS_METHODS.addToolSecret]: AuthProvidersManageScope,
  [NUKO_BOT_CHAT_WS_METHODS.tryToolAgain]: AuthOrchestrationOperateScope,
} as const;

export const NUKO_BOT_CHAT_RPC_SCOPES = {
  [NUKO_BOT_CHAT_WS_METHODS.subscribe]: AuthOrchestrationReadScope,
  [NUKO_BOT_CHAT_WS_METHODS.listProactiveProposals]: AuthOrchestrationReadScope,
  [NUKO_BOT_CHAT_WS_METHODS.getProactiveProposal]: AuthOrchestrationReadScope,
  [NUKO_BOT_CHAT_WS_METHODS.sidebarLayout]: AuthOrchestrationReadScope,
  [NUKO_BOT_CHAT_WS_METHODS.questionsWaiting]: AuthOrchestrationReadScope,
  [NUKO_BOT_CHAT_WS_METHODS.proposalsWaiting]: AuthOrchestrationReadScope,
  [NUKO_BOT_CHAT_WS_METHODS.inspectTools]: AuthOrchestrationReadScope,
  [NUKO_BOT_CHAT_WS_METHODS.workerTools]: AuthOrchestrationReadScope,
  [NUKO_BOT_CHAT_WS_METHODS.toolMachines]: AuthOrchestrationReadScope,
  [NUKO_BOT_CHAT_WS_METHODS.inspectToolsOn]: AuthOrchestrationReadScope,
  [NUKO_BOT_CHAT_WS_METHODS.projectTools]: AuthOrchestrationReadScope,
  [NUKO_BOT_CHAT_WS_METHODS.questionState]: AuthOrchestrationReadScope,
  // Lookups through the Bot's Behest agent, for whoever can answer its cards. Queries, so the
  // client does not guard them; the server still asks for the operate scope.
  [NUKO_BOT_CHAT_WS_METHODS.draftMailboxes]: AuthOrchestrationOperateScope,
  [NUKO_BOT_CHAT_WS_METHODS.draftContacts]: AuthOrchestrationOperateScope,
  ...NUKO_BOT_CHAT_CLIENT_GUARDED_RPC_SCOPES,
} as const;

export const NUKO_BOT_CHAT_RPC_AGGREGATES = {
  [NUKO_BOT_CHAT_WS_METHODS.subscribe]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.decideProposal]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.listProactiveProposals]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.getProactiveProposal]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.decideProactiveProposal]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.answerQuestion]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.retryAnswer]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.dismissQuestion]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.undoMemory]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.dismissOpenWork]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.dismissListedOpenWork]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.recordSeen]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.sidebarLayout]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.questionsWaiting]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.proposalsWaiting]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.setSidebarLayout]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.inspectTools]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.workerTools]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.addToolSecret]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.tryToolAgain]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.toolMachines]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.inspectToolsOn]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.projectTools]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.questionState]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.draftMailboxes]: "nukoBotChat",
  [NUKO_BOT_CHAT_WS_METHODS.draftContacts]: "nukoBotChat",
} as const;
