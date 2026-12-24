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
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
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
type Shown = TurnItemOf<"user_message" | "assistant_message" | "dynamic_tool">;
type Start = "owner" | "final only" | "private";
type Step = "final" | "comment" | "plain" | "repeat" | "tool" | "send" | "owner" | "relay";

const STARTS: ReadonlyArray<Start> = ["owner", "final only", "private"];
const LABELLED: ReadonlyArray<Step> = [
  "final",
  "comment",
  "repeat",
  "tool",
  "send",
  "owner",
  "relay",
];
const UNLABELLED: ReadonlyArray<Step> = ["plain", "tool", "send", "owner", "relay"];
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
  const itemOf = (step: Step, ordinal: number) => {
    switch (step) {
      case "owner":
        return input(ordinal, byOwner);
      case "relay":
        return input(ordinal, {
          ...byServer,
          messageId: MessageId.make(`${NUKO_OWNER_RELAY_PREFIX}${ordinal}:studio`),
          senderThreadId: ThreadId.make("thread:studio"),
        });
      case "tool":
        return {
          ...base(ordinal),
          type: "dynamic_tool",
          toolName: "mcp__t3-code__t3_thread_read",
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
      case "repeat":
        return text(ordinal, ` ${lastSent}\n`, "final_answer");
      case "final":
        return text(ordinal, `text ${ordinal}`, "final_answer");
      case "comment":
        return text(ordinal, `text ${ordinal}`, "commentary");
      case "plain":
        return text(ordinal, `text ${ordinal}`);
    }
  };
  return [
    input(0, start === "owner" ? byOwner : byServer),
    ...steps.map((step, index) => itemOf(step, index + 1)),
  ] as never;
};

const recordsOf = (start: Start, steps: ReadonlyArray<Step>) => {
  const turnItems = turnItemsOf(start, steps);
  const messages = turnItems.flatMap((item) =>
    item.type === "user_message"
      ? [makeMessage(item.messageId, runId, "user", item.text, item.ordinal * 1_000, item as never)]
      : [],
  );
  const joined =
    start === "owner"
      ? undefined
      : turnItems.find((item, index) => index > 0 && item.type === "user_message")?.id;
  const run = makeRun(runId, 1, messages[0]!.id, {
    nukoVisibility:
      start === "final only"
        ? "owner_final_only"
        : start === "private" && joined === undefined
          ? "private"
          : "owner",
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
  const text = sentMessageFromToolItem({ toolName: item.toolName, output: item.output });
  return text === undefined ? { kind: "work", runId } : { kind: "sent-to-user", runId, text };
};

it.effect("the alert picks the replies the chat shows, in every short turn", () =>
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
        if (alert.join() !== shown.join())
          differences.push(`${start}: ${steps.join(", ")} -> alert ${alert}, chat ${shown}`);
      }
    assert.deepStrictEqual(differences, []);
  }),
);
