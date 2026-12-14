/**
 * Protected regression tests: a Bot's question cards: a refused answer is sent again once background work ends,
 * Alex can dismiss a card, the chief of staff answers reporting Bots' cards, and a
 * typed answer goes only to the card he picked.
 */
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  isBotChatMessage,
  isBotPeerMessage,
  type NukoBotQuestion,
  RunId,
  type ThreadBotConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as BotService from "../../../bots/BotService.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import type { ProjectionStoreV2Shape } from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { nukoIsOwnerMessage } from "../../ownerMessage.ts";
import {
  nukoChiefQuestionWakeMessageId,
  nukoQuestionAnswerMessageId,
} from "../../botChat/answerMessage.ts";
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

// These tests assert the text Alex's installs get.
beforeEach(() => setNukoOwner({ name: "Alex", pronouns: "he" }));

// Regression for #537
// Alex's card answer reached a Claude Bot while its background command ran, was refused as a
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
      // Refused again with no work left: one automatic try, then Send again is Alex's.
      yield* delivery.reconcile;
      assert.strictEqual((yield* chat.questionState(questionId))?.delivery, "failed");
      assert.lengthOf(sent(), 2);
    }).pipe(Effect.provide(chatLayer())),
);

// Regression for #470
it.effect("#470 Alex can dismiss an open or failed card without messaging the Bot", () =>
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

    // Dismissing an already-answered (pending) card leaves Alex's answer intact.
    const untouched = yield* chat.dismissQuestion({ threadId: botId, questionId: answeredId });
    assert.isUndefined(untouched.closed);
    assert.deepStrictEqual(untouched.answer, { option: 1 });
    assert.strictEqual(untouched.delivery, "pending");
  }).pipe(Effect.provide(chatLayer())),
);

// Regression for #676
it.effect(
  "#676 the chief of staff answers reporting Bots' cards for Alex, never cards only Alex may answer",
  () =>
    Effect.gen(function* () {
      const chat = yield* NukoBotChat.NukoBotChat;
      const chiefId = ThreadId.make("bot-chief-nico");
      const reporterId = ThreadId.make("bot-example-studio");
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
          title: "Example Studio",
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
          { id: mergeCardId, bot: "Example Studio", ownerOnly: false },
          { id: draftCardId, bot: "Example Studio", ownerOnly: true },
          { id: rsiCardId, bot: "Example Studio", ownerOnly: true },
          { id: boxCardId, bot: "Example Studio", ownerOnly: true },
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
      assert.include(directRsiErr.message, "Only Alex");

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
        "Nuko: Nico (chief of staff) answered this decision card for Alex.",
      );

      // Shared follower also receives the chief's answer with chief provenance, never as Alex's own message.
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

      // 7. Repeat ask and close attempts credit Nico (chief of staff), never Alex.
      const repeatAsk = yield* runWith(
        reporterId,
        nukoBotAskAction({
          question: "Merge PR #1559?",
          options: [{ label: "Yes" }, { label: "No" }],
          subject: "https://github.com/acme/web/pull/1559",
        }),
      );
      assert.include(repeatAsk.next, "Nico (chief of staff) already answered");
      assert.notInclude(repeatAsk.next, "Alex already answered");

      const closeAttempt = yield* runWith(
        reporterId,
        nukoBotQuestionCloseAction({ questionId: mergeCardId, reason: "Obsolete" }),
      );
      assert.isFalse(closeAttempt.closed);
      assert.include(closeAttempt.next, "Nico (chief of staff) already answered");
    }).pipe(Effect.provide(chatLayer())),
);

// Regression for #460
it("#460 a typed answer goes only to the card Alex picked, never to another open card", () => {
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

// Regression for #676
it.effect(
  "#676 reporting Bot decision cards wake the chief first without notifying Alex, while owner-only, secret, escalated, and unhandled cards reach Alex",
  () =>
    Effect.gen(function* () {
      const chat = yield* NukoBotChat.NukoBotChat;
      const sql = yield* SqlClient.SqlClient;
      const chiefId = ThreadId.make("bot-chief-nico");
      const managerId = ThreadId.make("bot-agency");
      const subBotId = ThreadId.make("bot-client-site");
      const peerId = ThreadId.make("bot-independent");

      interface BotEntry {
        readonly id: ThreadId;
        readonly title: string;
        archivedAt: string | null;
        deletedAt: string | null;
        botConfig: ThreadBotConfig;
      }
      const bots: Record<string, BotEntry> = {
        [chiefId]: {
          id: chiefId,
          title: "Nico",
          archivedAt: null,
          deletedAt: null,
          botConfig: { enabled: true, muteChildren: false, chief: true, actsForMe: true },
        },
        [managerId]: {
          id: managerId,
          title: "Agency Bot",
          archivedAt: null,
          deletedAt: null,
          botConfig: { enabled: true, muteChildren: false, reportsTo: chiefId },
        },
        [subBotId]: {
          id: subBotId,
          title: "Client Bot",
          archivedAt: null,
          deletedAt: null,
          botConfig: { enabled: true, muteChildren: false, reportsTo: managerId },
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

      const dispatched: Array<Record<string, unknown>> = [];
      const storedMessages = new Map<
        string,
        { readonly id: string; readonly runId: RunId | null; readonly threadId: ThreadId }
      >();
      const runs = new Map<
        string,
        {
          readonly id: RunId;
          readonly ordinal?: number;
          status: string;
          queueHeld?: boolean;
          providerThreadId: null;
          restartContinuationOfRunId?: RunId;
        }
      >();
      let runSeq = 0;

      const projections = {
        findThread: (id: ThreadId) => Effect.succeed(makeShell(id)),
        getMessagesById: (threadId: ThreadId, ids: ReadonlyArray<string>) => {
          const found = new Map<string, unknown>();
          for (const id of ids) {
            const msg = storedMessages.get(`${threadId}:${id}`);
            if (msg !== undefined) found.set(id, msg);
          }
          return Effect.succeed(found);
        },
        getRun: (threadId: ThreadId, runId: RunId) =>
          Effect.succeed(runs.get(`${threadId}:${runId}`)),
        getThreadRecords: (threadId: ThreadId) =>
          Effect.succeed({
            runs: [...runs.entries()]
              .filter(([key]) => key.startsWith(`${threadId}:`))
              .map(([, run]) => run),
            turnItems: [],
          }),
        hasRunInterruptRequest: () => Effect.succeed(false),
        findFirstManualContinuation: () => Effect.undefined,
      } as unknown as ProjectionStoreV2Shape;

      const delivery = yield* makeNukoQuestionDelivery({
        chat,
        projections,
        dispatch: (command) => {
          const record = command as unknown as Record<string, unknown>;
          dispatched.push(record);
          if (record.type === "message.dispatch") {
            const threadId = record.threadId as ThreadId;
            const messageId = record.messageId as string;
            const runId = RunId.make(`run-${++runSeq}`);
            storedMessages.set(`${threadId}:${messageId}`, { id: messageId, runId, threadId });
            runs.set(`${threadId}:${runId}`, {
              id: runId,
              ordinal: runSeq,
              status: "running",
              providerThreadId: null,
            });
          }
          return Effect.succeed({ sequence: dispatched.length } as never);
        },
        continuationPending: () => Effect.succeed(false),
        stopRequestedSince: () => Effect.succeed(false),
        titleOf: (id) => Effect.succeed(bots[id]?.title ?? "a Bot"),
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

      const ownerAskedEvents: Array<NukoBotChat.NukoAskedQuestion> = [];
      const askedFiber = yield* Stream.runForEach(chat.asked, (asked) =>
        Effect.sync(() => {
          ownerAskedEvents.push(asked);
        }),
      ).pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      const outboxIds = () =>
        sql<{ readonly sourceId: string }>`
          SELECT source_id AS "sourceId" FROM nuko_user_delivery_outbox WHERE kind = 'question'
        `.pipe(Effect.map((rows) => rows.map((row) => row.sourceId)));

      const waitingBotIds = () =>
        chat.questionsWaiting.pipe(
          Stream.runHead,
          Effect.map((head) =>
            head._tag === "Some" ? head.value.map((entry) => entry.threadId) : [],
          ),
        );

      // 1. Transitive reporting Bot (Client Bot -> Agency Bot -> Nico) posts a decision card.
      const ask1 = yield* runWith(
        subBotId,
        nukoBotAskAction({
          question: "Merge dependency update #740 (wave 1) to main?",
          options: [{ label: "Yes, merge #740" }, { label: "Hold" }],
        }),
      );
      const q1Id = ask1.nukoChat?.questionId;
      assert.isDefined(q1Id);
      assert.include(ask1.next, "Nico (chief of staff) sees this card first");
      yield* Effect.yieldNow;

      // Held under Nico: Alex gets no outbox push, no askedHub event, and no Needs You entry.
      assert.deepStrictEqual(yield* outboxIds(), []);
      assert.deepStrictEqual(ownerAskedEvents, []);
      assert.deepStrictEqual(yield* waitingBotIds(), []);

      // Reconcile wakes Nico privately with the card details.
      yield* delivery.reconcile;
      const wake1Id = nukoChiefQuestionWakeMessageId(q1Id!);
      const wake1Cmd = dispatched.find(
        (cmd) =>
          cmd.type === "message.dispatch" && cmd.threadId === chiefId && cmd.messageId === wake1Id,
      );
      assert.isDefined(wake1Cmd);
      assert.strictEqual(wake1Cmd?.createdBy, "agent");
      assert.strictEqual(wake1Cmd?.creationSource, "server");
      assert.isFalse(
        isBotChatMessage({
          id: String(wake1Cmd?.messageId),
          createdBy: String(wake1Cmd?.createdBy),
          creationSource: String(wake1Cmd?.creationSource),
        }),
      );
      assert.isFalse(isBotPeerMessage({ id: String(wake1Cmd?.messageId) }));
      assert.include(String(wake1Cmd?.text), "Client Bot posted a decision card");
      assert.include(String(wake1Cmd?.text), q1Id!);
      assert.include(String(wake1Cmd?.text), "0. Yes, merge #740");
      assert.include(String(wake1Cmd?.text), "escalate: true");

      // While Nico is actively working on another turn (even 4 minutes later), the card stays with Nico.
      yield* TestClock.adjust("4 minutes");
      yield* delivery.reconcile;
      assert.deepStrictEqual(yield* outboxIds(), []);
      assert.deepStrictEqual(ownerAskedEvents, []);
      assert.deepStrictEqual(yield* waitingBotIds(), []);
      assert.strictEqual(dispatched.filter((cmd) => cmd.messageId === wake1Id).length, 1);

      // Nico answers under standing rules -> Client Bot gets attested chief answer, Alex is never notified.
      const answered1 = yield* runWith(
        chiefId,
        nukoBotQuestionAnswerAction({ questionId: q1Id!, option: 0 }),
      );
      assert.isTrue(answered1.answered);
      yield* delivery.reconcile;
      yield* Effect.yieldNow;

      const subBotMsg = dispatched.find(
        (cmd) => cmd.type === "message.dispatch" && cmd.threadId === subBotId,
      );
      assert.isDefined(subBotMsg);
      assert.deepStrictEqual(subBotMsg?.nukoBotTurn, { bot: "Nico", actsForMe: true });
      assert.deepStrictEqual(yield* outboxIds(), []);
      assert.deepStrictEqual(ownerAskedEvents, []);
      assert.deepStrictEqual(yield* waitingBotIds(), []);

      // 2. Decision outside standing rules (with subject): held for Nico, then escalated to Alex.
      const ask2 = yield* runWith(
        subBotId,
        nukoBotAskAction({
          question: "When should #741 merge?",
          options: [{ label: "Hold until 16.1.2" }, { label: "Merge now" }],
          subject: "https://github.com/acme/web/pull/741",
        }),
      );
      const q2Id = ask2.nukoChat?.questionId;
      assert.isDefined(q2Id);
      yield* Effect.yieldNow;

      // Held under Nico before escalation.
      assert.deepStrictEqual(yield* outboxIds(), []);
      assert.deepStrictEqual(ownerAskedEvents, []);
      assert.deepStrictEqual(yield* waitingBotIds(), []);

      // Escalate rejects mixed answer params.
      const mixedErr = yield* runWith(
        chiefId,
        nukoBotQuestionAnswerAction({ questionId: q2Id!, option: 0, escalate: true }),
      ).pipe(Effect.flip);
      assert.include(mixedErr.message, "Pass escalate alone");

      // Nico escalates -> Alex immediately gets outbox push, askedHub event, and Needs You entry.
      yield* TestClock.adjust("2 minutes");
      const escalated2 = yield* runWith(
        chiefId,
        nukoBotQuestionAnswerAction({ questionId: q2Id!, escalate: true }),
      );
      assert.isFalse(escalated2.answered);
      assert.include(escalated2.next, "Passed Client Bot's card");
      yield* Effect.yieldNow;

      assert.deepStrictEqual(yield* outboxIds(), [q2Id!]);
      assert.deepStrictEqual(
        ownerAskedEvents.map((e) => e.questionId),
        [q2Id!],
      );
      assert.deepStrictEqual(yield* waitingBotIds(), [subBotId]);

      // Second escalate is idempotent: no duplicate outbox or askedHub event.
      const escalatedAgain = yield* runWith(
        chiefId,
        nukoBotQuestionAnswerAction({ questionId: q2Id!, escalate: true }),
      );
      assert.include(escalatedAgain.next, "already with Alex");
      yield* Effect.yieldNow;
      assert.strictEqual(ownerAskedEvents.length, 1);

      // Once escalated, the chief can no longer answer the card and sees it marked ownerOnly.
      const lateChiefAnswer = yield* runWith(
        chiefId,
        nukoBotQuestionAnswerAction({ questionId: q2Id!, option: 0 }),
      ).pipe(Effect.flip);
      assert.strictEqual(lateChiefAnswer.code, "capability_denied");
      const directLateAnswer = yield* chat
        .recordAnswer({
          threadId: subBotId,
          questionId: q2Id!,
          answer: { option: 0 },
          source: "web",
          answeredBy: { botThreadId: chiefId, name: "Nico" },
        })
        .pipe(Effect.flip);
      assert.include(directLateAnswer.message, "Only Alex");
      const chiefMemoryAfterEsc = yield* runWith(
        chiefId,
        NukoBotChat.nukoReadOpenQuestions(chiefId, botService, threadsService),
      );
      assert.strictEqual(
        chiefMemoryAfterEsc.reportsOpenQuestions?.find((c) => c.questionId === q2Id)?.ownerOnly,
        true,
      );

      // Clean up q2 so waiting list assertions below stay sharp.
      yield* chat.dismissQuestion({ threadId: subBotId, questionId: q2Id! });

      // 3. Owner-only (draft, RSI, held box) and secret-bearing cards bypass chief review immediately.
      const draftAsk = yield* runWith(
        subBotId,
        nukoBotAskAction({
          question: "Send this email?",
          options: [{ label: "Send" }, { label: "Discard" }],
          draft: { kind: "email", to: "client@example.com", subject: "Update", body: "Ready." },
        }),
      );
      const draftId = draftAsk.nukoChat!.questionId;
      const secretAsk = yield* runWith(
        subBotId,
        nukoBotAskAction({
          question: "Use this token?",
          options: [
            { label: "Use ghp_1234567890abcdefghijklmnopqrstuvwxyz1234" },
            { label: "Cancel" },
          ],
        }),
      );
      const secretId = secretAsk.nukoChat!.questionId;
      // Service-level defense in depth: even if chiefReviewBotId is passed on an RSI card, it goes straight to Alex.
      const { questionId: rsiId } = yield* chat.ask({
        botThreadId: subBotId,
        question: "Approve RSI policy change?",
        options: [{ label: "Approve" }, { label: "Reject" }],
        subject: "rsi:approval:imp-99:1",
        chiefReviewBotId: chiefId,
        runId: null,
      });
      yield* Effect.yieldNow;

      for (const directId of [draftId, secretId, rsiId]) {
        const stored = yield* chat.delivery.find(directId);
        assert.isNull(stored?.chiefReviewBotId);
        assert.include(yield* outboxIds(), directId);
        assert.include(
          ownerAskedEvents.map((e) => e.questionId),
          directId,
        );
      }
      // Chief cannot escalate owner-only or secret cards.
      const draftEscErr = yield* runWith(
        chiefId,
        nukoBotQuestionAnswerAction({ questionId: draftId, escalate: true }),
      ).pipe(Effect.flip);
      assert.strictEqual(draftEscErr.code, "capability_denied");
      const secretEscErr = yield* runWith(
        chiefId,
        nukoBotQuestionAnswerAction({ questionId: secretId, escalate: true }),
      ).pipe(Effect.flip);
      assert.strictEqual(secretEscErr.code, "capability_denied");

      yield* delivery.reconcile;
      assert.isUndefined(
        dispatched.find((cmd) => cmd.messageId === nukoChiefQuestionWakeMessageId(draftId)),
      );
      assert.isUndefined(
        dispatched.find((cmd) => cmd.messageId === nukoChiefQuestionWakeMessageId(secretId)),
      );
      assert.isUndefined(
        dispatched.find((cmd) => cmd.messageId === nukoChiefQuestionWakeMessageId(rsiId)),
      );

      // 4. Chief's own card and independent Bot's card go straight to Alex.
      const chiefOwnAsk = yield* runWith(
        chiefId,
        nukoBotAskAction({
          question: "Approve Nico's own plan?",
          options: [{ label: "Yes" }, { label: "No" }],
        }),
      );
      const peerAsk = yield* runWith(
        peerId,
        nukoBotAskAction({
          question: "Approve Independent's plan?",
          options: [{ label: "Yes" }, { label: "No" }],
        }),
      );
      yield* Effect.yieldNow;
      assert.include(yield* outboxIds(), chiefOwnAsk.nukoChat!.questionId);
      assert.include(yield* outboxIds(), peerAsk.nukoChat!.questionId);

      // 5a. Automatic fallback: chief wake completes without settling the card -> escalates immediately.
      // Create it before a newer owner-only card so Needs You must pick the escalated card by escalation time.
      const ask3 = yield* runWith(
        subBotId,
        nukoBotAskAction({
          question: "Deploy hotfix #742?",
          options: [{ label: "Yes" }, { label: "No" }],
        }),
      );
      const q3Id = ask3.nukoChat!.questionId;
      yield* TestClock.adjust("1 minute");
      const newerDraft = yield* runWith(
        subBotId,
        nukoBotAskAction({
          question: "Send newer owner-only draft?",
          options: [{ label: "Send" }, { label: "Discard" }],
          draft: { kind: "email", to: "team@example.com", subject: "Status", body: "FYI." },
        }),
      );
      const newerDraftStored = yield* chat.delivery.find(newerDraft.nukoChat!.questionId);
      yield* TestClock.adjust("1 minute");
      yield* delivery.reconcile;
      const wake3Msg = storedMessages.get(`${chiefId}:${nukoChiefQuestionWakeMessageId(q3Id)}`);
      assert.isDefined(wake3Msg);
      // If a server restart interrupts the wake and dispatches a continuation run, stay with the chief while it runs.
      const wake3RunId = wake3Msg!.runId!;
      runs.get(`${chiefId}:${wake3RunId}`)!.status = "interrupted";
      const contRunId = RunId.make(`run-${++runSeq}`);
      runs.set(`${chiefId}:${contRunId}`, {
        id: contRunId,
        ordinal: runSeq,
        status: "running",
        providerThreadId: null,
        restartContinuationOfRunId: wake3RunId,
      });
      yield* delivery.reconcile;
      yield* Effect.yieldNow;
      assert.notInclude(yield* outboxIds(), q3Id);
      // Once the recovered continuation completes without settling the card, escalate immediately.
      runs.get(`${chiefId}:${contRunId}`)!.status = "completed";
      yield* delivery.reconcile;
      yield* Effect.yieldNow;
      assert.include(yield* outboxIds(), q3Id);
      assert.include(
        ownerAskedEvents.map((e) => e.questionId),
        q3Id,
      );
      const waitingAfterQ3 = yield* chat.questionsWaiting.pipe(Stream.runHead);
      if (waitingAfterQ3._tag !== "Some") throw new Error("Expected waiting snapshot");
      const subBotWaiting = waitingAfterQ3.value.find((entry) => entry.threadId === subBotId);
      assert.strictEqual(subBotWaiting?.newest?.questionId, q3Id);
      assert.isTrue((subBotWaiting?.newest?.createdAt ?? "") > (newerDraftStored?.createdAt ?? ""));

      // 5b. Automatic fallback: chief stalls past safety ceiling -> escalates to Alex.
      const ask4 = yield* runWith(
        subBotId,
        nukoBotAskAction({
          question: "Deploy hotfix #743?",
          options: [{ label: "Yes" }, { label: "No" }],
        }),
      );
      const q4Id = ask4.nukoChat!.questionId;
      yield* delivery.reconcile;
      assert.notInclude(yield* outboxIds(), q4Id);
      yield* TestClock.adjust(NukoBotChat.NUKO_CHIEF_REVIEW_STALL_MS);
      yield* delivery.reconcile;
      yield* Effect.yieldNow;
      assert.include(yield* outboxIds(), q4Id);

      // 5c. Automatic fallback: chief is archived while holding a card -> escalates immediately.
      const ask5 = yield* runWith(
        subBotId,
        nukoBotAskAction({
          question: "Deploy hotfix #744?",
          options: [{ label: "Yes" }, { label: "No" }],
        }),
      );
      const q5Id = ask5.nukoChat!.questionId;
      bots[chiefId]!.archivedAt = "2026-12-14T08:30:00.000Z";
      yield* delivery.reconcile;
      yield* Effect.yieldNow;
      assert.include(yield* outboxIds(), q5Id);

      yield* Fiber.interrupt(askedFiber);
    }).pipe(Effect.provide(chatLayer())),
);
