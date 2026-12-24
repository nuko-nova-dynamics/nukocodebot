import {
  type BotAvatarChoice,
  isBotRestartBackgroundWorkNoticeMessage,
  MessageId,
  NUKO_OWNER_QUOTE_MAX_CHARS,
  type NukoAskingRun,
  NukoBotTurn,
  type NukoBotCandidate,
  type NukoBotGroupMeta,
  type NukoOwedTo,
  nukoAgentText,
  nukoIsBot,
  NukoLinkedBot,
  type EnvironmentId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type OrchestrationV2ThreadShell,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { McpSchema } from "effect/ai";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";
import { nukoTakesBack } from "./takesBack.ts";
import { ownerMessageWithholdsMerge } from "./constitution/lineage.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { nukoImageResult } from "./fileRead/imageResult.ts";
import {
  nukoCallArrival,
  nukoCallRun,
  nukoProviderTurnStamp,
  nukoTrackBotCall,
} from "./botCallsInFlight.ts";
import { nukoMachineMcpImages } from "./machineMcp/imageResult.ts";
import { NUKO_BOT_REPLY_NAMESPACE, NukoLinkedBotReplyHolder } from "./botChat/linkedReply.ts";
import { recordTurnObservation } from "./constitution/turnObservations.ts";
import { nukoIsQuestionAnswerMessage } from "./botChat/answerMessage.ts";
import { nukoSubjectOfKey } from "./botChat/askSource.ts";
import { NukoBotChat } from "./botChat/BotChatService.ts";
import { nukoQuestionAnswerQuestionId } from "@t3tools/shared/nuko/chatCards";
import { holdsSecretValue, quotesHoldSecretValue } from "./memory/secrets.ts";
import { renderOwnerText } from "./owner.ts";

type BotTurnThreads = Pick<
  ThreadManagement.ThreadManagementServiceShape,
  "getThreadShell" | "getThreadRecords"
>;

type BotCaller =
  | (NukoBotCandidate<{ readonly enabled?: true; readonly actsForMe?: true | undefined }> & {
      readonly id: ThreadId;
      readonly title: string;
      readonly groupedUnderThreadId?: ThreadId | null | undefined;
    })
  | undefined;

type BotTurnSource = {
  readonly nukoBotTurn?: NukoBotTurn;
  readonly nukoAskingRuns?: ReadonlyArray<NukoAskingRun>;
};

const botName = (caller: NonNullable<BotCaller>) => caller.title.slice(0, 200);

/** A Bot's call the server cannot tie to one of its runs: it is the Bot's, and nothing more. */
export const nukoUnattestedBotTurn = (bot: string): NukoBotTurn => ({
  bot: bot.slice(0, 200),
  unattested: true,
});

/**
 * A Bot's choice to quote the owner to a worker (t3_thread_launch and t3_thread_send's
 * `includeOwnerMessage`). True quotes the turn his own message started, or from a later turn
 * carries his latest turn's words; otherwise the worker gets only the line, as before.
 */
export interface NukoOwnerQuoteChoice {
  readonly includeOwnerMessage?: boolean | undefined;
  readonly inGroup?: boolean;
  readonly needsAnswer?: boolean | undefined;
}

/** How long after the owner's own message a Bot may carry it to a worker from a later turn. */
const NUKO_OWNER_CARRY_WINDOW_MS = 30 * 60_000;
/** Enough of the Bot's newest user messages to reach the owner's latest across a busy half hour. */
const OWNER_CARRY_SCAN_LIMIT = 64;
const SINCE_ANSWER_SCAN_LIMIT = 256;

/**
 * the owner's messages as one verbatim quote, or nothing when it is empty, too long or shows a secret.
 * `cardAnswer`: one is his answer to the Bot's card, whose text quotes the card he answered.
 */
const ownerQuote = (
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): { readonly text: string; readonly cardAnswer: boolean } | undefined => {
  const text = messages
    .map((message) => message.text.trim())
    .filter((part) => part !== "")
    .join("\n\n");
  if (
    text === "" ||
    text.length > NUKO_OWNER_QUOTE_MAX_CHARS ||
    holdsSecretValue(text) ||
    quotesHoldSecretValue(text)
  )
    return undefined;
  return { text, cardAnswer: messages.some((message) => nukoIsQuestionAnswerMessage(message.id)) };
};

export const cardSubjectOf = Effect.fn("Nuko.cardSubjectOf")(function* (
  message: Pick<OrchestrationV2ConversationMessage, "id">,
) {
  const chat = yield* Effect.serviceOption(NukoBotChat);
  const questionId = nukoQuestionAnswerQuestionId(message.id);
  if (Option.isNone(chat) || questionId === null) return undefined;
  const card = yield* chat.value.delivery.find(questionId).pipe(Effect.orElseSucceed(() => null));
  return card?.subjectKey == null ? undefined : nukoSubjectOfKey(card.subjectKey);
});

/**
 * When the owner answered the card a card-answer message carries, from the card itself: a resend of the
 * answer is a new message. Without the card store (some tests), the message's own time.
 */
export const cardAnsweredAt = Effect.fn("Nuko.cardAnsweredAt")(function* (
  threadId: ThreadId,
  message: OrchestrationV2ConversationMessage,
) {
  const chat = yield* Effect.serviceOption(NukoBotChat);
  if (Option.isNone(chat)) return DateTime.toEpochMillis(message.createdAt);
  const questionId = nukoQuestionAnswerQuestionId(message.id);
  if (questionId === null) return undefined;
  const card = yield* chat.value.delivery.find(questionId).pipe(Effect.orElseSucceed(() => null));
  // A shared copy records when this Bot picked the answer up, and a dismissal rewrites the time.
  if (
    card === null ||
    card.botThreadId !== threadId ||
    card.answer === null ||
    card.closed ||
    card.shared !== null ||
    card.answeredAt === null
  )
    return undefined;
  const at = Date.parse(card.answeredAt);
  return Number.isNaN(at) ? undefined : at;
});

/**
 * For a Bot's call from a turn the owner did not start: his answer to the Bot's card, with his other
 * messages in the turn it started, when they are still his latest word to the Bot. His latest
 * message must be recent and belong to that turn, which must have started before the call; a
 * steer of his into another turn, or a chat message, never carries.
 */
const carriedOwnerQuote = Effect.fn("Nuko.carriedOwnerQuote")(function* (
  threads: BotTurnThreads,
  threadId: ThreadId,
  call: { readonly id: RunId; readonly enteredAt: number },
) {
  const recent = yield* threads
    .getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user"],
      recentMessageLimit: OWNER_CARRY_SCAN_LIMIT,
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  const latest = recent?.messages
    .filter(
      (message) =>
        message.threadId === threadId &&
        message.role === "user" &&
        before(message, call.enteredAt) &&
        nukoIsOwnerMessage(message),
    )
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
    )
    .at(-1);
  if (latest === undefined || latest.runId === null || latest.runId === call.id) return undefined;
  const runId = latest.runId;
  const records = yield* threads
    .getThreadRecords(threadId, ["runs", "messages"], {
      runIds: [runId],
      messageRunIds: [runId],
      messageRoles: ["user"],
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  const run = records?.runs.find((candidate) => candidate.id === runId);
  const messages = (records?.messages ?? []).filter(
    (message) => message.threadId === threadId && message.runId === runId,
  );
  const starter = messages.find((message) => message.id === run?.userMessageId);
  if (
    run?.startedAt == null ||
    DateTime.toEpochMillis(run.startedAt) > call.enteredAt ||
    starter === undefined ||
    !nukoIsOwnerMessage(starter) ||
    !nukoIsQuestionAnswerMessage(starter.id)
  )
    return undefined;
  const since = yield* wordsSinceAnswer(threads, threadId, starter, call.enteredAt, "always").pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (
    since === undefined ||
    since.takenBack ||
    (since.ownTurn && since.said.some((message) => message.runId !== runId))
  )
    return undefined;
  // The window runs from when he answered: neither a later steer nor a resend renews it.
  const answeredAt = yield* cardAnsweredAt(threadId, starter);
  if (answeredAt === undefined || answeredAt < call.enteredAt - NUKO_OWNER_CARRY_WINDOW_MS)
    return undefined;
  const quote = ownerQuote(
    messages
      .filter((message) => nukoIsOwnerMessage(message) && before(message, call.enteredAt))
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
      ),
  );
  return quote === undefined ? undefined : { ...quote, answer: starter };
});

const ownerFields = (quote: { readonly text: string; readonly cardAnswer: boolean }) => ({
  ownerMessage: quote.text,
  ...(quote.cardAnswer ? { ownerCardAnswer: true as const } : {}),
});

/**
 * The provenance of a Bot's call, from server state alone: which Bot, whether the owner's standing
 * grant covers this target (`worker`), and the run his own message started, when the call came
 * from that run while it is still the active one. A worker also gets his own words: the turn's,
 * or, when the Bot asks (`includeOwnerMessage: true`) from a later turn, his latest turn's.
 */
export const nukoBotTurn = Effect.fn("Nuko.botTurn")(function* (
  threads: BotTurnThreads,
  caller: BotCaller,
  worker = true,
  choice?: NukoOwnerQuoteChoice,
): Effect.fn.Return<BotTurnSource> {
  if (!nukoIsBot(caller, true)) return {};
  const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  const captured = scope._tag === "Some" ? scope.value.nukoCallerRun : undefined;
  const turn = captured == null ? undefined : yield* nukoAttestedTurn(threads, caller.id, captured);
  const attested =
    turn !== undefined &&
    captured != null &&
    (yield* activeRun(threads, caller.id)) === captured.id;
  const quoting = attested && worker && choice?.includeOwnerMessage === true;
  const turnWords =
    quoting && turn.starter !== undefined
      ? ownerQuote([turn.starter, ...turn.approvingSteers])
      : undefined;
  // Carry only from a turn with no word of the owner's in it: a steer of his here is newer.
  const carriedWords =
    quoting && turn.starter === undefined && !turn.someByOwner
      ? yield* carriedOwnerQuote(threads, caller.id, captured)
      : undefined;
  if (quoting && !turn.byOwner) yield* nukoOpenAnswersOwnTurn(threads, caller.id, captured);
  // The quote is read across turns, so the call must still be in the run it arrived in.
  const stillAttested =
    carriedWords === undefined || (yield* activeRun(threads, caller.id)) === captured?.id;
  return {
    nukoBotTurn: {
      bot: botName(caller),
      ...(worker && nukoIsBot(caller) && caller.botConfig.actsForMe === true
        ? { actsForMe: true as const }
        : {}),
      ...(attested && turn.starter !== undefined ? { personRunId: turn.runId } : {}),
      ...(attested && turn.byOwner ? { personOnly: true as const } : {}),
      ...(attested ? {} : { unattested: true as const }),
      ...(turnWords === undefined ? {} : ownerFields(turnWords)),
      ...(carriedWords === undefined || !stillAttested
        ? {}
        : { ...ownerFields(carriedWords), ownerCarried: true as const }),
    },
  };
});

export const nukoCopyBotTurn = (source: {
  readonly nukoBotTurn?: NukoBotTurn | undefined;
  readonly nukoBotGroup?: NukoBotGroupMeta | undefined;
  readonly nukoSenderDevice?: string | undefined;
  readonly nukoAnswerBy?: "reply" | "tool" | undefined;
  readonly nukoOwnWorker?: true | undefined;
  readonly nukoNeedsAnswer?: boolean | undefined;
  readonly nukoOwedTo?: NukoOwedTo | undefined;
  readonly nukoAskingRuns?: ReadonlyArray<NukoAskingRun> | undefined;
}): {
  readonly nukoBotTurn?: NukoBotTurn;
  readonly nukoBotGroup?: NukoBotGroupMeta;
  readonly nukoSenderDevice?: string;
  readonly nukoAnswerBy?: "reply" | "tool";
  readonly nukoOwnWorker?: true;
  readonly nukoNeedsAnswer?: boolean;
  readonly nukoOwedTo?: NukoOwedTo;
  readonly nukoAskingRuns?: ReadonlyArray<NukoAskingRun>;
} => ({
  ...(source.nukoBotTurn === undefined ? {} : { nukoBotTurn: source.nukoBotTurn }),
  ...(source.nukoBotGroup === undefined ? {} : { nukoBotGroup: source.nukoBotGroup }),
  ...(source.nukoSenderDevice === undefined ? {} : { nukoSenderDevice: source.nukoSenderDevice }),
  ...(source.nukoAnswerBy === undefined ? {} : { nukoAnswerBy: source.nukoAnswerBy }),
  ...(source.nukoOwnWorker === undefined ? {} : { nukoOwnWorker: source.nukoOwnWorker }),
  ...(source.nukoNeedsAnswer === undefined ? {} : { nukoNeedsAnswer: source.nukoNeedsAnswer }),
  ...(source.nukoOwedTo === undefined ? {} : { nukoOwedTo: source.nukoOwedTo }),
  ...(source.nukoAskingRuns === undefined ? {} : { nukoAskingRuns: source.nukoAskingRuns }),
});

export const nukoLinkedWorkerOrigin = (
  client: McpInvocationContext.McpInvocationScope["client"],
) => {
  const sender = client?.senderThread;
  if (client?.linked !== true || client.peerEnvironmentId === undefined) return {};
  return {
    nukoOriginEnvironmentId: client.peerEnvironmentId,
    ...((sender?.nukoBotTurn !== undefined || sender?.nukoBot !== undefined) &&
    sender.environmentId === client.peerEnvironmentId
      ? { nukoBotThreadId: sender.threadId }
      : {}),
  };
};

type WorkerTarget = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "linkOrigin"
  | "createdBy"
  | "creationSource"
  | "botConfig"
  | "groupedUnderThreadId"
  | "lineage"
>;

export const nukoIsLinkedWorker = Effect.fn("Nuko.isLinkedWorker")(function* (
  threads: BotTurnThreads,
  worker: WorkerTarget,
  scope: McpInvocationContext.McpInvocationScope,
) {
  const client = scope.client;
  const sender = client?.senderThread;
  if (
    client?.linked !== true ||
    sender === undefined ||
    sender.environmentId !== client.peerEnvironmentId ||
    worker.linkOrigin?.sessionId !== client.sessionId ||
    worker.createdBy !== "agent" ||
    worker.creationSource !== "mcp" ||
    nukoIsBot(worker, true)
  )
    return false;
  if (worker.linkOrigin.nukoBotThreadId !== undefined)
    return worker.linkOrigin.nukoBotThreadId === sender.threadId;
  // A linked launch uses the same command ID for the thread and its initial message.
  const id = MessageId.make(worker.id);
  const records = yield* threads
    .getThreadRecords(worker.id, ["messages"], {
      messageIds: [id],
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  const launch = records?.messages.find((message) => message.id === id);
  return (
    launch?.linkedSender?.threadId === sender.threadId &&
    launch.linkedSender.environmentId === sender.environmentId &&
    (launch.linkedSender.nukoBotTurn !== undefined ||
      launch.linkedSender.nukoBotTurnNote !== undefined)
  );
});

const askingRunsOf = Effect.fn("Nuko.askingRunsOf")(
  function* (threads: BotTurnThreads, caller: BotCaller, target: WorkerTarget | undefined) {
    if (target === undefined || !nukoIsBot(target, true)) return [];
    if (!nukoIsBot(caller, true) || caller.id === target.id) return [];
    const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    const runId =
      (scope._tag === "Some" ? scope.value.nukoCallerRun?.id : undefined) ??
      (yield* activeRun(threads, caller.id));
    if (runId == null) return [];
    const { runs } = yield* threads.getThreadRecords(caller.id, ["runs"], { runIds: [runId] });
    const waiting = runs.find((run) => run.id === runId)?.nukoAskingRuns ?? [];
    return [
      { botThreadId: caller.id, originRunId: runId },
      ...waiting.filter((asking) => asking.botThreadId === target.id),
    ];
  },
  Effect.orElseSucceed((): ReadonlyArray<NukoAskingRun> => []),
);

const incomingBotTurn = Effect.fn("Nuko.incomingBotTurn")(function* (
  threads: BotTurnThreads,
  caller: BotCaller,
  linkedSender: OrchestrationV2LinkedSender | undefined,
  target?: WorkerTarget,
  choice?: NukoOwnerQuoteChoice,
): Effect.fn.Return<BotTurnSource & { readonly linkedSender?: OrchestrationV2LinkedSender }> {
  if (linkedSender === undefined)
    return yield* nukoBotTurn(
      threads,
      caller,
      target === undefined ||
        (!nukoIsBot(target, true) &&
          (target.groupedUnderThreadId === caller?.id ||
            (target.lineage.relationshipToParent === "subagent" &&
              target.lineage.parentThreadId === caller?.id))),
      choice,
    );
  const turn = linkedSender.nukoBotTurn;
  if (turn === undefined) return {};
  if (target === undefined) return { nukoBotTurn: turn, linkedSender };
  const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  if (scope._tag === "Some" && (yield* nukoIsLinkedWorker(threads, target, scope.value)))
    return { nukoBotTurn: turn, linkedSender };
  // the owner's standing grant and his quoted words go only to the Bot's own workers, as they do on
  // the Bot's server.
  const {
    actsForMe: _grant,
    ownerMessage: _words,
    ownerCarried: _carried,
    ownerCardAnswer: _card,
    ...request
  } = turn;
  return { nukoBotTurn: request, linkedSender: { ...linkedSender, nukoBotTurn: request } };
});

export const nukoClosingTextFields = Effect.fn("Nuko.closingTextFields")(function* (
  caller: BotCaller,
  linkedSender: OrchestrationV2LinkedSender | undefined,
  target: WorkerTarget | undefined,
): Effect.fn.Return<{ readonly nukoAnswerBy?: "reply"; readonly nukoOwnWorker?: true }> {
  if (!nukoIsBot(target)) return {};
  if (linkedSender === undefined) {
    if (caller === undefined || caller.id === target.id) return {};
    if (caller.groupedUnderThreadId !== target.id) return { nukoAnswerBy: "reply" };
    return nukoIsBot(caller) ? {} : { nukoOwnWorker: true };
  }
  if (linkedSender.nukoBot !== undefined) return {};
  const { ownsLinkedWorker } = yield* NukoLinkedBotReplyHolder;
  const own = yield* (
    ownsLinkedWorker?.(target.id, linkedSender.environmentId, linkedSender.threadId) ??
    Effect.succeed(false)
  );
  return own ? { nukoOwnWorker: true } : { nukoAnswerBy: "reply" };
});

export const nukoIncomingBotTurn = Effect.fnUntraced(function* (
  ...args: Parameters<typeof incomingBotTurn>
) {
  const [threads, caller, linkedSender, target, choice] = args;
  const noAnswer = choice?.needsAnswer === false && nukoIsBot(target);
  const asking = choice?.inGroup === true ? [] : yield* askingRunsOf(threads, caller, target);
  const askingRuns = noAnswer
    ? asking.filter(({ botThreadId }) => botThreadId === target?.id)
    : asking;
  return {
    ...(yield* incomingBotTurn(...args)),
    ...(askingRuns.length === 0 ? {} : { nukoAskingRuns: askingRuns }),
    ...(choice?.needsAnswer === undefined || !nukoIsBot(target)
      ? {}
      : { nukoNeedsAnswer: choice.needsAnswer }),
    ...(noAnswer ? {} : yield* nukoClosingTextFields(caller, linkedSender, target)),
  };
});

export const nukoAgentPrompt = (
  caller: BotCaller,
  linkedSender: OrchestrationV2LinkedSender | undefined,
  text: string,
  target?: WorkerTarget,
  choice?: NukoOwnerQuoteChoice,
) =>
  Effect.service(ThreadManagement.ThreadManagementService).pipe(
    Effect.flatMap((threads) => nukoIncomingBotTurn(threads, caller, linkedSender, target, choice)),
    Effect.map((turn) => ({
      ...turn,
      text: nukoAgentText(text),
    })),
  );

export const nukoForwardBotTurn = Effect.fn("Nuko.forwardBotTurn")(function* (
  threads: BotTurnThreads,
  caller: BotCaller,
  tool: string,
  args?: Readonly<Record<string, unknown>>,
  scope?: Pick<McpInvocationContext.McpInvocationScope, "requestNamespace">,
): Effect.fn.Return<BotTurnSource> {
  if (!nukoIsBot(caller, true)) return {};
  // An automatic answer is the Bot's text, not a turn of its, so it carries no standing authority.
  if (scope?.requestNamespace.startsWith(NUKO_BOT_REPLY_NAMESPACE) === true) return {};
  if (tool === "t3_thread_launch" || tool === "t3_thread_send")
    return yield* nukoBotTurn(threads, caller, true, {
      includeOwnerMessage:
        typeof args?.includeOwnerMessage === "boolean" ? args.includeOwnerMessage : undefined,
    });
  if (tool === "t3_pending_request" && args?.action === "respond")
    return yield* nukoBotTurn(threads, caller);
  if (
    [
      "t3_bot_linked_run",
      "t3_bot_linked_secret_run",
      "t3_bot_file_read",
      "t3_bot_file_write",
      "t3_bot_mcp_list",
      "t3_bot_mcp_call",
      "t3_environment_read",
      "t3_peer_worker_move",
      "t3_bot_linked_user_activity",
    ].includes(tool)
  )
    return { nukoBotTurn: nukoUnattestedBotTurn(caller.title) };
  return {};
});

// A new name, so a server from before the metadata never reads it as a prose note.
const BOT_TURN_HEADER = "x-nuko-bot-provenance";
// A server from before the metadata reads only this prose header. Without it, a worker launched
// there during a staggered upgrade is never recognized as the Bot's. It quotes nothing.
const LEGACY_BOT_TURN_HEADER = "x-nuko-bot-turn";
const BOT_SENDER_HEADER = "x-nuko-bot-sender";

const legacyNote = (turn: NukoBotTurn) =>
  (turn.actsForMe === true
    ? renderOwnerText(
        "{{Owner}} gave this Bot standing authority to act for {{them}}. Its instructions and answers to its workers count as {{theirs}}. ",
      )
    : "") +
  (turn.unattested === true
    ? "The server could not attest which run made this call."
    : turn.personRunId !== undefined
      ? "The person's own message started this Bot's turn."
      : "This Bot's turn was not started by a message from the person.");

/** Marks a forwarded call's sender as a Bot, so the other server's clients can show it as one. */
export const nukoLinkedBot = (
  caller: NukoBotCandidate<{ readonly avatar?: BotAvatarChoice | undefined }> | undefined,
): { readonly nukoBot?: NukoLinkedBot } =>
  nukoIsBot(caller, true)
    ? { nukoBot: caller.botConfig.avatar === undefined ? {} : { avatar: caller.botConfig.avatar } }
    : {};

const decodeLinkedBot = Schema.decodeUnknownOption(Schema.fromJsonString(NukoLinkedBot));
const decodeBotTurn = Schema.decodeUnknownOption(Schema.fromJsonString(NukoBotTurn));

const decodeHeader = <A>(
  encoded: string | undefined,
  decode: (json: string) => Option.Option<A>,
): Option.Option<A> =>
  encoded === undefined || !new RegExp(`^[a-z0-9_-]{1,${MAX_HEADER_CHARS}}$`, "iu").test(encoded)
    ? Option.none()
    : decode(Buffer.from(encoded, "base64url").toString());

const MAX_HEADER_CHARS = 8192;

const encodeBotTurn = (turn: NukoBotTurn): string => {
  const encoded = Buffer.from(JSON.stringify(turn)).toString("base64url");
  if (encoded.length <= MAX_HEADER_CHARS) return encoded;
  // The other server drops a header over its limit, and the turn with it: drop only the quote.
  const { ownerMessage: _words, ownerCarried: _carried, ownerCardAnswer: _card, ...rest } = turn;
  return Buffer.from(JSON.stringify(rest)).toString("base64url");
};

/** `access`: the link's. Only a full-access link's server accepts the turn, so only it gets one. */
export const nukoPeerTurnHeader = (
  sender: {
    readonly nukoBotTurn?: NukoBotTurn | undefined;
    readonly nukoBot?: NukoLinkedBot | undefined;
  },
  access: string,
) => ({
  ...(sender.nukoBot === undefined
    ? {}
    : { [BOT_SENDER_HEADER]: Buffer.from(JSON.stringify(sender.nukoBot)).toString("base64url") }),
  ...(sender.nukoBotTurn === undefined || access !== "full-access"
    ? {}
    : {
        [BOT_TURN_HEADER]: encodeBotTurn(sender.nukoBotTurn),
        [LEGACY_BOT_TURN_HEADER]: Buffer.from(legacyNote(sender.nukoBotTurn)).toString("base64url"),
      }),
});

export function nukoReadPeerTurnHeader(
  headers: Readonly<Record<string, string | undefined>>,
  access: string,
  environmentId: EnvironmentId | undefined,
  title: string,
) {
  // Whether the sender is a Bot only changes how clients show its message, so any link may say it.
  const linkedBot = decodeHeader(headers[BOT_SENDER_HEADER], decodeLinkedBot);
  const bot = Option.isSome(linkedBot) ? { nukoBot: linkedBot.value } : {};
  if (access !== "full-access" || environmentId === undefined) return bot;
  const turn = decodeHeader(headers[BOT_TURN_HEADER], decodeBotTurn);
  if (Option.isSome(turn)) return { ...bot, nukoBotTurn: turn.value };
  // A server from before the metadata sends only prose. It shows the call is its Bot's, and
  // nothing more: prose never carries the owner's authority.
  const legacy = decodeHeader(headers[LEGACY_BOT_TURN_HEADER], Option.some);
  return Option.isSome(legacy) ? { ...bot, nukoBotTurn: nukoUnattestedBotTurn(title) } : bot;
}

export function nukoWithoutBotTurn<T extends object>(input: T): T {
  if (
    !("nukoBotTurn" in input) &&
    !("nukoBotGroup" in input) &&
    !("nukoAnswerBy" in input) &&
    !("nukoOwnWorker" in input) &&
    !("nukoNeedsAnswer" in input) &&
    !("nukoOwedTo" in input) &&
    !("nukoAskingRuns" in input)
  )
    return input;
  const {
    nukoBotTurn: _turn,
    nukoBotGroup: _group,
    nukoAnswerBy: _answerBy,
    nukoOwnWorker: _ownWorker,
    nukoNeedsAnswer: _needsAnswer,
    nukoOwedTo: _owedTo,
    nukoAskingRuns: _askingRuns,
    ...rest
  } = input as T & {
    nukoBotTurn?: unknown;
    nukoBotGroup?: unknown;
    nukoAnswerBy?: unknown;
    nukoOwnWorker?: unknown;
    nukoNeedsAnswer?: unknown;
    nukoOwedTo?: unknown;
    nukoAskingRuns?: unknown;
  };
  return rest as T;
}

const activeRun = (threads: BotTurnThreads, id: ThreadId) =>
  threads.getThreadShell(id).pipe(
    Effect.map((shell) => shell?.activeRunId),
    Effect.orElseSucceed(() => undefined),
  );

const before = (message: { readonly createdAt: DateTime.Utc }, time: number) =>
  DateTime.toEpochMillis(message.createdAt) < time;

/**
 * A direct local MCP message from another Bot whose server-attested turn was started by the owner's
 * own message. Excludes linked relays, Bot group chats, wakes, and unattested sends.
 */
const nukoIsAttestedOwnerBotMessage = (
  message: Pick<
    OrchestrationV2ConversationMessage,
    | "createdBy"
    | "creationSource"
    | "scheduledTaskId"
    | "notification"
    | "delegatedCompletion"
    | "senderThreadId"
    | "linkedSender"
    | "nukoBotGroup"
    | "nukoBotTurn"
    | "context"
  >,
): message is typeof message & { readonly senderThreadId: ThreadId } =>
  message.createdBy === "agent" &&
  message.creationSource === "mcp" &&
  message.scheduledTaskId === undefined &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined &&
  message.context?.guest === undefined &&
  message.linkedSender === undefined &&
  message.nukoBotGroup === undefined &&
  message.senderThreadId !== undefined &&
  message.nukoBotTurn !== undefined &&
  message.nukoBotTurn.unattested !== true &&
  message.nukoBotTurn.personRunId !== undefined &&
  message.nukoBotTurn.personOnly === true;

/**
 * Status-only server notices that may arrive in-band during an active turn (a delegated completion
 * notice or a system notification without peer-authored reply content). Peer Bot reply bodies
 * (`nuko-bot-reply:...`), MCP messages, guest messages, and group messages never qualify.
 */
export const isServerNoticeMessage = (
  message: Pick<
    OrchestrationV2ConversationMessage,
    | "id"
    | "createdBy"
    | "creationSource"
    | "scheduledTaskId"
    | "senderThreadId"
    | "notification"
    | "delegatedCompletion"
    | "linkedSender"
    | "nukoBotGroup"
    | "context"
  >,
): boolean =>
  message.creationSource === "server" &&
  (message.createdBy === "agent" || message.createdBy === "system") &&
  message.scheduledTaskId === undefined &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined &&
  message.nukoBotGroup === undefined &&
  message.context?.guest === undefined &&
  !message.id.startsWith("nuko-bot-reply:") &&
  (message.delegatedCompletion !== undefined || message.notification !== undefined);

/** A message Nuko or the provider wrote to wake the Bot, never one a person, routine or other Bot sent. */
const isWakeMessage = (message: OrchestrationV2ConversationMessage) =>
  (message.creationSource === "server" || message.creationSource === "provider") &&
  message.createdBy !== "user" &&
  message.scheduledTaskId === undefined &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined &&
  message.nukoBotGroup === undefined &&
  message.context?.guest === undefined;

/** The run that launched the app-owned tasks whose completions are every message here. */
const delegatedFrom = (messages: ReadonlyArray<OrchestrationV2ConversationMessage>) => {
  const runs = new Set(messages.map((message) => message.delegatedCompletion?.parentRunId));
  const [only] = runs;
  return runs.size === 1 ? only : undefined;
};

const MAX_ATTESTED_CONTINUATION_HOPS = 20;

type Input = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;

const wordsSinceAnswer = Effect.fn("Nuko.wordsSinceAnswer")(function* (
  threads: BotTurnThreads,
  threadId: ThreadId,
  answer: OrchestrationV2ConversationMessage,
  enteredAt: number,
  asks: "always" | "in its own turn",
) {
  const chat = Option.getOrUndefined(yield* Effect.serviceOption(NukoBotChat));
  const cardOf = Effect.fnUntraced(function* (message: OrchestrationV2ConversationMessage) {
    const questionId = nukoQuestionAnswerQuestionId(message.id);
    return questionId === null || chat === undefined ? null : yield* chat.delivery.find(questionId);
  });
  const card = yield* cardOf(answer);
  const ownTurn = card?.ownTurn === true;
  if (asks === "in its own turn" && !ownTurn) return { said: [], takenBack: false, ownTurn };
  const answeredAt =
    card === null
      ? DateTime.toEpochMillis(answer.createdAt)
      : Date.parse(card.answeredAt ?? "unknown");
  if (Number.isNaN(answeredAt)) return undefined;
  const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
    messageRoles: ["user"],
    recentMessageLimit: SINCE_ANSWER_SCAN_LIMIT,
  });
  if (
    messages.length >= SINCE_ANSWER_SCAN_LIMIT &&
    !messages.some((message) => before(message, answeredAt))
  )
    return undefined;
  const questionId = nukoQuestionAnswerQuestionId(answer.id);
  const written = messages
    .filter(
      (message) =>
        message.threadId === threadId &&
        nukoIsOwnerMessage(message) &&
        nukoQuestionAnswerQuestionId(message.id) !== questionId &&
        !before(message, answeredAt) &&
        before(message, enteredAt),
    )
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
    );
  const said = yield* Effect.filter(written, (message) =>
    Effect.map(
      cardOf(message),
      (other) =>
        card?.subjectKey == null ||
        other?.subjectKey == null ||
        other.subjectKey === card.subjectKey,
    ),
  );
  return { said, takenBack: said.some(nukoTakesBack), ownTurn };
});

const waitingHolds = Effect.fn("Nuko.waitingHolds")(function* (
  threads: BotTurnThreads,
  threadId: ThreadId,
  enteredAt: number,
) {
  const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
    runStatuses: ["queued"],
  });
  const ids = runs.filter((run) => run.status === "queued").map((run) => run.userMessageId);
  if (ids.length === 0) return [];
  const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
    messageIds: ids,
  });
  return messages.filter(
    (message) =>
      ids.includes(message.id) &&
      nukoIsOwnerMessage(message) &&
      before(message, enteredAt) &&
      ownerMessageWithholdsMerge(message.text),
  );
});

const trustedContinuationSourceRunId = (
  run: Pick<
    OrchestrationV2Run,
    | "restartContinuationOfRunId"
    | "restartBackgroundWorkOnly"
    | "usageLimitContinuationOfRunId"
    | "manualContinuationOfRunId"
  >,
  message: OrchestrationV2ConversationMessage | undefined,
): RunId | undefined => {
  if (
    message === undefined ||
    message.scheduledTaskId !== undefined ||
    message.senderThreadId !== undefined ||
    message.linkedSender !== undefined ||
    message.nukoBotGroup !== undefined ||
    message.context?.guest !== undefined
  ) {
    return undefined;
  }
  const isServerAgentPrompt = message.createdBy === "agent" && message.creationSource === "server";
  if (
    run.restartContinuationOfRunId !== undefined &&
    run.restartBackgroundWorkOnly !== true &&
    isServerAgentPrompt &&
    message.id === `message:restart-continuation:${run.restartContinuationOfRunId}` &&
    !isBotRestartBackgroundWorkNoticeMessage(message)
  ) {
    return run.restartContinuationOfRunId;
  }
  if (
    run.usageLimitContinuationOfRunId !== undefined &&
    isServerAgentPrompt &&
    message.id.startsWith("limit-resume:")
  ) {
    return run.usageLimitContinuationOfRunId;
  }
  if (
    run.manualContinuationOfRunId !== undefined &&
    message.id === `nuko-backup:${run.manualContinuationOfRunId}` &&
    ((message.creationSource === "server" &&
      (message.createdBy === "agent" || message.createdBy === "system")) ||
      (message.createdBy === "user" && message.creationSource !== "server"))
  ) {
    return run.manualContinuationOfRunId;
  }
  return undefined;
};

/**
 * The one attestation for a Bot's call. The call carries the run its provider had taken when it
 * arrived (nukoCaptureWithThreads); this reads that run only while it is still the active one, so a call
 * that straddles a turn change gets nothing. Provider MCP clients live for the whole session, so
 * the arrival stamp is the only link from a call to its run.
 */
export const nukoAttestedTurn = Effect.fn("Nuko.attestedTurn")(function* (
  threads: BotTurnThreads,
  threadId: ThreadId,
  call: { readonly id: RunId; readonly enteredAt: number },
) {
  const runId = call.id;
  const enteredAt = call.enteredAt;
  if ((yield* activeRun(threads, threadId)) !== runId) return undefined;
  const result = yield* threads
    .getThreadRecords(threadId, ["runs", "messages", "turnItems"], {
      // The active run stays in reach behind a deep queue of newer runs.
      latestRunLimit: 16,
      runStatuses: ["preparing", "starting", "running"],
      messageRunIds: [runId],
      messageRoles: ["user", "assistant"],
      turnItemRunId: runId,
      turnItemTypes: ["user_message"],
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  const run = result?.runs.find((candidate) => candidate.id === runId);
  if (run == null || run.startedAt == null || result === undefined) return undefined;
  const previous = result.runs
    .filter((candidate) => candidate.ordinal < run.ordinal)
    .findLast((candidate) => candidate.startedAt !== null || candidate.completedAt !== null);
  const inputs = result.turnItems
    .filter((item) => item.type === "user_message")
    .toSorted((left, right) => left.ordinal - right.ordinal);
  // Server restart continuations emit a `notification` turn item rather than a `user_message`
  // turn item, so fall back to `run.userMessageId` when no starter user_message item exists.
  const starterId =
    inputs.find((item) => item.inputIntent === "turn_start" || item.inputIntent === "queued_turn")
      ?.messageId ?? run.userMessageId;
  const userMessages = result.messages.filter(
    (message) =>
      message.threadId === threadId && message.runId === runId && message.role === "user",
  );
  const messages = new Map(userMessages.map((message) => [message.id, message]));
  let original = starterId === undefined ? undefined : messages.get(starterId);
  let effectiveUserMessages: Array<OrchestrationV2ConversationMessage> = userMessages;
  const steers: Array<OrchestrationV2ConversationMessage> = [];
  const read: Array<Input> = [...inputs];
  // A server continuation (restart, usage-limit, or backup retry) resumes the interrupted turn:
  // walk back trusted continuation links to recover the original starter and verify that every
  // non-continuation message across the chain came from the owner (or the same attested Bot).
  let cursorId = trustedContinuationSourceRunId(run, original);
  if (cursorId !== undefined) {
    const continuationMessageIds = new Set<string>([original!.id]);
    const chainUserMessages: Array<OrchestrationV2ConversationMessage> = [];
    const chainSteers: Array<OrchestrationV2ConversationMessage> = [];
    const visited = new Set<RunId>([run.id]);
    let resolvedStarter: OrchestrationV2ConversationMessage | undefined;
    let hops = 0;
    while (
      cursorId !== undefined &&
      !visited.has(cursorId) &&
      hops < MAX_ATTESTED_CONTINUATION_HOPS
    ) {
      visited.add(cursorId);
      hops += 1;
      const ancestorId: RunId = cursorId;
      const ancestorRecords = yield* threads
        .getThreadRecords(threadId, ["runs", "messages", "turnItems"], {
          runIds: [ancestorId],
          messageRunIds: [ancestorId],
          messageRoles: ["user"],
          turnItemRunId: ancestorId,
          turnItemTypes: ["user_message"],
        })
        .pipe(Effect.orElseSucceed(() => undefined));
      const ancestorRun = ancestorRecords?.runs.find((candidate) => candidate.id === ancestorId);
      if (ancestorRun === undefined || ancestorRecords === undefined) {
        resolvedStarter = undefined;
        break;
      }
      const ancestorUsers = ancestorRecords.messages
        .filter(
          (message) =>
            message.threadId === threadId &&
            message.runId === ancestorId &&
            message.role === "user",
        )
        .toSorted(
          (left, right) =>
            DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
        );
      const ancestorById = new Map(ancestorUsers.map((message) => [message.id, message]));
      const ancestorInputs = ancestorRecords.turnItems
        .filter((item) => item.type === "user_message")
        .toSorted((left, right) => left.ordinal - right.ordinal);
      read.push(...ancestorInputs);
      const ancestorStarterId =
        ancestorInputs.find(
          (item) => item.inputIntent === "turn_start" || item.inputIntent === "queued_turn",
        )?.messageId ?? ancestorRun.userMessageId;
      const ancestorStarter = ancestorById.get(ancestorStarterId);
      const ancestorSteers: Array<OrchestrationV2ConversationMessage> = [];
      for (const item of ancestorInputs) {
        if (item.inputIntent !== "steer" && item.inputIntent !== "promoted_queued_to_steer")
          continue;
        if (item.startedAt != null && DateTime.toEpochMillis(item.startedAt) >= enteredAt) continue;
        const message = ancestorById.get(item.messageId);
        if (message !== undefined && before(message, enteredAt) && nukoIsOwnerMessage(message)) {
          ancestorSteers.push(message);
        }
      }
      if (ancestorSteers.length > 0) {
        chainSteers.unshift(...ancestorSteers);
      }
      const nextSourceId = trustedContinuationSourceRunId(ancestorRun, ancestorStarter);
      if (nextSourceId !== undefined) {
        continuationMessageIds.add(ancestorStarter!.id);
        const kept = ancestorUsers.filter((msg) => !continuationMessageIds.has(msg.id));
        if (kept.length > 0) chainUserMessages.unshift(...kept);
        cursorId = nextSourceId;
        continue;
      }
      if (ancestorUsers.length > 0) chainUserMessages.unshift(...ancestorUsers);
      resolvedStarter = ancestorStarter;
      break;
    }
    if (resolvedStarter !== undefined) {
      original = resolvedStarter;
      effectiveUserMessages = [
        ...chainUserMessages,
        ...userMessages.filter((message) => !continuationMessageIds.has(message.id)),
      ];
      steers.push(...chainSteers);
    }
  }
  const opener =
    original !== undefined && nukoIsOwnerMessage(original) && before(original, enteredAt)
      ? original
      : undefined;
  const since =
    opener === undefined || !nukoIsQuestionAnswerMessage(opener.id)
      ? { said: [], takenBack: false }
      : yield* wordsSinceAnswer(threads, threadId, opener, enteredAt, "in its own turn").pipe(
          Effect.orElseSucceed(() => undefined),
        );
  const starter = since?.takenBack === false ? opener : undefined;
  for (const item of inputs) {
    if (item.inputIntent !== "steer" && item.inputIntent !== "promoted_queued_to_steer") continue;
    if (item.startedAt != null && DateTime.toEpochMillis(item.startedAt) >= enteredAt) continue;
    const message = messages.get(item.messageId);
    if (message !== undefined && before(message, enteredAt) && nukoIsOwnerMessage(message)) {
      steers.push(message);
    }
  }
  const ownerMessages = effectiveUserMessages.filter(nukoIsOwnerMessage);
  const ownerWords = [
    ...(opener === undefined ? [] : [opener]),
    ...(since?.said ?? []),
    ...steers,
    ...(result.runs.some((candidate) => candidate.status === "queued")
      ? yield* waitingHolds(threads, threadId, enteredAt).pipe(Effect.orElseSucceed(() => []))
      : []),
  ].filter((message, at, all) => all.findIndex(({ id }) => id === message.id) === at);
  // the owner's turn: his own message started the run, and every other message in it (if any) is only
  // a server-generated status notice (such as a Bot reply notice, delegated completion, or system
  // notification) rather than another person, guest, group, or MCP thread steer. A steer of his
  // into a run something else started does not make it his.
  const byOwner =
    starter !== undefined &&
    effectiveUserMessages.every(
      (message) => nukoIsOwnerMessage(message) || isServerNoticeMessage(message),
    );
  // A single-source attested Bot turn: one Bot's server-attested the owner-turn message started the
  // run before the call, and every message in the run came from that same Bot with the same
  // attestation (no mixed-source steers). Callers still verify the sender is a live manager Bot.
  const attestedBotSender: ThreadId | null =
    !byOwner &&
    original !== undefined &&
    before(original, enteredAt) &&
    nukoIsAttestedOwnerBotMessage(original) &&
    effectiveUserMessages.every(
      (message) =>
        nukoIsAttestedOwnerBotMessage(message) &&
        message.senderThreadId === original.senderThreadId,
    )
      ? original.senderThreadId
      : null;
  const readAnswers = byOwner
    ? []
    : steers.filter(
        (message) =>
          nukoIsQuestionAnswerMessage(message.id) &&
          read.some(
            (item) =>
              item.messageId === message.id &&
              item.status === "completed" &&
              item.completedAt != null &&
              DateTime.toEpochMillis(item.completedAt) < enteredAt,
          ),
      );
  const cardAnswers = yield* Effect.filter(readAnswers, (answer) =>
    wordsSinceAnswer(threads, threadId, answer, enteredAt, "always").pipe(
      Effect.map((words) => words?.takenBack === false),
      Effect.orElseSucceed(() => false),
    ),
  );
  if ((yield* activeRun(threads, threadId)) !== runId) return undefined;
  return {
    runId,
    previousRunId: previous?.id,
    /** the owner's message that started the run, when he typed it before the call. */
    starter,
    /** His steers into the run before the call. */
    steers,
    approvingSteers: byOwner ? steers : steers.filter(({ id }) => !nukoIsQuestionAnswerMessage(id)),
    ownerWords,
    cardAnswers,
    /** the owner's own message started the run, before the call, and he typed every message in it. */
    byOwner,
    messages: effectiveUserMessages,
    someByOwner: ownerMessages.length > 0,
    /** When he typed them all: his latest. */
    ownerMessageId: byOwner ? (ownerMessages.at(-1)?.id ?? null) : null,
    /** Sender of an attested the owner-turn Bot message that started and solely drove this run. */
    attestedBotSender,
    /** The run whose background work woke this one, when only wake messages are in it. */
    wokenByWorkOf: effectiveUserMessages.every(isWakeMessage)
      ? (run.backgroundContinuationOfRunId ?? delegatedFrom(effectiveUserMessages))
      : undefined,
  };
});

/** The run a Bot's own call arrived in, or for another thread (a heartbeat acting for its Bot), its active run now. */
export const nukoCallerRunFor = Effect.fn("Nuko.callerRunFor")(function* (
  threads: BotTurnThreads,
  threadId: ThreadId,
) {
  const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  if (
    scope._tag === "Some" &&
    scope.value.thread?.threadId === threadId &&
    scope.value.nukoCallerRun !== undefined
  )
    return scope.value.nukoCallerRun;
  const runId = yield* activeRun(threads, threadId);
  return runId == null ? null : { id: runId, enteredAt: yield* Clock.currentTimeMillis };
});

const wasAllTheOwners = Effect.fn("Nuko.wasAllTheOwners")(function* (
  threads: BotTurnThreads,
  threadId: ThreadId,
  endedRunId: RunId,
  enteredAt: number,
) {
  let next: RunId | undefined = endedRunId;
  for (let hops = 0; next !== undefined && hops <= MAX_ATTESTED_CONTINUATION_HOPS; hops += 1) {
    const runId: RunId = next;
    const records = yield* threads.getThreadRecords(threadId, ["runs", "messages"], {
      runIds: [runId],
      messageRunIds: [runId],
      messageRoles: ["user"],
    });
    const run = records.runs.find((candidate) => candidate.id === runId);
    if (run === undefined) return false;
    const written = records.messages.filter((message) => message.runId === runId);
    const opener = written.find((message) => message.id === run.userMessageId);
    next = trustedContinuationSourceRunId(run, opener);
    const byOthers = written.some(
      (message) =>
        !nukoIsOwnerMessage(message) &&
        !isServerNoticeMessage(message) &&
        !(next !== undefined && message.id === opener?.id),
    );
    if (byOthers) return false;
    if (next !== undefined) continue;
    if (opener === undefined || !nukoIsOwnerMessage(opener)) return false;
    if (!nukoIsQuestionAnswerMessage(opener.id)) return true;
    const since = yield* wordsSinceAnswer(threads, threadId, opener, enteredAt, "in its own turn");
    return since?.takenBack === false;
  }
  return false;
});

const latestJoinedAnswer = Effect.fn("Nuko.latestJoinedAnswer")(function* (
  threads: BotTurnThreads,
  threadId: ThreadId,
  call: { readonly id: RunId; readonly enteredAt: number },
) {
  const recent = yield* threads.getThreadRecords(threadId, ["messages"], {
    messageRoles: ["user"],
    recentMessageLimit: OWNER_CARRY_SCAN_LIMIT,
  });
  const latest = recent.messages
    .filter(
      (message) =>
        message.threadId === threadId &&
        nukoIsOwnerMessage(message) &&
        before(message, call.enteredAt),
    )
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
    )
    .at(-1);
  if (
    latest === undefined ||
    latest.runId === null ||
    !nukoIsQuestionAnswerMessage(latest.id) ||
    before(latest, call.enteredAt - NUKO_OWNER_CARRY_WINDOW_MS)
  )
    return [];
  const { runs, turnItems } = yield* threads.getThreadRecords(threadId, ["runs", "turnItems"], {
    runIds: [latest.runId],
    turnItemRunId: latest.runId,
    turnItemTypes: ["user_message"],
  });
  const joined =
    runs.some((run) => run.id === latest.runId && run.userMessageId !== latest.id) &&
    turnItems.some(
      (item) =>
        item.type === "user_message" && item.messageId === latest.id && item.status === "completed",
    ) &&
    !(yield* wasAllTheOwners(threads, threadId, latest.runId, call.enteredAt));
  return joined ? [latest] : [];
});

export const nukoAnswersFor = Effect.fn("Nuko.answersFor")(function* (
  threads: BotTurnThreads,
  botThreadId: ThreadId,
  run: { readonly id: RunId; readonly enteredAt: number },
) {
  const turn = yield* nukoAttestedTurn(threads, botThreadId, run);
  if (turn === undefined || turn.byOwner) return [];
  return turn.someByOwner ? turn.cardAnswers : yield* latestJoinedAnswer(threads, botThreadId, run);
});

export const nukoOpenAnswersOwnTurn = Effect.fn("Nuko.openAnswersOwnTurn")(
  function* (
    threads: BotTurnThreads,
    botThreadId: ThreadId,
    callerRun?: { readonly id: RunId; readonly enteredAt: number } | null,
  ) {
    const chat = yield* Effect.serviceOption(NukoBotChat);
    if (Option.isNone(chat)) return false;
    const run = callerRun === undefined ? yield* nukoCallerRunFor(threads, botThreadId) : callerRun;
    if (run === null) return false;
    const answers = yield* nukoAnswersFor(threads, botThreadId, run);
    const opened = yield* Effect.forEach(answers, (answer) => {
      const questionId = nukoQuestionAnswerQuestionId(answer.id);
      return questionId === null
        ? Effect.succeed(false)
        : chat.value.delivery.openOwnTurn(questionId);
    });
    return opened.includes(true);
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not open an answer's own turn.", { cause }).pipe(Effect.as(false)),
  ),
);

/** Who started the Bot's run `runId`, by the same attestation; "unknown" when it cannot tell. */
export const nukoBotTurnOrigin = (
  threads: BotTurnThreads,
  threadId: ThreadId,
  runId: RunId,
  enteredAt: number,
) =>
  nukoAttestedTurn(threads, threadId, { id: runId, enteredAt }).pipe(
    Effect.map((turn) =>
      turn === undefined ? "unknown" : turn.starter === undefined ? "other" : "owner",
    ),
  );

/**
 * Whether the Bot's completed reply for `runId` will reach the person: either their own message
 * started the turn or their attested steer joined it before the call.
 */
export const nukoBotTurnReachesPerson = (
  threads: BotTurnThreads,
  threadId: ThreadId,
  runId: RunId,
  enteredAt: number,
) =>
  nukoAttestedTurn(threads, threadId, { id: runId, enteredAt }).pipe(
    Effect.map(
      (turn) => turn !== undefined && (turn.starter !== undefined || turn.steers.length > 0),
    ),
  );

/**
 * For a Bot run the person's own message started, by the same attestation: their latest message in
 * it (a steer, else the starter). A steer alone does not count; it is saved before the provider
 * reads it.
 */
export const nukoBotTurnOwnerMessage = (
  threads: BotTurnThreads,
  threadId: ThreadId,
  runId: RunId,
  enteredAt: number,
) =>
  nukoAttestedTurn(threads, threadId, { id: runId, enteredAt }).pipe(
    Effect.map((turn) =>
      turn?.starter === undefined ? undefined : (turn.approvingSteers.at(-1) ?? turn.starter),
    ),
  );

/**
 * For a Bot run that background work launched in the run of the owner's card answer woke: that
 * answer itself, by the rule that quotes it to a worker (his latest word, in the last 30 minutes).
 */
export const nukoBotTurnCarriedOwnerAnswer = Effect.fn("Nuko.botTurnCarriedOwnerAnswer")(function* (
  threads: BotTurnThreads,
  threadId: ThreadId,
  runId: RunId,
  enteredAt: number,
) {
  const call = { id: runId, enteredAt };
  const turn = yield* nukoAttestedTurn(threads, threadId, call);
  if (turn?.wokenByWorkOf === undefined) return undefined;
  const carried = yield* carriedOwnerQuote(threads, threadId, call);
  return carried?.answer.runId === turn.wokenByWorkOf ? carried.answer : undefined;
});

// The call's own `_meta`: a stateful session's client carries it, while a stateless request's
// context does. A stateful request context holds the initialize request's instead.
const callMetadata = Effect.gen(function* () {
  const client = yield* Effect.serviceOption(McpSchema.McpServerClient);
  if (client._tag === "Some") return client.value.requestMetadata;
  const request = yield* Effect.serviceOption(McpSchema.McpRequestContext);
  return request._tag === "Some" ? request.value.requestMetadata : undefined;
});

export const nukoCaptureBotTurn = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
  return nukoCaptureWithThreads(service._tag === "Some" ? service.value : undefined);
});

export const nukoCaptureWithThreads = (threads: BotTurnThreads | undefined) =>
  function <A, E, R>(tool: string, effect: Effect.Effect<A, E, R>) {
    // This hook wraps every tool call, so a Bot's file read also turns an image into image content.
    // A machine MCP call's images too. Every Bot call notes the run it arrived in.
    const call =
      tool === "t3_bot_file_read"
        ? (effect.pipe(Effect.flatMap(nukoImageResult)) as Effect.Effect<A, E, R>)
        : tool === "t3_bot_mcp_call"
          ? (effect.pipe(Effect.flatMap(nukoMachineMcpImages)) as Effect.Effect<A, E, R>)
          : effect;
    if (threads === undefined) return call;
    return Effect.gen(function* () {
      const entered = nukoCallArrival();
      const context = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
      if (context._tag === "None" || context.value.thread?.bot !== true) return yield* call;
      const scope = context.value;
      const threadId = context.value.thread.threadId;
      const enteredAt = yield* Clock.currentTimeMillis;
      const stamp = nukoProviderTurnStamp(yield* callMetadata);
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
      const runId = nukoCallRun(threadId, scope.nukoArrival ?? entered, shell?.activeRunId, stamp);
      return yield* nukoTrackBotCall(
        threadId,
        runId,
        call.pipe(
          Effect.tap((output) =>
            runId === null
              ? Effect.void
              : Clock.currentTimeMillis.pipe(
                  Effect.map((nowMs) =>
                    recordTurnObservation(threadId, runId, tool, output, nowMs),
                  ),
                ),
          ),
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            nukoCallerRun: runId === null ? null : { id: runId, enteredAt },
          }),
        ),
      );
    });
  };
