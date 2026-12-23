import { assert, describe, it } from "@effect/vitest";
import { type OrchestrationV2ThreadProjection, RunId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import { nukoDeliverBotReply } from "../../botChat/replyToSender.ts";
import {
  answer,
  chief,
  continuePrompt,
  peer,
  report,
  runId,
  world,
} from "../../botChat/replyToSender.testkit.ts";
import {
  answers,
  createsBots,
  messagesBot,
  ownerJoins,
  ownerStarts,
  QUEUE,
  routineStarts,
  SEND_NOW,
} from "./ownerChat.testkit.ts";

const asker = Thread.ref("bot-guide");
const writer = Thread.ref("bot-studio");
const third = Thread.ref("bot-hall");

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const story = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({ name, openEnded: true })(...flat(createsBots(asker, writer, third)), ...flat(steps));

const later = Story.advance("1 second");
const writesInto = (text: string) => [
  messagesBot(asker, writer, text, SEND_NOW),
  Story.call(Provider.steerTurn, { threadId: writer }),
  Story.succeed(Provider.steerTurn),
  Story.emit(Provider.steerUpdated(writer, { status: "completed" })),
];
const tellsTheAsker = (text: string) => [
  messagesBot(writer, asker, text, QUEUE),
  Story.emit(
    Provider.toolCompleted(writer, {
      toolName: "mcp__t3-code__t3_bot_message",
      input: { bot: "guide", message: text },
      output: { threadId: asker, messageId: "sent" },
    }),
  ),
];
const asksTheThird = (question: string) => messagesBot(writer, third, question, QUEUE);
const thirdAnswers = (question: string, text: string) => [
  Story.turnStarts(third, new RegExp(question, "u")),
  answers(third, text),
  Story.turnStarts(writer, new RegExp(text, "u")),
];

const got = ({ messages }: OrchestrationV2ThreadProjection, prefix: string) =>
  messages.filter((message) => message.id.startsWith(prefix)).map((message) => message.text);

// Regression for #270
describe("a Bot that waits for another Bot's answer", () => {
  it.effect("#270 is told once that a turn ended, however long the work goes on after it", () =>
    story(
      "told-once",
      routineStarts(asker, "Plan the opening week"),
      ownerStarts(writer, "Book the hall"),
      writesInto("Which day works?"),
      tellsTheAsker("Friday works."),
      asksTheThird("Is Friday free?"),
      answers(writer, "I asked the hall."),
      later,
      thirdAnswers("Is Friday free", "Friday is free"),
      asksTheThird("Is it heated?"),
      answers(writer, "Friday is booked."),
      later,
      thirdAnswers("Is it heated", "It is heated"),
      asksTheThird("What does it cost?"),
      answers(writer, "The hall is heated."),
      later,
      thirdAnswers("What does it cost", "It costs 40"),
      answers(writer, "It costs 40 euros."),
      later,
      Story.projection(asker, (projection) =>
        assert.lengthOf(got(projection, "nuko-bot-reply:"), 1),
      ),
      Story.projection(writer, (projection) =>
        assert.lengthOf(got(projection, "nuko-list-only:shared-turn"), 0),
      ),
    ),
  );

  it.effect("#270 and its Bot is told once to send the answer, not after every turn", () =>
    story(
      "noted-once",
      routineStarts(asker, "Plan the opening week"),
      ownerStarts(writer, "Book the hall"),
      writesInto("Which day works?"),
      asksTheThird("Is Friday free?"),
      answers(writer, "I asked the hall."),
      Story.turnStarts(writer, /Your answer was not sent/),
      answers(writer, "Nothing to send yet."),
      later,
      thirdAnswers("Is Friday free", "Friday is free"),
      asksTheThird("Is it heated?"),
      answers(writer, "Friday is booked."),
      later,
      thirdAnswers("Is it heated", "It is heated"),
      answers(writer, "The hall is heated."),
      later,
      Story.projection(asker, (projection) =>
        assert.lengthOf(got(projection, "nuko-bot-reply:"), 1),
      ),
      Story.projection(writer, (projection) =>
        assert.lengthOf(got(projection, "nuko-list-only:shared-turn"), 1),
      ),
    ),
  );

  it.effect("#270 still gets an answer meant for it alone after a first message", () =>
    story(
      "answer-after-first-message",
      routineStarts(asker, "Plan the opening week"),
      messagesBot(asker, writer, "Which day works?", QUEUE),
      Story.turnStarts(writer),
      tellsTheAsker("On it, I am asking the hall."),
      asksTheThird("Is Friday free?"),
      answers(writer, "I asked the hall."),
      later,
      thirdAnswers("Is Friday free", "Friday is free"),
      answers(writer, "Take Friday."),
      later,
      Story.projection(asker, (projection) =>
        assert.isTrue(
          got(projection, "nuko-bot-reply:").some((text) => text.includes("Take Friday.")),
        ),
      ),
    ),
  );

  it.effect("#270 hears once that the answer is there when it only got an 'on it' before", () =>
    story(
      "on-it-then-shared",
      routineStarts(asker, "Plan the opening week"),
      messagesBot(asker, writer, "Which day works?", QUEUE),
      Story.turnStarts(writer),
      tellsTheAsker("On it, I am asking the hall."),
      asksTheThird("Is Friday free?"),
      answers(writer, "I asked the hall."),
      later,
      thirdAnswers("Is Friday free", "Friday is free"),
      ownerJoins(writer, "And what does it cost?"),
      asksTheThird("Is it heated?"),
      answers(writer, "Take Friday. It costs 40."),
      Story.turnStarts(writer, /Your answer was not sent/),
      answers(writer, "Nothing to send yet."),
      later,
      thirdAnswers("Is it heated", "It is heated"),
      ownerJoins(writer, "Good."),
      answers(writer, "It is heated too."),
      later,
      Story.projection(asker, (projection) => {
        const replies = got(projection, "nuko-bot-reply:");
        assert.lengthOf(
          replies.filter((text) => text.includes("was not only for you")),
          1,
        );
        assert.isFalse(replies.some((text) => text.includes("It costs 40")));
      }),
    ),
  );

  it.effect(
    "#270 does not get text about another Bot's question when that one heard already",
    () => {
      const { threads, sent } = world({
        messages: [{ ...continuePrompt, runId }, answer("Friday, and the hall costs 40.")],
        runs: [
          {
            id: runId,
            status: "completed",
            userMessageId: continuePrompt.id,
            nukoVisibility: "private",
            nukoAskingRuns: [
              { botThreadId: chief, originRunId: RunId.make("run-nico") },
              { botThreadId: peer, originRunId: RunId.make("run-peer") },
            ],
          },
        ],
      });
      return nukoDeliverBotReply(threads, report, runId, ({ askerThreadId }) =>
        Effect.succeed(
          askerThreadId === peer
            ? [
                "SH Example Health finished the turn your message joined. It also answered other requests in it, so read it with t3_thread_read, threadId bot-health.",
              ]
            : [],
        ),
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            assert.deepEqual(
              sent.map((send) => send.threadId),
              [chief],
            );
            assert.include(sent[0]!.text, "was not only for you");
            assert.notInclude(sent[0]!.text, "the hall costs 40");
          }),
        ),
      );
    },
  );
});
