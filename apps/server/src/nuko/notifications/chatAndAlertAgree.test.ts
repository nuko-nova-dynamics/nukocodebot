import { assert, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { botChatRunIds, NUKO_OWNER_RELAY_PREFIX } from "@t3tools/contracts/bots";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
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
import { nukoDecideTexts, type NukoOpening } from "../shownTexts.ts";
import { nukoOpeningOf } from "../shownTextsStamp.ts";
import { nukoLoadRunHumanReplies } from "./messagedKind.ts";

type TurnItemOf<T extends OrchestrationV2TurnItem["type"]> = Extract<
  OrchestrationV2TurnItem,
  { readonly type: T }
>;
type Shown = TurnItemOf<
  "user_message" | "assistant_message" | "dynamic_tool" | "notification" | "user_input_request"
>;
type Start =
  | "bot asks"
  | "owner"
  | "another bot"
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
  | "cut"
  | "peer"
  | "group"
  | "saved"
  | "final saved"
  | "repeat"
  | "plain repeat"
  | "respaced"
  | "listed"
  | "tool"
  | "send"
  | "owner"
  | "relay"
  | "box";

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
const CLAUDE: ReadonlyArray<Step> = [
  "comment",
  "plain",
  "tool",
  "note",
  "listed",
  "send",
  "news",
  "owner",
  "box",
  "relay",
];
const UNSETTLED: ReadonlyArray<Step> = [
  "comment",
  "plain",
  "peer",
  "send",
  "plain repeat",
  "final",
  "tool",
  "owner",
  "box",
];
const BESIDE_A_PEER: ReadonlyArray<Step> = ["plain", "final", "peer", "group", "owner"];
const LONGEST_TURN = 4;
const STUDIO = { threadId: ThreadId.make("thread:studio"), name: "Studio" };
const GROUP = {
  groupId: "opening",
  groupName: "Opening",
  hop: 0,
  recentSpeakers: [],
  sender: STUDIO,
  members: [STUDIO],
};

const runId = RunId.make("run:1");

const turnsOf = (steps: ReadonlyArray<Step>, length: number): ReadonlyArray<ReadonlyArray<Step>> =>
  length === 0
    ? [[]]
    : turnsOf(steps, length - 1).flatMap((turn) =>
        turn.length === length - 1 ? [turn, ...steps.map((step) => [...turn, step])] : [turn],
      );

const TURNS = [
  ...[LABELLED, UNLABELLED, CLAUDE, UNSETTLED].flatMap((all) => turnsOf(all, LONGEST_TURN)),
  ...turnsOf(BESIDE_A_PEER, 5),
];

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
      case "relay":
        return input(ordinal, {
          ...byServer,
          messageId: MessageId.make(`${NUKO_OWNER_RELAY_PREFIX}${ordinal}:studio`),
          senderThreadId: ThreadId.make("thread:studio"),
        });
      case "box":
        return {
          ...base(ordinal),
          type: "user_input_request",
          requestId: `box-${ordinal}`,
          questions: [],
          questionAnswer: { requestId: `box-${ordinal}`, answers: {} },
        };
      case "news":
        return news(ordinal);
      case "peer":
        return input(ordinal, byBot);
      case "group":
        return input(ordinal, { ...byBot, nukoBotGroup: GROUP });
      case "cut":
        return { ...text(ordinal, `cut text ${ordinal}`), status: "interrupted" as const };
      case "saved":
        return text(ordinal, "FLUSHED");
      case "final saved":
        return text(ordinal, "FLUSHED", "final_answer");
      case "plain repeat":
        return text(ordinal, lastSent);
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
  turnItems.find(
    (item) =>
      (item.type === "user_message" && item.creationSource !== "mcp") ||
      item.type === "user_input_request",
  )?.id;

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

const chatEntryOf = (item: Shown): ReadonlyArray<NukoPeerScanEntry> => {
  const createdAt = DateTime.formatIso(item.updatedAt);
  if (item.type === "user_message")
    return [
      {
        kind: "user",
        id: item.messageId,
        messageId: item.messageId,
        runId,
        text: item.text,
        createdAt,
        createdBy: item.createdBy ?? "user",
        creationSource: item.creationSource,
        ...(item.senderThreadId === undefined ? {} : { senderThreadId: item.senderThreadId }),
        nukoBotGroup: item.nukoBotGroup,
      },
    ];
  if (item.type !== "assistant_message") return [];
  const { messageId: id, text, nukoShows } = item;
  return [{ kind: "assistant", id, runId, text, createdAt, nukoShows }];
};

const asTheServerStoresThem = (
  run: OrchestrationV2Run,
  turnItems: ReadonlyArray<Shown>,
): ReadonlyArray<Shown> => {
  let stored: ReadonlyArray<Shown> = [];
  const decide = (end: "running" | "completed") => {
    const joined = run.nukoOwnerJoinedItemId;
    const opened = joined === undefined || stored.some((item) => item.id === joined);
    const opening = opened
      ? nukoOpeningOf(run, stored, false)
      : { kind: run.nukoVisibility === "owner_final_only" ? "final answer" : "private" };
    const decided = nukoDecideTexts({ items: stored, opening: opening as NukoOpening, end });
    stored = stored.map((item) => {
      const nukoShows = decided.get(item.id);
      return nukoShows === undefined ? item : ({ ...item, nukoShows } as Shown);
    });
  };
  for (const item of turnItems) {
    stored = [...stored, item];
    decide("running");
  }
  decide("completed");
  return stored;
};

const repliesOf = Effect.fnUntraced(function* (start: Start, steps: ReadonlyArray<Step>) {
  const { turnItems, messages, run } = recordsOf(start, steps);
  const stored = asTheServerStoresThem(run, turnItems);
  const store = makeMemoryProjectionStore({
    runs: [run],
    messages,
    turnItems: [...stored],
    botConfig: {},
  });
  const alert = (yield* nukoLoadRunHumanReplies(store as never, botId, runId, messages[0])).map(
    (reply) => reply.id,
  );
  const chat = nukoExtractPeerChat(stored.flatMap(chatEntryOf), {
    activeRunId: null,
    knownHumanChatRunIds: botChatRunIds({ messages, runs: [run] } as never),
  });
  const quotable = stored.flatMap((item) =>
    item.type === "assistant_message" && item.nukoShows === "answer" ? [item.messageId] : [],
  );
  return { alert, quotable, shown: [...chat.shownReplyIds].toSorted() };
});

const EXPECTED: ReadonlyArray<readonly [Start, ReadonlyArray<Step>, ReadonlyArray<number>]> = [
  ["result joined", ["comment", "tool", "plain"], [4]],
  ["result joined", ["comment", "tool", "comment", "tool", "plain"], [6]],
  ["final only", ["comment", "tool", "plain"], [4]],
  ["final only", ["comment", "tool", "plain", "owner"], [4]],
  ["result joined", ["comment", "send", "final"], [4]],
  ["result joined", ["comment", "send", "plain"], [4]],
  ["final only", ["comment", "send", "final"], [4]],
  ["final only", ["comment", "send", "plain"], [4]],
  ["result joined", ["comment", "tool"], []],
  ["result joined", ["comment", "plain", "tool"], []],
  ["result joined", ["comment", "plain", "news"], []],
  ["final only", ["comment", "plain", "news", "comment"], []],
  ["final only", ["comment", "peer", "plain", "owner"], []],
  ["final only", ["peer", "final", "cut", "owner"], [3]],
  ["private", ["comment", "tool", "plain"], []],
  ["result joined", ["saved"], []],
  ["result joined", ["comment", "note", "saved"], []],
  ["result joined", ["comment", "note", "final saved"], []],
  ["result joined", ["comment", "plain", "saved"], [3]],
  ["result joined", ["final", "note", "final saved"], [2]],
  ["final only", ["comment", "note", "saved"], []],
  ["private", ["comment", "note", "owner", "plain", "saved"], [5]],
  ["private", ["owner", "final", "note", "final saved"], [3]],
  ["private", ["owner", "comment", "note"], [3]],
  ["private", ["owner", "comment", "note", "saved"], [3]],
  ["private", ["comment", "tool", "plain", "owner"], []],
];

it.effect("shows the answer of a turn that labels only its progress notes", () =>
  Effect.gen(function* () {
    for (const [start, steps, expected] of EXPECTED) {
      const { alert, shown } = yield* repliesOf(start, steps);
      const order = `${start}: ${steps.join(", ")}`;
      const ids = expected.map((ordinal) => `message-${ordinal}`);
      assert.deepStrictEqual([order, "chat", ...shown], [order, "chat", ...ids]);
      assert.deepStrictEqual([order, "alert", ...alert], [order, "alert", ...ids]);
    }
  }),
);

it.effect("the alert quotes only what the chat shows, and misses no answer, in every turn", () =>
  Effect.gen(function* () {
    const differences: string[] = [];
    for (const start of STARTS)
      for (const steps of TURNS) {
        const { alert, quotable, shown } = yield* repliesOf(start, steps);
        const agrees =
          alert.every((id) => shown.includes(id!)) && quotable.every((id) => alert.includes(id));
        if (!agrees)
          differences.push(`${start}: ${steps.join(", ")} -> alert ${alert}, chat ${shown}`);
      }
    assert.deepStrictEqual(differences, []);
  }),
);
