import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ThreadProjection,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { Step } from "../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../testkit/story/Story.ts";
import {
  answers,
  createsBots,
  messagesBot,
  ownerJoins,
  ownerStarts,
  QUEUE,
  routineStarts,
  SEND_NOW,
} from "../regression/bot-messaging/ownerChat.testkit.ts";
import { type NukoLinkedBotReply, NukoLinkedBotReplyHolder } from "./linkedReply.ts";
import {
  answer,
  chief,
  continued,
  continuePrompt,
  type Fake,
  filmThread,
  fromBot,
  fromOwner,
  peer,
  quietNotices,
  reply,
  report,
  runId,
  type Send,
  world,
} from "./replyToSender.testkit.ts";
import { nukoUnsentAnswerNotice } from "./sharedTurn.ts";

const asker = Thread.ref("bot-guide");
const writer = Thread.ref("bot-studio");
const third = Thread.ref("bot-hall");

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const story = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({ name, openEnded: true })(...flat(createsBots(asker, writer, third)), ...flat(steps));

const later = Story.advance("1 minute");
const asks = [
  messagesBot(asker, writer, "Which day works?", QUEUE),
  Story.turnStarts(writer, /Which day works/),
  answers(asker, "I asked the studio."),
];
const sends = (text: string, needsAnswer?: boolean) => [
  messagesBot(writer, asker, text, QUEUE, needsAnswer),
  Story.emit(
    Provider.toolCompleted(writer, {
      toolName: "mcp__t3-code__t3_bot_message",
      input: { bot: "guide", message: text, ...(needsAnswer === undefined ? {} : { needsAnswer }) },
      output: { threadId: asker, messageId: "sent" },
    }),
  ),
];
const turns = (thread: typeof asker, count: number) =>
  Story.projection(thread, ({ runs }) =>
    assert.deepEqual(
      runs.map(({ status }) => status),
      Array.from({ length: count }, () => "completed"),
    ),
  );
const automatic = ({ messages }: OrchestrationV2ThreadProjection) =>
  messages.filter(({ id }) => id.startsWith("nuko-bot-reply:")).map(({ text }) => text);
const heard = (thread: typeof asker, ...texts: ReadonlyArray<string>) =>
  Story.projection(thread, (projection) => assert.deepEqual(automatic(projection), [...texts]));

const waitsQuietly = (thread: typeof asker, ...texts: ReadonlyArray<string>) =>
  Story.perform(
    `${thread} has ${texts.length} notices for its next turn`,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const waiting = yield* sql<{ readonly text: string }>`
        SELECT text FROM nuko_later_notices
        WHERE thread_id = ${thread} AND told_run_id IS NULL ORDER BY noted_at
      `;
      assert.deepEqual(
        waiting.map(({ text }) => text),
        [...texts],
      );
    }),
  );

describe("two Bots that settle something in two messages", () => {
  it.effect("end after two turns when the answer is the closing text", () =>
    story(
      "settled-by-closing-text",
      routineStarts(asker, "Plan the opening week"),
      asks,
      answers(writer, "Take Friday."),
      Story.turnStarts(asker, /Take Friday/),
      answers(asker, "Friday it is."),
      later,
      turns(writer, 1),
      turns(asker, 2),
      heard(asker, `${writer}'s answer to your message:\n\nTake Friday.`),
      heard(writer),
    ),
  );

  it.effect("end after two turns when the answer was sent with a tool", () =>
    story(
      "settled-by-tool",
      routineStarts(asker, "Plan the opening week"),
      asks,
      sends("Take Friday.", false),
      answers(writer, "Sent it."),
      Story.turnStarts(asker, /Take Friday/),
      answers(asker, "Friday it is."),
      later,
      turns(writer, 1),
      turns(asker, 2),
      heard(asker),
      heard(writer),
    ),
  );

  it.effect("still bring the answer to a question back", () =>
    story(
      "asks-back",
      routineStarts(asker, "Plan the opening week"),
      asks,
      sends("For how many guests?", true),
      answers(writer, "I asked for the number."),
      Story.turnStarts(asker, /For how many guests/),
      answers(asker, "Forty."),
      Story.turnStarts(writer, /Forty/),
      later,
      heard(asker),
      heard(writer, `${asker}'s answer to your message:\n\nForty.`),
    ),
  );
});

describe("a Bot whose question got no answer", () => {
  const sharesTheTurn = [
    routineStarts(asker, "Plan the opening week"),
    asks,
    ownerJoins(writer, "And the colour?"),
    answers(writer, "Blue, on Friday."),
    later,
    Story.turnStarts(writer, /was not sent to a thread that asked you/),
    heard(asker),
  ];

  it.effect("hears nothing at first, then one line when the reminder brings nothing", () =>
    story(
      "reminder-brings-nothing",
      sharesTheTurn,
      answers(writer, "Nothing to add."),
      Story.turnStarts(asker, /has not answered your message/),
      answers(asker, "I will ask someone else."),
      later,
      turns(writer, 2),
      turns(asker, 2),
      heard(asker, `${writer} has not answered your message.`),
    ),
  );

  it.effect("gets only the answer when the reminder brings it", () =>
    story(
      "reminder-brings-the-answer",
      sharesTheTurn,
      sends("Friday works.", false),
      answers(writer, "Sent it."),
      Story.turnStarts(asker, /Friday works/),
      answers(asker, "Friday it is."),
      later,
      turns(writer, 2),
      turns(asker, 2),
      heard(asker),
    ),
  );

  const note = { threadId: chief } as const;
  const noteId = `nuko-list-only:shared-turn:${runId}:${chief}`;
  const noteTurn = (fields: {
    readonly owedTo?: Fake;
    readonly runs?: ReadonlyArray<Fake>;
    readonly toolCalls?: ReadonlyArray<Fake>;
    readonly messages?: ReadonlyArray<Fake>;
  }) =>
    world({
      messages: [
        { ...continuePrompt, id: noteId, runId, nukoOwedTo: fields.owedTo ?? note },
        ...(fields.messages ?? [answer("Nothing to add.")]),
      ].map((message) => ({
        createdAt: DateTime.makeUnsafe(0),
        ...message,
      })),
      runs: fields.runs ?? [{ id: runId, status: "completed", userMessageId: noteId }],
      toolCalls: fields.toolCalls ?? [],
    });
  const line = "SH Example Health has not answered your message.";

  it.effect.each([
    { did: "answered", sends: 1, reminders: 1 },
    { did: "did nothing", sends: 0, reminders: 2 },
  ])("costs no second reminder when the Bot $did at the first", ({ sends, reminders }) =>
    Effect.gen(function* () {
      const nico = { botThreadId: chief, originRunId: RunId.make("run-nico") };
      const asked = fromBot(chief, { id: "message-joined", nukoAskingRuns: [nico] });
      const first = world({
        messages: [fromOwner, asked, answer("Building.")],
        background: [{ taskId: "task-build", kind: "command", awaited: true }],
      });
      yield* reply(first.threads);
      const reminded = RunId.make("run-reminded");
      const ended = world({
        messages: [
          fromOwner,
          asked,
          { ...continuePrompt, id: "message-build-ended" },
          answer("The build passed.", "message-final", continued),
        ],
        runs: [
          { id: runId, status: "completed", userMessageId: fromOwner.id },
          {
            id: continued,
            status: "completed",
            userMessageId: "message-build-ended",
            backgroundContinuationOfRunId: runId,
          },
        ],
        toolCalls: Array.from({ length: sends }, () => ({
          runId: reminded,
          toolName: "t3_thread_send",
          input: { threadId: chief, message: "Friday." },
        })),
        toldBot: first.toldBot.map((told) => ({ ...told, runId: reminded })),
      });
      yield* reply(ended.threads, continued);
      assert.lengthOf(ended.toldBot, reminders);
      assert.lengthOf([...first.sent, ...ended.sent], 0);
    }),
  );

  it.effect("hears it after a restart too, and not when the reminder's turn was stopped", () =>
    Effect.gen(function* () {
      const resumed = noteTurn({
        messages: [continuePrompt, answer("Nothing to add.", "message-final", continued)],
        runs: [
          { id: runId, status: "interrupted", userMessageId: noteId },
          {
            id: continued,
            status: "completed",
            userMessageId: continuePrompt.id,
            restartContinuationOfRunId: runId,
          },
        ],
      });
      yield* reply(resumed.threads);
      assert.lengthOf(resumed.sent, 0);
      yield* reply(resumed.threads, continued);
      yield* reply(resumed.threads, continued);
      assert.deepEqual(
        resumed.sent.map(({ threadId, text }) => [threadId, text]),
        [[chief, line]],
      );
    }),
  );

  it.effect("hears it on a linked machine, where answers still arrive", () =>
    Effect.gen(function* () {
      const mac = EnvironmentId.make("env-mac");
      const macThread = ThreadId.make("thread-on-mac");
      const pushed: Array<NukoLinkedBotReply> = [];
      const holder = yield* NukoLinkedBotReplyHolder;
      const before = { ...holder };
      Object.assign(holder, {
        send: (saved: NukoLinkedBotReply) => Effect.sync(() => void pushed.push(saved)),
      });
      const linkedSender = { environmentId: mac, threadId: macThread, title: "Mac thread" };
      yield* Effect.gen(function* () {
        const asked = fromBot(peer, { senderThreadId: undefined, linkedSender });
        yield* reply(world({ messages: [asked, answer("Friday.")] }).threads);
        yield* reply(world({ messages: [asked, fromOwner, answer("Friday.")] }).threads);
        yield* reply(
          noteTurn({ owedTo: { threadId: macThread, environmentId: mac } }).threads,
          runId,
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            delete holder.send;
            Object.assign(holder, before);
          }),
        ),
      );
      assert.deepEqual(
        pushed.map(({ threadId, text }) => [threadId, text]),
        [
          [macThread, "SH Example Health's answer to your message:\n\nFriday."],
          [macThread, line],
        ],
      );
    }),
  );
});

describe("a Bot that asked another one for the answer", () => {
  it.effect("passes the result on by itself when that one answers with its own message", () =>
    story(
      "result-through-a-third-bot",
      routineStarts(asker, "Plan the opening week"),
      asks,
      messagesBot(writer, third, "Is Friday free?", QUEUE),
      Story.turnStarts(third, /Is Friday free/),
      answers(writer, "I will ask the hall."),
      Story.turnStarts(asker, /I will ask the hall/),
      answers(asker, "Waiting for the hall."),
      messagesBot(third, writer, "Friday is free.", QUEUE),
      answers(third, "Told the studio."),
      Story.turnStarts(writer, /Friday is free/),
      answers(writer, "Take Friday, the hall is free."),
      Story.turnStarts(asker, /Take Friday/),
      later,
      heard(third),
      waitsQuietly(third, `${writer}'s answer to your message:\n\nTake Friday, the hall is free.`),
      heard(
        asker,
        `${writer}'s answer to your message:\n\nI will ask the hall.`,
        `${writer}'s answer to your message:\n\nTake Friday, the hall is free.`,
      ),
    ),
  );

  it.effect("is reminded when another Bot's report joined the turn that owed an answer", () =>
    story(
      "report-joins",
      routineStarts(asker, "Plan the opening week"),
      asks,
      routineStarts(third, "Report the prices"),
      messagesBot(third, writer, "The price list is posted.", SEND_NOW),
      Story.call(Provider.steerTurn, { threadId: writer }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(writer, { status: "completed" })),
      answers(writer, "Friday works, and I saw the prices."),
      Story.turnStarts(writer, /was not sent to a thread that asked you/),
      sends("Friday works.", false),
      answers(writer, "Sent it."),
      Story.turnStarts(asker, /Friday works/),
      later,
      turns(writer, 2),
      heard(third),
    ),
  );
});

describe("a Bot that waits for work another Bot handed on", () => {
  it.effect("is not forgotten when that Bot ends the work without a word", () =>
    story(
      "silent-after-the-third",
      routineStarts(asker, "Plan the opening week"),
      asks,
      messagesBot(writer, third, "Is Friday free?", QUEUE),
      Story.turnStarts(third, /Is Friday free/),
      answers(writer, "I will ask the hall."),
      Story.turnStarts(asker, /I will ask the hall/),
      answers(asker, "Waiting for the hall."),
      answers(third, "Friday is free."),
      Story.turnStarts(writer, /Friday is free/),
      Story.emit(Provider.turnCompleted(writer)),
      Story.turnStarts(writer, /your turn ended without one/),
      sends("Friday works.", false),
      answers(writer, "Sent it."),
      Story.turnStarts(asker, /Friday works/),
      later,
      turns(writer, 3),
    ),
  );

  const nico = { botThreadId: chief, originRunId: RunId.make("run-nico") };
  const kinds = { silent: "-silent", working: "-working", held: "" } as const;
  const reminder = (kind: keyof typeof kinds) =>
    `nuko-list-only:shared-turn${kinds[kind]}:${report}/${nico.originRunId}:${chief}`;
  it.effect.each([
    { first: "silent", next: "working", sent: 0 },
    { first: "working", next: "silent", sent: 0 },
    { first: "silent", next: "held", sent: 1 },
  ] as const)("costs its Bot $sent more after $first, then $next", ({ first, next, sent }) =>
    Effect.gen(function* () {
      const turn = world({
        messages: [
          { ...continuePrompt, runId },
          ...(next === "silent" ? [] : [fromOwner, answer("Friday, and it is filed.")]),
        ],
        runs: [
          {
            id: runId,
            status: "completed",
            userMessageId: continuePrompt.id,
            nukoVisibility: next === "silent" ? "private" : "owner",
            nukoAskingRuns: [nico],
          },
        ],
        background:
          next === "working" ? [{ taskId: "task-build", kind: "command", awaited: true }] : [],
        toldBot: [
          { threadId: report, messageId: reminder(first), nukoAskingRuns: [nico] } as never,
        ],
      });
      yield* reply(turn.threads);
      assert.deepEqual(
        turn.toldBot.map(({ messageId }) => String(messageId)),
        [reminder(first), ...(sent === 0 ? [] : [reminder(next)])],
      );
      assert.lengthOf(turn.sent, 0);
    }),
  );

  const told = (toolCall: Fake) =>
    world({
      messages: [
        fromOwner,
        fromBot(chief, { id: "message-joined", text: "Which day?", nukoAnswerBy: "tool" }),
        answer("Filed."),
      ],
      toolCalls: [
        { type: "user_message", messageId: "message-joined", ordinal: 2 },
        {
          toolName: "t3_thread_send",
          input: { threadId: peer, message: "x" },
          ordinal: 3,
          ...toolCall,
        },
      ],
    });
  it.effect("hears that nothing came unless something can still bring it", () =>
    Effect.gen(function* () {
      const news = { threadId: peer, message: "x", needsAnswer: false };
      const workflow = (action: string) => ({ toolName: "t3_workflow", input: { action } });
      const started = (status: string) => ({
        content: [
          {
            type: "text",
            text: `{"run": {"id": "run-1", "status": "${status}"}, "steps": [{"result": {"status": "running"}}]}`,
          },
        ],
      });
      for (const [toolCall, lines] of [
        [{}, 0],
        [{ ordinal: 1 }, 1],
        [{ input: news }, 1],
        [{ output: { isError: true } }, 1],
        [{ ...workflow("read"), output: started("running") }, 1],
        [{ ...workflow("start"), output: started("waiting") }, 0],
        [{ ...workflow("start"), output: started("completed") }, 1],
        [
          { ...workflow("start"), output: { structuredContent: { run: { status: "running" } } } },
          0,
        ],
      ] as const) {
        const turn = told(toolCall);
        yield* reply(turn.threads);
        assert.lengthOf(turn.sent, lines);
        assert.lengthOf(turn.toldBot, 0);
      }
    }),
  );
});

describe("a message that needs no answer", () => {
  it.effect("brings back no answer, no note and no line, also from a shared turn", () =>
    Effect.gen(function* () {
      const news = fromBot(chief, { nukoNeedsAnswer: false });
      for (const messages of [
        [news, answer("Noted.")],
        [news],
        [news, { ...fromOwner }, answer("Noted, and filed.")],
      ]) {
        const turn = world({ messages });
        yield* reply(turn.threads);
        assert.deepEqual([...turn.sent, ...turn.toldBot], []);
      }
      const both = world({
        messages: [
          fromBot(chief),
          fromBot(chief, { id: "news", nukoNeedsAnswer: false }),
          answer("Yes."),
        ],
      });
      yield* reply(both.threads);
      assert.lengthOf(both.sent, 1);
    }),
  );

  const mine = { botThreadId: report, originRunId: RunId.make("run-health-asked") };
  const theirs = { botThreadId: chief, originRunId: RunId.make("run-nico") };
  const notes = (fields: Fake) => {
    const message = fromBot(chief, { id: "message-joined", nukoAskingRuns: [theirs], ...fields });
    const turn = world({ messages: [fromOwner, message, answer("Filed.")] });
    return reply(turn.threads).pipe(
      Effect.map(() => {
        assert.lengthOf(turn.sent, 0);
        return turn.toldBot.length;
      }),
    );
  };

  it.effect("is also one that answers this Bot's own question and asks nothing", () =>
    Effect.gen(function* () {
      const answersMine = { nukoAskingRuns: [theirs, mine] };
      assert.strictEqual(yield* notes({ text: "Merge it." }), 1);
      assert.strictEqual(yield* notes({ text: "Merge it.", nukoAnswerBy: "tool" }), 0);
      assert.strictEqual(yield* notes({ ...answersMine, text: "The hall is free." }), 0);
      assert.strictEqual(yield* notes({ text: "Merged. No answer needed." }), 0);
      assert.strictEqual(yield* notes({ ...answersMine, text: "For how many?" }), 1);
      const said = { ...answersMine, text: "I need the number of guests.", nukoNeedsAnswer: true };
      assert.strictEqual(yield* notes(said), 1);
    }),
  );

  it.effect("does not reopen a question the Bot has answered in that turn", () =>
    Effect.gen(function* () {
      const turn = world({
        messages: [
          fromOwner,
          fromBot(chief, { id: "message-ask" }),
          fromBot(chief, { id: "message-news", nukoNeedsAnswer: false }),
          answer("Filed."),
        ],
        toolCalls: [
          { type: "user_message", messageId: "message-ask", ordinal: 1 },
          { toolName: "t3_thread_send", input: { threadId: chief, message: "Yes." }, ordinal: 2 },
          { type: "user_message", messageId: "message-news", ordinal: 3 },
        ],
      });
      yield* reply(turn.threads);
      assert.deepEqual([...turn.sent, ...turn.toldBot], []);
    }),
  );

  it.effect("still gets the closing text it was promised, whatever it says", () =>
    Effect.gen(function* () {
      const nico = { botThreadId: peer, originRunId: RunId.make("run-peer") };
      for (const [text, nukoAskingRuns] of [
        ["The hall is free.", [theirs, mine]],
        ["Merged. No answer needed.", [theirs]],
      ] as const)
        for (const waits of [[], [nico]]) {
          const asked = { ...fromBot(chief, { text, nukoAskingRuns }), id: "message-news" };
          const turn = world({
            messages: [asked, answer("Merge #7 first.")],
            runs: [
              {
                id: runId,
                status: "completed",
                userMessageId: asked.id,
                nukoVisibility: "private",
                nukoAskingRuns: waits,
              },
            ],
          });
          yield* reply(turn.threads);
          assert.sameMembers(
            turn.sent.map(({ threadId, text: got }) => `${threadId} ${got.includes("Merge #7")}`),
            [chief, ...waits.map(({ botThreadId }) => botThreadId)].map((to) => `${to} true`),
          );
          assert.lengthOf(turn.toldBot, 0);
        }
    }),
  );

  it("gives two Bots that owe the same question reminders of their own", () => {
    const about = {
      turnId: runId,
      asker: { key: chief, threadId: chief },
      stillWorking: false,
      shared: true,
      question: theirs.originRunId,
    };
    assert.notStrictEqual(
      nukoUnsentAnswerNotice({ ...about, botThreadId: report }).messageId,
      nukoUnsentAnswerNotice({ ...about, botThreadId: peer }).messageId,
    );
  });

  it("tells the Bot that reads it", () => {
    const text = withMessageSenderNote(
      fromBot(chief, { nukoNeedsAnswer: false, nukoAnswerBy: "tool" }) as never,
      "The hall is booked.",
    );
    assert.include(text, "this thread needs no answer, and your closing text does not go to it");
    assert.include(text, `t3_thread_send (threadId "${chief}", needsAnswer false`);
    assert.notInclude(text, "someone else also wrote");
  });

  const onIt = (after: ReadonlyArray<Fake>) =>
    world({
      messages: [fromBot(chief, { id: "message-ask" }), answer("Friday.", "message-final")],
      toolCalls: [
        { type: "user_message", messageId: "message-ask", ordinal: 1 },
        {
          toolName: "t3_thread_send",
          input: { threadId: chief, message: "On it.", needsAnswer: false },
          ordinal: 2,
        },
        ...after,
        { type: "assistant_message", messageId: "message-final", ordinal: 9 },
      ],
    });

  it.effect("does not hold back an answer the Bot worked on after an 'on it'", () =>
    Effect.gen(function* () {
      const worked = onIt([{ type: "command_execution", ordinal: 3 }]);
      yield* reply(worked.threads);
      assert.deepEqual(
        worked.sent.map(({ text }) => text),
        ["SH Example Health's answer to your message:\n\nFriday."],
      );
    }),
  );
});

describe("the line about who reads a Bot's reply", () => {
  const routed = `Nuko: your reply to this goes to the user, not to ${writer}.`;
  it.effect("comes only where the reply reaches the owner", () =>
    Effect.gen(function* () {
      for (const [name, starts, expected] of [
        ["owner", ownerStarts, `\n\n${routed}`],
        ["routine", routineStarts, ""],
      ] as const)
        yield* story(
          `routed-${name}`,
          starts(asker, "Plan the opening week"),
          asks,
          answers(writer, "Take Friday."),
          Story.turnStarts(asker, /Take Friday/),
          heard(asker, `${writer}'s answer to your message:\n\nTake Friday.${expected}`),
        );
    }),
  );
});

describe("an answer while a pull request is watched", () => {
  const watch = {
    taskId: "pull-request-watch:github.com/acme/site#7",
    kind: "monitor",
    awaited: true,
  };
  it.effect("goes out at once, and the Bot is reminded when it wrote none", () =>
    Effect.gen(function* () {
      const answered = world({
        messages: [fromBot(chief), answer("Friday.")],
        background: [watch],
      });
      yield* reply(answered.threads);
      assert.deepEqual(
        answered.sent.map(({ text }) => text),
        ["SH Example Health's answer to your message:\n\nFriday."],
      );
      const nico = { botThreadId: chief, originRunId: RunId.make("run-nico") };
      const silent = world({
        messages: [fromBot(chief, { nukoAskingRuns: [nico] })],
        background: [watch],
      });
      yield* reply(silent.threads);
      assert.lengthOf(silent.sent, 0);
      assert.deepEqual(
        silent.toldBot.map((told: Send) => told.nukoOwedTo),
        [{ threadId: chief }],
      );
    }),
  );
});

it.effect("a thread that is no Bot gets its answer, and nothing when the turn was shared", () =>
  Effect.gen(function* () {
    const alone = world({ messages: [fromBot(filmThread), answer("Use take 2.")] });
    const shared = world({ messages: [fromBot(filmThread), fromOwner, answer("Both done.")] });
    yield* reply(alone.threads);
    yield* reply(shared.threads);
    assert.deepEqual(
      [...alone.sent, ...shared.sent].map(({ threadId, text }) => [threadId, text]),
      [[filmThread, "SH Example Health's answer to your message:\n\nUse take 2."]],
    );
    assert.lengthOf(shared.toldBot, 1);
    assert.strictEqual(shared.toldBot[0]!.threadId, report);
  }),
);

describe("an answer to a message that asked nothing", () => {
  it.effect("starts no turn and is read in the next one", () =>
    story(
      "report-answered",
      routineStarts(third, "Report the prices"),
      messagesBot(third, writer, "The price list is posted. No answer needed.", QUEUE),
      Story.turnStarts(writer, /price list/),
      answers(third, "Reported."),
      answers(writer, "Take the old one down too."),
      later,
      turns(third, 1),
      heard(third),
      waitsQuietly(third, `${writer}'s answer to your message:\n\nTake the old one down too.`),
      ownerStarts(third, "How are the prices?"),
      waitsQuietly(third),
      answers(third, "Both lists are fixed."),
      Story.advance("1 second"),
      turns(third, 2),
      turns(writer, 1),
    ),
  );

  const report2 = { text: "Posted. No answer needed.", nukoAskingRuns: undefined };
  it.effect("waits once, however often the server tries", () =>
    Effect.gen(function* () {
      const { rows, quiet } = quietNotices();
      const turn = world({ messages: [fromBot(chief, report2), answer("Merge #7 first.")] });
      yield* reply(turn.threads, runId, { quiet });
      for (const row of rows.values()) row.toldRunId = continued;
      yield* reply(turn.threads, runId, { quiet });
      assert.lengthOf(turn.sent, 0);
      assert.deepEqual(
        [...rows.values()],
        [
          {
            text: "SH Example Health's answer to your message:\n\nMerge #7 first.",
            toldRunId: continued,
          },
        ],
      );
    }),
  );

  it.effect.each([
    { read: false, messages: 1 },
    { read: true, messages: 0 },
  ])("arrives once when the owner joins before a second try, read: $read", ({ read, messages }) =>
    Effect.gen(function* () {
      const { rows, quiet } = quietNotices();
      const told = answer("Merge #7 first.");
      yield* reply(world({ messages: [fromBot(chief, report2), told] }).threads, runId, { quiet });
      for (const row of rows.values()) if (read) row.toldRunId = continued;
      const ownerReads = { ...report2, nukoBotTurn: { bot: "Nico", personRunId: "run-owner" } };
      const again = world({ messages: [fromBot(chief, ownerReads), told] });
      yield* reply(again.threads, runId, { quiet });
      assert.lengthOf(again.sent, messages);
      assert.strictEqual(rows.size, 1 - messages);
    }),
  );

  it.effect("comes at once when it asked, when the owner reads the reply, or for a thread", () =>
    Effect.gen(function* () {
      for (const message of [
        fromBot(chief, { text: "Which day?" }),
        fromBot(chief, { ...report2, nukoNeedsAnswer: true }),
        fromBot(chief, { ...report2, nukoBotTurn: { bot: "Nico", personRunId: "run-owner" } }),
        fromBot(filmThread, report2),
      ]) {
        const { rows, quiet } = quietNotices();
        const turn = world({ messages: [message, answer("Merge #7 first.")] });
        yield* reply(turn.threads, runId, { quiet });
        assert.lengthOf(turn.sent, 1);
        assert.strictEqual(rows.size, 0);
      }
    }),
  );
});

describe("a reminder while the Bot's work still runs", () => {
  const working = [{ taskId: "task-build", kind: "command", awaited: true }];
  const nico = { botThreadId: chief, originRunId: RunId.make("run-nico") };
  const asked = fromBot(chief, { id: "message-joined", nukoAskingRuns: [nico] });
  const early = `${report} nuko-list-only:shared-turn-working:${report}/${nico.originRunId}:${chief}`;
  const ended = (toolCalls: ReadonlyArray<Fake> = []) =>
    world({
      messages: [
        fromOwner,
        asked,
        { ...continuePrompt, id: "message-build-ended" },
        answer("The build passed.", "message-final", continued),
      ],
      runs: [
        { id: runId, status: "completed", userMessageId: fromOwner.id },
        {
          id: continued,
          status: "completed",
          userMessageId: "message-build-ended",
          backgroundContinuationOfRunId: runId,
        },
      ],
      toolCalls,
    });
  const begins = Effect.fnUntraced(function* () {
    const store = quietNotices();
    const first = world({ messages: [fromOwner, asked, answer("Building.")], background: working });
    yield* reply(first.threads, runId, { quiet: store.quiet });
    assert.lengthOf([...first.sent, ...first.toldBot], 0);
    assert.deepEqual([...store.rows.keys()], [early]);
    return store;
  });

  it.effect("starts no turn, and is withdrawn unread when the work ends", () =>
    Effect.gen(function* () {
      const { rows, quiet } = yield* begins();
      const end = ended();
      yield* reply(end.threads, continued, { quiet });
      assert.strictEqual(rows.size, 0);
      assert.lengthOf(end.toldBot, 1);
      assert.deepEqual(end.toldBot[0]!.nukoOwedTo, { threadId: chief });
    }),
  );

  it.effect("is withdrawn also when the thread that asked was settled meanwhile", () =>
    Effect.gen(function* () {
      const { rows, quiet } = quietNotices();
      const film = fromBot(filmThread, { id: "message-film" });
      const messages = [fromOwner, film, answer("Building.")];
      yield* reply(world({ messages, background: working }).threads, runId, { quiet });
      assert.strictEqual(rows.size, 1);
      yield* reply(world({ messages, filmSettled: true }).threads, runId, { quiet });
      assert.strictEqual(rows.size, 0);
    }),
  );

  it.effect("holds no answer back when the turn that read it ends the work alone", () =>
    Effect.gen(function* () {
      const { rows, quiet } = yield* begins();
      rows.get(early)!.toldRunId = continued;
      const end = world({
        messages: [
          { ...continuePrompt, id: "message-build-ended" },
          answer("Friday works.", "message-final", continued),
        ],
        runs: [
          {
            id: continued,
            status: "completed",
            userMessageId: "message-build-ended",
            nukoVisibility: "private",
            nukoAskingRuns: [nico],
          },
        ],
      });
      yield* reply(end.threads, continued, { quiet });
      assert.lengthOf(end.toldBot, 0);
      assert.deepEqual(
        end.sent.map(({ threadId, text }) => [threadId, text]),
        [[chief, "SH Example Health's answer to your message:\n\nFriday works."]],
      );
    }),
  );

  it.effect("needs no second one when the turn that read it sent the answer", () =>
    Effect.gen(function* () {
      const { rows, quiet } = yield* begins();
      rows.get(early)!.toldRunId = continued;
      const send = { toolName: "t3_thread_send", input: { threadId: chief, message: "Friday." } };
      const end = ended([{ ...send, runId: continued }]);
      yield* reply(end.threads, continued, { quiet });
      assert.lengthOf([...end.sent, ...end.toldBot], 0);
    }),
  );
});
