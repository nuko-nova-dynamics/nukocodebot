import { assert, it } from "@effect/vitest";
import { EnvironmentId, MessageId, RunId, withMessageSenderNote } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";

import {
  nukoPeerTurnHeader,
  nukoReadPeerTurnHeader,
  nukoResolveBotExchange,
} from "../botTurnNote.ts";
import {
  answer,
  ask,
  chief,
  fromBot,
  peer,
  reply,
  report,
  runId,
  world,
} from "./replyToSender.testkit.ts";

describe("Bot reply delivery gaps", () => {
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
});

describe("Bot exchanges", () => {
  it.effect("#57 sends each asker its own answer stamped with its exchange", () => {
    const nicoAsk = fromBot(chief, {
      id: MessageId.make("ask-nico"),
      nukoBotTurn: { bot: "Nico" },
      nukoBotExchange: {
        exchangeId: "exchange-nico",
        turn: 1,
        maxTurns: 4,
        bot: "Nico",
      },
    });
    const peerAsk = fromBot(peer, {
      id: MessageId.make("ask-peer"),
      nukoBotTurn: { bot: "Peer" },
      nukoBotExchange: {
        exchangeId: "exchange-peer",
        turn: 1,
        maxTurns: 4,
        bot: "Peer",
      },
    });
    const { threads, sent } = world({
      messages: [nicoAsk, peerAsk, answer("**Nico:** First.\n**Peer:** Second.")],
    });
    return Effect.gen(function* () {
      yield* reply(threads);
      assert.deepStrictEqual(
        sent.map((send) => [send.threadId, send.text, send.nukoBotExchange]),
        [
          [
            chief,
            "SH Example Health's answer to your message:\n\n**Nico:** First.",
            {
              exchangeId: "exchange-nico",
              turn: 2,
              maxTurns: 4,
              inReplyToMessageId: nicoAsk.id,
              bot: "SH Example Health",
            },
          ],
          [
            peer,
            "SH Example Health's answer to your message:\n\n**Peer:** Second.",
            {
              exchangeId: "exchange-peer",
              turn: 2,
              maxTurns: 4,
              inReplyToMessageId: peerAsk.id,
              bot: "SH Example Health",
            },
          ],
        ],
      );
    });
  });

  it.effect("#57 skips an exchange already answered", () => {
    const secondRun = RunId.make("run-health-2");
    const exchange = {
      exchangeId: "exchange-once",
      turn: 1,
      maxTurns: 4,
      bot: "Nico",
    };
    const secondAsk = fromBot(chief, {
      id: MessageId.make("ask-second"),
      runId: secondRun,
      nukoBotExchange: exchange,
    });
    const { threads, sent } = world({
      messages: [
        fromBot(chief, { nukoBotExchange: exchange }),
        answer("First answer."),
        secondAsk,
        answer("Second answer.", "message-answer-two", secondRun),
      ],
      runs: [
        { id: runId, status: "completed", userMessageId: ask },
        { id: secondRun, status: "completed", userMessageId: secondAsk.id },
      ],
    });
    return Effect.gen(function* () {
      yield* reply(threads, runId);
      yield* reply(threads, secondRun);
      assert.strictEqual(sent.length, 1);
      assert.include(sent[0]!.text, "First answer.");
      assert.strictEqual(sent[0]?.nukoBotExchange?.exchangeId, "exchange-once");
    });
  });

  it.effect("#57 stops a 4-turn exchange at its cap", () => {
    const prior = {
      id: MessageId.make("ask-1"),
      runId,
      role: "user",
      text: "First ask.",
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: peer,
      nukoBotExchange: {
        exchangeId: "exchange-cap",
        turn: 1,
        maxTurns: 4,
        bot: "Peer",
      },
    };
    const later = {
      ...prior,
      id: MessageId.make("ask-2"),
      text: "Second ask.",
      nukoBotExchange: {
        exchangeId: "exchange-cap",
        turn: 3,
        maxTurns: 4,
        bot: "Peer",
      },
    };
    const threads = {
      getThreadRecords: () => Effect.succeed({ messages: [prior, later], runs: [], turnItems: [] }),
    } as never;
    const atCap = world({
      messages: [
        fromBot(chief, {
          nukoBotExchange: {
            exchangeId: "exchange-cap",
            turn: 4,
            maxTurns: 4,
            bot: "Nico",
          },
        }),
        answer("One more answer."),
      ],
    });
    return Effect.gen(function* () {
      const resolved = yield* nukoResolveBotExchange(
        threads,
        report,
        { exchangeId: "exchange-cap", maxTurns: 4 },
        { bot: "SH Example Health" },
      );
      assert.strictEqual(resolved.kind, "capped");
      if (resolved.kind === "capped") {
        assert.strictEqual(resolved.turn, 5);
        assert.strictEqual(resolved.maxTurns, 4);
      }
      yield* reply(atCap.threads);
      assert.strictEqual(atCap.sent.length, 1);
      assert.include(atCap.sent[0]!.text, "4-turn cap");
      assert.include(atCap.sent[0]!.text, "Summarize");
      assert.isUndefined(atCap.sent[0]?.nukoBotExchange);
    });
  });

  it.effect("#57 carries exchange fields in a validated full-access peer header", () => {
    return Effect.sync(() => {
      const home = EnvironmentId.make("env-home");
      const request = {
        exchangeId: "exchange-linked",
        inReplyToMessageId: MessageId.make("ask-linked"),
        maxTurns: 4,
      };
      const headers = nukoPeerTurnHeader(
        { nukoBot: {}, nukoBotExchangeRequest: request },
        "full-access",
      );
      const read = nukoReadPeerTurnHeader(headers, "full-access", home, "Nico");
      expect(read.nukoBotExchangeRequest).toEqual(request);
      expect(
        nukoReadPeerTurnHeader(headers, "read-only", home, "Nico").nukoBotExchangeRequest,
      ).toBeUndefined();
      const invalid = nukoPeerTurnHeader(
        { nukoBot: {}, nukoBotExchangeRequest: { exchangeId: "x", maxTurns: 500 } },
        "full-access",
      );
      expect(
        nukoReadPeerTurnHeader(invalid, "full-access", home, "Nico").nukoBotExchangeRequest,
      ).toBeUndefined();
    });
  });

  it.effect(
    "#57 renders Bot name, exchange and turn without a turn note on automatic answers",
    () => {
      return Effect.sync(() => {
        const automatic = withMessageSenderNote(
          {
            createdBy: "agent",
            creationSource: "server",
            senderThreadId: report,
            nukoBotExchange: {
              exchangeId: "exchange-read",
              turn: 2,
              maxTurns: 4,
              bot: "Example Studio",
            },
          },
          "Done.",
        );
        const turn = withMessageSenderNote(
          {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: peer,
            nukoBotTurn: { bot: "Nico" },
            nukoBotExchange: {
              exchangeId: "exchange-read",
              turn: 1,
              maxTurns: 4,
              bot: "Nico",
            },
          },
          "Please check.",
        );
        expect(automatic).toContain('Bot "Example Studio"');
        expect(automatic).toContain('exchange "exchange-read", turn 2');
        expect(automatic).not.toContain("acting for");
        expect(automatic).not.toContain("in a turn");
        expect(turn.split("\n\n")[0]).toContain('Bot "Nico"');
        expect(turn.split("\n\n")[0]).toContain('exchange "exchange-read", turn 1');
      });
    },
  );
});
