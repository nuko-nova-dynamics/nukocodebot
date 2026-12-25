import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, beforeEach, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { BotService } from "../../bots/BotService.ts";
import { setupWorker } from "../../bots/BotService.testkit.ts";
import { provideBots } from "../../bots/BotTestkit.ts";
import { addMemoryControlRule, resetMemoryControlStoreForTest } from "../memory/controlRules.ts";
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
    const turnsAfterTheWait = SlowClock.adjust(LATER_NOTICE_WAIT_MS * 2).pipe(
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

it.effect("a dismissal is read before twenty older notices", () => {
  const { orchestration, leader } = setupWorker();
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const chat = yield* NukoBotChat.make({});
    for (let index = 0; index < 20; index += 1)
      yield* noticeForLater(sql, leader.id, `older-${index}`, `Older ${index}`);
    yield* SlowClock.adjust("1 minute");
    const { questionId } = yield* askAbout(chat, leader.id);
    yield* chat.dismissQuestion({ threadId: leader.id, questionId });
    assert.include(yield* nextTurnReads(leader.id), question);
  }).pipe(provideBots(orchestration));
});

it.effect("dismissing an answer that never arrived does not say there was none", () => {
  const { orchestration, leader } = setupWorker();
  return Effect.gen(function* () {
    const chat = yield* NukoBotChat.make({});
    const { questionId } = yield* askAbout(chat, leader.id);
    yield* chat.recordAnswer({
      threadId: leader.id,
      questionId,
      answer: { option: 0 },
      source: "web",
    });
    const answered = yield* chat.delivery.find(questionId);
    yield* chat.delivery.move(answered!, ["pending"], "failed");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE nuko_bot_questions SET mail_state = 'held'`;
    yield* chat.dismissQuestion({ threadId: leader.id, questionId });
    const read = yield* nextTurnReads(leader.id);
    assert.include(read, "did not reach you");
    assert.notInclude(read, "without answering");
    assert.include(
      read,
      "waits for approval in Behest, which then sends it: do not send it again.",
    );
  }).pipe(provideBots(orchestration));
});

it.effect("the question of a card dismissed while incognito stays out of the line", () => {
  const { orchestration, leader } = setupWorker();
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const chat = yield* NukoBotChat.make({});
    const { questionId } = yield* askAbout(chat, leader.id);
    yield* chat.subjects.follow(follower, "subject:mail-1", { questionId, owner: "Leader" });
    yield* addMemoryControlRule(
      { botThreadId: leader.id, mode: "incognito", createdAtMs: 0, expiresAtMs: 60_000 },
      sql,
    );
    yield* SlowClock.adjust("1 second");
    yield* chat.dismissQuestion({ threadId: leader.id, questionId });
    yield* SlowClock.adjust("1 hour");
    for (const reader of [leader.id, follower]) {
      const read = yield* nextTurnReads(reader);
      assert.include(read, `a private card (questionId ${questionId})`);
      assert.notInclude(read, question);
    }
  }).pipe(provideBots(orchestration), Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest)));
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
