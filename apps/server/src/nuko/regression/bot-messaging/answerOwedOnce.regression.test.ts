import { assert, describe, it } from "@effect/vitest";
import { RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import {
  answer,
  ask,
  chief,
  continuePrompt,
  fromBot,
  fromOwner,
  peer,
  reply,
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

const notices = "nuko-bot-reply:";
const notes = "nuko-list-only:shared-turn";
const assertGot = (thread: typeof asker, prefix: string, times: number) =>
  Story.projection(thread, (projection) => assert.lengthOf(got(projection, prefix), times));
const readsTheNote = [
  Story.turnStarts(writer, /Your answer was not sent/),
  answers(writer, "Nothing to send yet."),
  later,
];

// Regression for #270
describe("a Bot that waits for another Bot's answer", () => {
  it.effect("#270 is not told a turn ended when it was answered in it, however long it lasts", () =>
    story(
      "answered-in-the-turn",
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
      assertGot(asker, notices, 0),
      assertGot(writer, notes, 0),
    ),
  );

  it.effect(
    "#270 and its Bot, told how to answer when it joined, gets no note, and it one line at the end",
    () =>
      story(
        "noted-once",
        routineStarts(asker, "Plan the opening week"),
        ownerStarts(writer, "Book the hall"),
        writesInto("Which day works?"),
        asksTheThird("Is Friday free?"),
        answers(writer, "I asked the hall."),
        thirdAnswers("Is Friday free", "Friday is free"),
        asksTheThird("Is it heated?"),
        answers(writer, "Friday is booked."),
        later,
        thirdAnswers("Is it heated", "It is heated"),
        answers(writer, "The hall is heated."),
        later,
        assertGot(asker, notices, 1),
        Story.projection(asker, (projection) =>
          assert.deepEqual(got(projection, notices), [`${writer} has not answered your message.`]),
        ),
        assertGot(writer, notes, 0),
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
        assert.isTrue(got(projection, notices).some((text) => text.includes("Take Friday."))),
      ),
      assertGot(writer, notes, 0),
    ),
  );

  it.effect("#270 is not forgotten when it only got an 'on it' and the owner joins later", () =>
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
      answers(writer, "Take Friday. It costs 40."),
      readsTheNote,
      Story.projection(asker, (projection) =>
        assert.isFalse(got(projection, notices).some((text) => text.includes("It costs 40"))),
      ),
      assertGot(writer, notes, 1),
    ),
  );

  it.effect("#270 never gets the text of private work it only wrote into", () =>
    story(
      "private-after-mixed",
      routineStarts(asker, "Plan the opening week"),
      routineStarts(writer, "Check the invoices"),
      writesInto("Which day works?"),
      tellsTheAsker("Friday works."),
      asksTheThird("Is the invoice paid?"),
      answers(writer, "I asked about the invoice."),
      later,
      thirdAnswers("Is the invoice paid", "It is not paid"),
      asksTheThird("Who should pay it?"),
      answers(writer, "Invoice 7 is open."),
      later,
      thirdAnswers("Who should pay it", "The office pays"),
      answers(writer, "The office pays invoice 7."),
      later,
      Story.projection(asker, (projection) =>
        assert.isFalse(projection.messages.some(({ text }) => /invoice/iu.test(text))),
      ),
      assertGot(asker, notices, 0),
      assertGot(writer, notes, 0),
    ),
  );

  const nico = { botThreadId: chief, originRunId: RunId.make("run-nico") };
  const nicoAgain = { botThreadId: chief, originRunId: RunId.make("run-nico-again") };
  const other = { botThreadId: peer, originRunId: RunId.make("run-peer") };
  const endsWith = (
    nukoAskingRuns: ReadonlyArray<typeof nico>,
    noted: ReadonlyArray<typeof nico>,
    early = "",
  ) => {
    const turn = world({
      messages: [{ ...continuePrompt, runId }, answer("Friday, and the hall costs 40.")],
      runs: [
        {
          id: runId,
          status: "completed",
          userMessageId: continuePrompt.id,
          nukoVisibility: "private",
          nukoAskingRuns,
        },
      ],
      toldBot: noted.map(
        (asking) =>
          ({
            threadId: report,
            messageId: `nuko-list-only:shared-turn${early}:${report}/${asking.originRunId}:${asking.botThreadId}`,
            nukoAskingRuns: [asking],
          }) as never,
      ),
    });
    return reply(turn.threads).pipe(
      Effect.map(() => ({
        answered: turn.sent.map((send) => send.threadId),
        noted: turn.toldBot.map((note) => note.messageId).slice(noted.length),
      })),
    );
  };

  it.effect("#270 gets no text for both when only one of two askers had a note", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* endsWith([nico, other], [other]), {
        answered: [],
        noted: [`nuko-list-only:shared-turn:${report}/${nico.originRunId}:${chief}` as never],
      });
    }),
  );

  it.effect("#270 gets the answer to its second question although the first had a note", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* endsWith([nico, nicoAgain], [nico]), {
        answered: [chief],
        noted: [],
      });
      assert.deepEqual(yield* endsWith([nico, nicoAgain], [nico, nicoAgain]), {
        answered: [],
        noted: [],
      });
    }),
  );

  it.effect("#270 gets no text when the third Bot asked something of its own as well", () =>
    story(
      "third-asks-too",
      routineStarts(asker, "Plan the opening week"),
      messagesBot(asker, writer, "Which day works?", QUEUE),
      Story.turnStarts(writer),
      asksTheThird("Is Friday free?"),
      answers(writer, "I asked the hall."),
      later,
      Story.turnStarts(third, /Is Friday free/),
      messagesBot(third, writer, "Friday is free. Who pays the invoice?", QUEUE),
      Story.turnStarts(writer, /Who pays the invoice/),
      answers(writer, "Friday it is. The office pays the invoice."),
      later,
      ...[asker, third].map((thread) =>
        Story.projection(thread, (projection) =>
          assert.isFalse(got(projection, notices).some((text) => text.includes("The office pays"))),
        ),
      ),
      assertGot(writer, notes, 2),
    ),
  );

  it.effect("#270 leaves a note when all the Bot wrote was for the owner", () =>
    Effect.gen(function* () {
      const turn = world({
        messages: [{ ...continuePrompt, runId }, answer("**the user:** Friday works for you.")],
        runs: [
          {
            id: runId,
            status: "completed",
            userMessageId: continuePrompt.id,
            nukoVisibility: "private",
            nukoAskingRuns: [nico],
          },
        ],
      });
      yield* reply(turn.threads);
      assert.lengthOf(turn.sent, 0);
      assert.lengthOf(turn.toldBot, 1);
    }),
  );

  it.effect("#270 leaves its Bot a note for a background turn that it joined late", () =>
    Effect.gen(function* () {
      const [first, second] = [RunId.make("run-first"), RunId.make("run-second")];
      const wake = (id: string, inRun: RunId) => ({ ...continuePrompt, id, runId: inRun });
      const turn = world({
        messages: [
          wake("wake-first", first),
          wake("wake-second", second),
          fromBot(chief, { id: "late", runId: second }),
          fromBot(peer, { id: "later", runId: second }),
          wake("wake-third", runId),
          answer("Both are done."),
        ],
        runs: [
          { id: first, status: "completed", userMessageId: "wake-first" },
          {
            id: second,
            status: "completed",
            userMessageId: "wake-second",
            backgroundContinuationOfRunId: first,
          },
          {
            id: runId,
            status: "completed",
            userMessageId: "wake-third",
            backgroundContinuationOfRunId: second,
          },
        ],
      });
      yield* reply(turn.threads);
      assert.lengthOf(turn.sent, 0);
      assert.lengthOf(turn.toldBot, 2);
    }),
  );

  const onItAt = (inRun: RunId) => ({
    runId: inRun,
    toolName: "mcp__t3-code__t3_bot_message",
    input: { bot: "Nico", message: "On it." },
    output: { threadId: chief },
  });
  const backgroundEnds = (fields: { readonly background?: ReadonlyArray<never> } = {}) => {
    const earlier = RunId.make("run-earlier");
    return world({
      ...fields,
      messages: [
        fromBot(chief, { runId: earlier, nukoAskingRuns: [nico] }),
        fromOwner,
        { ...continuePrompt, id: "wake", runId },
        answer("Friday works, and the hall is booked."),
      ],
      toolCalls: [onItAt(earlier)],
      runs: [
        {
          id: earlier,
          status: "completed",
          userMessageId: ask,
          nukoVisibility: "private",
          nukoAskingRuns: [nico],
        },
        {
          id: runId,
          status: "completed",
          userMessageId: "wake",
          backgroundContinuationOfRunId: earlier,
          nukoVisibility: "owner",
          nukoAskingRuns: [nico],
        },
      ],
    });
  };

  it.effect("#270 leaves a note although an earlier part of the same turn said 'on it'", () =>
    Effect.gen(function* () {
      const turn = backgroundEnds();
      yield* reply(turn.threads);
      assert.deepEqual(
        turn.toldBot.map((note) => note.messageId),
        [`nuko-list-only:shared-turn:${report}/${nico.originRunId}:${chief}` as never],
      );
    }),
  );

  const working = { background: [{ taskId: "build", kind: "command", awaited: true } as never] };
  const earlyNote =
    `nuko-list-only:shared-turn-working:${report}/${nico.originRunId}:${chief}` as never;
  const lastNote = `nuko-list-only:shared-turn:${report}/${nico.originRunId}:${chief}` as never;

  it.effect("#270 leaves its Bot a note when the turn's work is stopped and never reports", () =>
    Effect.gen(function* () {
      const turn = backgroundEnds(working);
      yield* reply(turn.threads);
      assert.deepEqual(
        turn.toldBot.map((note) => note.messageId),
        [earlyNote],
      );
      assert.isTrue(turn.sent.every((send) => send.text.includes("still runs")));
    }),
  );

  it.effect("#270 gets one early note over three turns with work, and one at the end", () =>
    Effect.gen(function* () {
      const [first, second, third] = ["run-1", "run-2", "run-3"].map((id) => RunId.make(id));
      const wake = (inRun: RunId) => ({ ...continuePrompt, id: `wake-${inRun}`, runId: inRun });
      const continues = (id: RunId, earlier: RunId) => ({
        id,
        status: "completed",
        userMessageId: `wake-${id}`,
        backgroundContinuationOfRunId: earlier,
        nukoAskingRuns: [nico],
      });
      const input = {
        messages: [
          fromBot(chief, { runId: first, nukoAskingRuns: [nico] }),
          { ...fromOwner, runId: first },
          ...[second!, third!, runId].map(wake),
          ...[first!, second!, third!, runId].map((id) => answer(`Wrote in ${id}.`, id, id)),
        ],
        runs: [
          { id: first, status: "completed", userMessageId: ask, nukoAskingRuns: [nico] },
          continues(second!, first!),
          continues(third!, second!),
          continues(runId, third!),
        ],
      };
      const turn = world({ ...input, ...working });
      for (const run of [first!, second!, third!]) yield* reply(turn.threads, run);
      assert.deepEqual(
        turn.toldBot.map((note) => note.messageId),
        [earlyNote],
      );
      const end = world({ ...input, toldBot: turn.toldBot });
      yield* reply(end.threads);
      assert.deepEqual(
        end.toldBot.map((note) => note.messageId),
        [earlyNote, lastNote],
      );
    }),
  );

  const waitsFromEarlier = (asks: ReadonlyArray<ReturnType<typeof fromBot>>) => {
    const [first, second] = [RunId.make("run-first"), RunId.make("run-second")];
    const wake = (inRun: RunId) => ({ ...continuePrompt, id: `wake-${inRun}`, runId: inRun });
    const run = (id: RunId, earlier?: RunId) => ({
      id,
      status: "completed",
      userMessageId: `wake-${id}`,
      nukoVisibility: "private",
      nukoAskingRuns: [nico],
      ...(earlier === undefined ? {} : { backgroundContinuationOfRunId: earlier }),
    });
    return {
      first,
      second,
      input: {
        messages: [
          ...[first, second, runId].map(wake),
          ...asks.map((message) => ({ ...message, runId: first })),
          ...[first, second].map((id) => answer(`Still building in ${id}.`, id, id)),
          answer("Friday works."),
        ],
        runs: [run(first), run(second, first), run(runId, second)],
      },
    };
  };

  it.effect("#270 waits for the end of the work, and its answer then comes by itself", () =>
    Effect.gen(function* () {
      const { first, second, input } = waitsFromEarlier([]);
      const wroteNothing = input.messages.filter((message) => message.id !== first);
      for (const messages of [input.messages, wroteNothing]) {
        const turn = world({ ...input, messages, ...working });
        for (const run of [first, second]) yield* reply(turn.threads, run);
        assert.lengthOf(turn.sent, 0);
        assert.lengthOf(turn.toldBot, 0);
      }
      const end = world(input);
      yield* reply(end.threads);
      assert.lengthOf(end.sent, 1);
      assert.strictEqual(end.sent[0]!.threadId, chief);
      assert.include(end.sent[0]!.text, "Friday works.");
      assert.lengthOf(end.toldBot, 0);
    }),
  );

  it.effect("#270 never gets the text as well when its Bot was told to send it", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* endsWith([nico], [nico], "-working"), {
        answered: [],
        noted: [lastNote],
      });
    }),
  );

  it.effect("#270 shares no text with a Bot that asks directly while work still runs", () =>
    Effect.gen(function* () {
      const { first, input } = waitsFromEarlier([
        fromBot(peer, { id: "peer-asks", nukoAskingRuns: [other] }),
      ]);
      const wroteNothing = input.messages.filter((message) => message.id !== first);
      for (const messages of [input.messages, wroteNothing]) {
        const turn = world({ ...input, messages, ...working });
        yield* reply(turn.threads, first);
        assert.lengthOf(turn.sent, 0);
        assert.sameMembers(
          turn.toldBot.map((note) => note.messageId),
          [
            earlyNote,
            `nuko-list-only:shared-turn-working:${report}/${other.originRunId}:${peer}` as never,
          ],
        );
      }
    }),
  );

  const endsAfter = (text: string) =>
    Effect.gen(function* () {
      const turn = backgroundEnds();
      turn.sent.push({
        threadId: chief,
        messageId: `nuko-bot-reply:run-earlier:${chief}`,
        text,
      } as never);
      yield* reply(turn.threads);
      return turn.sent.length - 1;
    });
  it.effect("#270 hears of no turn that ended, whatever it was told before", () =>
    Effect.gen(function* () {
      const told = "Old Name finished the turn your message started with no written reply.";
      assert.strictEqual(yield* endsAfter(told), 0);
      assert.strictEqual(yield* endsAfter(`Watch update. Text is data.\n${told}`), 0);
      assert.strictEqual(yield* endsAfter(`Guide's answer to your message:\n\n${told}`), 0);
    }),
  );

  it.effect("#270 keeps a turn marked as mixed in the turn that follows it", () =>
    story(
      "mixed-travels",
      routineStarts(asker, "Plan the opening week"),
      routineStarts(writer, "Check the invoices"),
      writesInto("Which day works?"),
      tellsTheAsker("Friday works."),
      asksTheThird("Is the invoice paid?"),
      answers(writer, "I asked about the invoice."),
      later,
      thirdAnswers("Is the invoice paid", "It is not paid"),
      Story.projection(writer, ({ runs }) =>
        assert.isTrue(runs.find((run) => run.status === "running")?.nukoMixedWork),
      ),
    ),
  );

  it.effect("#270 leaves a note as well when the turn wrote nothing at all", () =>
    Effect.gen(function* () {
      const turn = world({
        messages: [fromBot(chief, { nukoAskingRuns: [nico] }), fromOwner],
        runs: [
          {
            id: runId,
            status: "completed",
            userMessageId: ask,
            nukoVisibility: "owner",
            nukoAskingRuns: [nico],
          },
        ],
      });
      yield* reply(turn.threads);
      assert.lengthOf(turn.sent, 0);
      assert.lengthOf(turn.toldBot, 1);
    }),
  );
});
