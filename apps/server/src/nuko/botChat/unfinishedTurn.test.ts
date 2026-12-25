import { assert, describe, it } from "@effect/vitest";
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { Step } from "../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../testkit/story/Story.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { limitRecoveryCommand } from "../../orchestration-v2/usageLimitRecovery.ts";
import { ask, chief, fromBot, reply, runId, world } from "./replyToSender.testkit.ts";
import {
  answers,
  createsBots,
  messagesBot,
  ownerJoins,
  ownerStarts,
  QUEUE,
  SEND_NOW,
} from "../regression/bot-messaging/ownerChat.testkit.ts";

const asker = Thread.ref("bot-guide");
const writer = Thread.ref("bot-studio");
const third = Thread.ref("bot-hall");

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const story = (
  name: string,
  options: { readonly continueThreadsAfterServerUpdate?: boolean },
  ...steps: ReadonlyArray<Nested>
) =>
  Story.make({ name, openEnded: true, providers: { codex: {}, claudeAgent: {} }, ...options })(
    ...flat(createsBots(asker, writer, third)),
    ...flat(steps),
  );

const asksThrough = (needsAnswer: boolean) => [
  ownerStarts(asker, "Which day works for the opening?"),
  messagesBot(asker, writer, "Which day works?", QUEUE, needsAnswer),
  Story.turnStarts(writer, /Which day works/),
  answers(asker, "I asked the studio."),
];
const asks = asksThrough(true);
const fails = [
  Story.emit(Provider.assistantMessage(writer, "Friday looks")),
  Story.emit(Provider.turnFailed(writer, { message: "Broken", class: "provider_error" })),
];
const isStopped = [
  Story.when(Thread.interrupt(writer, { holdQueue: true })),
  Story.call(Provider.interruptTurn, { threadId: writer }),
  Story.succeed(Provider.interruptTurn),
  Story.emit(Provider.turnInterrupted(writer)),
];
const later = Array.from({ length: 3 }, () => Story.advance("2 minutes"));

const fromWriter = ({ messages }: OrchestrationV2ThreadProjection) =>
  messages.filter(({ senderThreadId }) => senderThreadId === writer).map(({ text }) => text);
const heard = (...lines: ReadonlyArray<string>) =>
  Story.projection(asker, (projection) =>
    assert.deepEqual(
      fromWriter(projection).map((text) => text.split("\n\nNuko: ")[0]),
      [...lines],
    ),
  );
const noAnswer = (why: string) =>
  `${writer} has not answered your message: ${why}. Ask again if you still need the answer.`;
const theAnswer = `${writer}'s answer to your message:\n\nFriday works.`;

const backup: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "backup-model",
};
const hasABackup = Story.perform(
  "the asked Bot has a backup model",
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("set-backup"),
      threadId: writer,
      nukoBotChain: { backupModel: backup },
    }),
  ),
);
const backupTakesOver = [
  Story.perform(
    "the backup model continues the failed turn",
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const failed = (yield* orchestrator.getThreadProjection(writer)).runs.at(-1)!;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`nuko-backup:${failed.id}`),
        messageId: MessageId.make(`nuko-backup:${failed.id}`),
        threadId: writer,
        text: "",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: asker,
        modelSelection: backup,
        manualContinuationOfRunId: failed.id,
        dispatchMode: { type: "start_immediately" },
      });
    }),
  ),
  Story.call(Provider.unloadThread, { threadId: writer }),
  Story.succeed(Provider.unloadThread),
  Story.turnStarts(writer, undefined, { model: backup.model }),
];
const limitSweep = Story.perform(
  "usage-limit recovery sweep",
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const shell = (yield* orchestrator.getShellSnapshot()).threads.find(({ id }) => id === writer)!;
    const command = limitRecoveryCommand(shell, true, DateTime.toEpochMillis(yield* DateTime.now));
    if (command?.type === "thread.metadata.update" && command.limitRecovery != null)
      yield* orchestrator.autoArmLimitRecovery({
        commandId: command.commandId,
        threadId: writer,
        limitRecovery: command.limitRecovery,
      });
    else if (command !== null) yield* orchestrator.dispatch(command);
  }),
);

describe("a Bot whose question is in a turn that does not complete", () => {
  it.effect("hears once that the turn failed, and none of its text", () =>
    story(
      "question-turn-fails",
      {},
      asks,
      fails,
      Story.turnStarts(asker, /its turn failed/),
      later,
      heard(noAnswer("its turn failed")),
    ),
  );

  it.effect("hears once that the turn was stopped", () =>
    story(
      "question-turn-stopped",
      {},
      asks,
      isStopped,
      Story.turnStarts(asker, /its turn was stopped/),
      later,
      heard(noAnswer("its turn was stopped")),
    ),
  );

  it.effect("hears of a question that a Stop dropped before the turn read it", () =>
    story(
      "unread-question-stopped",
      {},
      ownerStarts(asker, "Which day works for the opening?"),
      ownerStarts(writer, "Book the hall"),
      messagesBot(asker, writer, "Which day works?", SEND_NOW, true),
      Story.call(Provider.steerTurn, { threadId: writer }),
      Story.succeed(Provider.steerTurn),
      answers(asker, "I asked the studio."),
      isStopped,
      later,
      heard(noAnswer("its turn was stopped")),
    ),
  );

  it.effect("hears of a question that the Stop has not dropped yet", () =>
    Effect.gen(function* () {
      const looks: Array<DateTime.Utc> = [];
      const steer = { type: "user_message", messageId: ask, inputIntent: "steer" };
      const stopped = (status: string) =>
        world({
          messages: [fromBot(chief)],
          runs: [
            {
              id: runId,
              status: "interrupted",
              userMessageId: "message-earlier",
              completedAt: DateTime.makeUnsafe(0),
            },
          ],
          toolCalls: [{ ...steer, status }],
        });
      const look = (isFirst: boolean) => ({
        isFirst,
        due: DateTime.makeUnsafe(0),
        at: (when: DateTime.Utc) => Effect.sync(() => void looks.push(when)),
      });
      const early = stopped("pending");
      yield* reply(early.threads, runId, { look: look(true) });
      assert.lengthOf(early.sent, 0);
      assert.lengthOf(looks, 1);
      const dropped = stopped("cancelled");
      yield* reply(dropped.threads, runId, { look: look(false) });
      assert.lengthOf(dropped.sent, 1);
    }),
  );

  it.effect("hears it when the Bot only wrote that it is on it", () =>
    story(
      "on-it-then-fails",
      {},
      asks,
      messagesBot(writer, asker, "On it.", QUEUE, false),
      Story.emit(
        Provider.toolCompleted(writer, {
          toolName: "mcp__t3-code__t3_bot_message",
          input: { bot: "guide", message: "On it.", needsAnswer: false },
          output: { threadId: asker, messageId: "sent" },
        }),
      ),
      Story.emit(Provider.assistantMessage(writer, "On it.")),
      Story.emit(Provider.turnFailed(writer, { message: "Broken", class: "provider_error" })),
      later,
      heard(
        "On it.",
        `${writer} wrote to you, but its turn failed before it finished. Ask again if something is missing.`,
      ),
    ),
  );

  it.effect("hears it when the turn that waited for a third Bot fails", () =>
    story(
      "waiting-turn-fails",
      {},
      asks,
      messagesBot(writer, third, "Is Friday free?", QUEUE, true),
      Story.turnStarts(third, /Is Friday free/),
      answers(writer, "I asked the hall."),
      Story.turnStarts(asker, /I asked the hall/),
      answers(asker, "The studio asked the hall."),
      answers(third, "Friday is free."),
      Story.turnStarts(writer, /Friday is free/),
      fails,
      later,
      heard(
        `${writer}'s answer to your message:\n\nI asked the hall.`,
        noAnswer("its turn failed"),
      ),
    ),
  );

  it.effect("hears it when the Bot was reminded of the answer and that turn is stopped", () =>
    story(
      "reminded-turn-stopped",
      {},
      asks,
      ownerJoins(writer, "And the colour?"),
      answers(writer, "Blue, on Friday."),
      Story.turnStarts(writer, /was not sent to a thread that asked you/),
      heard(),
      isStopped,
      later,
      heard(noAnswer("its turn was stopped")),
    ),
  );

  it.effect("hears nothing when its message asked for no answer", () =>
    story("no-question-turn-fails", {}, asksThrough(false), fails, later, heard()),
  );
});

describe("a Bot whose question is in a turn that another one continues", () => {
  it.effect("gets only the answer of the backup model", () =>
    story(
      "backup-answers",
      {},
      hasABackup,
      asks,
      fails,
      Story.advance("90 seconds"),
      backupTakesOver,
      later,
      heard(),
      answers(writer, "Friday works."),
      later,
      heard(theAnswer),
    ),
  );

  it.effect("hears once that it got no answer when the backup model fails too", () =>
    story(
      "backup-fails",
      {},
      hasABackup,
      asks,
      fails,
      backupTakesOver,
      Story.emit(Provider.turnFailed(writer, { message: "Broken", class: "provider_error" })),
      later,
      heard(noAnswer("its turn failed")),
    ),
  );

  it.effect("gets only the answer of the turn a restart resumed", () =>
    story(
      "restart-answers",
      { continueThreadsAfterServerUpdate: true },
      asks,
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.advance("5 seconds"),
      Story.turnStarts(writer),
      later,
      heard(),
      answers(writer, "Friday works."),
      later,
      heard(theAnswer),
    ),
  );

  it.effect("shows its owner no false notice while a restart resumes that turn", () =>
    story(
      "owner-and-question-resumed",
      { continueThreadsAfterServerUpdate: true },
      ownerStarts(asker, "Which day works for the opening?"),
      ownerStarts(writer, "Book the hall"),
      messagesBot(asker, writer, "Which day works?", SEND_NOW, true),
      Story.call(Provider.steerTurn, { threadId: writer }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(writer, { status: "completed" })),
      answers(asker, "I asked the studio."),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.advance("5 seconds"),
      Story.turnStarts(writer),
      later,
      heard(),
      Story.projection(writer, ({ turnItems }) =>
        assert.isFalse(turnItems.some(({ title }) => title === "Not answered yet")),
      ),
    ),
  );

  it.effect("hears that a restart cut the turn off when nothing resumes it", () =>
    story(
      "restart-resumes-nothing",
      { continueThreadsAfterServerUpdate: false },
      asks,
      Story.reconcile("startup", { abortInFlightCalls: true }),
      later,
      heard(noAnswer("its turn was cut off")),
    ),
  );

  const hitsTheLimit = Story.emit(
    Provider.turnFailed(writer, {
      message: "You have hit your usage limit.",
      class: "usage_limit",
      resetInMs: 3 * 60 * 60_000,
    }),
  );

  const isSnoozed = Story.perform(
    "the owner snoozes the asked Bot past the reset",
    Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
      orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("snooze"),
        threadId: writer,
        snoozedUntil: "1970-01-01T05:00:00.000Z",
      }),
    ),
  );
  const looksOnTimeFor = (hours: number) => [
    Story.advance("2 minutes"),
    ...Array.from({ length: hours - 1 }, () => Story.advance("1 hour")),
    Story.advance("59 minutes"),
  ];

  it.effect.each([
    { until: "it resets", steps: looksOnTimeFor(3) },
    { until: "a snooze past the reset ends", steps: [isSnoozed, ...looksOnTimeFor(5)] },
    { until: "the server runs again after the reset", steps: [Story.advance("4 hours")] },
  ])("waits for a usage limit until $until, then gets only the answer", ({ until, steps }) =>
    story(
      `limit-answers-${until}`,
      {},
      asks,
      hitsTheLimit,
      limitSweep,
      steps,
      heard(),
      limitSweep,
      Story.turnStarts(writer),
      later,
      answers(writer, "Friday works."),
      later,
      heard(theAnswer),
    ),
  );

  it.effect("hears of a usage limit that nothing waits for", () =>
    story(
      "limit-not-resumed",
      {},
      asks,
      hitsTheLimit,
      later,
      heard(noAnswer("it reached its usage limit")),
    ),
  );
});
