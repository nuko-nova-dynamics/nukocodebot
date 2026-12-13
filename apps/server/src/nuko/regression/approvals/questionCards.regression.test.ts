/**
 * Protected regression tests: a Bot's question cards: a refused answer is sent again once background work ends,
 * Julio can dismiss a card, the chief of staff answers reporting Bots' cards, and a
 * typed answer goes only to the card he picked.
 * See docs/nuko/regression-suite/approvals-behest-merge-gate.md.
 */
import { assert, it } from "@effect/vitest";
import { EnvironmentId, type ThreadBotConfig, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as BotService from "../../../bots/BotService.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import type { ProjectionStoreV2Shape } from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { nukoIsOwnerMessage } from "../../ownerMessage.ts";
import { nukoQuestionAnswerMessageId } from "../../botChat/answerMessage.ts";
import {
  nukoBotAskAction,
  nukoBotQuestionAnswerAction,
  nukoBotQuestionCloseAction,
} from "../../botChat/askTool.ts";
import * as NukoBotChat from "../../botChat/BotChatService.ts";
import {
  makeNukoQuestionDelivery,
  NukoQuestionDelivery,
  NUKO_ANSWER_DELIVERY_WAIT_MS,
} from "../../botChat/questions.ts";
import type { NukoBotQuestion } from "@t3tools/contracts";
import { nukoAnswerTarget } from "@t3tools/shared/nuko/chatCards";
import { beforeEach, expect } from "vite-plus/test";
import { setNukoOwner } from "../../owner.ts";
import {
  ask,
  chatLayer,
  decodeLegacyQuestion,
  refusedWorld,
} from "../../botChat/questionCards.testkit.ts";

const botId = ThreadId.make("bot-nico");

// These tests assert the text Julio's installs get.
beforeEach(() => setNukoOwner({ name: "Julio", pronouns: "he" }));

// Regression for #537: https://github.com/nuko-nova-dynamics/nuko/pull/537
// Julio's card answer reached a Claude Bot while its background command ran, was refused as a
// setting change, and the card never sent it again.
it.effect(
  "#537 an answer Claude refused for background work waits for the work, then goes again",
  () =>
    Effect.gen(function* () {
      const chat = yield* NukoBotChat.NukoBotChat;
      const { world, delivery: make, sent } = refusedWorld(chat);
      const delivery = yield* make;
      const questionId = yield* ask(chat);
      yield* delivery.answer({ threadId: botId, questionId, answer: { option: 0 }, client: "web" });
      yield* delivery.reconcile;
      yield* TestClock.adjust(NUKO_ANSWER_DELIVERY_WAIT_MS);
      yield* delivery.reconcile;
      // Held while the background command runs: no Send again, and nothing sent twice.
      assert.notStrictEqual((yield* chat.questionState(questionId))?.delivery, "failed");
      // A native subagent still running holds it too.
      world.working = false;
      world.subagent = true;
      yield* delivery.reconcile;
      assert.lengthOf(sent(), 1);

      const held = yield* chat.delivery.find(questionId);
      world.subagent = false;
      yield* delivery.reconcile;
      // The retry keeps its wait's start, so a Stop pressed during the wait still holds it.
      const rearmed = yield* chat.delivery.find(questionId);
      assert.strictEqual(rearmed?.attempt, 1);
      assert.strictEqual(rearmed?.deliverySince, held?.deliverySince);
      yield* delivery.reconcile;
      assert.deepStrictEqual(sent(), [
        nukoQuestionAnswerMessageId(questionId, 0),
        nukoQuestionAnswerMessageId(questionId, 1),
      ]);
      // Refused again with no work left: one automatic try, then Send again is Julio's.
      yield* delivery.reconcile;
      assert.strictEqual((yield* chat.questionState(questionId))?.delivery, "failed");
      assert.lengthOf(sent(), 2);
    }).pipe(Effect.provide(chatLayer())),
);

// Regression for #470: https://github.com/nuko-nova-dynamics/nuko/pull/470
it.effect("#470 Julio can dismiss an open or failed card without messaging the Bot", () =>
  Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    const openId = yield* ask(chat, "Accept the channel invite?");
    const failedId = yield* ask(chat, "Deploy staging?");
    const answeredId = yield* ask(chat, "Keep the branch?");

    // Answer two cards; mark one failed and leave the other pending.
    yield* chat.recordAnswer({
      threadId: botId,
      questionId: failedId,
      answer: { option: 0 },
      source: "web",
    });
    yield* chat.recordAnswer({
      threadId: botId,
      questionId: answeredId,
      answer: { option: 1 },
      source: "web",
    });
    const failedStored = yield* chat.delivery.find(failedId);
    yield* chat.delivery.move(failedStored!, ["pending"], "failed");

    // Dismissing an open card closes it without queuing any delivery message.
    const dismissed = yield* chat.dismissQuestion({ threadId: botId, questionId: openId });
    assert.strictEqual(dismissed.status, "answered");
    assert.strictEqual(dismissed.delivery, "delivered");
    assert.isNull(dismissed.answer);
    assert.deepStrictEqual(dismissed.closed, { by: "owner" });
    // Older apps still decode the closed card cleanly.
    const legacy = decodeLegacyQuestion(dismissed);
    assert.isNull(legacy.answer);

    // Idempotent if dismissed a second time; refuses another Bot's thread id.
    const again = yield* chat.dismissQuestion({ threadId: botId, questionId: openId });
    assert.deepStrictEqual(again.closed, { by: "owner" });
    const wrongBot = yield* chat
      .dismissQuestion({ threadId: ThreadId.make("bot-other"), questionId: openId })
      .pipe(Effect.flip);
    assert.include(wrongBot.message, "not this Bot's");

    // Needs you now lists only the failed card, carrying failedCard so the sidebar names and can dismiss it.
    const waitingFailed = yield* chat.questionsWaiting.pipe(Stream.runHead);
    if (waitingFailed._tag !== "Some") throw new Error("Expected waiting snapshot");
    assert.deepStrictEqual(
      waitingFailed.value.map((w) => ({
        threadId: w.threadId,
        count: w.count,
        failed: w.failed,
        newest: w.newest,
        failedCard: w.failedCard,
      })),
      [
        {
          threadId: botId,
          count: 1,
          failed: 1,
          newest: null,
          failedCard: { questionId: failedId, question: "Deploy staging?" },
        },
      ],
    );

    // Dismissing the failed card clears it from Needs you and stops delivery retries.
    const dismissedFailed = yield* chat.dismissQuestion({
      threadId: botId,
      questionId: failedId,
    });
    assert.deepStrictEqual(dismissedFailed.closed, { by: "owner" });
    const waitingAfter = yield* chat.questionsWaiting.pipe(Stream.runHead);
    if (waitingAfter._tag !== "Some") throw new Error("Expected waiting snapshot");
    assert.deepStrictEqual(waitingAfter.value, []);
    const work = yield* chat.delivery.work;
    assert.deepStrictEqual(
      work.answers.map((q) => q.questionId),
      [answeredId],
    );

    // Dismissing an already-answered (pending) card leaves Julio's answer intact.
    const untouched = yield* chat.dismissQuestion({ threadId: botId, questionId: answeredId });
    assert.isUndefined(untouched.closed);
    assert.deepStrictEqual(untouched.answer, { option: 1 });
    assert.strictEqual(untouched.delivery, "pending");
  }).pipe(Effect.provide(chatLayer())),
);

// Regression for #676: https://github.com/nuko-nova-dynamics/nuko/pull/676
it.effect(
  "#676 the chief of staff answers reporting Bots' cards for Julio, never cards only Julio may answer",
  () =>
    Effect.gen(function* () {
      const chat = yield* NukoBotChat.NukoBotChat;
      const chiefId = ThreadId.make("bot-chief-nico");
      const reporterId = ThreadId.make("bot-miami-web-ai");
      const peerId = ThreadId.make("bot-unassigned-peer");
      const followerId = ThreadId.make("bot-follower");

      const dispatched: Array<Record<string, unknown>> = [];
      const bots: Record<
        string,
        {
          readonly id: ThreadId;
          readonly title: string;
          readonly archivedAt: string | null;
          readonly deletedAt: string | null;
          readonly botConfig: ThreadBotConfig;
        }
      > = {
        [chiefId]: {
          id: chiefId,
          title: "Nico",
          archivedAt: null,
          deletedAt: null,
          botConfig: { enabled: true, muteChildren: false, chief: true, actsForMe: true },
        },
        [reporterId]: {
          id: reporterId,
          title: "Miami Web AI",
          archivedAt: null,
          deletedAt: null,
          botConfig: { enabled: true, muteChildren: false, reportsTo: chiefId },
        },
        [followerId]: {
          id: followerId,
          title: "QA Bot",
          archivedAt: null,
          deletedAt: null,
          botConfig: { enabled: true, muteChildren: false, reportsTo: chiefId },
        },
        [peerId]: {
          id: peerId,
          title: "Independent",
          archivedAt: null,
          deletedAt: null,
          botConfig: { enabled: true, muteChildren: false, chief: true },
        },
      };

      const makeShell = (id: ThreadId) => {
        const entry = bots[id];
        if (entry === undefined) return null;
        return {
          ...entry,
          lineage: { parentThreadId: null },
          activeRunId: null,
        };
      };

      const projections = {
        findThread: (id: ThreadId) => Effect.succeed(makeShell(id)),
        getMessagesById: () => Effect.succeed(new Map()),
        getRun: () => Effect.undefined,
        getThreadRecords: () => Effect.succeed({ runs: [], turnItems: [] }),
        hasRunInterruptRequest: () => Effect.succeed(false),
        findFirstManualContinuation: () => Effect.undefined,
      } as unknown as ProjectionStoreV2Shape;

      const delivery = yield* makeNukoQuestionDelivery({
        chat,
        projections,
        dispatch: (command) => {
          dispatched.push(command as unknown as Record<string, unknown>);
          return Effect.succeed({ sequence: dispatched.length } as never);
        },
        continuationPending: () => Effect.succeed(false),
        stopRequestedSince: () => Effect.succeed(false),
      });

      const threadsService = {
        getThreadShell: (id: ThreadId) => Effect.succeed(makeShell(id)),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"];

      const botService = {
        isBot: (id: ThreadId) => Effect.succeed(id in bots),
        otherBots: (id: ThreadId) =>
          Effect.succeed(
            Object.values(bots)
              .filter((bot) => bot.id !== id)
              .map((bot) => ({ threadId: bot.id })),
          ),
      } as unknown as BotService.BotService["Service"];

      const scopeFor = (id: ThreadId) =>
        ({
          environmentId: EnvironmentId.make("env-home"),
          requestNamespace: "mcp",
          thread: { threadId: id, bot: true, subagent: false },
        }) as unknown as McpInvocationContext.McpInvocationScope;

      const runWith = <
        A,
        E,
        R extends
          | McpInvocationContext.McpInvocationContext
          | ThreadManagementService.ThreadManagementService
          | BotService.BotService
          | NukoBotChat.NukoBotChat
          | NukoQuestionDelivery,
      >(
        callerId: ThreadId,
        effect: Effect.Effect<A, E, R>,
      ) =>
        effect.pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(callerId)),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threadsService),
          Effect.provideService(BotService.BotService, botService),
          Effect.provideService(NukoQuestionDelivery, delivery),
        );

      // 1. Reporter opens a forOwner card, a draft (onlyOwner) card, and an RSI (onlyOwner) card.
      const { questionId: mergeCardId } = yield* chat.ask({
        botThreadId: reporterId,
        question: "Merge PR #1559?",
        options: [{ label: "Yes" }, { label: "No" }],
        runId: null,
        subject: "subject:github.com/acme/web#1559",
      });
      const { questionId: draftCardId } = yield* chat.ask({
        botThreadId: reporterId,
        question: "Send this email?",
        options: [{ label: "Send" }, { label: "Discard" }],
        draft: { kind: "email", to: "a@example.com", subject: "Hi", body: "Hello" },
        runId: null,
      });
      const { questionId: rsiCardId } = yield* chat.ask({
        botThreadId: reporterId,
        question: "Approve RSI policy change?",
        options: [{ label: "Approve" }, { label: "Reject" }],
        subject: "rsi:approval:imp-1:1",
        runId: null,
      });
      const { questionId: boxCardId } = yield* chat.ask({
        botThreadId: reporterId,
        question: "Delete held box with uncommitted changes?",
        options: [{ label: "Delete the box" }, { label: "Keep it" }],
        subject: "subject:nuko-box-kept/box-1",
        runId: null,
      });
      const { questionId: secretOptionCardId } = yield* chat.ask({
        botThreadId: reporterId,
        question: "Which token option?",
        options: [
          { label: "Use ghp_1234567890abcdefghijklmnopqrstuvwxyz1234" },
          { label: "Cancel" },
        ],
        runId: null,
      });
      const { questionId: pendingAnnounceCardId } = yield* chat.ask({
        botThreadId: reporterId,
        question: "Syncing across machines?",
        options: [{ label: "Yes" }, { label: "No" }],
        subject: "subject:github.com/acme/web#1560",
        holdAnnounce: true,
        runId: null,
      });
      const { questionId: ownCardId } = yield* chat.ask({
        botThreadId: chiefId,
        question: "Approve Nico's own question?",
        options: [{ label: "Yes" }, { label: "No" }],
        runId: null,
      });
      const { questionId: peerCardId } = yield* chat.ask({
        botThreadId: peerId,
        question: "Independent Bot card?",
        options: [{ label: "Yes" }, { label: "No" }],
        runId: null,
      });

      // 2. Chief sees reporting Bot's open cards in reportsOpenQuestions, with ownerOnly flags,
      //    while credential-bearing cards and announce_pending cards are withheld.
      const chiefMemory = yield* runWith(
        chiefId,
        NukoBotChat.nukoReadOpenQuestions(chiefId, botService, threadsService),
      );
      const listed = chiefMemory.reportsOpenQuestions ?? [];
      assert.deepStrictEqual(
        listed.map((c) => ({ id: c.questionId, bot: c.botName, ownerOnly: c.ownerOnly ?? false })),
        [
          { id: mergeCardId, bot: "Miami Web AI", ownerOnly: false },
          { id: draftCardId, bot: "Miami Web AI", ownerOnly: true },
          { id: rsiCardId, bot: "Miami Web AI", ownerOnly: true },
          { id: boxCardId, bot: "Miami Web AI", ownerOnly: true },
        ],
      );

      // 3. Another reporting Bot follows the same subject card before it is answered.
      const followerAsk = yield* runWith(
        followerId,
        nukoBotAskAction({
          question: "Merge PR #1559?",
          options: [{ label: "Yes" }, { label: "No" }],
          subject: "https://github.com/acme/web/pull/1559",
        }),
      );
      assert.include(followerAsk.next, "already asked");

      // 4. Chief asking about the same subject gets told it can answer directly with t3_bot_question_answer.
      const chiefSubjectAsk = yield* runWith(
        chiefId,
        nukoBotAskAction({
          question: "Merge PR #1559?",
          options: [{ label: "Yes" }, { label: "No" }],
          subject: "https://github.com/acme/web/pull/1559",
        }),
      );
      assert.include(chiefSubjectAsk.next, "t3_bot_question_answer");
      assert.include(chiefSubjectAsk.next, mergeCardId);

      // 5. Non-chief Bot, own card, non-reporting Bot, onlyOwner cards, and secret text are denied.
      const nonChiefErr = yield* runWith(
        reporterId,
        nukoBotQuestionAnswerAction({ questionId: mergeCardId, option: 0 }),
      ).pipe(Effect.flip);
      assert.strictEqual(nonChiefErr.code, "capability_denied");

      const ownErr = yield* runWith(
        chiefId,
        nukoBotQuestionAnswerAction({ questionId: ownCardId, option: 0 }),
      ).pipe(Effect.flip);
      assert.strictEqual(ownErr.code, "capability_denied");

      const peerErr = yield* runWith(
        chiefId,
        nukoBotQuestionAnswerAction({ questionId: peerCardId, option: 0 }),
      ).pipe(Effect.flip);
      assert.strictEqual(peerErr.code, "capability_denied");

      const draftErr = yield* runWith(
        chiefId,
        nukoBotQuestionAnswerAction({ questionId: draftCardId, option: 0 }),
      ).pipe(Effect.flip);
      assert.strictEqual(draftErr.code, "capability_denied");

      const rsiErr = yield* runWith(
        chiefId,
        nukoBotQuestionAnswerAction({ questionId: rsiCardId, option: 0 }),
      ).pipe(Effect.flip);
      assert.strictEqual(rsiErr.code, "capability_denied");

      const boxErr = yield* runWith(
        chiefId,
        nukoBotQuestionAnswerAction({ questionId: boxCardId, option: 0 }),
      ).pipe(Effect.flip);
      assert.strictEqual(boxErr.code, "capability_denied");

      const secretOptionErr = yield* runWith(
        chiefId,
        nukoBotQuestionAnswerAction({ questionId: secretOptionCardId, option: 0 }),
      ).pipe(Effect.flip);
      assert.strictEqual(secretOptionErr.code, "capability_denied");

      const pendingAnnounceErr = yield* runWith(
        chiefId,
        nukoBotQuestionAnswerAction({ questionId: pendingAnnounceCardId, option: 0 }),
      ).pipe(Effect.flip);
      assert.include(pendingAnnounceErr.message, "still syncing");

      const secretErr = yield* runWith(
        chiefId,
        nukoBotQuestionAnswerAction({
          questionId: mergeCardId,
          text: "Use token ghp_1234567890abcdefghijklmnopqrstuvwxyz1234",
        }),
      ).pipe(Effect.flip);
      assert.strictEqual(secretErr.code, "capability_denied");

      // Direct service-layer guard also blocks chief answers on onlyOwner cards.
      const directRsiErr = yield* chat
        .recordAnswer({
          threadId: reporterId,
          questionId: rsiCardId,
          answer: { option: 0 },
          source: "web",
          answeredBy: { botThreadId: chiefId, name: "Nico" },
        })
        .pipe(Effect.flip);
      assert.include(directRsiErr.message, "Only Julio");

      // 6. Chief answers the reporting Bot's forOwner card -> closes with answeredBy and delivers with chief provenance.
      const answered = yield* runWith(
        chiefId,
        nukoBotQuestionAnswerAction({ questionId: mergeCardId, option: 0 }),
      );
      assert.isTrue(answered.answered);
      const state = yield* chat.questionState(mergeCardId);
      assert.strictEqual(state?.status, "answered");
      assert.deepStrictEqual(state?.answeredBy, { botThreadId: chiefId, name: "Nico" });

      yield* delivery.reconcile;
      const reporterMsg = dispatched.find(
        (cmd) => cmd.type === "message.dispatch" && cmd.threadId === reporterId,
      );
      assert.isDefined(reporterMsg);
      assert.strictEqual(reporterMsg?.createdBy, "agent");
      assert.strictEqual(reporterMsg?.creationSource, "server");
      assert.strictEqual(reporterMsg?.senderThreadId, chiefId);
      assert.deepStrictEqual(reporterMsg?.nukoBotTurn, { bot: "Nico", actsForMe: true });
      assert.isFalse(
        nukoIsOwnerMessage(reporterMsg as unknown as Parameters<typeof nukoIsOwnerMessage>[0]),
      );
      assert.include(
        String(reporterMsg?.text),
        "Nuko: Nico (chief of staff) answered this decision card for Julio.",
      );

      // Shared follower also receives the chief's answer with chief provenance, never as Julio's own message.
      const followerMsg = dispatched.find(
        (cmd) => cmd.type === "message.dispatch" && cmd.threadId === followerId,
      );
      assert.isDefined(followerMsg);
      assert.strictEqual(followerMsg?.createdBy, "agent");
      assert.strictEqual(followerMsg?.creationSource, "server");
      assert.strictEqual(followerMsg?.senderThreadId, chiefId);
      assert.deepStrictEqual(followerMsg?.nukoBotTurn, { bot: "Nico", actsForMe: true });
      assert.isFalse(
        nukoIsOwnerMessage(followerMsg as unknown as Parameters<typeof nukoIsOwnerMessage>[0]),
      );
      assert.include(String(followerMsg?.text), "Nico (chief of staff) answered this");

      // 7. Repeat ask and close attempts credit Nico (chief of staff), never Julio.
      const repeatAsk = yield* runWith(
        reporterId,
        nukoBotAskAction({
          question: "Merge PR #1559?",
          options: [{ label: "Yes" }, { label: "No" }],
          subject: "https://github.com/acme/web/pull/1559",
        }),
      );
      assert.include(repeatAsk.next, "Nico (chief of staff) already answered");
      assert.notInclude(repeatAsk.next, "Julio already answered");

      const closeAttempt = yield* runWith(
        reporterId,
        nukoBotQuestionCloseAction({ questionId: mergeCardId, reason: "Obsolete" }),
      );
      assert.isFalse(closeAttempt.closed);
      assert.include(closeAttempt.next, "Nico (chief of staff) already answered");
    }).pipe(Effect.provide(chatLayer())),
);

// Regression for #460: https://github.com/nuko-nova-dynamics/nuko/pull/460
it("#460 a typed answer goes only to the card Julio picked, never to another open card", () => {
  const card = (questionId: string, createdAt: string) =>
    ({
      questionId,
      createdAt,
      question: `Question ${questionId}?`,
      options: [{ label: "Yes" }, { label: "No" }],
      status: "open",
      answer: null,
      answeredAt: null,
      delivery: null,
      unanchored: false,
    }) satisfies NukoBotQuestion;
  const b = card("b", "2026-12-03T10:00:00.000Z");
  const a = card("a", "2026-12-03T11:00:00.000Z");
  const pickedB = { kind: "card", questionId: "b" } as const;
  const answeredB = { ...b, status: "answered" as const, answer: { option: 0 } };
  expect(nukoAnswerTarget([b, a], undefined)).toBeNull();
  expect(nukoAnswerTarget([b, a], pickedB)?.questionId).toBe("b");
  expect(nukoAnswerTarget([answeredB, a], pickedB)).toBeNull();
});
