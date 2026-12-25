import { assert, describe, it } from "@effect/vitest";
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import { ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import { advertisedJsonSchema } from "../../../mcp/advertisedJsonSchema.ts";
import { AttachmentToolkit } from "../../../mcp/toolkits/attachment/tools.ts";
import { OrchestratorToolkit } from "../../../mcp/toolkits/orchestrator/tools.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { NukoBotGroupMessage } from "../../botGroupMessage.ts";
import { NukoBotMessage } from "../../botMessage.ts";
import { nukoSendChoice } from "../../sendChoice.ts";
import { NUKO_RELAYED } from "../../usageLimitSend.ts";
import {
  answers,
  assertGroupPostRefused,
  assertNotSent,
  assertSent,
  backgroundWorkReports,
  createsBots,
  linkedTurnEnds,
  messagesBot,
  ownerJoins,
  ownerStarts,
  postsToGroup,
  QUEUE,
  routineStarts,
  SEND_NOW,
} from "./ownerChat.testkit.ts";

const sender = Thread.ref("bot-guide");
const reader = Thread.ref("bot-studio");

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const all = (...steps: ReadonlyArray<Nested>) => [
  ...flat(createsBots(sender, reader)),
  ...flat(routineStarts(sender, "Tell the others the news")),
  ...flat(steps),
];
const story = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({ name, openEnded: true })(...all(...steps));

const text = "The date changed to Friday";
const sendsNow = (delivery: string, happened: RegExp) =>
  assertSent(sender, reader, text, SEND_NOW, { delivery, happened });
const isRead = [
  Story.call(Provider.steerTurn, { threadId: reader, model: null }),
  Story.succeed(Provider.steerTurn),
  Story.emit(Provider.steerUpdated(reader, { status: "completed" })),
];
const JOINED = /joined the running turn/u;
const works = routineStarts(reader, "Plan the week");

const ownersModel = "gpt-5-owner";
const ownerPicksAModel = (thread: typeof reader) => [
  Story.when(
    Thread.setModel(thread, {
      instanceId: ProviderInstanceId.make("codex"),
      model: ownersModel,
    }),
  ),
  Story.call(Provider.applyModelSelection, { threadId: thread }),
  Story.succeed(Provider.applyModelSelection),
];
const assertOnlyTheNextTurnChangesModel = (thread: typeof reader) =>
  Story.projection(thread, ({ thread: { modelSelection }, runs, turnItems }) => {
    assert.strictEqual(modelSelection.model, ownersModel);
    assert.deepEqual(
      runs.map((run) => [run.status, run.modelSelection.model === ownersModel]),
      [["running", false]],
    );
    assert.isFalse(turnItems.some((item) => "modelSwitch" in item && item.modelSwitch != null));
  });

// Regression for #276
describe("a message sent now", () => {
  it.effect("#276 starts an idle Bot", () =>
    story(
      "idle",
      sendsNow("started", /started a turn/u),
      Story.turnStarts(reader, /changed to Friday/),
      Story.projection(reader, ({ runs }) => assert.lengthOf(runs, 1)),
    ),
  );

  it.effect("#276 joins a working Bot although a message has waited there for long", () =>
    story(
      "waited-long",
      works,
      messagesBot(sender, reader, "Another job for later", QUEUE),
      Story.advance("6 minutes"),
      sendsNow("steered", JOINED),
      isRead,
      Story.projection(reader, ({ runs }) => assert.lengthOf(runs, 2)),
    ),
  );

  it.effect("#276 joins a turn that was only starting, once it runs", () =>
    story(
      "starting",
      Story.when(Thread.send(reader, "Look at the menu")),
      sendsNow("queued", /only starting/u),
      Story.turnStarts(reader, /Look at the menu/),
      isRead,
      Story.projection(reader, ({ runs }) => assert.lengthOf(runs, 2)),
    ),
  );

  it.effect("#276 reaches a Bot that wrote its answer but did not end the turn", () =>
    story(
      "answer-written",
      works,
      Story.emit(Provider.assistantMessage(reader, "The week is planned.")),
      sendsNow("steered", JOINED),
      isRead,
      Story.projection(reader, ({ runs }) => assert.lengthOf(runs, 1)),
    ),
  );

  it.effect.each([
    ["question", Provider.userInputRequest(reader, { id: "request:which-day" })],
    ["approval", Provider.approvalRequest(reader, { id: "request:may-i" })],
  ] as const)("#276 is refused while the Bot waits for the owner's %s", ([what, waits]) =>
    story(
      what,
      works,
      Story.emit(waits),
      assertNotSent(sender, reader, text, SEND_NOW, /Nothing was sent/u),
      Story.projection(reader, ({ messages }) =>
        assert.isFalse(messages.some((message) => message.text.includes(text))),
      ),
    ),
  );

  it.effect("#276 waits for a turn that is being stopped, and says so", () =>
    story(
      "stopping",
      works,
      Story.when(Thread.stop(reader)),
      Story.call(Provider.interruptTurn, { threadId: reader }),
      sendsNow("queued", /being stopped|on hold/u),
      Story.projection(reader, ({ runs }) => assert.strictEqual(runs.at(-1)?.status, "queued")),
    ),
  );

  it.effect("#276 is next for an agent that takes no messages in a turn, and says so", () =>
    Story.make({
      name: "takes-none",
      openEnded: true,
      providers: {
        codex: {
          capabilities: {
            turns: { supportsActiveSteering: false, supportsSteeringByInterruptRestart: false },
          },
        },
      },
    })(
      ...all(
        works,
        sendsNow("queued", /takes no messages in this turn/u),
        answers(reader, "Planned."),
        Story.turnStarts(reader, /changed to Friday/),
        Story.projection(reader, ({ runs }) => assert.lengthOf(runs, 2)),
      ),
    ),
  );

  it.effect("#276 waits while an agent that takes no messages in a turn is still opening", () =>
    Story.make({
      name: "takes-none-opening",
      openEnded: true,
      providers: {
        codex: {},
        slow: {
          driver: "codex",
          scriptOpenSession: true,
          capabilities: {
            turns: { supportsActiveSteering: false, supportsSteeringByInterruptRestart: false },
          },
        },
      },
    })(
      ...all(
        Story.when(
          Thread.send(reader, "Look at the menu", {
            modelSelection: { instanceId: ProviderInstanceId.make("slow"), model: "gpt-5" },
          }),
        ),
        sendsNow("queued", /takes no messages in this turn/u),
        Story.call(Provider.openSession, { threadId: reader }),
        Story.succeed(Provider.openSession),
        Story.turnStarts(reader, /Look at the menu/),
        answers(reader, "Looked."),
        Story.turnStarts(reader, /changed to Friday/),
        Story.projection(reader, ({ runs }) => assert.lengthOf(runs, 2)),
      ),
    ),
  );

  it.effect("#276 comes after the turn that a restart cut, and says so", () =>
    Story.make({
      name: "resuming",
      openEnded: true,
      continueThreadsAfterServerUpdate: true,
    })(
      ...all(
        ownerStarts(reader, "Build the page"),
        Story.reconcile("startup", { abortInFlightCalls: true }),
        Story.advance("5 seconds"),
        Story.turnStarts(sender, /Continue where you left off/),
        Story.turnStarts(reader, /Continue where you left off/),
        Story.emit(
          Provider.turnFailed(reader, {
            message: "The provider timed out.",
            class: "transport_error",
            promptDropped: true,
          }),
        ),
        Story.advance("5 seconds"),
        sendsNow("queued", /restart cut/u),
        Story.advance("1 minute"),
        Story.turnStarts(reader, /Continue where you left off/),
        answers(reader, "Built."),
        Story.turnStarts(reader, /changed to Friday/),
        Story.projection(reader, ({ runs }) => assert.strictEqual(runs.at(-1)?.status, "running")),
      ),
    ),
  );

  it.effect("#276 from a group joins only a turn that this group opened", () =>
    story(
      "group",
      works,
      postsToGroup(sender, reader, "Who brings the cake?", SEND_NOW),
      Story.projection(reader, ({ runs }) =>
        assert.deepInclude(runs.at(-1), { status: "queued", nukoWaitsFor: "other" }),
      ),
      answers(reader, "Planned."),
      Story.turnStarts(reader, /Who brings the cake/),
      postsToGroup(sender, reader, "And the plates?", SEND_NOW),
      isRead,
      postsToGroup(sender, reader, "Another group's plates", SEND_NOW, "conversation:other"),
      Story.projection(reader, ({ runs }) =>
        assert.deepInclude(runs.at(-1), { status: "queued", nukoWaitsFor: "other" }),
      ),
    ),
  );

  it.effect("#276 from a group is refused while the Bot waits for the owner's approval", () =>
    story(
      "group-approval",
      works,
      Story.emit(Provider.approvalRequest(reader, { id: "request:may-i" })),
      assertGroupPostRefused(sender, reader, /Nothing was sent/u),
      Story.projection(reader, ({ runs }) => assert.lengthOf(runs, 1)),
    ),
  );

  const image = ChatImageAttachment.make({
    type: "image",
    id: "plan",
    name: "plan.png",
    mimeType: "image/png",
    sizeBytes: 4,
  });
  const byAgent = {
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId: sender,
    deliveryIntent: "steer",
  } as const;
  it.effect("#276 sends no command either while the agent waits for the owner's approval", () => {
    const busy = Thread.ref("busy-worker");
    return story(
      "command-approval",
      Story.runningTurn(busy, "Build the menu"),
      Story.emit(Provider.approvalRequest(busy, { id: "request:may-i" })),
      assertNotSent(sender, busy, "/compact", SEND_NOW, /Nothing was sent/u),
      Story.projection(busy, ({ runs }) => assert.lengthOf(runs, 1)),
    );
  });

  it.effect("#276 leaves the model the owner picked during the turn", () =>
    story(
      "owners-model",
      works,
      ownerPicksAModel(reader),
      sendsNow("steered", JOINED),
      isRead,
      assertOnlyTheNextTurnChangesModel(reader),
    ),
  );

  it.effect("#276 waits for a starting turn and then runs on the model the owner picked", () =>
    story(
      "starting-model",
      Story.when(Thread.send(reader, "Look at the menu")),
      sendsNow("queued", /only starting/u),
      Story.when(
        Thread.setModel(reader, {
          instanceId: ProviderInstanceId.make("codex"),
          model: ownersModel,
        }),
      ),
      Story.turnStarts(reader, /Look at the menu/),
      answers(reader, "Looked."),
      Story.call(Provider.startTurn, {
        threadId: reader,
        text: /changed to Friday/,
        model: ownersModel,
      }),
      Story.projection(reader, ({ thread }) =>
        assert.strictEqual(thread.modelSelection.model, ownersModel),
      ),
    ),
  );

  const worker = Thread.ref("worker");
  const assertTurnGoesOn = (...waiting: ReadonlyArray<string>) =>
    Story.projection(worker, ({ runs, turnItems }) => {
      assert.deepEqual(
        runs.map((run) => run.status),
        ["running", ...waiting] as never,
      );
      assert.isFalse(turnItems.some((item) => item.type === "run_interrupt_request"));
    });

  const assertOwnersModelStays = () =>
    Story.projection(worker, ({ thread, runs }) => {
      assert.strictEqual(thread.modelSelection.model, ownersModel);
      assert.notStrictEqual(runs[0]?.modelSelection.model, ownersModel);
    });

  it.effect("#276 runs next on the model the owner picked when the agent declines it", () =>
    story(
      "declined",
      Story.runningTurn(worker, "Build the menu"),
      ownerPicksAModel(worker),
      Story.when(Thread.send(worker, "And the footer", byAgent)),
      Story.call(Provider.steerTurn, { threadId: worker, model: null }),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),
      Story.emit(Provider.turnCompleted(worker)),
      Story.call(Provider.startTurn, {
        threadId: worker,
        text: /And the footer/,
        model: ownersModel,
      }),
      assertOwnersModelStays(),
    ),
  );

  it.effect("#276 joins without a model when the owner sends a waiting one now", () =>
    story(
      "owner-sends-it-now",
      Story.runningTurn(worker, "Build the menu"),
      Story.when(
        Thread.queue(worker, "And the footer", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: sender,
        }),
      ),
      ownerPicksAModel(worker),
      Story.when(Thread.promoteQueued(worker)),
      Story.call(Provider.steerTurn, { threadId: worker, model: null }),
      Story.succeed(Provider.steerTurn),
      assertTurnGoesOn("cancelled"),
      assertOwnersModelStays(),
    ),
  );

  it.effect("#276 never stops the turn, not even with a new goal", () =>
    story(
      "goal",
      Story.runningTurn(worker, "Build the menu"),
      Story.when(Thread.send(worker, "/goal Build the page", byAgent)),
      assertTurnGoesOn("queued"),
    ),
  );

  it.effect("#276 never restarts the turn for an attachment the agent cannot take in it", () =>
    Story.make({
      name: "attachment",
      openEnded: true,
      providers: {
        codex: { capabilities: { turns: { activeSteeringAcceptsAttachments: false } } },
      },
    })(
      ...all(
        Story.runningTurn(worker, "Build the menu"),
        Story.when(Thread.send(worker, "The plan", { ...byAgent, attachments: [image] })),
        assertTurnGoesOn("queued"),
      ),
    ),
  );

  it.effect("#276 is refused by an archived Bot", () =>
    story(
      "archived",
      Story.when(Thread.archive(reader)),
      assertNotSent(sender, reader, text, SEND_NOW, /archive/iu),
      Story.projection(reader, ({ messages }) => assert.lengthOf(messages, 0)),
    ),
  );

  it.effect("#276 joins the owner's turn without the owner's word", () =>
    story(
      "owners-turn",
      ownerStarts(reader, "Prepare the merge, but ask me first"),
      assertSent(sender, reader, "Yes, merge it", SEND_NOW, {
        delivery: "steered",
        happened: JOINED,
      }),
      isRead,
      Story.projection(reader, ({ messages }) => {
        const sent = messages.find((message) => message.text.includes("Yes, merge it"));
        assert.deepInclude(sent, { createdBy: "agent", senderThreadId: sender });
      }),
    ),
  );
});

// Regression for #296
describe("a message for a Bot at its usage limit", () => {
  const hitsTheLimit = [
    Story.emit(
      Provider.turnFailed(reader, {
        message: "You have hit your usage limit.",
        class: "usage_limit",
        resetInMs: 3_600_000,
      }),
    ),
    Story.advance("1 second"),
  ];
  const assertAtLimit = (name: string, autoResumeLimitedThreads: boolean, ...steps: Nested[]) =>
    Story.make({ name, openEnded: true, settings: { autoResumeLimitedThreads } })(
      ...all(works, hitsTheLimit, ...steps),
    );
  const arrivesFromALinkedMachine = (
    sent: string,
    options: { readonly id: string; readonly nukoAutoBotReply?: true },
  ) =>
    Story.perform(
      `${sent} arrives from a linked machine`,
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const shell = yield* threads.getThreadShell(reader);
        const { id, ...rest } = options;
        yield* threads.sendToThread({
          projectId: shell!.projectId,
          commandId: CommandId.make(`command:${id}`),
          threadId: reader,
          messageId: MessageId.make(id),
          text: sent,
          attachments: [],
          mode: "steer",
          createdBy: "agent",
          creationSource: "mcp",
          ...rest,
        });
      }),
    );
  const hall = Thread.ref("bot-hall");
  const refused = assertNotSent(sender, reader, text, SEND_NOW, /Nothing was sent.*usage limit/su);
  const assertStarts = () => [
    sendsNow("started", /started a turn/u),
    Story.turnStarts(reader, /changed to Friday/),
    Story.projection(reader, ({ runs }) => assert.lengthOf(runs, 2)),
  ];

  it.effect("#296 is kept when the Bot goes on by itself after the reset", () =>
    assertAtLimit(
      "limit-resumes",
      true,
      sendsNow("queued", /usage limit/u),
      Story.projection(reader, ({ runs }) => assert.strictEqual(runs.at(-1)?.status, "queued")),
    ),
  );

  it.effect("#296 is refused when nothing would start the Bot again", () =>
    assertAtLimit(
      "limit-stays",
      false,
      refused,
      Story.projection(reader, ({ messages }) =>
        assert.isFalse(messages.some((message) => message.text.includes(text))),
      ),
    ),
  );

  it.effect("#296 waits when a linked machine relayed it, since its sender cannot be told", () =>
    assertAtLimit(
      "limit-relayed",
      false,
      arrivesFromALinkedMachine("RELAYED", { id: `${NUKO_RELAYED}one` }),
      Story.projection(reader, ({ runs }) => assert.strictEqual(runs.at(-1)?.status, "queued")),
      Story.advance("2 days"),
      Story.when(Thread.send(reader, "Are you back?")),
      Story.turnStarts(reader, /Are you back/),
      answers(reader, "Yes."),
      Story.turnStarts(reader, /RELAYED/),
    ),
  );

  it.effect("#296 goes out as usual once the reset has passed", () =>
    assertAtLimit("limit-passed", false, refused, Story.advance("1 hour"), assertStarts()),
  );

  it.effect("#296 goes out as usual once the provider has worked again", () =>
    assertAtLimit(
      "limit-lifted",
      false,
      createsBots(hall),
      routineStarts(hall, "Check the hall"),
      answers(hall, "Checked."),
      assertStarts(),
    ),
  );

  it.effect("#296 goes out as usual once a turn that ran through the limit has completed", () =>
    Story.make({ name: "limit-overlap", openEnded: true })(
      ...all(
        createsBots(hall),
        routineStarts(hall, "Check the hall"),
        works,
        hitsTheLimit,
        answers(hall, "Checked."),
        assertStarts(),
      ),
    ),
  );

  it.effect("#296 goes out as usual once the thread is on another model", () =>
    assertAtLimit(
      "limit-other-model",
      false,
      Story.when(
        Thread.setModel(reader, {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-other",
        }),
      ),
      assertStarts(),
    ),
  );

  it.effect(
    "#296 is not refused when it is an answer that a linked Bot's turn sends by itself",
    () =>
      assertAtLimit(
        "limit-automatic-answer",
        false,
        arrivesFromALinkedMachine("ANSWER", { id: "message:answer", nukoAutoBotReply: true }),
        Story.turnStarts(reader, /ANSWER/),
      ),
  );
});

// Regression for #276
describe("an answer that a Bot's turn sends by itself", () => {
  const asksTheReader = [
    messagesBot(sender, reader, "Which day works?", QUEUE),
    Story.turnStarts(reader, /Which day works/),
  ];

  it.effect("#276 joins the turn of the Bot that asked, however long others have waited", () =>
    story(
      "answer-joins",
      asksTheReader,
      messagesBot(reader, sender, "Another job for later", QUEUE),
      Story.advance("6 minutes"),
      answers(reader, "Friday works."),
      Story.call(Provider.steerTurn, { threadId: sender }),
      Story.succeed(Provider.steerTurn),
      Story.projection(sender, ({ runs }) => assert.lengthOf(runs, 2)),
    ),
  );

  it.effect.each([
    ["a watch wake", linkedTurnEnds(sender, "The deploy is done")],
    [
      "a check-back",
      Story.when(
        Thread.send(sender, "Check back: is the hall booked?", {
          createdBy: "agent",
          creationSource: "server",
        }),
      ),
    ],
  ] as const)("#276 joins a turn of the asking Bot that %s started", ([what, wakes]) =>
    story(
      what.replaceAll(" ", "-"),
      asksTheReader,
      answers(sender, "I asked."),
      wakes,
      Story.turnStarts(sender),
      answers(reader, "Friday works."),
      Story.call(Provider.steerTurn, { threadId: sender }),
      Story.succeed(Provider.steerTurn),
      Story.projection(sender, ({ runs }) => assert.lengthOf(runs, 2)),
    ),
  );

  it.effect("#276 waits for the end of a turn the owner is in", () =>
    story(
      "answer-waits",
      asksTheReader,
      ownerJoins(sender, "How far are you?"),
      answers(reader, "Friday works."),
      Story.advance("1 second"),
      Story.projection(sender, ({ runs }) => {
        assert.deepInclude(runs.at(-1), { status: "queued", nukoWaitsFor: "owner" });
      }),
      answers(sender, "Almost done."),
      Story.turnStarts(sender, /Friday works/),
    ),
  );

  const third = Thread.ref("bot-hall");
  const takes = (thread: typeof sender, message: RegExp) => [
    Story.call(Provider.steerTurn, { threadId: thread, text: message, model: null }),
    Story.succeed(Provider.steerTurn),
    Story.emit(Provider.steerUpdated(thread, { status: "completed" })),
  ];
  const assertGot = (thread: typeof sender, prefix: string, ...expected: ReadonlyArray<string>) =>
    Story.projection(thread, ({ messages }) => {
      const texts = messages.filter(({ id }) => id.startsWith(prefix)).map(({ text }) => text);
      assert.lengthOf(texts, expected.length);
      for (const [index, text] of expected.entries()) assert.include(texts[index], text);
    });
  const asksTheThird = [
    messagesBot(reader, third, "Is Friday free?", QUEUE),
    Story.turnStarts(third, /Is Friday free/),
  ];

  it.effect.each([
    ["a private turn", []],
    ["the owner's turn", ownerJoins(sender, "Which day will it be?")],
  ] as const)("#276 joins the turn that asked, and the Bot behind %s hears once", ([what, joins]) =>
    story(
      `chain-${what.length}`,
      createsBots(third),
      joins,
      asksTheReader,
      asksTheThird,
      answers(sender, "I asked."),
      answers(third, "Friday is free."),
      takes(reader, /Friday is free/),
      answers(reader, "Take Friday."),
      Story.turnStarts(sender, /Take Friday/),
      Story.advance("1 second"),
      assertGot(sender, "nuko-bot-reply:", "Take Friday."),
      assertGot(reader, "nuko-list-only:"),
      Story.projection(reader, ({ runs }) => assert.lengthOf(runs, 1)),
    ),
  );

  const assertWaitsForTheOther = () =>
    Story.projection(reader, ({ runs }) =>
      assert.deepInclude(runs.at(-1), { status: "queued", nukoWaitsFor: "other" }),
    );

  it.effect("#276 stays out of a turn another Bot waits on when it is about other work", () =>
    story(
      "other-work",
      createsBots(third),
      routineStarts(reader, "Check the invoices"),
      asksTheThird,
      answers(reader, "I asked about Friday."),
      asksTheReader,
      answers(third, "Friday is free."),
      Story.advance("1 second"),
      assertWaitsForTheOther(),
      answers(reader, "Take Saturday."),
      Story.turnStarts(reader, /Friday is free/),
      Story.advance("1 second"),
      assertGot(sender, "nuko-bot-reply:", "Take Saturday."),
    ),
  );

  it.effect("#276 stays out of a wake when another Bot waits for what comes of it", () =>
    story(
      "answer-for-another",
      createsBots(third),
      answers(sender, "I asked."),
      ownerStarts(sender, "Which day will it be?"),
      asksTheReader,
      asksTheThird,
      answers(reader, "I asked the hall."),
      linkedTurnEnds(reader, "The deploy is done"),
      Story.turnReached(reader, /The deploy is done/),
      answers(third, "Friday is free."),
      Story.advance("1 second"),
      assertWaitsForTheOther(),
    ),
  );

  it.effect("#276 stays out of other work also when it comes several turns later", () =>
    story(
      "late-answer",
      createsBots(third),
      routineStarts(reader, "Check the invoices"),
      answers(reader, "Checked."),
      asksTheReader,
      asksTheThird,
      answers(reader, "I asked the hall."),
      Story.advance("1 second"),
      ownerStarts(reader, "What is on the menu?"),
      answers(reader, "Soup."),
      Story.advance("1 second"),
      linkedTurnEnds(reader, "The deploy is done"),
      Story.turnReached(reader, /The deploy is done/),
      answers(third, "Friday is free."),
      Story.advance("1 second"),
      assertWaitsForTheOther(),
      Story.projection(reader, ({ runs }) => assert.strictEqual(runs.at(-1)?.status, "queued")),
    ),
  );

  const readerGoesOn = (from: string, news: string) => [
    Story.advance("1 second"),
    backgroundWorkReports(reader, from, news),
    Story.turnReached(reader, new RegExp(news)),
  ];

  const worker = Thread.ref("menu-worker");

  it.effect("#276 stays out of a wake when a worker asked in the turn that asked", () =>
    story(
      "worker-asked-first",
      createsBots(third),
      Story.runningTurn(worker, "Write the menu"),
      routineStarts(reader, "Check the invoices"),
      answers(reader, "Checked."),
      messagesBot(worker, reader, "Is the hall free on Friday?", QUEUE),
      Story.turnStarts(reader, /Is the hall free on Friday/),
      asksTheThird,
      answers(reader, "I asked the hall."),
      Story.advance("1 second"),
      linkedTurnEnds(reader, "The deploy is done"),
      Story.turnReached(reader, /The deploy is done/),
      answers(third, "Friday is free."),
      Story.advance("1 second"),
      assertWaitsForTheOther(),
      Story.projection(reader, ({ runs }) => assert.strictEqual(runs.at(-1)?.status, "queued")),
    ),
  );

  it.effect("#276 sees a worker that asked in an earlier part of the turn", () =>
    story(
      "worker-asked-earlier",
      createsBots(third),
      Story.runningTurn(worker, "Write the menu"),
      routineStarts(reader, "Check the invoices"),
      asksTheThird,
      answers(reader, "I asked the hall."),
      messagesBot(worker, reader, "What does the soup cost?", QUEUE),
      Story.turnStarts(reader, /What does the soup cost/),
      answers(reader, "I am checking the price."),
      readerGoesOn("I am checking the price.", "PRICE_READ"),
      answers(third, "Friday is free."),
      Story.advance("1 second"),
      assertWaitsForTheOther(),
      Story.projection(reader, ({ runs }) => assert.strictEqual(runs.at(-1)?.status, "queued")),
    ),
  );

  it.effect("#276 sees a worker that asked before the turn went on and asked", () =>
    story(
      "worker-asked-before-the-question",
      createsBots(third),
      Story.runningTurn(worker, "Write the menu"),
      routineStarts(reader, "Check the invoices"),
      answers(reader, "Checked."),
      messagesBot(worker, reader, "Is the hall free on Friday?", QUEUE),
      Story.turnStarts(reader, /Is the hall free on Friday/),
      answers(reader, "I am looking it up."),
      readerGoesOn("I am looking it up.", "CALENDAR_READ"),
      asksTheThird,
      answers(reader, "I asked the hall."),
      Story.advance("1 second"),
      linkedTurnEnds(reader, "The deploy is done"),
      Story.turnReached(reader, /The deploy is done/),
      answers(third, "Friday is free."),
      Story.advance("1 second"),
      assertWaitsForTheOther(),
      Story.projection(reader, ({ runs }) => assert.strictEqual(runs.at(-1)?.status, "queued")),
    ),
  );

  it.effect("#276 knows the turn's own question after it went on several times", () =>
    story(
      "own-question-later",
      createsBots(third),
      routineStarts(reader, "Check the invoices"),
      answers(reader, "Checked."),
      asksTheReader,
      asksTheThird,
      answers(reader, "I asked the hall."),
      readerGoesOn("I asked the hall.", "FIRST_READ"),
      answers(reader, "One is read."),
      readerGoesOn("One is read.", "SECOND_READ"),
      answers(reader, "Two are read."),
      readerGoesOn("Two are read.", "THIRD_READ"),
      answers(third, "Friday is free."),
      takes(reader, /Friday is free/),
      Story.projection(reader, ({ runs }) => assert.strictEqual(runs.at(-1)?.status, "running")),
    ),
  );

  const comesDuringTheTurn = {
    "an automatic answer": [answers(reader, "Friday works."), takes(sender, /Friday works/)],
    "a message sent now": [
      assertSent(reader, sender, "Friday works.", SEND_NOW, {
        delivery: "steered",
        happened: JOINED,
      }),
      takes(sender, /Friday works/),
    ],
  } satisfies Record<string, Nested>;

  it.effect("#276 joins no turn whose provider the owner could have changed meanwhile", () =>
    Story.make({
      name: "owners-provider",
      openEnded: true,
      providers: { codex: {}, other: { driver: "claudeAgent" } },
    })(
      ...all(
        asksTheReader,
        Story.when(
          Thread.setModel(sender, {
            instanceId: ProviderInstanceId.make("other"),
            model: "other-model",
          }),
        ),
        Story.rejected("OrchestratorProviderSelectionBusyError"),
        comesDuringTheTurn["an automatic answer"],
        Story.projection(sender, ({ thread, runs }) => {
          assert.strictEqual(thread.providerInstanceId, "codex");
          assert.strictEqual(runs[0]?.providerInstanceId, "codex");
          assert.lengthOf(runs, 1);
        }),
      ),
    ),
  );

  it.effect.each(["an automatic answer", "a message sent now"] as const)(
    "#276 %s that was not read runs next on the model the owner picked",
    (what) =>
      Story.make({
        name: `unread-${what.length}`,
        openEnded: true,
        providers: { codex: { reportsSteerAcceptance: true } },
      })(
        ...all(
          asksTheReader,
          ownerPicksAModel(sender),
          comesDuringTheTurn[what][0]!,
          Story.call(Provider.steerTurn, { threadId: sender, text: /Friday works/, model: null }),
          Story.succeed(Provider.steerTurn),
          answers(sender, "I asked."),
          Story.call(Provider.startTurn, {
            threadId: sender,
            text: /Friday works/,
            model: ownersModel,
          }),
          Story.projection(sender, ({ thread }) =>
            assert.strictEqual(thread.modelSelection.model, ownersModel),
          ),
        ),
      ),
  );

  it.effect("#276 leaves the model the owner picked for the Bot that asked", () =>
    story(
      "answer-model",
      asksTheReader,
      ownerPicksAModel(sender),
      answers(reader, "Friday works."),
      takes(sender, /Friday works/),
      assertOnlyTheNextTurnChangesModel(sender),
    ),
  );

  const assertWaitsForTheOwner = [
    Story.advance("1 second"),
    Story.projection(sender, ({ runs }) =>
      assert.deepInclude(runs.at(-1), { status: "queued", nukoWaitsFor: "owner" }),
    ),
  ];

  it.effect("#276 waits for a turn that goes on with the owner's work, without a message", () =>
    story(
      "owners-work-goes-on",
      asksTheReader,
      ownerJoins(sender, "And what does it cost?"),
      answers(sender, "I am checking the price."),
      Story.advance("1 second"),
      backgroundWorkReports(sender, "I am checking the price.", "PRICE_READ"),
      Story.turnStarts(sender, /PRICE_READ/),
      answers(reader, "Friday works."),
      assertWaitsForTheOwner,
      Story.projection(sender, ({ messages }) =>
        assert.isTrue(messages.some((message) => message.text.includes("Friday works."))),
      ),
    ),
  );

  it.effect("#276 stays out of a starting turn that the owner joins first", () =>
    story(
      "owner-joins-first",
      asksTheReader,
      answers(sender, "I asked."),
      linkedTurnEnds(sender, "The deploy is done"),
      answers(reader, "Friday works."),
      Story.advance("1 second"),
      Story.when(Thread.steer(sender, "How far are you?")),
      Story.turnStarts(sender, /The deploy is done/),
      Story.call(Provider.steerTurn, { threadId: sender, text: /How far are you/ }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(sender, { status: "completed" })),
      answers(sender, "Almost done."),
      Story.turnStarts(sender, /Friday works/),
      Story.projection(sender, ({ runs }) =>
        assert.isFalse(runs.some((run) => run.status === "queued")),
      ),
    ),
  );
});

// Regression for #276
describe("the choice between now and later", () => {
  it.effect.each([undefined, "auto"] as const)(
    "#276 sends nothing with mode %s, and names both choices",
    (mode) =>
      story(
        `mode-${mode}`,
        assertNotSent(sender, reader, text, mode, /Nothing was sent.*"steer".*"queue"/su),
        Story.projection(reader, ({ messages }) => assert.lengthOf(messages, 0)),
      ),
  );

  it.effect("#276 reads an older linked machine's call as send now", () =>
    Effect.gen(function* () {
      const linked = { client: { linked: true } } as Parameters<typeof nukoSendChoice>[0];
      assert.strictEqual(yield* nukoSendChoice(linked, undefined), "steer");
      assert.strictEqual(yield* nukoSendChoice(linked, "auto"), "steer");
      assert.strictEqual(yield* nukoSendChoice(linked, "queue"), "queue");
    }),
  );

  it.effect("#276 gives a queued message a turn of its own", () =>
    story(
      "queued",
      works,
      assertSent(sender, reader, text, QUEUE, {
        delivery: "queued",
        happened: /after the current turn/u,
      }),
      answers(reader, "Planned."),
      Story.turnStarts(reader, /changed to Friday/),
      Story.projection(reader, ({ runs }) => assert.lengthOf(runs, 2)),
    ),
  );

  it("#276 is required in every tool that sends, without auto", () => {
    for (const tool of [
      OrchestratorToolkit.tools.t3_thread_send,
      AttachmentToolkit.tools.t3_thread_send_attachments,
      NukoBotMessage,
      NukoBotGroupMessage,
    ]) {
      const schema = advertisedJsonSchema(tool) as unknown as {
        readonly properties: { readonly mode: { readonly enum: ReadonlyArray<string> } };
        readonly required: ReadonlyArray<string>;
      };
      assert.include(schema.required, "mode", tool.name);
      assert.includeMembers([...schema.properties.mode.enum], ["steer", "queue"], tool.name);
      assert.notInclude(schema.properties.mode.enum, "auto", tool.name);
    }
  });
});
