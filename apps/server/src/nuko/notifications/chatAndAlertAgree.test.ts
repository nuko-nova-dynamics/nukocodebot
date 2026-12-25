import { assert, it } from "@effect/vitest";
import {
  botChatRunIds,
  botFinalAnswerOnlyRunIds,
  MessageId,
  NUKO_OWNER_RELAY_PREFIX,
  type OrchestrationV2TurnItem,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { nukoIsBookkeeping } from "@t3tools/shared/nuko/chatEvent";
import { sentListOnlyFromToolItem, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  nukoExtractPeerChat,
  type NukoPeerScanEntry,
} from "../../../../../packages/client-runtime/src/nuko/botPeerChat.ts";
import {
  at,
  botId,
  makeMemoryProjectionStore,
  makeMessage,
  makeRun,
} from "./durableBotReplies.testkit.ts";
import { nukoLoadRunHumanReplies } from "./messagedKind.ts";

type TurnItemOf<T extends OrchestrationV2TurnItem["type"]> = Extract<
  OrchestrationV2TurnItem,
  { readonly type: T }
>;
type Shown = TurnItemOf<
  "user_message" | "assistant_message" | "dynamic_tool" | "notification" | "user_input_request"
>;
type Start =
  | "owner"
  | "another bot"
  | "bot asks"
  | "continuation"
  | "final only"
  | "private"
  | "result joined";
type Step =
  | "news"
  | "note"
  | "final"
  | "comment"
  | "plain"
  | "repeat"
  | "respaced"
  | "listed"
  | "tool"
  | "send"
  | "owner"
  | "box"
  | "relay";

const STARTS: ReadonlyArray<Start> = [
  "owner",
  "another bot",
  "continuation",
  "final only",
  "private",
  "bot asks",
  "result joined",
];
const LABELLED: ReadonlyArray<Step> = [
  "final",
  "comment",
  "repeat",
  "respaced",
  "listed",
  "tool",
  "send",
  "owner",
  "box",
  "relay",
  "news",
  "note",
];
const UNLABELLED: ReadonlyArray<Step> = [
  "plain",
  "tool",
  "send",
  "owner",
  "box",
  "relay",
  "news",
  "note",
  "listed",
];
const LONGEST_TURN = 4;

const runId = RunId.make("run:1");

const turnsOf = (steps: ReadonlyArray<Step>, length: number): ReadonlyArray<ReadonlyArray<Step>> =>
  length === 0
    ? [[]]
    : turnsOf(steps, length - 1).flatMap((turn) =>
        turn.length === length - 1 ? [turn, ...steps.map((step) => [...turn, step])] : [turn],
      );

const turnItemsOf = (start: Start, steps: ReadonlyArray<Step>): ReadonlyArray<Shown> => {
  let lastSent = "nothing sent yet";
  const base = (ordinal: number) => ({
    id: TurnItemId.make(`item-${ordinal}`),
    threadId: botId,
    runId,
    nodeId: null,
    status: "completed" as const,
    ordinal,
    startedAt: at(ordinal * 1_000),
    completedAt: at(ordinal * 1_000),
    updatedAt: at(ordinal * 1_000),
  });
  const input = (ordinal: number, sender: object) => ({
    ...base(ordinal),
    type: "user_message",
    messageId: MessageId.make(`message-${ordinal}`),
    text: `ask ${ordinal}`,
    ...sender,
  });
  const text = (ordinal: number, words: string, phase?: "commentary" | "final_answer") => ({
    ...base(ordinal),
    type: "assistant_message",
    messageId: MessageId.make(`message-${ordinal}`),
    text: words,
    streaming: false,
    ...(phase === undefined ? {} : { phase }),
  });
  const byOwner = { createdBy: "user", creationSource: "mobile" };
  const byServer = { createdBy: "agent", creationSource: "server" };
  const byBot = {
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId: ThreadId.make("thread:studio"),
  };
  const news = (ordinal: number) => ({
    ...base(ordinal),
    type: "notification",
    source: { kind: "command" },
    outcome: "completed",
    summary: "The backup finished",
  });
  const itemOf = (step: Step, ordinal: number) => {
    switch (step) {
      case "owner":
        return input(ordinal, byOwner);
      case "box":
        return {
          ...base(ordinal),
          type: "user_input_request",
          requestId: `box-${ordinal}`,
          questions: [],
          questionAnswer: { requestId: `box-${ordinal}`, answers: {} },
        };
      case "relay":
        return input(ordinal, {
          ...byServer,
          messageId: MessageId.make(`${NUKO_OWNER_RELAY_PREFIX}${ordinal}:studio`),
          senderThreadId: ThreadId.make("thread:studio"),
        });
      case "news":
        return news(ordinal);
      case "tool":
        return {
          ...base(ordinal),
          type: "dynamic_tool",
          toolName: "mcp__t3-code__t3_thread_read",
          output: {},
        };
      case "note":
        return {
          ...base(ordinal),
          type: "dynamic_tool",
          toolName: "mcp__t3-code__t3_bot_note_write",
          output: {},
        };
      case "send":
        lastSent = `sent ${ordinal}`;
        return {
          ...base(ordinal),
          type: "dynamic_tool",
          toolName: "mcp__t3-code__send_to_user",
          output: { sentMessage: lastSent },
        };
      case "listed":
        return {
          ...base(ordinal),
          type: "dynamic_tool",
          toolName: "mcp__t3-code__send_to_user",
          output: { sentMessage: `found ${ordinal}`, listOnly: true },
        };
      case "respaced":
        return text(ordinal, lastSent.replaceAll(" ", "  "), "final_answer");
      case "repeat":
        return text(ordinal, ` ${lastSent}\n`, "final_answer");
      case "final":
        return text(ordinal, `text ${ordinal}`, "final_answer");
      case "comment":
        return text(ordinal, `longer text ${ordinal}`, "commentary");
      case "plain":
        return text(ordinal, `${ordinal % 2 === 0 ? "longer " : ""}text ${ordinal}`);
    }
  };
  const starter =
    start === "owner"
      ? byOwner
      : start === "another bot" || start === "bot asks"
        ? byBot
        : byServer;
  return [
    input(0, starter),
    ...(start === "result joined" ? [news(1)] : []),
    ...steps.map((step, index) => itemOf(step, index + 2)),
  ] as never;
};

const firstOwnerInputIn = (turnItems: ReadonlyArray<Shown>) =>
  turnItems.find((item) => item.type === "user_message" || item.type === "user_input_request")?.id;

const recordsOf = (start: Start, steps: ReadonlyArray<Step>) => {
  const turnItems = turnItemsOf(start, steps);
  const messages = turnItems.flatMap((item) =>
    item.type === "user_message"
      ? [makeMessage(item.messageId, runId, "user", item.text, item.ordinal * 1_000, item as never)]
      : [],
  );
  const joined = {
    owner: undefined,
    "another bot": undefined,
    continuation: undefined,
    "result joined": turnItems[1]?.id,
    "final only": firstOwnerInputIn(turnItems.slice(1)),
    private: firstOwnerInputIn(turnItems.slice(1)),
    "bot asks": firstOwnerInputIn(turnItems.slice(1)),
  }[start];
  const staysPrivate = (start === "private" || start === "bot asks") && joined === undefined;
  const run = makeRun(runId, 1, messages[0]!.id, {
    nukoVisibility:
      start === "final only" ? "owner_final_only" : staysPrivate ? "private" : "owner",
    ...(joined === undefined ? {} : { nukoOwnerJoinedItemId: joined }),
  });
  return { turnItems, messages, run };
};

const chatEntryOf = (item: Shown): NukoPeerScanEntry => {
  const createdAt = DateTime.formatIso(item.updatedAt);
  if (item.type === "user_message")
    return {
      kind: "user",
      id: item.messageId,
      messageId: item.messageId,
      runId,
      text: item.text,
      createdAt,
      createdBy: item.createdBy ?? "user",
      creationSource: item.creationSource,
      ...(item.senderThreadId === undefined ? {} : { senderThreadId: item.senderThreadId }),
    };
  if (item.type === "assistant_message")
    return {
      kind: "assistant",
      id: item.messageId,
      runId,
      text: item.text,
      createdAt,
      status: "completed",
      ...(item.phase === undefined ? {} : { phase: item.phase }),
    };
  if (item.type === "notification") return { kind: "work", runId };
  if (item.type === "user_input_request") {
    const id = `async-answer:${item.requestId}`;
    return { kind: "user", id, messageId: id, runId, text: "", createdAt, createdBy: "user" };
  }
  const text = sentMessageFromToolItem({ toolName: item.toolName, output: item.output });
  return text === undefined
    ? { kind: "work", runId, bookkeeping: nukoIsBookkeeping(item) }
    : { kind: "sent-to-user", runId, text, listOnly: sentListOnlyFromToolItem(item) };
};

const LOSES_ANSWERS: ReadonlySet<Start> = new Set<Start>([
  "continuation",
  "final only",
  "result joined",
]);

it.effect(
  "the alert picks the replies the apps' older rule shows, and also the answers it loses",
  () =>
    Effect.gen(function* () {
      const differences: string[] = [];
      for (const start of STARTS)
        for (const steps of [LABELLED, UNLABELLED].flatMap((all) => turnsOf(all, LONGEST_TURN))) {
          const { turnItems, messages, run } = recordsOf(start, steps);
          const store = makeMemoryProjectionStore({
            runs: [run],
            messages,
            turnItems: [...turnItems],
            botConfig: {},
          });
          const alert = (yield* nukoLoadRunHumanReplies(
            store as never,
            botId,
            runId,
            messages[0],
          )).map((reply) => reply.id);
          const projection = { messages, runs: [run] } as never;
          const chat = nukoExtractPeerChat(turnItems.map(chatEntryOf), {
            activeRunId: null,
            knownHumanChatRunIds: botChatRunIds(projection),
            finalAnswerOnlyRunIds: botFinalAnswerOnlyRunIds(projection),
          });
          const shown = [
            ...new Set([...chat.humanAnsweredReplyIds, ...chat.humanFinalReplyIds]),
          ].toSorted();
          const lost = LOSES_ANSWERS.has(start) && shown.every((id) => alert.includes(id));
          if (alert.toSorted().join() !== shown.join() && !lost)
            differences.push(`${start}: ${steps.join(", ")} -> alert ${alert}, chat ${shown}`);
        }
      assert.deepStrictEqual(differences, []);
    }),
);
