import { assert, beforeEach, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { BotService } from "../../bots/BotService.ts";
import { setupWorker } from "../../bots/BotService.testkit.ts";
import { provideBots } from "../../bots/BotTestkit.ts";
import { swapNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import { LATER_NOTICE_WAIT_MS, noticeForLater, nukoLaterNotices } from "../wakeNews.ts";
import * as NukoBotChat from "./BotChatService.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

const nextTurnReads = (threadId: ThreadId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    nukoLaterNotices(
      sql,
      { id: RunId.make("run:next"), threadId, userMessageId: MessageId.make("message:next") },
      new Set(),
    ),
  );

const follower = ThreadId.make("bot:follower");
const question = "Send Dana the new prices?";
const askAbout = (chat: NukoBotChat.NukoBotChat["Service"], botThreadId: ThreadId) =>
  chat.ask({
    botThreadId,
    question,
    options: [{ label: "Yes" }, { label: "No" }],
    runId: null,
    subject: "subject:mail-1",
  });

it.effect("a Bot reads in its next turn that its card was dismissed, and no turn starts", () => {
  const { orchestration, leader } = setupWorker();
  return Effect.gen(function* () {
    const bots = yield* BotService;
    const chat = yield* NukoBotChat.make({});
    const turnsAfterTheWait = TestClock.adjust(LATER_NOTICE_WAIT_MS * 2).pipe(
      Effect.andThen(bots.flushWakeBatches()),
      Effect.map(() => orchestration.sent.length),
    );
    const { questionId } = yield* askAbout(chat, leader.id);
    yield* chat.subjects.follow(follower, "subject:mail-1", { questionId, owner: "Leader" });
    yield* chat.dismissQuestion({ threadId: leader.id, questionId });
    yield* chat.dismissQuestion({ threadId: leader.id, questionId });
    assert.strictEqual(yield* turnsAfterTheWait, 0);

    for (const reader of [leader.id, follower]) {
      const read = yield* nextTurnReads(reader);
      assert.strictEqual(read.split(question).length, 2);
      assert.include(read, `${TEST_OWNER.name} dismissed the card`);
      assert.include(read, "neither a yes nor a no");
    }

    yield* noticeForLater(yield* SqlClient.SqlClient, leader.id, "other", "Other news");
    assert.strictEqual(yield* turnsAfterTheWait, 1);
  }).pipe(provideBots(orchestration));
});

it.effect("a card the Bot closed itself, or one that was answered, tells it nothing", () => {
  const { orchestration, leader } = setupWorker();
  return Effect.gen(function* () {
    const chat = yield* NukoBotChat.make({});
    const { questionId } = yield* askAbout(chat, leader.id);
    yield* chat.closeQuestion({ botThreadId: leader.id, questionId, reason: "Answered in chat" });
    yield* chat.dismissQuestion({ threadId: leader.id, questionId });
    assert.strictEqual(yield* nextTurnReads(leader.id), "");
  }).pipe(provideBots(orchestration));
});
