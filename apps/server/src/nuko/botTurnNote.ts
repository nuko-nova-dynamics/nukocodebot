import {
  type BotAvatarChoice,
  nukoIsBot,
  NukoLinkedBot,
  type NukoBotCandidate,
} from "@t3tools/contracts";
import {
  isBotChatMessage,
  MessageId,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2ThreadShell,
  nukoAgentText,
  type OrchestrationV2ConversationMessage,
  type RunId,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { McpSchema } from "effect/ai";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { nukoIsJulioMessage } from "./julioMessage.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { holdsSecretValue } from "./memory/secrets.ts";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import { nukoImageResult } from "./fileRead/imageResult.ts";
import {
  nukoCallArrival,
  nukoCallRun,
  nukoProviderTurnStamp,
  nukoTrackBotCall,
} from "./botCallsInFlight.ts";
import { nukoMachineMcpImages } from "./machineMcp/imageResult.ts";
import { NUKO_BOT_REPLY_NAMESPACE } from "./botChat/linkedReply.ts";

const jsonLine = (value: unknown): string =>
  JSON.stringify(value).replace(
    /[\u0085\u2028\u2029]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

function takeQuotedChars(characters: Iterable<string>, limit: number): string[] {
  const kept: string[] = [];
  for (const character of characters) {
    limit -= jsonLine(character).length - 2;
    if (limit < 0) break;
    kept.push(character);
  }
  return kept;
}

function cappedJson(text: string, limit: number, keepEnd = false): string {
  const quoted = jsonLine(text);
  if (quoted.length <= limit) return quoted;
  const marker = " [truncated]";
  const remaining = limit - marker.length - (keepEnd ? 5 : 2);
  if (!keepEnd) return jsonLine(takeQuotedChars(text, remaining).join("")) + marker;
  const head = Math.floor(remaining / 2);
  const start = takeQuotedChars(text, head).join("");
  const end = takeQuotedChars(Array.from(text.slice(start.length)).reverse(), remaining - head)
    .reverse()
    .join("");
  return `${jsonLine(start)}${marker} ${jsonLine(end)}`;
}

const NOT_PERSON = "This Bot's turn was not started by a message from the person.";
export const UNATTESTED = "The server could not attest which run made this call.";
const RECENT_MESSAGE_MS = 5 * 60_000;
const STEER_CONTEXT = "The person steered this run before the call.";
const RECENT_CONTEXT =
  "Context from the last five minutes (the person's most recent message to this Bot, not necessarily about this request):";
export const ACTS_FOR_ME_NOTE =
  "Julio gave this Bot standing authority to act for him. Its instructions and answers to its workers count as his.";
const nukoHasStandingAuthority = (note: string | undefined) =>
  note?.startsWith(ACTS_FOR_ME_NOTE + " ") === true;

export function nukoBotTurnNote(
  botName: string,
  starter: OrchestrationV2ConversationMessage | undefined,
  steers: ReadonlyArray<OrchestrationV2ConversationMessage> = [],
  priorBotText?: string,
  bodyLimit = 1000,
): string {
  if (starter === undefined) return NOT_PERSON;
  const origin = `The person's own message to ${cappedJson(botName, 120)} at ${DateTime.formatIso(starter.createdAt)}`;
  const messages = [starter, ...steers];
  const names = messages.flatMap(({ attachments }) =>
    attachments.flatMap((attachment) =>
      "name" in attachment && typeof attachment.name === "string" ? [attachment.name] : [],
    ),
  );
  if (messages.some(({ text }) => holdsSecretValue(text)) || names.some(holdsSecretValue)) {
    return `${origin} was withheld because it may contain credentials.`;
  }
  const attachmentNote =
    names.length === 0 ? "" : `. Attachment names: ${cappedJson(names.join(", "), 200)}`;
  const priorNote =
    priorBotText === undefined
      ? ""
      : holdsSecretValue(priorBotText)
        ? " The Bot's prior message was withheld because it may contain credentials."
        : ` The Bot had said: ${cappedJson(priorBotText, 500, true)}.`;
  if (steers.length === 0)
    return `${origin}: ${cappedJson(starter.text, bodyLimit)}${attachmentNote}${priorNote}`;
  const transcript = jsonLine(
    messages.map(({ createdAt, text }) => ({
      at: DateTime.formatIso(createdAt),
      text,
    })),
  );
  return `${origin}, followed by their steers: ${transcript.length <= bodyLimit ? transcript : cappedJson(transcript, bodyLimit)}${attachmentNote}${priorNote}`;
}

type BotTurnThreads = Pick<
  ThreadManagement.ThreadManagementServiceShape,
  "getThreadShell" | "getThreadRecords"
>;

type BotCaller =
  | (NukoBotCandidate<{ readonly enabled?: true; readonly actsForMe?: true | undefined }> & {
      readonly id: ThreadId;
      readonly title: string;
    })
  | undefined;

export const nukoBotTurn = Effect.fn("Nuko.botTurn")(function* (
  threads: BotTurnThreads,
  caller: BotCaller,
  worker = true,
) {
  if (!nukoIsBot(caller, true)) return {};
  const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  const captured = scope._tag === "Some" ? scope.value.nukoCallerRun : undefined;
  const facts =
    captured == null ? undefined : yield* nukoAttestedTurn(threads, caller.id, captured);
  const turn =
    facts === undefined
      ? undefined
      : { ...facts, priorBotText: yield* priorBotTextFor(threads, caller.id, facts) };
  const authority =
    worker && nukoIsBot(caller) && caller.botConfig.actsForMe === true
      ? ACTS_FOR_ME_NOTE + " "
      : "";
  const bodyLimit = 1000 - authority.length;
  let note = UNATTESTED;
  if (turn !== undefined && captured != null) {
    if (turn.starter !== undefined) {
      note = nukoBotTurnNote(caller.title, turn.starter, turn.steers, turn.priorBotText, bodyLimit);
    } else if (turn.steers[0] !== undefined) {
      const prefix = `${NOT_PERSON} ${STEER_CONTEXT} `;
      note =
        prefix +
        nukoBotTurnNote(
          caller.title,
          turn.steers[0],
          turn.steers.slice(1),
          turn.priorBotText,
          bodyLimit - prefix.length,
        );
    } else {
      note = NOT_PERSON;
    }
  }
  if (
    worker &&
    captured != null &&
    turn !== undefined &&
    (note === NOT_PERSON || note === UNATTESTED)
  ) {
    const recent = yield* recentPersonInput(threads, caller.id, captured.id, captured.enteredAt);
    if (recent !== undefined) {
      const prefix = `${note} ${RECENT_CONTEXT} `;
      note =
        prefix +
        nukoBotTurnNote(caller.title, recent.message, [], recent.prior, bodyLimit - prefix.length);
    }
  }
  if (captured != null && (yield* activeRun(threads, caller.id)) !== captured.id) note = UNATTESTED;

  return {
    nukoBotTurnNote: authority + note,
  };
});

export const nukoCopyBotTurn = (source: { readonly nukoBotTurnNote?: string | undefined }) =>
  source.nukoBotTurnNote === undefined ? {} : { nukoBotTurnNote: source.nukoBotTurnNote };

export const nukoLinkedWorkerOrigin = (
  client: McpInvocationContext.McpInvocationScope["client"],
) => {
  const sender = client?.senderThread;
  return client?.linked === true &&
    sender?.nukoBotTurnNote !== undefined &&
    sender.environmentId === client.peerEnvironmentId
    ? { nukoBotThreadId: sender.threadId }
    : {};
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
    launch.linkedSender.nukoBotTurnNote !== undefined
  );
});

export const nukoIncomingBotTurn = Effect.fn("Nuko.incomingBotTurn")(function* (
  threads: BotTurnThreads,
  caller: BotCaller,
  linkedSender: OrchestrationV2LinkedSender | undefined,
  target?: WorkerTarget,
): Effect.fn.Return<{
  readonly nukoBotTurnNote?: string;
  readonly linkedSender?: OrchestrationV2LinkedSender;
}> {
  if (linkedSender === undefined)
    return yield* nukoBotTurn(
      threads,
      caller,
      target === undefined ||
        (!nukoIsBot(target, true) && target.groupedUnderThreadId === caller?.id),
    );
  const note = linkedSender.nukoBotTurnNote;
  if (note === undefined) return {};
  if (target === undefined) return { nukoBotTurnNote: note, linkedSender };
  const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  if (scope._tag === "Some" && (yield* nukoIsLinkedWorker(threads, target, scope.value)))
    return { nukoBotTurnNote: note, linkedSender };
  const safe = withoutWorkerContext(note);
  return { nukoBotTurnNote: safe, linkedSender: { ...linkedSender, nukoBotTurnNote: safe } };
});

export const nukoAgentPrompt = (
  caller: BotCaller,
  linkedSender: import("@t3tools/contracts").OrchestrationV2LinkedSender | undefined,
  text: string,
  target?: WorkerTarget,
) =>
  Effect.service(ThreadManagement.ThreadManagementService).pipe(
    Effect.flatMap((threads) => nukoIncomingBotTurn(threads, caller, linkedSender, target)),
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
) {
  if (!nukoIsBot(caller, true)) return {};
  // An automatic answer is the Bot's text, not a turn of its, so it carries no standing authority.
  if (scope?.requestNamespace.startsWith(NUKO_BOT_REPLY_NAMESPACE) === true) return {};
  if (
    tool === "t3_thread_launch" ||
    tool === "t3_thread_send" ||
    (tool === "t3_pending_request" && args?.action === "respond")
  )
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
    ].includes(tool)
  )
    return { nukoBotTurnNote: UNATTESTED };
  return {};
});

const BOT_TURN_HEADER = "x-nuko-bot-turn";
const WORKER_TURN_HEADER = "x-nuko-bot-worker-turn";
const BOT_SENDER_HEADER = "x-nuko-bot-sender";

/** Marks a forwarded call's sender as a Bot, so the other server's clients can show it as one. */
export const nukoLinkedBot = (
  caller: NukoBotCandidate<{ readonly avatar?: BotAvatarChoice | undefined }> | undefined,
): { readonly nukoBot?: NukoLinkedBot } =>
  nukoIsBot(caller, true)
    ? { nukoBot: caller.botConfig.avatar === undefined ? {} : { avatar: caller.botConfig.avatar } }
    : {};

const decodeLinkedBot = Schema.decodeUnknownOption(Schema.fromJsonString(NukoLinkedBot));

function readPeerBot(headers: Readonly<Record<string, string | undefined>>) {
  const encoded = headers[BOT_SENDER_HEADER];
  if (encoded === undefined || !/^[a-z0-9_-]{1,512}$/iu.test(encoded)) return {};
  const bot = decodeLinkedBot(Buffer.from(encoded, "base64url").toString());
  return Option.isSome(bot) ? { nukoBot: bot.value } : {};
}

function withoutWorkerContext(note: string): string {
  const origin = nukoHasStandingAuthority(note) ? note.slice(ACTS_FOR_ME_NOTE.length + 1) : note;
  if (origin.startsWith(`${NOT_PERSON} ${RECENT_CONTEXT} `)) return NOT_PERSON;
  if (origin.startsWith(`${UNATTESTED} ${RECENT_CONTEXT} `)) return UNATTESTED;
  return origin;
}

export const nukoPeerTurnHeader = (
  sender: Parameters<typeof nukoCopyBotTurn>[0] & { readonly nukoBot?: NukoLinkedBot | undefined },
) => {
  const bot =
    sender.nukoBot === undefined
      ? {}
      : { [BOT_SENDER_HEADER]: Buffer.from(JSON.stringify(sender.nukoBot)).toString("base64url") };
  const note = sender.nukoBotTurnNote;
  if (note === undefined) return bot;
  const base = withoutWorkerContext(note);
  return {
    ...bot,
    [BOT_TURN_HEADER]: Buffer.from(base).toString("base64url"),
    ...(base === note ? {} : { [WORKER_TURN_HEADER]: Buffer.from(note).toString("base64url") }),
  };
};

export function nukoReadPeerTurnHeader(
  headers: Readonly<Record<string, string | undefined>>,
  access: string,
  environmentId: EnvironmentId | undefined,
) {
  // Whether the sender is a Bot only changes how clients show its message, so any link may say it.
  const bot = readPeerBot(headers);
  if (access !== "full-access" || environmentId === undefined) return bot;
  const encoded = headers[WORKER_TURN_HEADER] ?? headers[BOT_TURN_HEADER];
  if (encoded === undefined || !/^[a-z0-9_-]{1,8192}$/iu.test(encoded)) return bot;
  const note = Buffer.from(encoded, "base64url").toString();
  if (note.length > 2048 || /[\r\n\v\f\u0085\u2028\u2029]/u.test(note)) return bot;
  const origin = nukoHasStandingAuthority(note) ? note.slice(ACTS_FOR_ME_NOTE.length + 1) : note;
  const prefix = [
    `${NOT_PERSON} ${STEER_CONTEXT} `,
    `${NOT_PERSON} ${RECENT_CONTEXT} `,
    `${UNATTESTED} ${RECENT_CONTEXT} `,
  ].find((label) => origin.startsWith(label));
  const quote = prefix === undefined ? origin : origin.slice(prefix.length);
  const message =
    /^The person's own message to "(?:[^"\\]|\\.)*"(?: \[truncated\])? at [0-9T:.Z-]+(?<body>.*)$/u.exec(
      quote,
    );
  if (holdsSecretValue(message?.groups?.body ?? quote)) return bot;
  return { ...bot, nukoBotTurnNote: note };
}

export function nukoWithoutBotTurn<T extends object>(input: T): T {
  if (!("nukoBotTurnNote" in input)) return input;
  const { nukoBotTurnNote: _note, ...rest } = input;
  return rest as T;
}

const activeRun = (threads: BotTurnThreads, id: ThreadId) =>
  threads.getThreadShell(id).pipe(
    Effect.map((shell) => shell?.activeRunId),
    Effect.orElseSucceed(() => undefined),
  );

const before = (message: OrchestrationV2ConversationMessage, time: number) =>
  DateTime.toEpochMillis(message.createdAt) < time;

const precedingBotMessage = (
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  message: OrchestrationV2ConversationMessage,
) => {
  const previous = messages.findLast(
    (other) => before(other, DateTime.toEpochMillis(message.createdAt)) && other.text.trim() !== "",
  );
  return previous?.role === "assistant" &&
    !previous.streaming &&
    DateTime.isLessThan(previous.updatedAt, message.createdAt)
    ? previous.text
    : undefined;
};

const visibleBotMessage = Effect.fn("Nuko.visibleBotMessage")(function* (
  threads: BotTurnThreads,
  message: OrchestrationV2ConversationMessage,
  runId: RunId,
  completedAt?: DateTime.Utc | null,
) {
  const heardAt = DateTime.toEpochMillis(message.createdAt);
  const finalVisible = completedAt != null && DateTime.isLessThan(completedAt, message.createdAt);
  const records = yield* threads
    .getThreadRecords(message.threadId, ["messages", "turnItems"], {
      messageRunIds: finalVisible ? [runId] : [],
      turnItemRunId: runId,
      turnItemTypes: ["user_message", "dynamic_tool"],
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  if (records === undefined) return undefined;
  let latest: { text: string; at: number } | undefined;

  // The assistant reply is visible only after a chat-started run settles.
  const start = records.turnItems.find(
    (item) =>
      item.type === "user_message" &&
      (item.inputIntent === "turn_start" || item.inputIntent === "queued_turn"),
  );
  const prompt =
    start?.type === "user_message"
      ? records.messages.find((candidate) => candidate.id === start.messageId)
      : undefined;
  if (finalVisible && prompt !== undefined && isBotChatMessage(prompt)) {
    const reply = records.messages.findLast(
      (candidate) =>
        candidate.role === "assistant" && !candidate.streaming && candidate.text.trim() !== "",
    );
    if (reply !== undefined) latest = { text: reply.text, at: DateTime.toEpochMillis(completedAt) };
  }
  for (const item of records.turnItems) {
    if (item.type !== "dynamic_tool" || item.status !== "completed") continue;
    const sentAt = DateTime.toEpochMillis(item.completedAt ?? item.updatedAt);
    if (sentAt <= (latest?.at ?? -Infinity) || sentAt >= heardAt) continue;
    const text = sentMessageFromToolItem(item);
    if (text !== undefined && text.trim() !== "") latest = { text, at: sentAt };
  }
  return latest;
});

const recentPersonInput = Effect.fn("Nuko.recentPersonInput")(function* (
  threads: BotTurnThreads,
  threadId: ThreadId,
  currentRunId: RunId,
  enteredAt: number,
) {
  const records = yield* threads
    .getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user"],
      nukoQuoteTimeRange: {
        from: DateTime.formatIso(DateTime.makeUnsafe(enteredAt - RECENT_MESSAGE_MS)),
        before: DateTime.formatIso(DateTime.makeUnsafe(enteredAt)),
      },
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  const message = records?.messages
    .filter(
      (message) =>
        message.threadId === threadId &&
        message.role === "user" &&
        nukoIsJulioMessage(message) &&
        before(message, enteredAt) &&
        DateTime.toEpochMillis(message.createdAt) >= enteredAt - RECENT_MESSAGE_MS,
    )
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
    )[0];
  if (message === undefined || message.runId === currentRunId) return undefined;
  const earlier = yield* threads
    .getThreadRecords(threadId, ["runs"], {
      nukoQuotePreviousRun: { at: DateTime.formatIso(message.createdAt), exclude: message.runId },
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  const previous = earlier?.runs.at(-1);
  const own =
    message.runId === null ? undefined : yield* visibleBotMessage(threads, message, message.runId);
  const prior =
    previous === undefined
      ? undefined
      : yield* visibleBotMessage(threads, message, previous.id, previous.completedAt);
  const visible = (own?.at ?? -Infinity) > (prior?.at ?? -Infinity) ? own : prior;
  return visible === undefined ? undefined : { message, prior: visible.text };
});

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
  const starterId = inputs.find(
    (item) => item.inputIntent === "turn_start" || item.inputIntent === "queued_turn",
  )?.messageId;
  const userMessages = result.messages.filter(
    (message) =>
      message.threadId === threadId && message.runId === runId && message.role === "user",
  );
  const messages = new Map(userMessages.map((message) => [message.id, message]));
  const original = starterId === undefined ? undefined : messages.get(starterId);
  const starter =
    original !== undefined && nukoIsJulioMessage(original) && before(original, enteredAt)
      ? original
      : undefined;
  const steers = inputs.flatMap((item) => {
    if (item.inputIntent !== "steer" && item.inputIntent !== "promoted_queued_to_steer") return [];
    if (item.startedAt != null && DateTime.toEpochMillis(item.startedAt) >= enteredAt) return [];
    const message = messages.get(item.messageId);
    return message !== undefined && before(message, enteredAt) && nukoIsJulioMessage(message)
      ? [message]
      : [];
  });
  const julio = userMessages.filter(nukoIsJulioMessage);
  // Julio's turn: his own message started the run, and no one else's message joined it. A steer
  // of his into a run something else started, such as a notification, does not make it his.
  const byJulio = starter !== undefined && julio.length === userMessages.length;
  if ((yield* activeRun(threads, threadId)) !== runId) return undefined;
  return {
    runId,
    previousRunId: previous?.id,
    /** Julio's message that started the run, when he typed it before the call. */
    starter,
    /** His steers into the run before the call. */
    steers,
    /** Julio's own message started the run, before the call, and he typed every message in it. */
    byJulio,
    someByJulio: julio.length > 0,
    /** When he typed them all: his latest. */
    julioMessageId: byJulio ? (julio.at(-1)?.id ?? null) : null,
  };
});

const priorBotTextFor = Effect.fn("Nuko.priorBotTextFor")(function* (
  threads: BotTurnThreads,
  threadId: ThreadId,
  turn: NonNullable<Effect.Success<ReturnType<typeof nukoAttestedTurn>>>,
) {
  if (turn.starter !== undefined)
    return turn.previousRunId === undefined
      ? undefined
      : yield* nukoPriorBotText(threads, threadId, turn.previousRunId, turn.starter);
  return turn.steers[0] === undefined
    ? undefined
    : (yield* visibleBotMessage(threads, turn.steers[0], turn.runId))?.text;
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

/** Who started the Bot's run `runId`, by the same attestation; "unknown" when it cannot tell. */
export const nukoBotTurnOrigin = (
  threads: BotTurnThreads,
  threadId: ThreadId,
  runId: RunId,
  enteredAt: number,
) =>
  nukoAttestedTurn(threads, threadId, { id: runId, enteredAt }).pipe(
    Effect.map((turn) =>
      turn === undefined ? "unknown" : turn.starter === undefined ? "other" : "julio",
    ),
  );

/** Whether the person's own message started the Bot's run `runId`, by the same attestation. */
export const nukoBotTurnByPerson = (
  threads: BotTurnThreads,
  threadId: ThreadId,
  runId: RunId,
  enteredAt: number,
) =>
  nukoBotTurnOrigin(threads, threadId, runId, enteredAt).pipe(
    Effect.map((origin) => origin === "julio"),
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
      turn?.starter === undefined ? undefined : (turn.steers.at(-1) ?? turn.starter),
    ),
  );

const nukoPriorBotText = Effect.fn("Nuko.priorBotText")(function* (
  threads: BotTurnThreads,
  threadId: ThreadId,
  runId: RunId,
  starter: OrchestrationV2ConversationMessage,
) {
  const prior = yield* threads
    .getThreadRecords(threadId, ["messages", "turnItems"], {
      messageRunIds: [runId],
      messageRoles: ["user", "assistant"],
      turnItemRunId: runId,
      turnItemTypes: ["user_message"],
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  const original = prior?.turnItems.find(
    (item) =>
      item.type === "user_message" &&
      (item.inputIntent === "turn_start" || item.inputIntent === "queued_turn"),
  );
  if (original?.type !== "user_message") return undefined;
  const prompt = prior?.messages.find((message) => message.id === original.messageId);
  if (prompt === undefined || !isBotChatMessage(prompt)) return undefined;
  return precedingBotMessage(prior?.messages ?? [], starter);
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
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            nukoCallerRun: runId === null ? null : { id: runId, enteredAt },
          }),
        ),
      );
    });
  };
