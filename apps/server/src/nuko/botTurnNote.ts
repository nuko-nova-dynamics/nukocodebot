import { nukoIsBot, type NukoBotCandidate } from "@t3tools/contracts";
import {
  isBotChatMessage,
  nukoAgentText,
  type OrchestrationV2ConversationMessage,
  type RunId,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { nukoIsJulioMessage } from "./julioMessage.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { holdsSecretValue } from "./memory/secrets.ts";
import { nukoImageResult } from "./fileRead/imageResult.ts";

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
export const UNATTESTED = `${NOT_PERSON} The server could not attest which run made this call.`;
const RUN_BOUNDARY_MS = 5000;

export function nukoBotTurnNote(
  botName: string,
  starter: OrchestrationV2ConversationMessage | undefined,
  steers: ReadonlyArray<OrchestrationV2ConversationMessage> = [],
  priorBotText?: string,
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
    return `${origin}: ${cappedJson(starter.text, 1000)}${attachmentNote}${priorNote}`;
  const transcript = jsonLine(
    messages.map(({ createdAt, text }) => ({
      at: DateTime.formatIso(createdAt),
      text,
    })),
  );
  return `${origin}, followed by their steers: ${transcript.length <= 1000 ? transcript : cappedJson(transcript, 1000)}${attachmentNote}${priorNote}`;
}

export const nukoBotTurn = Effect.fn("Nuko.botTurn")(function* (
  threads: ThreadManagement.ThreadManagementService["Service"],
  caller: (NukoBotCandidate & { readonly id: ThreadId; readonly title: string }) | undefined,
) {
  if (!nukoIsBot(caller, true)) return {};
  const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  const captured = scope._tag === "Some" ? scope.value.nukoCallerRun : undefined;
  if (captured == null) return { nukoBotTurnNote: UNATTESTED };
  const turn = yield* nukoBotTurnInputs(threads, caller.id, captured.id, captured.enteredAt);
  return {
    nukoBotTurnNote:
      turn === undefined
        ? UNATTESTED
        : nukoBotTurnNote(caller.title, turn.starter, turn.steers, turn.priorBotText),
  };
});

export const nukoCopyBotTurn = (source: { readonly nukoBotTurnNote?: string | undefined }) =>
  source.nukoBotTurnNote === undefined ? {} : { nukoBotTurnNote: source.nukoBotTurnNote };

export const nukoIncomingBotTurn = (
  threads: ThreadManagement.ThreadManagementService["Service"],
  caller: Parameters<typeof nukoBotTurn>[1],
  linkedSender: Parameters<typeof nukoCopyBotTurn>[0] | undefined,
) =>
  linkedSender === undefined
    ? nukoBotTurn(threads, caller)
    : Effect.succeed(nukoCopyBotTurn(linkedSender));

export const nukoAgentPrompt = (
  caller: Parameters<typeof nukoBotTurn>[1],
  linkedSender: import("@t3tools/contracts").OrchestrationV2LinkedSender | undefined,
  text: string,
) =>
  Effect.service(ThreadManagement.ThreadManagementService).pipe(
    Effect.flatMap((threads) => nukoIncomingBotTurn(threads, caller, linkedSender)),
    Effect.map((turn) => ({
      ...turn,
      text: nukoAgentText(text),
      ...(linkedSender?.nukoBotTurnNote === undefined ? {} : { linkedSender }),
    })),
  );

export const nukoForwardBotTurn = (
  threads: Parameters<typeof nukoBotTurn>[0],
  caller: Parameters<typeof nukoBotTurn>[1],
  tool: string,
) =>
  (tool === "t3_bot_linked_run" ||
    tool === "t3_bot_linked_secret_run" ||
    tool === "t3_bot_file_read" ||
    tool === "t3_bot_file_write" ||
    tool === "t3_environment_read" ||
    tool === "t3_peer_worker_move") &&
  nukoIsBot(caller, true)
    ? Effect.succeed({ nukoBotTurnNote: UNATTESTED })
    : tool === "t3_thread_launch" || tool === "t3_thread_send"
      ? nukoBotTurn(threads, caller)
      : Effect.succeed({});

const BOT_TURN_HEADER = "x-nuko-bot-turn";

export const nukoPeerTurnHeader = (sender: Parameters<typeof nukoCopyBotTurn>[0]) =>
  sender.nukoBotTurnNote === undefined
    ? {}
    : { [BOT_TURN_HEADER]: Buffer.from(sender.nukoBotTurnNote).toString("base64url") };

export function nukoReadPeerTurnHeader(
  headers: Readonly<Record<string, string | undefined>>,
  access: string,
  environmentId: EnvironmentId | undefined,
) {
  if (access !== "full-access" || environmentId === undefined) return {};
  const encoded = headers[BOT_TURN_HEADER];
  if (encoded === undefined || !/^[a-z0-9_-]{1,8192}$/iu.test(encoded)) return {};
  const note = Buffer.from(encoded, "base64url").toString();
  if (note.length > 2048 || /[\r\n\v\f\u0085\u2028\u2029]/u.test(note)) return {};
  const message =
    /^The person's own message to "(?:[^"\\]|\\.)*"(?: \[truncated\])? at [0-9T:.Z-]+(?<body>.*)$/u.exec(
      note,
    );
  if (holdsSecretValue(message?.groups?.body ?? note)) return {};
  return { nukoBotTurnNote: note };
}

export function nukoWithoutBotTurn<T extends object>(input: T): T {
  if (!("nukoBotTurnNote" in input)) return input;
  const { nukoBotTurnNote: _note, ...rest } = input;
  return rest as T;
}

const nukoBotTurnInputs = Effect.fn("Nuko.botTurnInputs")(function* (
  threads: ThreadManagement.ThreadManagementService["Service"],
  threadId: ThreadId,
  runId: RunId,
  enteredAt: number,
) {
  const readShell = threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  if ((yield* readShell)?.activeRunId !== runId) return undefined;
  const result = yield* threads
    .getThreadRecords(threadId, ["runs", "messages", "turnItems"], {
      latestRunLimit: 16,
      messageRunIds: [runId],
      messageRoles: ["user"],
      turnItemRunId: runId,
      turnItemTypes: ["user_message"],
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  const run = result?.runs.find((candidate) => candidate.id === runId);
  if (run == null || run.startedAt == null || result === undefined) return undefined;
  const previous = result.runs.findLast(
    (candidate) =>
      candidate.ordinal < run.ordinal &&
      (candidate.startedAt !== null || candidate.completedAt !== null),
  );
  if (
    run.ordinal > 1 &&
    (enteredAt - DateTime.toEpochMillis(run.startedAt) < RUN_BOUNDARY_MS ||
      previous?.completedAt == null ||
      enteredAt - DateTime.toEpochMillis(previous.completedAt) < RUN_BOUNDARY_MS)
  )
    return undefined;
  const inputs = result.turnItems
    .filter((item) => item.type === "user_message")
    .toSorted((left, right) => left.ordinal - right.ordinal);
  const starterId = inputs.find(
    (item) => item.inputIntent === "turn_start" || item.inputIntent === "queued_turn",
  )?.messageId;
  const messages = new Map(result.messages.map((message) => [message.id, message]));
  const starter = starterId === undefined ? undefined : messages.get(starterId);
  if (starter === undefined || (yield* readShell)?.activeRunId !== runId) return undefined;
  if (!nukoIsJulioMessage(starter)) return { starter: undefined, steers: [] };
  const steers = inputs.flatMap((item) => {
    if (item.inputIntent !== "steer" && item.inputIntent !== "promoted_queued_to_steer") return [];
    const message = messages.get(item.messageId);
    return message !== undefined && nukoIsJulioMessage(message) ? [message] : [];
  });
  const priorBotText =
    previous === undefined
      ? undefined
      : yield* nukoPriorBotText(threads, threadId, previous.id, starter);
  if ((yield* readShell)?.activeRunId !== runId) return undefined;
  return { starter, steers, priorBotText };
});

/** Who started the Bot's run `runId`, by the same attestation; "unknown" when it cannot tell. */
export const nukoBotTurnOrigin = (
  threads: ThreadManagement.ThreadManagementService["Service"],
  threadId: ThreadId,
  runId: RunId,
  enteredAt: number,
) =>
  nukoBotTurnInputs(threads, threadId, runId, enteredAt).pipe(
    Effect.map((turn) =>
      turn === undefined ? "unknown" : turn.starter === undefined ? "other" : "julio",
    ),
  );

/** Whether the person's own message started the Bot's run `runId`, by the same attestation. */
export const nukoBotTurnByPerson = (
  threads: ThreadManagement.ThreadManagementService["Service"],
  threadId: ThreadId,
  runId: RunId,
  enteredAt: number,
) =>
  nukoBotTurnOrigin(threads, threadId, runId, enteredAt).pipe(
    Effect.map((origin) => origin === "julio"),
  );

const nukoPriorBotText = Effect.fn("Nuko.priorBotText")(function* (
  threads: ThreadManagement.ThreadManagementService["Service"],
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
  const last = prior?.messages.findLast(
    (message) =>
      DateTime.isLessThan(message.createdAt, starter.createdAt) && message.text.trim() !== "",
  );
  return last?.role === "assistant" && !last.streaming ? last.text : undefined;
});

export const nukoCaptureBotTurn = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
  return nukoCaptureWithThreads(service._tag === "Some" ? service.value : undefined);
});

// Tools that read the caller's run: the quote and open-work tools, and the open-work mark.
const CALLER_RUN_TOOLS = new Set([
  "t3_thread_send",
  "t3_thread_send_attachments",
  "t3_thread_launch",
  "create_threads",
  "delegate_task",
  "t3_bot_open_work_reported",
]);

export const nukoCaptureWithThreads = (
  threads: ThreadManagement.ThreadManagementService["Service"] | undefined,
) =>
  function <A, E, R>(tool: string, effect: Effect.Effect<A, E, R>) {
    // This hook wraps every tool call, so a Bot's file read also turns an image into image content.
    if (tool === "t3_bot_file_read")
      return effect.pipe(Effect.flatMap(nukoImageResult)) as Effect.Effect<A, E, R>;
    if (threads === undefined || !CALLER_RUN_TOOLS.has(tool)) return effect;
    return Effect.gen(function* () {
      const context = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
      if (context._tag === "None" || context.value.thread?.bot !== true) return yield* effect;
      const scope = context.value;
      const threadId = context.value.thread.threadId;
      const enteredAt = yield* Clock.currentTimeMillis;
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
      return yield* effect.pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          nukoCallerRun: shell?.activeRunId == null ? null : { id: shell.activeRunId, enteredAt },
        }),
      );
    });
  };
