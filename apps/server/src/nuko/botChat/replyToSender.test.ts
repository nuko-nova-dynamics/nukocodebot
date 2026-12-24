import { assert, it } from "@effect/vitest";
import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { describe } from "vite-plus/test";

import {
  answer,
  ask,
  chief,
  continued,
  continuePrompt,
  fromBot,
  peer,
  reply,
  report,
  restartedMessages,
  runId,
  world,
} from "./replyToSender.testkit.ts";

describe("Bot reply delivery gaps", () => {
  it.effect("keeps a wake that also reports private work from the asker, also once resumed", () => {
    const { threads, sent } = world({
      messages: restartedMessages,
      runs: [
        { id: runId, status: "interrupted", userMessageId: ask, nukoMixedOriginWake: true },
        {
          id: continued,
          status: "completed",
          userMessageId: continuePrompt.id,
          manualContinuationOfRunId: runId,
        },
      ],
    });
    return Effect.gen(function* () {
      yield* reply(threads, continued);
      assert.lengthOf(sent, 1);
      assert.notInclude(sent[0]!.text, "The watch was refused.");
    });
  });

  it.effect("sends nobody what the Bot writes in a note turn, also once resumed", () => {
    const note = MessageId.make("nuko-list-only:shared-turn:run-health-0:bot-nico");
    const { threads, sent, toldBot } = world({
      messages: [
        { ...continuePrompt, id: note, runId, text: "Your answer was not sent" },
        continuePrompt,
        answer("Leaving it at that.", "message-final", continued),
      ],
      runs: [
        { id: runId, status: "interrupted", userMessageId: note },
        {
          id: continued,
          status: "completed",
          userMessageId: continuePrompt.id,
          restartContinuationOfRunId: runId,
          nukoAskingRuns: [{ botThreadId: chief, originRunId: RunId.make("run-nico-1") }],
        },
      ],
    });
    return Effect.gen(function* () {
      yield* reply(threads, continued);
      assert.deepStrictEqual([...sent, ...toldBot], []);
    });
  });

  it.effect("#66 includes commentary progress in the still-working note", () => {
    const progress = answer("I've started a subagent to check the watch.", "message-progress");
    const { threads, sent } = world({
      messages: [fromBot(chief), progress],
      toolCalls: [
        {
          type: "assistant_message",
          messageId: progress.id,
          phase: "commentary",
          ordinal: 1,
        },
        { type: "subagent", ordinal: 2 },
      ],
      background: [{ taskId: "task-check", kind: "subagent", awaited: true, runId }],
    });
    return Effect.gen(function* () {
      yield* reply(threads);
      assert.deepStrictEqual(
        sent.map((send) => send.text),
        [
          `SH Example Health ended the turn your message started while work it started still runs. What it wrote so far:\n\n${progress.text}`,
        ],
      );
    });
  });

  it.effect("#66 delivers a background wake answer to the original asker once", () => {
    const wakeRun = RunId.make("run-health-wake");
    const wake = {
      id: MessageId.make("message-wake"),
      runId: wakeRun,
      role: "user",
      text: "Background task completed.",
      createdBy: "agent",
      creationSource: "server",
      notification: {
        source: { kind: "subagent" },
        outcome: "completed",
        summary: "Subagent finished",
      },
    };
    const final = answer("The watch was refused.", "message-final", wakeRun);
    const { threads, sent } = world({
      messages: [
        fromBot(chief),
        answer("A subagent is checking the watch.", "message-progress"),
        wake,
        final,
      ],
      runs: [
        { id: runId, status: "completed", userMessageId: ask },
        {
          id: wakeRun,
          status: "completed",
          userMessageId: wake.id,
          backgroundContinuationOfRunId: runId,
        },
      ],
    });
    return Effect.gen(function* () {
      yield* reply(threads, wakeRun);
      yield* reply(threads, wakeRun);
      assert.deepStrictEqual(
        sent.map((send) => [send.threadId, send.messageId, send.text]),
        [
          [
            chief,
            `nuko-bot-reply:${wakeRun}:${chief}`,
            `SH Example Health's answer to your message:\n\n${final.text}`,
          ],
        ],
      );
    });
  });

  it.effect(
    "#66 tells both askers when a background wake ends their turn, without its text",
    () => {
      const wakeRun = RunId.make("run-health-wake");
      const askA = fromBot(chief, {
        id: MessageId.make("ask-nico"),
        nukoBotTurn: { bot: "Nico" },
      });
      const askB = fromBot(peer, {
        id: MessageId.make("ask-peer"),
        runId,
        nukoBotTurn: { bot: "Peer" },
      });
      const wake = {
        id: MessageId.make("message-wake"),
        runId: wakeRun,
        role: "user",
        text: "Background task completed.",
        createdBy: "agent",
        creationSource: "server",
      };
      const final = answer("Peer's final answer.", "message-final", wakeRun);
      const { threads, sent, toldBot } = world({
        messages: [askA, answer("Nico's answer.", "message-answer-a"), askB, wake, final],
        runs: [
          { id: runId, status: "completed", userMessageId: askA.id },
          {
            id: wakeRun,
            status: "completed",
            userMessageId: wake.id,
            backgroundContinuationOfRunId: runId,
          },
        ],
      });
      return Effect.gen(function* () {
        yield* reply(threads, wakeRun);
        assert.deepStrictEqual(
          sent.map((send) => [send.threadId, send.messageId, send.text]),
          [
            [chief, "started"],
            [peer, "joined"],
          ].map(([asker, how]) => [
            asker,
            `nuko-bot-reply:${wakeRun}:${asker}`,
            `SH Example Health finished the turn your message ${how}. It also answered other requests in it, so read it with t3_thread_read, threadId ${report}.`,
          ]),
        );
        assert.strictEqual(toldBot.length, 2);
      });
    },
  );

  it.effect.each([
    { sent: "after", sendOrdinal: 5, told: false },
    { sent: "before", sendOrdinal: 1, told: true },
  ])(
    "tells a thread the shared turn ended unless the Bot messaged it $sent its message arrived",
    ({ sendOrdinal, told }) => {
      const other = fromBot(peer, { id: ask });
      const joined = fromBot(chief, { id: MessageId.make("ask-joined") });
      const { threads, sent } = world({
        messages: [other, joined, answer("Both handled.", "message-final")],
        toolCalls: [
          { type: "user_message", messageId: other.id, ordinal: 0 },
          { type: "user_message", messageId: joined.id, ordinal: 3 },
          {
            toolName: "t3_thread_send",
            input: { threadId: chief, message: "Merged, carry on." },
            ordinal: sendOrdinal,
          },
          { type: "assistant_message", messageId: "message-final", ordinal: 9 },
        ],
      });
      return Effect.gen(function* () {
        yield* reply(threads);
        assert.deepStrictEqual(
          sent.map((send) => send.threadId),
          told ? [peer, chief] : [peer],
        );
      });
    },
  );

  it.effect('reminds a Bot that resumed after an "on it" to send its answer itself', () => {
    const asked = fromBot(chief, {
      nukoAskingRuns: [{ botThreadId: chief, originRunId: RunId.make("run-nico-1") }],
    });
    const other = fromBot(peer, { id: MessageId.make("ask-peer") });
    const { threads, sent, toldBot } = world({
      messages: [asked, other, continuePrompt, answer("Refused.", "message-final", continued)],
      runs: [
        { id: runId, status: "interrupted", userMessageId: ask },
        {
          id: continued,
          status: "completed",
          userMessageId: continuePrompt.id,
          restartContinuationOfRunId: runId,
        },
      ],
      toolCalls: [
        { type: "user_message", messageId: asked.id, ordinal: 0 },
        { type: "user_message", messageId: other.id, ordinal: 1 },
        {
          toolName: "t3_thread_send",
          input: { threadId: chief, message: "On it." },
          ordinal: 2,
        },
        { type: "assistant_message", messageId: "message-final", runId: continued, ordinal: 9 },
      ],
    });
    return Effect.gen(function* () {
      yield* reply(threads, continued);
      assert.deepStrictEqual(
        sent.map((send) => send.threadId),
        [peer],
      );
      assert.isTrue(toldBot.some((note) => note.text.includes(`(threadId ${chief})`)));
    });
  });

  it.effect("#66 orders same-time answer segments by turn item ordinal", () => {
    const second = answer("Second.", "message-a");
    const first = answer("First.", "message-z");
    const { threads, sent } = world({
      messages: [fromBot(chief), second, first],
      toolCalls: [
        { type: "user_message", messageId: ask, ordinal: 0 },
        {
          type: "assistant_message",
          messageId: first.id,
          phase: "final_answer",
          ordinal: 1,
        },
        { type: "assistant_message", messageId: second.id, ordinal: 2 },
      ],
    });
    return Effect.gen(function* () {
      yield* reply(threads);
      assert.deepStrictEqual(
        sent.map((send) => send.text),
        ["SH Example Health's answer to your message:\n\nFirst.\n\nSecond."],
      );
    });
  });

  it.effect("#66 gives two askers none of the progress while the work goes on", () => {
    const askA = fromBot(chief, {
      id: MessageId.make("ask-nico"),
      nukoBotTurn: { bot: "Nico" },
    });
    const askB = fromBot(peer, {
      id: MessageId.make("ask-peer"),
      nukoBotTurn: { bot: "Peer" },
    });
    const progressA = answer("Checking the first ask.", "message-progress-a");
    const progressB = answer("Checking the second ask.", "message-progress-b");
    const { threads, sent } = world({
      messages: [askA, progressA, askB, progressB],
      toolCalls: [
        { type: "user_message", messageId: askA.id, ordinal: 0 },
        {
          type: "assistant_message",
          messageId: progressA.id,
          phase: "commentary",
          ordinal: 1,
        },
        { type: "user_message", messageId: askB.id, ordinal: 2 },
        {
          type: "assistant_message",
          messageId: progressB.id,
          phase: "commentary",
          ordinal: 3,
        },
        { type: "subagent", ordinal: 4 },
      ],
      background: [{ taskId: "task-check", kind: "subagent", awaited: true, runId }],
    });
    return Effect.gen(function* () {
      yield* reply(threads);
      const byThread = new Map(sent.map((send) => [send.threadId, send.text]));
      assert.notInclude(byThread.get(chief), "Checking the first ask.");
      assert.notInclude(byThread.get(chief), "Checking the second ask.");
      assert.notInclude(byThread.get(peer), "Checking the first ask.");
      assert.notInclude(byThread.get(peer), "Checking the second ask.");
    });
  });
});
