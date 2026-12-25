import { type AuthSessionId, type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot, nukoReportsUpTo } from "@t3tools/contracts/nuko";
import {
  NukoBotChatError,
  type NukoBotChatState,
  NukoBotDraft,
  type NukoBotDraftMail,
  type NukoBotDraftMailState,
  NUKO_DRAFT_SEND_OPTION,
  type NukoBotQuestion,
  type NukoBotQuestionAnswer,
  type NukoBotQuestionOption,
  type NukoQuestionsWaiting,
  type NukoMessageSeenInput,
  type NukoInstructionsProposal,
  type NukoMemorySave,
  type NukoMemoryUndoInput,
  type NukoProposalDecideInput,
  type NukoQuestionDismissInput,
  type NukoSidebarLayout,
} from "@t3tools/contracts/nuko/botChat";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as BotService from "../../bots/BotService.ts";
import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../config.ts";
import { nukoStorePreferencesIf } from "../botInstructionsVersions.ts";
import { activeConstitutionStore } from "../constitution/store.ts";
import { nukoInstructionsRemoval, nukoRemovesMost } from "../instructionsChange.ts";
import { lineDiff, lines } from "../lineDiff.ts";
import { holdsSecret } from "../memory/secrets.ts";
import {
  nukoDraftEditOf,
  nukoDraftSameMail,
  nukoDraftSendBlock,
  nukoDraftWithEdit,
} from "@t3tools/shared/nuko/draftCard";
import {
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
} from "../../attachmentStore.ts";
import { listNoticesNoLongerInReview, type NukoQueuedChiefNotice } from "./chiefNotice.ts";
import { nukoClip } from "./clip.ts";
import {
  NUKO_SUBJECT_ANSWER_HOLD_MS,
  nukoAskSourceKey,
  type NukoSharedCard,
  type NukoStoredAskSource,
  type NukoSubjectCard,
  type NukoCardClosing,
  type NukoSubjectCardThere,
} from "./askSource.ts";
import { ARCHIVED_BOT_REASON, endFollowedCard, tellBotsOfDismissal } from "./dismissedCards.ts";
import { withholdIncognitoAnswer, withoutHeldCards } from "./heldCards.ts";
import { ensureRuleCopies, makeRuleCopies } from "./ruleCopies.ts";
import { nukoStartingVoice, nukoVoicePath } from "../voice/store.ts";
import { ownerWords } from "../owner.ts";
import {
  ensureUserDeliveryOutboxTable,
  stageQuestionUserDelivery,
} from "../notifications/userDeliveryOutbox.ts";
import type { NukoWaitingProposalRow } from "./proposalsWaiting.ts";
import { recordMessageSeen } from "./seen.ts";
import {
  ensureSidebarLayoutTable,
  readSidebarLayout,
  sidebarLayoutIsNewer,
  writeSidebarLayout,
} from "./sidebarLayout.ts";
import * as BotMemory from "../memory/BotMemory.ts";
import { configuredSettings, type MemorySettings } from "../memory/config.ts";
import {
  type EngineName,
  type ForgetResult,
  invalidateTurnRecallCache,
} from "../memory/engines.ts";
import { removeMemoryExpiryBySaveId } from "../memory/expiries.ts";
import { dropRecallPromotionClaim } from "../memory/recallPromotion.ts";
import { withdrawKnowledgeEvidence } from "../rsi/knowledge.ts";
import {
  backfillProposalRemoval,
  closeQuestionRow,
  decideProposalRow,
  ensureBotChatTables,
  findProposal,
  findOpenQuestionLike,
  findQuestion,
  hasOpenProposals,
  listOfferedSubjectRows,
  listRemoteRows,
  repointSharedRows,
  clearAnnounceRow,
  clearChiefReceivedRow,
  escalateQuestionRow,
  isOwnersToDecideRow,
  keepWithOwnerRow,
  markChiefReceivedRow,
  type QuestionEscalatedBy,
  listChiefReviewQuestions,
  listUnannouncedRows,
  yieldSubjectCardRow,
  pruneRemoteRows,
  refollowSharedRow,
  upsertRemoteRow,
  findQuestionForSource,
  insertQuestion,
  insertSharedRow,
  isOwnerOnlyCardRow,
  listWaitingSharedRows,
  shareAnswerRow,
  listOpenQuestions,
  listOpenQuestionsForBots,
  listOpenSourcedQuestions,
  listQuestions,
  listFailedQuestions,
  listNewestOpenQuestions,
  listOpenProposalsWaiting,
  listQuestionsWaiting,
  listUnanchoredQuestions,
  listUndeliveredQuestions,
  type QuestionDelivery,
  type QuestionRow,
  type QuestionMailRecord,
  type QuestionMailState,
  type QuestionSourceState,
  setMailStateRow,
  setSourceStateRow,
  openOwnTurnRow,
  rearmDeliveryRow,
  reaskQuestionRow,
  recordAnswerRow,
  setAnchorRow,
  setDeliveryRow,
  findSave,
  insertProposal,
  insertSave,
  listOpenProposals,
  listProposals,
  listSaves,
  type NukoProposalTarget,
  type ProposalSummaryRow,
  recordProposalShared,
  type SaveRow,
  supersedeOpenProposals,
  updateSave,
} from "./store.ts";

export interface NukoAskedQuestion {
  readonly questionId: string;
  readonly botThreadId: ThreadId;
  readonly createdAt: string;
  readonly question: string;
  readonly options: ReadonlyArray<NukoBotQuestionOption>;
  readonly multiSelect: boolean;
  /** The email or message the card asks to send; Send answers it with the text the owner left. */
  readonly draft: NukoBotDraft | null;
  readonly status: NukoBotQuestion["status"];
  /** Asked in a list-only turn (a nightly dream's wake): its notification only lists it. */
  readonly listOnly: boolean;
  readonly chiefReviewPending?: true;
}

export interface NukoStoredQuestion extends NukoAskedQuestion {
  readonly answer: NukoBotQuestionAnswer | null;
  readonly answerSource: "web" | "mobile";
  readonly delivery: QuestionDelivery | null;
  readonly attempt: number;
  /** When this attempt's wait began, in epoch milliseconds. */
  readonly deliverySince: number;
  readonly askedRunId: string | null;
  readonly anchor: "timeline" | "composer" | null;
  /** The owner pressed Send again: a held answer starts whatever ran before it. */
  readonly startRequested: boolean;
  readonly ownTurn: boolean;
  readonly source: NukoStoredAskSource | null;
  readonly sourceKey: string | null;
  /** True when the underlying row has status `'closed'` (dismissed or closed without an answer). */
  readonly closed: boolean;
  readonly closing: NukoCardClosing | null;
  readonly sourceState: QuestionSourceState | null;
  readonly subjectKey: string | null;
  /** No card: the row carries the owner's answer on this other Bot's card about the same subject. */
  readonly shared: NukoSharedCard | null;
  /** Closed in favor of this other Bot's card about the same subject. */
  readonly movedTo: NukoSharedCard | null;
  /** When the owner answered or the card closed. */
  readonly answeredAt: string | null;
  /** After Send on an email the server sends through Behest; null otherwise. */
  readonly mailState: QuestionMailState | null;
  readonly mailRecord: QuestionMailRecord;
  /** Chief-of-staff Bot that answered the card; null when the owner answered or card is open. */
  readonly answeredBy: { readonly botThreadId: ThreadId; readonly name: string } | null;
  /** True when the card is marked owner-only (draft send or RSI safety card). */
  readonly ownerOnly: boolean;
  /** True while the card is still waiting on linked-machine subject deduplication. */
  readonly announcePending: boolean;
  readonly chiefReviewBotId: ThreadId | null;
  readonly chiefReviewUntil: string | null;
  readonly escalatedAt: string | null;
  readonly chiefReceivedBy: string | null;
  readonly escalatedBy: QuestionEscalatedBy | null;
}

const NUKO_CHIEF_REVIEW_STALL_MS = 15 * 60_000;
export const NUKO_CHIEF_REVIEW_UNREAD_MS = 60 * 60_000;

export const nukoQuestionHoldsSecret = (
  question: string,
  options: ReadonlyArray<NukoBotQuestionOption>,
): boolean =>
  holdsSecret(question) ||
  options.some(
    (opt) => holdsSecret(opt.label) || (opt.detail !== undefined && holdsSecret(opt.detail)),
  );
const NUKO_OPEN_QUESTIONS_MAX = 20;
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isBotChatError = Schema.is(NukoBotChatError);

export class NukoBotChat extends Context.Service<
  NukoBotChat,
  {
    readonly subscribe: (threadId: ThreadId) => Stream.Stream<NukoBotChatState, NukoBotChatError>;
    /**
     * Stores a proposal and closes the Bot's earlier open one. Returns its id. `forAllBots`: Update
     * also saves the added lines to shared memory.
     */
    readonly propose: (input: {
      readonly botThreadId: ThreadId;
      readonly base: string;
      readonly proposed: string;
      readonly reason: string;
      readonly forAllBots?: boolean;
      /** `voice`: a change to the owner's voice profile, which every Bot reads. */
      readonly target?: NukoProposalTarget;
    }) => Effect.Effect<string, NukoBotChatError>;
    readonly decide: (
      input: NukoProposalDecideInput,
    ) => Effect.Effect<NukoInstructionsProposal, NukoBotChatError>;
    readonly forgetRetiredRules: Effect.Effect<void>;
    /**
     * Stores a question card for the owner and returns its id. A Bot that asks an open question again
     * gets that card back; `drawn` says the chat already shows it, so the result must not draw a
     * second one.
     */
    readonly ask: (input: {
      readonly botThreadId: ThreadId;
      readonly question: string;
      readonly options: ReadonlyArray<NukoBotQuestionOption>;
      readonly multiSelect?: boolean;
      /** An email or message to send; the options must then be Send and Discard. */
      readonly draft?: NukoBotDraft;
      /** The Bot's turn that asks; the card draws at that turn's tool result. */
      readonly runId: string | null;
      /** The asking turn is list-only, as a nightly dream's wake is. */
      readonly listOnly?: boolean;
      /** The worker question the card relays; one card per such question, from any Bot. */
      readonly source?: NukoStoredAskSource;
      /**
       * The outside subject the card is about (`nukoSubjectKey`): one card per subject, from any
       * Bot here, and an answered one holds it for `NUKO_SUBJECT_ANSWER_HOLD_MS`.
       */
      readonly subject?: string;
      /** No notification yet: the caller calls `announce` once the card is known to stand. */
      readonly holdAnnounce?: boolean;
      readonly chiefReviewBotId?: ThreadId;
    }) => Effect.Effect<
      {
        readonly questionId: string;
        readonly drawn: boolean;
        /** Another Bot's card already relays this worker question; no card was made. */
        readonly relayedBy?: {
          readonly botThreadId: ThreadId;
          readonly answered: boolean;
          readonly answeredBy?: { readonly botThreadId: ThreadId; readonly name: string };
          readonly ownerOnly?: boolean;
        };
        /** The stored card, when this ask found one: draw it, not what this ask said. */
        readonly card?: {
          readonly question: string;
          readonly options: ReadonlyArray<NukoBotQuestionOption>;
          readonly multiSelect: boolean;
          readonly draft?: NukoBotDraft;
        };
      },
      NukoBotChatError
    >;
    readonly asked: Stream.Stream<NukoAskedQuestion>;
    readonly chiefReview: Stream.Stream<NukoStoredQuestion>;
    readonly ownTurns: Stream.Stream<NukoStoredQuestion>;
    /** Notifies the owner (or chief) of a card asked with `holdAnnounce`, if it is still open, once. */
    readonly announce: (questionId: string) => Effect.Effect<void, NukoBotChatError>;
    /** Announces cards held longer than two minutes, such as by an ask that was cut off. */
    readonly announceStale: Effect.Effect<void, NukoBotChatError>;
    readonly escalateToOwner: (
      questionId: string,
      by?: QuestionEscalatedBy,
    ) => Effect.Effect<boolean, NukoBotChatError>;
    readonly chiefReceived: (
      questionId: string,
      by: string,
    ) => Effect.Effect<void, NukoBotChatError>;
    readonly chiefLostNotice: (questionId: string) => Effect.Effect<void, NukoBotChatError>;
    readonly findQuestion: (
      questionId: string,
    ) => Effect.Effect<NukoAskedQuestion | null, NukoBotChatError>;
    /**
     * the owner's answer and the intent to deliver it, stored by one statement, once per card. The
     * first answer stays: `accepted` is false for a different one that came later.
     */
    readonly recordAnswer: (input: {
      readonly threadId: ThreadId;
      readonly questionId: string;
      readonly answer: NukoBotQuestionAnswer;
      readonly source: "web" | "mobile";
      /** Set when the chief-of-staff Bot answers for the owner; absent when the owner answers. */
      readonly answeredBy?: { readonly botThreadId: ThreadId; readonly name: string };
    }) => Effect.Effect<
      { readonly accepted: boolean; readonly question: NukoBotQuestion },
      NukoBotChatError
    >;
    readonly questionState: (
      questionId: string,
    ) => Effect.Effect<NukoBotQuestion | null, NukoBotChatError>;
    /** The owner dismisses an open or failed question card without messaging the Bot. */
    readonly dismissQuestion: (
      input: NukoQuestionDismissInput,
    ) => Effect.Effect<NukoBotQuestion, NukoBotChatError>;
    /** The Bot closes one of its own open cards with a short reason; never touches answered cards. */
    readonly closeQuestion: (input: {
      readonly botThreadId: ThreadId;
      readonly questionId: string;
      readonly reason: string;
    }) => Effect.Effect<
      { readonly closed: boolean; readonly question: NukoBotQuestion },
      NukoBotChatError
    >;
    /** Open question cards for one Bot, oldest first, for `t3_bot_memory_read`. */
    readonly openQuestions: (botThreadId: ThreadId) => Effect.Effect<
      ReadonlyArray<{
        readonly questionId: string;
        readonly question: string;
        readonly createdAt: string;
      }>,
      NukoBotChatError
    >;
    /** Open question cards across reporting Bots, oldest first, for the chief's memory read. */
    readonly openQuestionsForBots: (botThreadIds: ReadonlyArray<ThreadId>) => Effect.Effect<
      ReadonlyArray<{
        readonly questionId: string;
        readonly botThreadId: ThreadId;
        readonly question: string;
        readonly options: ReadonlyArray<NukoBotQuestionOption>;
        readonly multiSelect: boolean;
        readonly ownerOnly: boolean;
        readonly createdAt: string;
      }>,
      NukoBotChatError
    >;
    /** Per Bot, the cards that wait on the owner, now and after every change. */
    readonly questionsWaiting: Stream.Stream<ReadonlyArray<NukoQuestionsWaiting>, NukoBotChatError>;
    /** Every Bot's open proposals, oldest first, now and after every change. */
    readonly proposalsWaiting: Stream.Stream<
      ReadonlyArray<NukoWaitingProposalRow>,
      NukoBotChatError
    >;
    /** The stored state `questions.ts` delivers answers from; nothing else writes delivery. */
    readonly delivery: {
      /** Answers not delivered yet, failed ones included, and cards whose place may change. */
      readonly work: Effect.Effect<
        {
          readonly answers: ReadonlyArray<NukoStoredQuestion>;
          readonly unplaced: ReadonlyArray<NukoStoredQuestion>;
          readonly chiefReview: ReadonlyArray<NukoStoredQuestion>;
          readonly noticesNoLongerInReview: ReadonlyArray<NukoQueuedChiefNotice>;
        },
        NukoBotChatError
      >;
      readonly find: (
        questionId: string,
      ) => Effect.Effect<NukoStoredQuestion | null, NukoBotChatError>;
      /** Moves one attempt on; does nothing when the row is not in any of `from`. */
      readonly move: (
        question: NukoStoredQuestion,
        from: ReadonlyArray<QuestionDelivery>,
        to: QuestionDelivery,
      ) => Effect.Effect<void, NukoBotChatError>;
      /** Send again: a failed attempt waits anew, as itself or as attempt `nextAttempt`. */
      readonly rearm: (
        question: NukoStoredQuestion,
        nextAttempt: number,
        from?: ReadonlyArray<QuestionDelivery>,
      ) => Effect.Effect<void, NukoBotChatError>;
      readonly openOwnTurn: (questionId: string) => Effect.Effect<boolean, NukoBotChatError>;
      readonly place: (
        question: NukoStoredQuestion,
        anchor: "timeline" | "composer",
      ) => Effect.Effect<void, NukoBotChatError>;
      readonly openSourced: Effect.Effect<ReadonlyArray<NukoStoredQuestion>, NukoBotChatError>;
      /** the owner's answer moved on with the worker; false when it had already moved. */
      readonly sourceMove: (
        question: NukoStoredQuestion,
        to: Exclude<QuestionSourceState, "open" | "pending">,
        from?: ReadonlyArray<"pending" | "tried">,
      ) => Effect.Effect<boolean, NukoBotChatError>;
      /**
       * Moves a Send's email on in Behest, only from one of `from`; false when a look already
       * moved it.
       */
      readonly mailMove: (
        question: NukoStoredQuestion,
        from: ReadonlyArray<QuestionMailState>,
        to: QuestionMailState,
        record: QuestionMailRecord,
      ) => Effect.Effect<boolean, NukoBotChatError>;
      /** Closes an open relay card whose worker question was settled where it was asked. */
      readonly closeSettled: (
        question: NukoStoredQuestion,
        reason: string,
      ) => Effect.Effect<boolean, NukoBotChatError>;
    };
    /** Cards about an outside subject, shared by every Bot that asks about it. */
    readonly subjects: {
      /** The card here about a subject: open, or answered within the hold. */
      readonly card: (
        subjectKey: string,
      ) => Effect.Effect<NukoStoredQuestion | null, NukoBotChatError>;
      /** A card here by id, when it is about a subject. */
      readonly cardById: (
        questionId: string,
      ) => Effect.Effect<NukoStoredQuestion | null, NukoBotChatError>;
      /**
       * The Bot, which asked `question`, gets the owner's answer on another Bot's card about the
       * subject; once per subject.
       */
      readonly follow: (
        botThreadId: ThreadId,
        subjectKey: string,
        shared: NukoSharedCard,
        question?: string,
      ) => Effect.Effect<void, NukoBotChatError>;
      /**
       * Closes this open card in favor of another Bot's card about the same subject, which its Bot
       * then follows. False when the card is no longer open.
       */
      readonly yieldTo: (
        questionId: string,
        shared: NukoSharedCard,
      ) => Effect.Effect<boolean, NukoBotChatError>;
      /** Rows that still wait for the owner's answer on the card they follow. */
      readonly waiting: Effect.Effect<ReadonlyArray<NukoStoredQuestion>, NukoBotChatError>;
      /** The owner answered the followed card: its answer goes to this row's Bot. */
      readonly share: (
        question: NukoStoredQuestion,
        card: {
          readonly question: string;
          readonly options: ReadonlyArray<NukoBotQuestionOption>;
          readonly multiSelect: boolean;
          readonly answer: NukoBotQuestionAnswer;
          readonly answerSource: "web" | "mobile";
          readonly answeredBy?: { readonly botThreadId: ThreadId; readonly name: string };
        },
      ) => Effect.Effect<boolean, NukoBotChatError>;
      /** Closes an open card whose Bot was archived or removed, so it no longer holds its subject. */
      readonly retire: (questionId: string) => Effect.Effect<void, NukoBotChatError>;
      /** The followed card ended unanswered or is gone. */
      readonly end: (question: NukoStoredQuestion) => Effect.Effect<boolean, NukoBotChatError>;
      /** The followed card gave way to `shared`, which this row follows now. */
      readonly refollow: (
        question: NukoStoredQuestion,
        shared: NukoSharedCard,
      ) => Effect.Effect<void, NukoBotChatError>;
      /** This server's cards about a subject to offer linked machines: open, or recently settled. */
      readonly offered: Effect.Effect<ReadonlyArray<NukoStoredQuestion>, NukoBotChatError>;
      /** Keeps a linked machine's card as it offered it; forgets ones not offered for a week. */
      readonly mirror: (
        there: NukoSubjectCardThere,
        subjectKey: string,
      ) => Effect.Effect<void, NukoBotChatError>;
      /** Linked machines' cards offered here about a subject, open or held. */
      readonly remote: (
        subjectKey: string,
      ) => Effect.Effect<ReadonlyArray<NukoSubjectCardThere>, NukoBotChatError>;
      /** A linked machine's card as it last offered it here. */
      readonly remoteById: (
        environmentId: EnvironmentId,
        questionId: string,
      ) => Effect.Effect<NukoSubjectCard | null, NukoBotChatError>;
    };
    /** The Bot's instructions were saved: cards proposed against other text become outdated. */
    readonly instructionsChanged: (botThreadId: ThreadId) => Effect.Effect<void, NukoBotChatError>;
    /** A new id for a save, to pass to the engines and, when the owner can undo it, to record. */
    readonly newSaveId: Effect.Effect<string, NukoBotChatError>;
    readonly recordSave: (input: {
      readonly saveId: string;
      readonly botThreadId: ThreadId;
      readonly memory: "own" | "shared";
      readonly text: string;
      readonly hindsightBank: string | undefined;
      readonly destinations: ReadonlyArray<EngineName>;
      /** The local knowledge row the save backs, when it was mirrored into one. */
      readonly knowledgeId?: string | undefined;
    }) => Effect.Effect<void, NukoBotChatError>;
    readonly undo: (input: NukoMemoryUndoInput) => Effect.Effect<NukoMemorySave, NukoBotChatError>;
    /** A client had a `send_to_user` bubble on screen; only the first sighting is kept. */
    readonly recordSeen: (
      sessionId: AuthSessionId,
      input: NukoMessageSeenInput,
    ) => Effect.Effect<void, NukoBotChatError>;
    /** This server's copy of the roster layout, then each newer copy a client stores. */
    readonly sidebarLayout: Stream.Stream<NukoSidebarLayout | null, NukoBotChatError>;
    readonly setSidebarLayout: (
      layout: NukoSidebarLayout,
    ) => Effect.Effect<NukoSidebarLayout, NukoBotChatError>;
  }
>()("t3/nuko/botChat/BotChatService/NukoBotChat") {}

/** After a save to a Bot's instructions: marks its cards built on other text outdated. */
export const nukoSettleInstructionCards = (botThreadId: ThreadId) =>
  Effect.serviceOption(NukoBotChat).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (chat) => chat.instructionsChanged(botThreadId).pipe(Effect.ignore),
      }),
    ),
  );

/** Open question cards for `t3_bot_memory_read`; omitted when empty or unavailable. */
export const nukoReadOpenQuestions = Effect.fn("NukoBotChat.readOpenQuestions")(function* (
  botThreadId: ThreadId,
  bots?: Pick<BotService.BotService["Service"], "otherBots">,
  threads?: Pick<ThreadManagementService.ThreadManagementServiceShape, "getThreadShell">,
): Effect.fn.Return<{
  readonly openQuestions?: ReadonlyArray<{
    readonly questionId: string;
    readonly question: string;
    readonly createdAt: string;
  }>;
  readonly reportsOpenQuestions?: ReadonlyArray<{
    readonly questionId: string;
    readonly botThreadId: ThreadId;
    readonly botName: string;
    readonly question: string;
    readonly options: ReadonlyArray<NukoBotQuestionOption>;
    readonly multiSelect?: boolean;
    readonly ownerOnly?: true;
    readonly createdAt: string;
  }>;
}> {
  const chatOpt = yield* Effect.serviceOption(NukoBotChat);
  if (Option.isNone(chatOpt)) return {};
  const chat = chatOpt.value;
  const openQuestions = yield* chat.openQuestions(botThreadId).pipe(Effect.orElseSucceed(() => []));
  let reportsOpenQuestions: ReadonlyArray<{
    readonly questionId: string;
    readonly botThreadId: ThreadId;
    readonly botName: string;
    readonly question: string;
    readonly options: ReadonlyArray<NukoBotQuestionOption>;
    readonly multiSelect?: boolean;
    readonly ownerOnly?: true;
    readonly createdAt: string;
  }> = [];
  if (bots !== undefined && threads !== undefined) {
    const self = yield* threads.getThreadShell(botThreadId).pipe(Effect.orElseSucceed(() => null));
    if (
      nukoIsBot(self) &&
      self.archivedAt === null &&
      self.deletedAt === null &&
      self.botConfig.chief === true
    ) {
      const others = yield* bots.otherBots(botThreadId).pipe(Effect.orElseSucceed(() => []));
      const shells = yield* Effect.forEach(
        others,
        ({ threadId: id }) => threads.getThreadShell(id).pipe(Effect.orElseSucceed(() => null)),
        { concurrency: 8 },
      );
      const liveOthers = shells
        .filter((shell) => nukoIsBot(shell))
        .filter((shell) => shell.archivedAt === null && shell.deletedAt === null);
      const roster = [self, ...liveOthers];
      const reporting = liveOthers.filter((bot) => nukoReportsUpTo(bot.id, self.id, roster));
      if (reporting.length > 0) {
        const nameById = new Map(reporting.map((bot) => [bot.id, bot.title.trim() || "a Bot"]));
        const cards = yield* chat
          .openQuestionsForBots(reporting.map((bot) => bot.id))
          .pipe(Effect.orElseSucceed(() => []));
        reportsOpenQuestions = cards.map((card) => ({
          questionId: card.questionId,
          botThreadId: card.botThreadId,
          botName: nameById.get(card.botThreadId) ?? "a Bot",
          question: card.question,
          options: card.options,
          ...(card.multiSelect === true ? { multiSelect: true } : {}),
          ...(card.ownerOnly === true ? { ownerOnly: true as const } : {}),
          createdAt: card.createdAt,
        }));
      }
    }
  }
  return {
    ...(openQuestions.length === 0 ? {} : { openQuestions }),
    ...(reportsOpenQuestions.length === 0 ? {} : { reportsOpenQuestions }),
  };
});

const MAX_CARD_LINES = 10;
const MAX_CARD_LINE_CHARS = 300;

const clipLines = (entries: ReadonlyArray<string>) =>
  entries.slice(0, MAX_CARD_LINES).map((line) => nukoClip(line, MAX_CARD_LINE_CHARS));

const proposalRemovalOf = (row: ProposalSummaryRow) =>
  row.removal_lines !== null && row.removal_of !== null
    ? { lines: row.removal_lines, of: row.removal_of }
    : nukoInstructionsRemoval(row.base_text ?? "", row.proposed_text ?? "");

const proposalOf = (
  row: ProposalSummaryRow,
  removal = proposalRemovalOf(row),
): NukoInstructionsProposal => {
  const removed = parseList<string>(row.removed_json);
  const added = parseList<string>(row.added_json);
  const open = row.status === "open";
  const clipped =
    !open &&
    (removed.length > MAX_CARD_LINES ||
      added.length > MAX_CARD_LINES ||
      [...removed, ...added].some((line) => line.length > MAX_CARD_LINE_CHARS));
  return {
    proposalId: row.proposal_id,
    createdAt: row.created_at,
    reason: row.reason,
    removed: open ? removed : clipLines(removed),
    added: open ? added : clipLines(added),
    ...(clipped ? { clipped: true } : {}),
    ...(nukoRemovesMost(removal) ? { removes: removal } : {}),
    ...(row.for_all_bots === 1 ? { forAllBots: true } : {}),
    ...(row.target === "voice" ? { target: "voice" as const } : {}),
    ...(parseShared(row.shared_json) === undefined ? {} : { shared: parseShared(row.shared_json) }),
    status: row.status,
    decidedAt: row.decided_at,
  };
};

const parseShared = (json: string | null): NukoInstructionsProposal["shared"] => {
  if (json === null) return undefined;
  try {
    const value = JSON.parse(json) as { saved?: unknown; note?: unknown };
    return typeof value.saved === "boolean"
      ? {
          saved: value.saved,
          ...(typeof value.note === "string" ? { note: nukoClip(value.note, 300) } : {}),
        }
      : undefined;
  } catch {
    return undefined;
  }
};

const parseList = <T>(json: string | null): T[] => {
  if (json === null) return [];
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? (value as T[]) : [];
  } catch {
    return [];
  }
};

const decodeDraft = Schema.decodeUnknownOption(Schema.fromJsonString(NukoBotDraft));
const parseDraft = (json: string | null): NukoBotDraft | null =>
  json === null ? null : Option.getOrNull(decodeDraft(json));

const sameDraft = (left: NukoBotDraft, right: NukoBotDraft) =>
  left.kind === right.kind &&
  left.to === right.to &&
  left.from === right.from &&
  left.subject === right.subject &&
  left.body === right.body &&
  nukoDraftSameMail(left.mail, right.mail);

const askedOf = (row: QuestionRow): NukoAskedQuestion => ({
  questionId: row.question_id,
  botThreadId: ThreadId.make(row.bot_thread_id),
  createdAt: row.created_at,
  question: row.question,
  options: parseList<NukoBotQuestionOption>(row.options_json),
  multiSelect: row.multi_select === 1,
  draft: parseDraft(row.draft_json),
  status: row.status === "open" ? "open" : "answered",
  listOnly: row.list_only === 1,
  ...(row.chief_review_bot_id !== null ? { chiefReviewPending: true as const } : {}),
});

const parseAnswer = (json: string | null): NukoBotQuestionAnswer | null => {
  if (json === null) return null;
  try {
    const value = JSON.parse(json) as {
      option?: unknown;
      options?: unknown;
      text?: unknown;
      draft?: unknown;
    };
    if (typeof value.option === "number") {
      const draft = value.draft === undefined ? null : parseDraft(JSON.stringify(value.draft));
      return draft === null ? { option: value.option } : { option: value.option, draft };
    }
    if (Array.isArray(value.options) && value.options.every((o) => typeof o === "number")) {
      const options = value.options as number[];
      return typeof value.text === "string" ? { options, text: value.text } : { options };
    }
    if (typeof value.text === "string") return { text: value.text };
    return null;
  } catch {
    return null;
  }
};

const sameAnswer = (left: NukoBotQuestionAnswer, right: NukoBotQuestionAnswer) => {
  if ("option" in left) {
    if (!("option" in right) || left.option !== right.option) return false;
    return left.draft === undefined || right.draft === undefined
      ? left.draft === right.draft
      : sameDraft(left.draft, right.draft);
  }
  if ("options" in left) {
    return (
      "options" in right &&
      left.text === right.text &&
      left.options.length === right.options.length &&
      left.options.every((option, index) => right.options[index] === option)
    );
  }
  return !("option" in right) && !("options" in right) && left.text === right.text;
};

const draftAnswer = (
  draft: NukoBotDraft | null,
  answer: NukoBotQuestionAnswer,
): NukoBotQuestionAnswer | string => {
  const sent = "option" in answer ? (answer.draft ?? null) : null;
  if (draft === null) return sent === null ? answer : "That question has no draft to send.";
  if (!("option" in answer)) return "Answer a draft card with Send or Discard.";
  if (answer.option !== NUKO_DRAFT_SEND_OPTION) {
    return sent === null ? answer : "Only Send carries the draft.";
  }
  // An app that cannot show an email's mail fields would approve what the owner never saw.
  if (draft.mail !== undefined && sent?.mail === undefined) {
    return "This app can't show every field of this email. Update Nuko to send it.";
  }
  if (sent === null) return { option: answer.option, draft };
  if (sent.kind !== draft.kind) return "The draft's kind cannot change.";
  if ((sent.subject === undefined) !== (draft.subject === undefined)) {
    return "The draft's subject line cannot be added or removed.";
  }
  if (sent.body.trim() === "") return "The draft is empty.";
  if (draft.mail === undefined || sent.mail === undefined) {
    if (sent.mail !== undefined) return "That draft has no mail fields to send.";
    if (sent.to !== draft.to) return "The draft's recipient cannot change.";
    return { option: answer.option, draft: nukoDraftWithEdit(draft, nukoDraftEditOf(sent)) };
  }
  const mailRefused = nukoDraftMailRefusal(draft.mail, sent.mail);
  if (mailRefused !== null) return mailRefused;
  if (draft.mail.context !== undefined && sent.subject !== draft.subject) {
    return "A reply's subject cannot change.";
  }
  const edit = nukoDraftEditOf(sent);
  const blocked = nukoDraftSendBlock(draft, edit);
  if (blocked !== null) return `The draft cannot go: ${blocked}.`;
  return { option: answer.option, draft: nukoDraftWithEdit(draft, edit) };
};

const nukoIsPendingAttachmentId = (attachmentId: string) =>
  parseThreadSegmentFromAttachmentId(attachmentId) === PENDING_ATTACHMENT_THREAD_SEGMENT;

const nukoDraftMailRefusal = (asked: NukoBotDraftMail, sent: NukoBotDraftMail): string | null => {
  if (JSON.stringify(asked.context ?? null) !== JSON.stringify(sent.context ?? null)) {
    return "What the email replies to cannot change.";
  }
  // Behest's reply goes to the sender of the mail it answers: the card shows who, fixed.
  if (asked.context !== undefined && JSON.stringify(asked.to) !== JSON.stringify(sent.to)) {
    return "Whom a reply goes to cannot change. Add others in Cc.";
  }
  const botFiles = new Set((asked.attachments ?? []).map((file) => JSON.stringify(file)));
  for (const file of sent.attachments ?? []) {
    if (file.file.type === "nuko") {
      if (!nukoIsPendingAttachmentId(file.file.attachmentId)) {
        return "A file on the email is not one added on the card.";
      }
    } else if (!botFiles.has(JSON.stringify(file))) {
      return "A file on the email is not one the Bot attached.";
    }
  }
  return null;
};

const normalAnswer = (answer: NukoBotQuestionAnswer): NukoBotQuestionAnswer => {
  if (!("options" in answer)) return answer;
  const options = [...new Set(answer.options)].sort((left, right) => left - right);
  return answer.text === undefined ? { options } : { options, text: answer.text };
};

const sentDraftOf = (answer: NukoBotQuestionAnswer | null): NukoBotDraft | null =>
  answer !== null && "option" in answer ? (answer.draft ?? null) : null;

/** Older apps read options A to D only, and decode no list of options. */
const LEGACY_OPTION_MAX = 3;

const questionOf = (row: QuestionRow): NukoBotQuestion => {
  const options = parseList<NukoBotQuestionOption>(row.options_json);
  const answer =
    row.status === "answered" || row.status === "shared" ? parseAnswer(row.answer_json) : null;
  const picked =
    answer === null
      ? []
      : "option" in answer
        ? [answer.option]
        : "options" in answer
          ? answer.options
          : [];
  const text = answer !== null && "text" in answer ? answer.text : undefined;
  // An older app rejects the whole chat state over one answer it cannot decode.
  const shown =
    answer !== null && "option" in answer && answer.option <= LEGACY_OPTION_MAX
      ? { option: answer.option }
      : text !== undefined
        ? { text }
        : null;
  const aboveComposer = row.anchor === "composer";
  const draft = parseDraft(row.draft_json);
  const sentDraft = sentDraftOf(answer);
  const mail = mailStateOf(row);
  return {
    questionId: row.question_id,
    createdAt: row.created_at,
    question: row.question,
    options: options.slice(0, LEGACY_OPTION_MAX + 1),
    ...(options.length > LEGACY_OPTION_MAX + 1
      ? { moreOptions: options.slice(LEGACY_OPTION_MAX + 1) }
      : {}),
    ...(row.multi_select === 1 ? { multiSelect: true } : {}),
    ...(draft === null ? {} : { draft }),
    ...(sentDraft === null ? {} : { sentDraft }),
    ...(mail === null ? {} : { mail }),
    // Closed cards stay `answered` + `delivered` on the wire so older apps decode and settle them.
    status: row.status === "open" ? "open" : "answered",
    answer: shown,
    ...(answer === null ? {} : { picked }),
    ...(row.status === "answered" &&
    row.answered_by_bot_id !== null &&
    row.answered_by_name !== null
      ? {
          answeredBy: {
            botThreadId: ThreadId.make(row.answered_by_bot_id),
            name: row.answered_by_name,
          },
        }
      : {}),
    ...(row.status === "open" && (row.announce_pending === 1 || row.chief_review_bot_id !== null)
      ? { held: true }
      : {}),
    answeredAt: row.status === "open" ? null : row.answered_at,
    delivery: row.status === "open" ? null : (row.delivery ?? "delivered"),
    ...(row.status === "closed"
      ? {
          closed: {
            by: row.closed_by === "bot" ? ("bot" as const) : ("owner" as const),
            ...(row.closed_reason ? { reason: nukoClip(row.closed_reason, 300) } : {}),
          },
        }
      : {}),
    // An older app cannot decode the chat event of a card with more than 4 options, so it draws
    // it above the composer. It reads a multiple-choice card with fewer as a one-choice card.
    unanchored: aboveComposer || options.length > LEGACY_OPTION_MAX + 1,
    aboveComposer,
  };
};

const parseSource = (json: string | null): NukoStoredAskSource | null => {
  if (json === null) return null;
  try {
    return JSON.parse(json) as NukoStoredAskSource;
  } catch {
    return null;
  }
};

const parseSharedCard = (json: string | null): NukoSharedCard | null => {
  if (json === null) return null;
  try {
    return JSON.parse(json) as NukoSharedCard;
  } catch {
    return null;
  }
};

const storedOf = (row: QuestionRow): NukoStoredQuestion => ({
  ...askedOf(row),
  source: parseSource(row.source_json),
  sourceKey: row.source_key,
  closed: row.status === "closed",
  closing:
    row.status !== "closed" || row.closed_by === null
      ? null
      : {
          by: row.closed_by,
          ...(row.closed_reason === null ? {} : { reason: row.closed_reason }),
        },
  sourceState: row.source_state,
  subjectKey: row.source_key?.startsWith("subject:") === true ? row.source_key : null,
  shared: row.status === "shared" ? parseSharedCard(row.shared_json) : null,
  movedTo: row.status === "closed" ? parseSharedCard(row.shared_json) : null,
  answeredAt: row.answered_at,
  answer: parseAnswer(row.answer_json),
  answerSource: row.answer_source ?? "web",
  delivery: row.status === "answered" || row.status === "shared" ? row.delivery : null,
  attempt: row.delivery_attempt,
  deliverySince: Date.parse(row.delivery_since ?? row.answered_at ?? row.created_at),
  askedRunId: row.asked_run_id,
  anchor: row.anchor,
  startRequested: row.start_requested === 1,
  ownTurn: row.own_turn === 1,
  mailState: row.mail_state,
  mailRecord: parseMailRecord(row.mail_json),
  answeredBy:
    row.answered_by_bot_id !== null && row.answered_by_name !== null
      ? { botThreadId: ThreadId.make(row.answered_by_bot_id), name: row.answered_by_name }
      : null,
  ownerOnly: isOwnerOnlyCardRow(row),
  announcePending: row.announce_pending === 1,
  chiefReviewBotId:
    row.chief_review_bot_id === null ? null : ThreadId.make(row.chief_review_bot_id),
  chiefReviewUntil: row.chief_review_until,
  escalatedAt: row.escalated_at,
  chiefReceivedBy: row.chief_received_by,
  escalatedBy: row.escalated_by,
});

const parseMailRecord = (json: string | null): QuestionMailRecord => {
  if (json === null) return {};
  try {
    const value = JSON.parse(json) as Record<string, unknown>;
    const record: Record<string, string> = {};
    for (const key of ["messageId", "heldId", "reason"]) {
      if (typeof value[key] === "string") record[key] = value[key];
    }
    return record;
  } catch {
    return {};
  }
};

const mailStateOf = (row: QuestionRow): NukoBotDraftMailState | null => {
  if (row.mail_state === null) return null;
  const reason = parseMailRecord(row.mail_json).reason;
  const state = row.mail_state === "pending" ? "sending" : row.mail_state;
  return reason === undefined ? { state } : { state, reason: nukoClip(reason, 500) };
};

export const nukoSubjectCardOf = (
  question: NukoStoredQuestion,
  owner: string,
): NukoSubjectCard => ({
  questionId: question.questionId,
  owner,
  createdAt: question.createdAt,
  status: question.status === "open" ? "open" : question.answer === null ? "closed" : "answered",
  question: question.question,
  options: question.options,
  multiSelect: question.multiSelect,
  ...(question.status !== "open" && question.answer !== null
    ? {
        answer: question.answer,
        answerSource: question.answerSource,
        ...(question.answeredBy === null ? {} : { answeredBy: question.answeredBy }),
      }
    : {}),
  ...(question.status !== "open" && question.answeredAt !== null
    ? { answeredAt: question.answeredAt }
    : {}),
  ...(question.closing === null ? {} : { closing: question.closing }),
  ...(question.movedTo === null ? {} : { movedTo: question.movedTo }),
});

const remoteOf = (row: QuestionRow): NukoSubjectCardThere | null => {
  try {
    return JSON.parse(row.shared_json ?? "") as NukoSubjectCardThere;
  } catch {
    return null;
  }
};

const saveOf = (row: SaveRow): NukoMemorySave => ({
  saveId: row.save_id,
  status: row.status,
  removed: parseList(row.removed_json),
  kept: parseList(row.kept_json),
});

const failure = (message: string) => new NukoBotChatError({ message });

const ENGINE_LABELS = { hindsight: "Hindsight", honcho: "Honcho", graphiti: "Graphiti" } as const;

export const make = Effect.fn("NukoBotChat.make")(function* (
  settings: MemorySettings = configuredSettings,
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const changed = yield* PubSub.unbounded<ThreadId>();
  const askedHub = yield* PubSub.unbounded<NukoAskedQuestion>();
  const chiefReviewHub = yield* PubSub.unbounded<NukoStoredQuestion>();
  const ownTurnHub = yield* PubSub.unbounded<NukoStoredQuestion>();
  const layoutChanged = yield* PubSub.unbounded<NukoSidebarLayout>();
  const layoutLock = yield* Semaphore.make(1);
  const memory = yield* Effect.serviceOption(BotMemory.BotMemory);
  yield* ensureBotChatTables(sql);
  yield* ensureRuleCopies(sql, settings.hindsight?.shared);
  yield* ensureUserDeliveryOutboxTable(sql).pipe(Effect.ignore);
  yield* ensureSidebarLayoutTable(sql);

  const unreadable = () => failure("The Bot's chat cards could not be read.");
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const newId = Effect.suspend(() => random.uuidV4()).pipe(
    Effect.mapError(() => failure("Could not make an id.")),
  );
  const notify = (threadId: ThreadId) => PubSub.publish(changed, threadId).pipe(Effect.asVoid);

  const state = Effect.fn("NukoBotChat.state")(function* (threadId: ThreadId) {
    const [proposals, saves, questions] = yield* Effect.all([
      listProposals(sql, threadId),
      listSaves(sql, threadId),
      listQuestions(sql, threadId),
    ]).pipe(Effect.mapError(unreadable));
    const missingRemoval: Array<{
      readonly proposalId: string;
      readonly lines: number;
      readonly of: number;
    }> = [];
    const mappedProposals = proposals.map((row) => {
      const removal = proposalRemovalOf(row);
      if (row.removal_lines === null || row.removal_of === null) {
        missingRemoval.push({
          proposalId: row.proposal_id,
          lines: removal.lines,
          of: removal.of,
        });
      }
      return proposalOf(row, removal);
    });
    if (missingRemoval.length > 0) {
      yield* sql
        .withTransaction(
          Effect.forEach(
            missingRemoval,
            (entry) => backfillProposalRemoval(sql, entry.proposalId, entry.lines, entry.of),
            { discard: true },
          ),
        )
        .pipe(Effect.ignore);
    }
    return {
      threadId,
      proposals: mappedProposals,
      saves: saves.map(saveOf),
      questions: questions.map(questionOf),
    } satisfies NukoBotChatState;
  });

  const subscribe: NukoBotChat["Service"]["subscribe"] = (threadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (yield* hasOpenProposals(sql, threadId).pipe(Effect.orElseSucceed(() => true))) {
          yield* instructionsChanged(threadId).pipe(Effect.ignore);
        }
        const subscription = yield* PubSub.subscribe(changed);
        return Stream.concat(
          Stream.make(threadId),
          Stream.fromSubscription(subscription).pipe(Stream.filter((id) => id === threadId)),
        ).pipe(Stream.mapEffect(() => state(threadId)));
      }),
    );

  const botLocks = new Map<ThreadId, Semaphore.Semaphore>();
  const oneAtATime =
    (botThreadId: ThreadId) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) => {
      let lock = botLocks.get(botThreadId);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        botLocks.set(botThreadId, lock);
      }
      return lock.withPermits(1)(effect);
    };

  const propose: NukoBotChat["Service"]["propose"] = (input) =>
    proposeUnlocked(input).pipe(oneAtATime(input.botThreadId));

  const proposeUnlocked = Effect.fn("NukoBotChat.propose")(function* (
    input: Parameters<NukoBotChat["Service"]["propose"]>[0],
  ) {
    const target = input.target ?? "instructions";
    if ((yield* readTarget(input.botThreadId, target)) !== input.base) {
      return yield* failure(
        target === "voice"
          ? `${ownerWords().Possessive} voice profile changed while you were proposing. Read it again with t3_bot_memory_read and retry.`
          : "Your instructions changed while you were proposing. Read them again with t3_bot_memory_read and retry.",
      );
    }
    const proposalId = yield* newId;
    const at = yield* now;
    const diff = lineDiff(lines(input.base), lines(input.proposed));
    yield* sql
      .withTransaction(
        supersedeOpenProposals(sql, input.botThreadId, at, target).pipe(
          Effect.andThen(
            insertProposal(sql, {
              ...diff,
              proposal_id: proposalId,
              bot_thread_id: input.botThreadId,
              created_at: at,
              reason: input.reason,
              base_text: input.base,
              proposed_text: input.proposed,
              forAllBots: input.forAllBots === true,
              target,
            }),
          ),
        ),
      )
      .pipe(Effect.mapError(() => failure("The proposal could not be saved.")));
    yield* notify(input.botThreadId);
    return proposalId;
  });

  const preferencesPath = (threadId: ThreadId) =>
    path.join(
      path.resolve(baseDir, "bots"),
      BotService.memoryFolderName(threadId),
      "preferences.md",
    );

  const targetPath = (botThreadId: ThreadId, target: NukoProposalTarget) =>
    target === "voice" ? nukoVoicePath(path, baseDir) : preferencesPath(botThreadId);

  const startingVoice = nukoStartingVoice(sql);
  const readTarget = (botThreadId: ThreadId, target: NukoProposalTarget) =>
    fileSystem.readFileString(targetPath(botThreadId, target)).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound"
            ? target === "voice"
              ? startingVoice
              : Effect.succeed("")
            : Effect.fail(error),
      }),
      Effect.mapError(unreadable),
    );

  const settleStaleUnlocked = Effect.fn("NukoBotChat.settleStale")(function* (
    botThreadId: ThreadId,
  ) {
    const open = yield* listOpenProposals(sql, botThreadId).pipe(Effect.mapError(unreadable));
    if (open.length === 0) return false;
    const current: Partial<Record<NukoProposalTarget, string>> = {};
    if (open.some((row) => row.target === "instructions")) {
      current.instructions = yield* readTarget(botThreadId, "instructions");
    }
    if (open.some((row) => row.target === "voice")) {
      current.voice = yield* readTarget(botThreadId, "voice");
    }
    const at = yield* now;
    let settled = false;
    for (const row of open) {
      if (row.base_text === current[row.target]) continue;
      settled =
        (yield* decideProposalRow(sql, row.proposal_id, "outdated", at).pipe(
          Effect.mapError(unreadable),
        )) || settled;
    }
    return settled;
  });
  const settleStale = (botThreadId: ThreadId) =>
    settleStaleUnlocked(botThreadId).pipe(oneAtATime(botThreadId));

  const instructionsChanged: NukoBotChat["Service"]["instructionsChanged"] = (botThreadId) =>
    settleStale(botThreadId).pipe(
      Effect.flatMap((settled) => (settled ? notify(botThreadId) : Effect.void)),
    );

  const decide: NukoBotChat["Service"]["decide"] = (input) =>
    decideUnlocked(input).pipe(oneAtATime(input.threadId), Effect.uninterruptible);

  const decideUnlocked = Effect.fn("NukoBotChat.decide")(function* (
    input: NukoProposalDecideInput,
  ) {
    const row = yield* findProposal(sql, input.proposalId).pipe(Effect.mapError(unreadable));
    if (row === null || row.bot_thread_id !== input.threadId) {
      return yield* failure("That proposal is not this Bot's.");
    }
    if (row.status !== "open") return proposalOf(row);
    // An older app shows no line saying Update also shares the rule, so it cannot approve one.
    if (input.decision === "update" && row.for_all_bots === 1 && input.sharedMemory !== true) {
      return yield* failure(
        "This card also saves a rule to shared memory for every Bot. Update the app to answer it.",
      );
    }
    const at = yield* now;
    let status: Exclude<NukoInstructionsProposal["status"], "open"> = "dismissed";
    let writtenBase = row.base_text;
    if (input.decision === "update") {
      const base =
        row.target === "voice" &&
        row.base_text === (yield* startingVoice) &&
        !(yield* fileSystem
          .exists(nukoVoicePath(path, baseDir))
          .pipe(Effect.orElseSucceed(() => true)))
          ? ""
          : row.base_text;
      writtenBase = base;
      if (row.target === "instructions") {
        yield* activeConstitutionStore()
          .freezeAttestedPreferencesIfUnset(input.threadId, base)
          .pipe(Effect.mapError(() => failure("Could not persist attested instructions state.")));
      }
      const written = yield* nukoStorePreferencesIf(
        { fileSystem, path },
        targetPath(input.threadId, row.target),
        base,
        row.proposed_text,
      ).pipe(Effect.mapError(() => failure("The change could not be saved.")));
      status = written ? "applied" : "outdated";
    }
    if (status === "applied") {
      const rollbackFile = () =>
        nukoStorePreferencesIf(
          { fileSystem, path },
          targetPath(input.threadId, row.target),
          row.proposed_text,
          writtenBase,
        ).pipe(Effect.ignore);
      if (row.target === "instructions") {
        yield* activeConstitutionStore()
          .commitInstructionCardApproval({
            botThreadId: input.threadId,
            baseText: row.base_text,
            proposedText: row.proposed_text,
            forAllBots: row.for_all_bots === 1,
            onCommitInTransaction: decideProposalRow(sql, row.proposal_id, status, at).pipe(
              Effect.asVoid,
            ),
          })
          .pipe(
            Effect.tapError(rollbackFile),
            Effect.mapError(() => failure("Could not persist attested instructions state.")),
          );
      } else {
        yield* decideProposalRow(sql, row.proposal_id, status, at).pipe(
          Effect.tapError(rollbackFile),
          Effect.mapError(unreadable),
        );
      }
    } else {
      yield* decideProposalRow(sql, row.proposal_id, status, at).pipe(Effect.mapError(unreadable));
    }
    if (status === "applied" && row.for_all_bots === 1) {
      const shared = yield* ruleCopies
        .share(row)
        .pipe(Effect.catch((error) => Effect.succeed({ saved: false, note: error.message })));
      yield* recordProposalShared(sql, row.proposal_id, shared).pipe(Effect.ignore);
      yield* Effect.forkDetach(ruleCopies.forgetRetired);
    }
    yield* notify(input.threadId);
    const decided = yield* findProposal(sql, row.proposal_id).pipe(Effect.mapError(unreadable));
    return proposalOf(decided ?? row);
  });

  const askUnlocked = Effect.fn("NukoBotChat.ask")(function* (
    input: Parameters<NukoBotChat["Service"]["ask"]>[0],
  ): Effect.fn.Return<Effect.Success<ReturnType<NukoBotChat["Service"]["ask"]>>, NukoBotChatError> {
    const sourceKey =
      input.source !== undefined ? nukoAskSourceKey(input.source) : (input.subject ?? null);
    const answeredSince = input.subject === undefined ? "" : yield* subjectHeldSince;
    const relayedCard = Effect.fnUntraced(function* (key: string) {
      const relayed = yield* findQuestionForSource(sql, key, answeredSince).pipe(
        Effect.mapError(unreadable),
      );
      if (relayed === null) return undefined;
      if (relayed.bot_thread_id !== input.botThreadId || relayed.status !== "open") {
        const answeredBy =
          relayed.answered_by_bot_id !== null && relayed.answered_by_name !== null
            ? {
                botThreadId: ThreadId.make(relayed.answered_by_bot_id),
                name: relayed.answered_by_name,
              }
            : undefined;
        return {
          questionId: relayed.question_id,
          drawn: true,
          relayedBy: {
            botThreadId: ThreadId.make(relayed.bot_thread_id),
            answered: relayed.status !== "open",
            ...(answeredBy === undefined ? {} : { answeredBy }),
            ...(isOwnersToDecideRow(relayed) ? { ownerOnly: true } : {}),
          },
        };
      }
      return yield* reask(relayed, input);
    });
    if (sourceKey !== null) {
      const relayed = yield* relayedCard(sourceKey);
      if (relayed !== undefined) return relayed;
    }
    const asked = yield* findOpenQuestionLike(
      sql,
      input.botThreadId,
      input.question,
      input.options,
      input.multiSelect === true,
      input.draft,
    ).pipe(Effect.mapError(unreadable));
    if (asked !== null && asked.source_key === sourceKey) return yield* reask(asked, input);
    const open = yield* sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM nuko_bot_questions
      WHERE bot_thread_id = ${input.botThreadId} AND status = 'open'
    `.pipe(Effect.mapError(unreadable));
    if ((open[0]?.count ?? 0) >= NUKO_OPEN_QUESTIONS_MAX) {
      return yield* failure(
        `You have ${NUKO_OPEN_QUESTIONS_MAX} question cards ${ownerWords().name} has not answered. Wait for ${ownerWords().their} answers before you ask more.`,
      );
    }
    const questionId = yield* newId;
    const nowTime = yield* DateTime.now;
    const createdAt = DateTime.formatIso(nowTime);
    const ownerOnly = isOwnerOnlyCardRow({
      draft_json: input.draft === undefined ? null : "draft",
      source_key: sourceKey,
    });
    const chiefReviewBotId =
      ownerOnly || nukoQuestionHoldsSecret(input.question, input.options)
        ? null
        : (input.chiefReviewBotId ?? null);
    const chiefReviewUntil =
      chiefReviewBotId === null || input.holdAnnounce === true
        ? null
        : DateTime.formatIso(DateTime.add(nowTime, { milliseconds: NUKO_CHIEF_REVIEW_UNREAD_MS }));
    const inserted = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const ok = yield* insertQuestion(sql, {
            question_id: questionId,
            bot_thread_id: input.botThreadId,
            created_at: createdAt,
            question: input.question,
            options: input.options,
            asked_run_id: input.runId,
            list_only: input.listOnly === true ? 1 : 0,
            multi_select: input.multiSelect === true ? 1 : 0,
            source_key: sourceKey,
            source: input.source ?? null,
            ...(input.draft === undefined ? {} : { draft: input.draft }),
            answeredSince,
            announcePending: input.holdAnnounce === true,
            chiefReviewBotId,
            chiefReviewUntil,
          });
          if (ok && input.holdAnnounce !== true && chiefReviewBotId === null) {
            yield* stageQuestionUserDelivery(sql, {
              botThreadId: input.botThreadId,
              questionId,
              createdAt,
            });
          }
          return ok;
        }),
      )
      .pipe(Effect.mapError(() => failure("The question could not be saved.")));
    if (!inserted) {
      const relayed = sourceKey === null ? undefined : yield* relayedCard(sourceKey);
      if (relayed !== undefined) return relayed;
      return yield* failure("The question could not be saved.");
    }
    yield* notify(input.botThreadId);
    if (input.holdAnnounce === true) return { questionId, drawn: false };
    if (chiefReviewBotId !== null) {
      const stored = yield* readQuestion(questionId);
      if (stored !== null) yield* PubSub.publish(chiefReviewHub, storedOf(stored));
      return { questionId, drawn: false };
    }
    yield* PubSub.publish<NukoAskedQuestion>(askedHub, {
      questionId,
      botThreadId: input.botThreadId,
      createdAt,
      question: input.question,
      options: input.options,
      multiSelect: input.multiSelect === true,
      draft: input.draft ?? null,
      status: "open",
      listOnly: input.listOnly === true,
    });
    return { questionId, drawn: false };
  });
  const reask = Effect.fn("NukoBotChat.reask")(function* (
    asked: QuestionRow,
    input: Parameters<NukoBotChat["Service"]["ask"]>[0],
  ) {
    const draft = parseDraft(asked.draft_json);
    const redraw = asked.anchor === "composer" && input.runId !== null;
    if (redraw) {
      yield* reaskQuestionRow(sql, asked.question_id, input.runId!).pipe(
        Effect.mapError(unreadable),
      );
      yield* notify(input.botThreadId);
    }
    return {
      questionId: asked.question_id,
      drawn: !redraw,
      card: {
        question: asked.question,
        options: parseList<NukoBotQuestionOption>(asked.options_json),
        multiSelect: asked.multi_select === 1,
        ...(draft === null ? {} : { draft }),
      },
    };
  });
  const ask: NukoBotChat["Service"]["ask"] = (input) =>
    askUnlocked(input).pipe(oneAtATime(input.botThreadId));
  const announce = Effect.fn("NukoBotChat.announce")(function* (questionId: string) {
    const nowTime = yield* DateTime.now;
    const chiefUntil = DateTime.formatIso(
      DateTime.add(nowTime, { milliseconds: NUKO_CHIEF_REVIEW_UNREAD_MS }),
    );
    const announced = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const cleared = yield* clearAnnounceRow(sql, questionId, chiefUntil);
          if (!cleared) return null;
          const row = yield* findQuestion(sql, questionId);
          if (row?.status !== "open") return null;
          if (row.chief_review_bot_id === null) {
            yield* stageQuestionUserDelivery(sql, {
              botThreadId: ThreadId.make(row.bot_thread_id),
              questionId: row.question_id,
              createdAt: row.created_at,
            });
          }
          return row;
        }),
      )
      .pipe(Effect.mapError(unreadable));
    if (announced === null) return;
    yield* notify(ThreadId.make(announced.bot_thread_id));
    if (announced.chief_review_bot_id !== null) {
      yield* PubSub.publish(chiefReviewHub, storedOf(announced));
    } else {
      yield* PubSub.publish(askedHub, askedOf(announced));
    }
  });

  const escalateToOwner: NukoBotChat["Service"]["escalateToOwner"] = Effect.fn(
    "NukoBotChat.escalateToOwner",
  )(function* (questionId: string, by?: QuestionEscalatedBy) {
    const at = yield* now;
    const escalated = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (by === undefined) yield* keepWithOwnerRow(sql, questionId);
          const row = yield* escalateQuestionRow(sql, questionId, at, by ?? null);
          if (row === null) return null;
          yield* stageQuestionUserDelivery(sql, {
            botThreadId: ThreadId.make(row.bot_thread_id),
            questionId: row.question_id,
            createdAt: at,
          });
          return row;
        }),
      )
      .pipe(Effect.mapError(unreadable));
    if (escalated === null) return false;
    yield* notify(ThreadId.make(escalated.bot_thread_id));
    yield* PubSub.publish(askedHub, { ...askedOf(escalated), createdAt: at });
    return true;
  });

  const chiefReceived = Effect.fn("NukoBotChat.chiefReceived")(function* (
    questionId: string,
    by: string,
  ) {
    const until = DateTime.add(yield* DateTime.now, { milliseconds: NUKO_CHIEF_REVIEW_STALL_MS });
    yield* markChiefReceivedRow(sql, questionId, by, DateTime.formatIso(until)).pipe(
      Effect.mapError(unreadable),
    );
  });

  const chiefLostNotice = (questionId: string) =>
    clearChiefReceivedRow(sql, questionId).pipe(Effect.mapError(unreadable));

  const subjectHeldSince = DateTime.now.pipe(
    Effect.map((at) =>
      DateTime.formatIso(DateTime.subtract(at, { milliseconds: NUKO_SUBJECT_ANSWER_HOLD_MS })),
    ),
  );
  const followUnlocked = Effect.fn("NukoBotChat.follow")(function* (
    botThreadId: ThreadId,
    subjectKey: string,
    shared: NukoSharedCard,
    question = "",
  ) {
    const row = yield* insertSharedRow(sql, {
      question_id: yield* newId,
      bot_thread_id: botThreadId,
      created_at: yield* now,
      source_key: subjectKey,
      question: question.trim(),
      shared,
    }).pipe(Effect.mapError(() => failure("Could not record that this Bot shares the card.")));
    if (row === null) return yield* failure("Could not record that this Bot shares the card.");
    const following = parseSharedCard(row.shared_json);
    if (
      row.source_state === "open" &&
      (following?.questionId !== shared.questionId ||
        following.environmentId !== shared.environmentId)
    ) {
      yield* refollowSharedRow(sql, row.question_id, following?.questionId ?? "", shared).pipe(
        Effect.mapError(unreadable),
      );
    }
  });
  const subjectCardRow = (row: QuestionRow | null) =>
    row === null ||
    row.status === "shared" ||
    row.status === "remote" ||
    row.source_key?.startsWith("subject:") !== true
      ? null
      : storedOf(row);
  const withoutPrivateReason = Effect.fnUntraced(function* (row: QuestionRow) {
    if (row.status !== "closed" || row.closed_reason === null) return row;
    const shareable = yield* withoutHeldCards(sql, [row]);
    return shareable.length > 0 ? row : { ...row, closed_reason: null };
  }, Effect.mapError(unreadable));
  const remoteId = (environmentId: EnvironmentId, questionId: string) =>
    `remote:${environmentId}:${questionId}`;
  const remoteSince = DateTime.now.pipe(
    Effect.map((at) => DateTime.formatIso(DateTime.subtract(at, { days: 7 }))),
  );
  const subjects: NukoBotChat["Service"]["subjects"] = {
    card: (subjectKey) =>
      subjectHeldSince.pipe(
        Effect.flatMap((since) => findQuestionForSource(sql, subjectKey, since)),
        Effect.mapError(unreadable),
        Effect.map(subjectCardRow),
      ),
    cardById: (questionId) =>
      readQuestion(questionId).pipe(
        Effect.flatMap((row) => (row === null ? Effect.succeed(null) : withoutPrivateReason(row))),
        Effect.map(subjectCardRow),
      ),
    follow: (botThreadId, subjectKey, shared, question) =>
      followUnlocked(botThreadId, subjectKey, shared, question).pipe(oneAtATime(botThreadId)),
    yieldTo: Effect.fn("NukoBotChat.yieldSubject")(function* (questionId, shared) {
      const row = yield* readQuestion(questionId);
      if (row === null || row.status !== "open" || row.source_key?.startsWith("subject:") !== true)
        return false;
      const botThreadId = ThreadId.make(row.bot_thread_id);
      const where = shared.machine === undefined ? "" : ` on ${shared.machine}`;
      return yield* Effect.gen(function* () {
        const closed = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const closed = yield* yieldSubjectCardRow(sql, {
                questionId,
                reason: nukoClip(
                  `${shared.owner}'s card${where} asks ${ownerWords().name} about this`,
                  300,
                ),
                at: yield* now,
                to: shared,
              }).pipe(Effect.mapError(unreadable));
              if (!closed) return false;
              yield* repointSharedRows(sql, questionId, shared).pipe(Effect.mapError(unreadable));
              yield* followUnlocked(botThreadId, row.source_key!, shared, row.question);
              return true;
            }),
          )
          .pipe(Effect.mapError((error) => (isBotChatError(error) ? error : unreadable())));
        if (closed) yield* notify(botThreadId);
        return closed;
      }).pipe(oneAtATime(botThreadId));
    }),
    waiting: listWaitingSharedRows(sql).pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.map(storedOf)),
      Effect.mapError(unreadable),
    ),
    share: (question, card) =>
      now.pipe(
        Effect.flatMap((at) =>
          shareAnswerRow(sql, question.questionId, question.shared?.questionId ?? "", {
            ...card,
            at,
          }),
        ),
        Effect.mapError(unreadable),
      ),
    end: (question) => endFollowedCard(sql, question).pipe(Effect.mapError(unreadable)),
    retire: (questionId) =>
      now.pipe(
        Effect.flatMap((at) =>
          closeQuestionRow(sql, {
            questionId,
            by: "bot",
            reason: ARCHIVED_BOT_REASON,
            at,
          }),
        ),
        Effect.mapError(unreadable),
        Effect.asVoid,
      ),
    refollow: (question, shared) =>
      refollowSharedRow(sql, question.questionId, question.shared?.questionId ?? "", shared).pipe(
        Effect.mapError(unreadable),
      ),
    offered: subjectHeldSince.pipe(
      Effect.flatMap((since) => listOfferedSubjectRows(sql, since).pipe(NodeSqliteClient.readOnly)),
      Effect.flatMap(Effect.forEach(withoutPrivateReason)),
      Effect.map((rows) => rows.map(storedOf)),
      Effect.mapError(unreadable),
    ),
    mirror: Effect.fn("NukoBotChat.mirrorSubject")(function* (there, subjectKey) {
      const at = yield* now;
      yield* upsertRemoteRow(sql, {
        question_id: remoteId(there.environmentId, there.card.questionId),
        source_key: subjectKey,
        created_at: there.card.createdAt,
        offered_at: at,
        card_json: yield* encodeJson(there).pipe(Effect.mapError(unreadable)),
      }).pipe(Effect.mapError(unreadable));
      yield* pruneRemoteRows(sql, yield* remoteSince).pipe(Effect.mapError(unreadable));
    }),
    remote: Effect.fn("NukoBotChat.remoteSubject")(function* (subjectKey) {
      const held = yield* subjectHeldSince;
      const rows = yield* listRemoteRows(sql, subjectKey, yield* remoteSince).pipe(
        Effect.mapError(unreadable),
      );
      const held_: Array<NukoSubjectCardThere> = [];
      for (const row of rows) {
        const there = remoteOf(row);
        if (there === null || row.answered_at === null || row.answered_at < held) continue;
        if (there.card.status === "closed") continue;
        if (there.card.status === "answered" && (there.card.answeredAt ?? "") < held) continue;
        held_.push(there);
      }
      return held_;
    }),
    remoteById: (environmentId, questionId) =>
      readQuestion(remoteId(environmentId, questionId)).pipe(
        Effect.map((row) => (row?.status === "remote" ? (remoteOf(row)?.card ?? null) : null)),
      ),
  };

  const readQuestion = (questionId: string) =>
    findQuestion(sql, questionId).pipe(Effect.mapError(unreadable));

  const recordAnswer: NukoBotChat["Service"]["recordAnswer"] = Effect.fn(
    "NukoBotChat.recordAnswer",
  )(function* (input) {
    const row = yield* readQuestion(input.questionId);
    if (row === null || row.bot_thread_id !== input.threadId) {
      return yield* failure("That question is not this Bot's.");
    }
    if (input.answeredBy !== undefined && isOwnersToDecideRow(row)) {
      return yield* failure(`Only ${ownerWords().name} can answer this card.`);
    }
    if (input.answeredBy !== undefined && row.announce_pending === 1) {
      return yield* failure(
        "That question card is still syncing across linked machines; wait a moment and try again.",
      );
    }
    let answer = normalAnswer(input.answer);
    const optionCount = parseList<NukoBotQuestionOption>(row.options_json).length;
    const picked = "option" in answer ? [answer.option] : "options" in answer ? answer.options : [];
    if (picked.some((option) => option >= optionCount)) {
      return yield* failure("That question has no such option.");
    }
    if ("options" in answer && row.multi_select !== 1) {
      return yield* failure("That question takes one choice.");
    }
    const drafted = draftAnswer(parseDraft(row.draft_json), answer);
    if (typeof drafted === "string") return yield* failure(drafted);
    answer = drafted;
    if (input.answeredBy === undefined)
      yield* withholdIncognitoAnswer(
        sql,
        input.threadId,
        row.question_id,
        "text" in answer ? (answer.text ?? "") : "",
      ).pipe(Effect.mapError(() => failure("Your answer could not be saved. Try again.")));
    const won = yield* recordAnswerRow(
      sql,
      row.question_id,
      answer,
      input.source,
      yield* now,
      input.answeredBy,
    ).pipe(Effect.mapError(() => failure("Your answer could not be saved. Try again.")));
    const after = (yield* readQuestion(input.questionId)) ?? row;
    if (won) yield* notify(input.threadId);
    const stored = parseAnswer(after.answer_json);
    const sameAnswerer =
      (after.answered_by_bot_id ?? null) === (input.answeredBy?.botThreadId ?? null);
    return {
      accepted: won || (sameAnswerer && stored !== null && sameAnswer(stored, answer)),
      question: questionOf(after),
    };
  });

  const dismissQuestion: NukoBotChat["Service"]["dismissQuestion"] = Effect.fn(
    "NukoBotChat.dismissQuestion",
  )(function* (input) {
    const row = yield* readQuestion(input.questionId);
    if (row === null || row.bot_thread_id !== input.threadId) {
      return yield* failure("That question is not this Bot's.");
    }
    yield* withholdIncognitoAnswer(sql, input.threadId, row.question_id, "").pipe(
      Effect.mapError(() => failure("The question could not be dismissed. Try again.")),
    );
    const at = yield* now;
    const closed = yield* closeQuestionRow(sql, {
      questionId: row.question_id,
      by: "owner",
      reason: null,
      at,
    }).pipe(Effect.mapError(() => failure("The question could not be dismissed. Try again.")));
    const after = (yield* readQuestion(input.questionId)) ?? row;
    if (closed) {
      yield* tellBotsOfDismissal(sql, row, at).pipe(Effect.ignoreCause({ log: true }));
      yield* notify(input.threadId);
    }
    return questionOf(after);
  });

  const closeQuestion: NukoBotChat["Service"]["closeQuestion"] = Effect.fn(
    "NukoBotChat.closeQuestion",
  )(function* (input) {
    const row = yield* readQuestion(input.questionId);
    if (row === null || row.bot_thread_id !== input.botThreadId) {
      return yield* failure("That question is not yours.");
    }
    const reason = nukoClip(input.reason.trim(), 300);
    yield* withholdIncognitoAnswer(sql, input.botThreadId, row.question_id, reason).pipe(
      Effect.mapError(() => failure("The question could not be closed.")),
    );
    const closed = yield* closeQuestionRow(sql, {
      questionId: row.question_id,
      by: "bot",
      reason: reason === "" ? null : reason,
      at: yield* now,
    }).pipe(Effect.mapError(() => failure("The question could not be closed.")));
    const after = (yield* readQuestion(input.questionId)) ?? row;
    if (closed) yield* notify(input.botThreadId);
    return { closed, question: questionOf(after) };
  });

  const openQuestions: NukoBotChat["Service"]["openQuestions"] = Effect.fn(
    "NukoBotChat.openQuestions",
  )(function* (botThreadId: ThreadId) {
    const rows = yield* listOpenQuestions(sql, botThreadId).pipe(Effect.mapError(unreadable));
    return rows.map((row) => ({
      questionId: row.question_id,
      question: row.question,
      createdAt: row.created_at,
    }));
  });

  const openQuestionsForBots: NukoBotChat["Service"]["openQuestionsForBots"] = Effect.fn(
    "NukoBotChat.openQuestionsForBots",
  )(function* (botThreadIds: ReadonlyArray<ThreadId>) {
    if (botThreadIds.length === 0) return [];
    const rows = yield* listOpenQuestionsForBots(sql, botThreadIds).pipe(
      Effect.mapError(unreadable),
    );
    return rows
      .map((row) => ({
        questionId: row.question_id,
        botThreadId: ThreadId.make(row.bot_thread_id),
        question: row.question,
        options: parseList<NukoBotQuestionOption>(row.options_json),
        multiSelect: row.multi_select === 1,
        ownerOnly: isOwnersToDecideRow(row),
        createdAt: row.created_at,
      }))
      .filter((card) => !nukoQuestionHoldsSecret(card.question, card.options));
  });

  const readWaiting = Effect.all([
    listQuestionsWaiting(sql),
    listNewestOpenQuestions(sql),
    listFailedQuestions(sql),
  ]).pipe(
    Effect.map(([rows, newest, failed]) => {
      const newestByBot = new Map(newest.map((row) => [row.bot_thread_id, row]));
      return rows.map((row): NukoQuestionsWaiting => {
        const card = newestByBot.get(row.bot_thread_id);
        const failedCards = failed
          .filter(({ bot_thread_id }) => bot_thread_id === row.bot_thread_id)
          .map(({ question_id, question, answered_at }) => ({
            questionId: question_id,
            question,
            answeredAt: answered_at,
          }));
        return {
          threadId: ThreadId.make(row.bot_thread_id),
          count: row.count,
          since: row.since,
          failed: row.failed,
          newest:
            card === undefined
              ? null
              : {
                  questionId: card.question_id,
                  question: card.question,
                  createdAt: card.created_at,
                  ...(card.list_only === 1 ? { listOnly: true } : {}),
                },
          ...(failedCards[0] === undefined
            ? {}
            : {
                failedCard: {
                  questionId: failedCards[0].questionId,
                  question: failedCards[0].question,
                },
                failedCards,
              }),
        };
      });
    }),
    Effect.mapError(unreadable),
  );
  const questionsWaiting: NukoBotChat["Service"]["questionsWaiting"] = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(changed);
      return Stream.concat(Stream.make(null), Stream.fromSubscription(subscription)).pipe(
        Stream.mapEffect(() => readWaiting),
        Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
      );
    }),
  );

  const proposalsWaiting: NukoBotChat["Service"]["proposalsWaiting"] = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(changed);
      return Stream.concat(Stream.make(null), Stream.fromSubscription(subscription)).pipe(
        Stream.mapEffect(() =>
          listOpenProposalsWaiting(sql).pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                botThreadId: row.bot_thread_id,
                proposalId: row.proposal_id,
                createdAt: row.created_at,
              })),
            ),
            Effect.mapError(unreadable),
          ),
        ),
        Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
      );
    }),
  );

  const delivery: NukoBotChat["Service"]["delivery"] = {
    work: Effect.all([
      listUndeliveredQuestions(sql),
      listUnanchoredQuestions(sql),
      listChiefReviewQuestions(sql),
      listNoticesNoLongerInReview(sql),
    ]).pipe(
      Effect.map(([answers, unplaced, chiefReview, noticesNoLongerInReview]) => ({
        answers: answers.map(storedOf),
        unplaced: unplaced.map(storedOf),
        chiefReview: chiefReview.map(storedOf),
        noticesNoLongerInReview,
      })),
      Effect.mapError(unreadable),
    ),
    find: (questionId) =>
      readQuestion(questionId).pipe(Effect.map((row) => (row === null ? null : storedOf(row)))),
    move: (question, from, to) =>
      now.pipe(
        Effect.flatMap((at) =>
          setDeliveryRow(sql, {
            questionId: question.questionId,
            attempt: question.attempt,
            from,
            to,
            at,
          }),
        ),
        Effect.mapError(unreadable),
        Effect.flatMap((moved) => (moved ? notify(question.botThreadId) : Effect.void)),
      ),
    rearm: (question, nextAttempt, from) =>
      now.pipe(
        Effect.flatMap((at) =>
          rearmDeliveryRow(sql, {
            questionId: question.questionId,
            attempt: question.attempt,
            nextAttempt,
            at,
            ...(from === undefined ? {} : { from }),
          }),
        ),
        Effect.mapError(unreadable),
        Effect.flatMap((moved) => (moved ? notify(question.botThreadId) : Effect.void)),
      ),
    openOwnTurn: Effect.fn("NukoBotChat.openOwnTurn")(function* (questionId) {
      const [opened] = yield* openOwnTurnRow(sql, { questionId, at: yield* now }).pipe(
        Effect.mapError(unreadable),
      );
      const row = yield* readQuestion(questionId);
      if (opened !== undefined && row !== null) {
        yield* notify(ThreadId.make(opened.bot_thread_id));
        yield* PubSub.publish(ownTurnHub, storedOf(row));
      }
      return row?.own_turn === 1;
    }),
    place: (question, anchor) =>
      setAnchorRow(sql, {
        questionId: question.questionId,
        askedRunId: question.askedRunId,
        anchor,
      }).pipe(
        Effect.mapError(unreadable),
        Effect.flatMap((moved) => (moved ? notify(question.botThreadId) : Effect.void)),
      ),
    openSourced: listOpenSourcedQuestions(sql).pipe(
      Effect.map((rows) => rows.map(storedOf)),
      Effect.mapError(unreadable),
    ),
    sourceMove: (question, to, from) =>
      setSourceStateRow(sql, question.questionId, to, from).pipe(Effect.mapError(unreadable)),
    mailMove: (question, from, to, record) =>
      setMailStateRow(sql, question.questionId, from, to, record).pipe(
        Effect.mapError(unreadable),
        Effect.tap((moved) => (moved ? notify(question.botThreadId) : Effect.void)),
      ),
    closeSettled: (question, reason) =>
      now.pipe(
        Effect.flatMap((at) =>
          closeQuestionRow(sql, {
            questionId: question.questionId,
            by: "bot",
            reason: nukoClip(reason, 300),
            at,
          }),
        ),
        Effect.mapError(unreadable),
        Effect.tap((closed) => (closed ? notify(question.botThreadId) : Effect.void)),
      ),
  };

  const recordSave: NukoBotChat["Service"]["recordSave"] = Effect.fn("NukoBotChat.recordSave")(
    function* (input) {
      yield* insertSave(sql, {
        save_id: input.saveId,
        bot_thread_id: input.botThreadId,
        created_at: yield* now,
        memory: input.memory,
        text: input.text,
        hindsight_bank: input.hindsightBank ?? null,
        destinations: input.destinations,
        knowledge_id: input.knowledgeId ?? null,
      }).pipe(Effect.mapError(() => failure("The save could not be recorded.")));
      yield* notify(input.botThreadId);
    },
  );

  const engines = BotMemory.memoryEngines(settings);

  const undo: NukoBotChat["Service"]["undo"] = (input) =>
    undoUnlocked(input).pipe(oneAtATime(input.threadId));

  const undoUnlocked = Effect.fn("NukoBotChat.undo")(function* (input: NukoMemoryUndoInput) {
    const row = yield* findSave(sql, input.saveId).pipe(Effect.mapError(unreadable));
    if (row === null || row.bot_thread_id !== input.threadId) {
      return yield* failure("That memory is not this Bot's.");
    }
    if (row.status === "removed") return saveOf(row);
    const next = yield* removeSave(row);
    yield* notify(input.threadId);
    return next;
  });

  const removeSave = Effect.fn("NukoBotChat.removeSave")(function* (row: SaveRow) {
    const saved = {
      saveId: row.save_id,
      bot: ThreadId.make(row.bot_thread_id),
      memory: row.memory,
      text: row.text,
      hindsightBank: row.hindsight_bank ?? undefined,
      hindsightDocument: row.hindsight_document ?? undefined,
    };
    const already = new Set(parseList<EngineName>(row.removed_json));
    const destinations = parseList<EngineName>(row.destinations_json).filter(
      (name) => !already.has(name),
    );
    const results = yield* Effect.forEach(
      destinations,
      (name): Effect.Effect<{ readonly name: EngineName; readonly result: ForgetResult }> => {
        const forget = engines.find((engine) => engine.name === name)?.forget;
        return forget === undefined
          ? Effect.succeed({
              name,
              result: {
                removed: false,
                reason: `${ENGINE_LABELS[name]} is not configured on this server now, so its copy could not be removed.`,
              },
            })
          : forget(saved).pipe(Effect.map((result) => ({ name, result })));
      },
      { concurrency: "unbounded" },
    );
    const removed = [
      ...already,
      ...results.flatMap(({ name, result }) => (result.removed ? [name] : [])),
    ];
    const kept = results.flatMap(({ name, result }) =>
      result.removed ? [] : [{ engine: name, reason: result.reason }],
    );
    const next: NukoMemorySave = {
      saveId: row.save_id,
      status: kept.length === 0 ? "removed" : removed.length === 0 ? "saved" : "partly_removed",
      removed,
      kept,
    };
    yield* withdrawKnowledgeEvidence(sql, {
      evidenceRef: row.save_id,
      knowledgeId: row.knowledge_id ?? undefined,
      reason: "Memory save undone",
    }).pipe(Effect.mapError(unreadable));
    yield* updateSave(sql, row.save_id, next).pipe(Effect.mapError(unreadable));
    if (results.some(({ result }) => result.removed)) {
      invalidateTurnRecallCache(saved.bot, saved.memory);
    }
    if (next.status === "removed") {
      yield* removeMemoryExpiryBySaveId(row.save_id).pipe(Effect.ignoreCause({ log: true }));
      yield* dropRecallPromotionClaim(saved.bot, row.text).pipe(Effect.ignoreCause({ log: true }));
    }
    return next;
  });

  const ruleCopies = makeRuleCopies({
    sql,
    memory,
    hindsightBank: settings.hindsight?.shared,
    destinations: engines.flatMap(({ name, forget }) => (forget === undefined ? [] : [name])),
    removeSave,
  });

  const recordSeen = Effect.fn("NukoBotChat.recordSeen")(function* (
    sessionId: AuthSessionId,
    input: NukoMessageSeenInput,
  ) {
    yield* recordMessageSeen(sql, sessionId, input).pipe(
      Effect.mapError(() => failure("Could not record that the message was seen.")),
    );
  });

  const readLayout = readSidebarLayout(sql).pipe(
    Effect.mapError(() => failure("The sidebar layout could not be read.")),
  );

  const sidebarLayout: NukoBotChat["Service"]["sidebarLayout"] = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(layoutChanged);
      const current = yield* readLayout;
      return Stream.concat(Stream.make(current), Stream.fromSubscription(subscription));
    }),
  );

  const setSidebarLayout = Effect.fn("NukoBotChat.setSidebarLayout")(function* (
    layout: NukoSidebarLayout,
  ) {
    const current = yield* readLayout;
    if (!sidebarLayoutIsNewer(layout, current)) return current ?? layout;
    yield* writeSidebarLayout(sql, layout).pipe(
      Effect.mapError(() => failure("The sidebar layout could not be saved.")),
    );
    yield* PubSub.publish(layoutChanged, layout);
    return layout;
  }, layoutLock.withPermits(1));

  return NukoBotChat.of({
    subscribe,
    sidebarLayout,
    setSidebarLayout,
    propose,
    ask,
    asked: Stream.fromPubSub(askedHub),
    chiefReview: Stream.fromPubSub(chiefReviewHub),
    ownTurns: Stream.fromPubSub(ownTurnHub),
    announce,
    announceStale: Effect.gen(function* () {
      const before = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { minutes: 2 }));
      const rows = yield* listUnannouncedRows(sql, before).pipe(Effect.mapError(unreadable));
      for (const row of rows) yield* announce(row.question_id);
    }),
    escalateToOwner,
    chiefReceived,
    chiefLostNotice,
    findQuestion: Effect.fn("NukoBotChat.findQuestion")(function* (questionId: string) {
      const row = yield* readQuestion(questionId);
      return row === null ? null : askedOf(row);
    }),
    recordAnswer,
    dismissQuestion,
    closeQuestion,
    openQuestions,
    openQuestionsForBots,
    questionsWaiting,
    proposalsWaiting,
    delivery,
    subjects,
    questionState: Effect.fn("NukoBotChat.questionState")(function* (questionId: string) {
      const row = yield* readQuestion(questionId);
      return row === null ? null : questionOf(row);
    }),
    instructionsChanged,
    decide,
    forgetRetiredRules: ruleCopies.forgetRetired,
    newSaveId: newId,
    recordSave,
    undo,
    recordSeen,
  });
});

const configured =
  configuredSettings.hindsight !== undefined ||
  configuredSettings.honcho !== undefined ||
  configuredSettings.graphiti !== undefined;

export const layer = Layer.effect(NukoBotChat, make()).pipe(
  Layer.provide(configured ? BotMemory.layer(configuredSettings) : Layer.empty),
);
