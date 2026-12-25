import { assert, describe, it } from "@effect/vitest";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { Step } from "../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../testkit/story/Story.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import {
  answers,
  createsBots,
  messagesBot,
  ownerStarts,
  QUEUE,
  SEND_NOW,
} from "../regression/bot-messaging/ownerChat.testkit.ts";
import { type NukoLinkedBotReply, NukoLinkedBotReplyHolder } from "./linkedReply.ts";
import { answer, ask, fromBot, reply, runId, worker, world } from "./replyToSender.testkit.ts";

const bot = Thread.ref("bot-studio");
const doors = Thread.ref("worker-doors");
const lights = Thread.ref("worker-lights");

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const isWorkerOfTheBot = (thread: ThreadId) => [
  Story.when(Thread.create(thread, { title: thread })),
  Story.perform(
    `${thread} works for ${bot}`,
    Effect.flatMap(Orchestrator.OrchestratorV2, ({ dispatch }) =>
      dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`group:${thread}`),
        threadId: thread,
        groupedUnderThreadId: bot,
      }),
    ),
  ),
];
const story = (
  name: string,
  options: { readonly continueThreadsAfterServerUpdate?: boolean },
  ...steps: ReadonlyArray<Nested>
) =>
  Story.make({ name, openEnded: true, ...options })(
    ...flat([createsBots(bot), isWorkerOfTheBot(doors), isWorkerOfTheBot(lights), ...steps]),
  );

const later = Array.from({ length: 3 }, () => Story.advance("2 minutes"));
const asks = [
  ownerStarts(doors, "Build the doors"),
  messagesBot(doors, bot, "Which hinge do I take?", QUEUE, true),
  Story.turnStarts(bot, /Which hinge/),
  answers(doors, "I asked the studio."),
];
const botSendsTo = (thread: ThreadId, message: string) =>
  Story.emit(
    Provider.toolCompleted(bot, {
      toolName: "mcp__t3-code__t3_thread_send",
      input: { threadId: thread, message },
      output: { threadId: thread, messageId: "sent" },
    }),
  );
const heard = (thread: ThreadId, ...lines: ReadonlyArray<string>) =>
  Story.projection(thread, ({ messages }) =>
    assert.deepEqual(
      messages.filter(({ senderThreadId }) => senderThreadId === bot).map(({ text }) => text),
      [...lines],
    ),
  );
const none = `${bot} has not answered your message.`;
const because = (why: string) =>
  `${bot} has not answered your message: ${why}. Ask again if you still need the answer.`;

describe("a Bot's own worker that asked its Bot", () => {
  it.effect("hears once that no answer came, and never the closing text", () =>
    story(
      "own-worker-no-answer",
      {},
      asks,
      answers(bot, "The brass one."),
      Story.turnStarts(doors, /has not answered your message/),
      later,
      heard(doors, none),
    ),
  );

  it.effect.each([
    {
      ends: "failed",
      why: "its turn failed",
      steps: [Story.emit(Provider.turnFailed(bot, { message: "Broken", class: "provider_error" }))],
    },
    {
      ends: "was stopped",
      why: "its turn was stopped",
      steps: [
        Story.when(Thread.interrupt(bot, { holdQueue: true })),
        Story.call(Provider.interruptTurn, { threadId: bot }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(bot)),
      ],
    },
    {
      ends: "was cut by a restart",
      why: "its turn was cut off",
      steps: [Story.reconcile("startup", { abortInFlightCalls: true })],
    },
  ])("hears why when the turn $ends", ({ ends, why, steps }) =>
    story(
      `own-worker-${ends}`,
      { continueThreadsAfterServerUpdate: false },
      asks,
      steps,
      later,
      heard(doors, because(why)),
    ),
  );

  it.effect("hears nothing while a restart resumes the turn, then that no answer came", () =>
    story(
      "own-worker-resumed",
      { continueThreadsAfterServerUpdate: true },
      asks,
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.advance("5 seconds"),
      Story.turnStarts(bot),
      later,
      heard(doors),
      answers(bot, "The brass one."),
      later,
      heard(doors, none),
    ),
  );

  it.effect("hears nothing more when the Bot sent it something since", () =>
    story(
      "own-worker-answered",
      {},
      asks,
      botSendsTo(doors, "The brass one."),
      answers(bot, "Told the worker."),
      later,
      heard(doors),
    ),
  );

  it.effect("hears it although the Bot answered another worker in the same turn", () =>
    story(
      "own-workers-in-one-turn",
      {},
      ownerStarts(bot, "Plan the opening"),
      ...[
        { thread: doors, question: "Which hinge do I take?" },
        { thread: lights, question: "Which bulb do I take?" },
      ].map(({ thread, question }) => [
        ownerStarts(thread, "Build it"),
        messagesBot(thread, bot, question, SEND_NOW, true),
        Story.call(Provider.steerTurn, { threadId: bot }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(bot, { status: "completed" })),
        answers(thread, "I asked the studio."),
      ]),
      botSendsTo(lights, "The warm one."),
      answers(bot, "The opening is planned."),
      later,
      heard(doors, none),
      heard(lights),
    ),
  );

  it.effect("hears nothing while the failed turn's background work still runs", () =>
    Effect.gen(function* () {
      const { threads, sent } = world({
        messages: [fromBot(worker, { nukoNeedsAnswer: true, nukoOwnWorker: true })],
        runs: [
          { id: runId, status: "failed", userMessageId: ask, completedAt: DateTime.makeUnsafe(0) },
        ],
        background: [{ taskId: "task-build", kind: "command", awaited: true, runId }],
      });
      yield* reply(threads);
      assert.lengthOf(sent, 0);
    }),
  );

  it.effect("hears it although the closing text repeats an earlier send", () =>
    story(
      "own-worker-old-send-repeated",
      {},
      ownerStarts(bot, "Plan the opening"),
      botSendsTo(doors, "Use brass."),
      ownerStarts(doors, "Build the doors"),
      messagesBot(doors, bot, "Which hinge do I take?", SEND_NOW, true),
      Story.call(Provider.steerTurn, { threadId: bot }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(bot, { status: "completed" })),
      answers(doors, "I asked the studio."),
      answers(bot, "Use brass."),
      later,
      heard(doors, none),
    ),
  );

  it.effect("hears it once when the stopped turn is resumed and fails", () =>
    story(
      "own-worker-resumed-by-hand",
      {},
      asks,
      Story.when(Thread.interrupt(bot, { holdQueue: true })),
      Story.call(Provider.interruptTurn, { threadId: bot }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(bot)),
      Story.turnStarts(doors, /its turn was stopped/),
      answers(doors, "I wait."),
      ownerStarts(doors, "Paint them too"),
      answers(doors, "Painted."),
      Story.when(Thread.continue(bot)),
      later,
      Story.projection(bot, ({ runs }) =>
        assert.deepEqual(
          runs.map(({ status }) => status),
          ["interrupted", "failed"],
        ),
      ),
      heard(doors, because("its turn was stopped")),
    ),
  );

  it.effect("gets no second line for what it writes because of the first", () =>
    story(
      "own-worker-no-loop",
      {},
      asks,
      answers(bot, "The brass one."),
      Story.turnStarts(doors, /has not answered your message/),
      messagesBot(doors, bot, "Which hinge do I take, please?", QUEUE, true),
      Story.turnStarts(bot, /please/),
      answers(doors, "I asked again."),
      answers(bot, "Still the brass one."),
      later,
      heard(doors, none),
      ownerStarts(doors, "Now the back door"),
      messagesBot(doors, bot, "Which lock do I take?", QUEUE, true),
      Story.turnStarts(bot, /Which lock/),
      answers(doors, "I asked about the lock."),
      answers(bot, "The steel one."),
      later,
      heard(doors, none, none),
    ),
  );
});

describe("a worker's message", () => {
  it.effect.each([
    { text: "Pick a branch for me.", needsAnswer: true, lines: 1 },
    { text: "Which branch do I deploy?", needsAnswer: true, lines: 1 },
    { text: "The log said: Proceed? [y/N]", needsAnswer: false, lines: 0 },
    { text: "Which branch do I deploy?", needsAnswer: undefined, lines: 0 },
  ])("is a question only when it says so: $text $needsAnswer", ({ text, needsAnswer, lines }) =>
    Effect.gen(function* () {
      const { threads, sent } = world({
        messages: [
          fromBot(worker, { text, nukoOwnWorker: true, nukoNeedsAnswer: needsAnswer }),
          answer("Noted."),
        ],
      });
      yield* reply(threads);
      assert.lengthOf(sent, lines);
    }),
  );

  it.effect("that only reports does not hide the answer its question got before", () =>
    story(
      "own-worker-answered-then-reports",
      {},
      asks,
      botSendsTo(doors, "The brass one."),
      ownerStarts(doors, "Go on"),
      messagesBot(doors, bot, "Thanks, it is in.", SEND_NOW),
      Story.call(Provider.steerTurn, { threadId: bot }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(bot, { status: "completed" })),
      answers(bot, "Good."),
      later,
      heard(doors),
    ),
  );
});

describe("a thread on a linked machine that asked a Bot", () => {
  const arrives = (id: string, fields: { readonly nukoNeedsAnswer?: false }) =>
    Effect.flatMap(Orchestrator.OrchestratorV2, ({ dispatch }) =>
      dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        messageId: MessageId.make(id),
        threadId: doors,
        text: id,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
        linkedSender: { environmentId: EnvironmentId.make("env-home"), threadId: bot, title: bot },
        nukoAutoBotReply: true,
        ...fields,
      }),
    ).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  it.effect("takes its Bot's no-answer line there, but no closing text and no second line", () =>
    story(
      "linked-line-arrives",
      {},
      Story.perform(
        "the Bot's machine sends",
        Effect.gen(function* () {
          assert.isFalse(yield* arrives("closing text", {}));
          assert.isTrue(yield* arrives("first line", { nukoNeedsAnswer: false }));
          assert.isFalse(yield* arrives("second line", { nukoNeedsAnswer: false }));
        }),
      ),
    ),
  );

  const mac = EnvironmentId.make("env-mac");
  const macThread = ThreadId.make("thread-on-mac");
  const pushedFor = (fields: object, status: string, ownsIt: boolean) =>
    Effect.gen(function* () {
      const pushed: Array<NukoLinkedBotReply> = [];
      const holder = yield* NukoLinkedBotReplyHolder;
      const before = { ...holder };
      Object.assign(holder, {
        send: (saved: NukoLinkedBotReply) => Effect.sync(() => void pushed.push(saved)),
        ownsLinkedWorker: () => Effect.succeed(ownsIt),
      });
      const { threads } = world({
        messages: [
          fromBot(worker, {
            senderThreadId: undefined,
            linkedSender: { environmentId: mac, threadId: macThread, title: "Mac" },
            nukoNeedsAnswer: true,
            ...fields,
          }),
          answer("The brass one."),
        ],
        runs: [{ id: runId, status, userMessageId: ask, completedAt: DateTime.makeUnsafe(0) }],
      });
      yield* reply(threads).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            delete holder.send;
            delete holder.ownsLinkedWorker;
            Object.assign(holder, before);
          }),
        ),
      );
      return pushed.map(({ text, needsAnswer, requestId }) => [
        text,
        needsAnswer,
        requestId.includes(ask),
      ]);
    });
  const name = "SH Example Health has not answered your message";
  const failed = `${name}: its turn failed. Ask again if you still need the answer.`;

  it.effect("hears that no answer came, as its Bot's worker once per question", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* pushedFor({}, "completed", true), [[`${name}.`, false, true]]);
      assert.deepEqual(yield* pushedFor({}, "failed", true), [[failed, false, true]]);
      assert.deepEqual(yield* pushedFor({}, "failed", false), [[failed, undefined, false]]);
      assert.deepEqual(yield* pushedFor({ nukoNeedsAnswer: undefined }, "failed", true), []);
    }),
  );
});
