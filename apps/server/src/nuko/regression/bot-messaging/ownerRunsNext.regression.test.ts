import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  type ModelSelection,
  type OrchestrationV2Run,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { makeNukoBackupModel } from "../../backupModel.ts";
import { answers, createsBots, linkedTurnEnds, messagesBot, QUEUE } from "./ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const other = Thread.ref("bot-studio");

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const story = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({
    name,
    openEnded: true,
    providers: {
      codex: {
        reportsSteerAcceptance: true,
        capabilities: { turns: { supportsSteeringByInterruptRestart: false } },
      },
    },
  })(
    ...flat([
      createsBots(bot, other),
      linkedTurnEnds(other, "OTHER_DONE"),
      Story.turnStarts(other, /OTHER_DONE/),
      messagesBot(other, bot, "ONE", QUEUE),
      starts(/ONE/),
      later,
      steps,
    ]),
  );

const later = Story.advance("1 second");
const starts = (text: RegExp) => Story.turnStarts(bot, text);
const ownerQueues = (text: string) => Story.when(Thread.queue(bot, text));
type Receipt = "pending" | "completed" | "cancelled";
const reports = (status: Receipt) => Story.emit(Provider.steerUpdated(bot, { status }));
const ownerJoins = (status: Receipt) => [
  Story.when(Thread.send(bot, "And the poster?", { deliveryIntent: "auto" })),
  Story.call(Provider.steerTurn, { threadId: bot, text: /And the poster/ }),
  Story.succeed(Provider.steerTurn),
  reports("pending"),
  status === "pending" ? [] : reports(status),
];
const fails = (failure: Partial<Parameters<typeof Provider.turnFailed>[1]> = {}) => [
  Story.emit(
    Provider.turnFailed(bot, { message: "Timed out", class: "transport_error", ...failure }),
  ),
  later,
];
const turnStops = [
  Story.call(Provider.interruptTurn, { threadId: bot }),
  Story.succeed(Provider.interruptTurn),
  Story.emit(Provider.turnInterrupted(bot)),
  later,
];
const anotherBotStops = (how: "the turn" | "the thread") =>
  Story.perform(
    `another Bot stops ${how}`,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const shell = yield* threads.getThreadShell(bot);
      const stop = {
        threadId: bot,
        commandId: CommandId.make("command:other-bot-stops"),
        reason: "Stopped by an agent",
        stoppedBy: { threadId: other },
      };
      if (how === "the turn")
        yield* threads.interruptThread({ ...stop, projectId: shell!.projectId });
      else yield* threads.dispatch({ ...stop, type: "thread.stop" });
    }),
  );
const ownerStops = Story.when(Thread.interrupt(bot, { holdQueue: true }));
const assertTurnOfEachMessage = (expected: Readonly<Record<string, string>>) =>
  Story.projection(bot, ({ runs, messages }) => {
    const turns = messages.flatMap(({ role, text, runId }) => {
      const name = Object.keys(expected).find((key) => text.includes(key));
      const run = runs.find(({ id }) => id === runId);
      return role !== "user" || name === undefined
        ? []
        : [[name, `${run?.status}${run?.queueHeld === true ? ":held" : ""}`]];
    });
    assert.lengthOf(turns, Object.keys(expected).length);
    assert.deepEqual(Object.fromEntries(turns), expected);
  });

const setsBackup = (backupModel: ModelSelection | null) =>
  Story.perform(
    backupModel === null ? "the owner removes the backup model" : "the Bot has a backup model",
    Effect.flatMap(Orchestrator.OrchestratorV2, ({ dispatch }) =>
      dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`command:backup:${backupModel?.model}`),
        threadId: bot,
        nukoBotChain: { backupModel },
      }),
    ),
  );
const hasABackup = setsBackup({ instanceId: ProviderInstanceId.make("codex"), model: "backup" });
const turnsAutoResume = (autoResume: boolean) =>
  Story.perform(
    `auto-resume is ${autoResume ? "on" : "off"} for the limited turn`,
    Effect.gen(function* () {
      const { dispatch, getThreadProjection } = yield* Orchestrator.OrchestratorV2;
      const { runs, turnItems } = yield* getThreadProjection(bot);
      const error = turnItems.find((item) => item.type === "error");
      yield* dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`command:auto-resume:${autoResume}`),
        threadId: bot,
        limitRecovery: {
          runId: runs[0]!.id,
          resetAt: error?.type === "error" ? error.failure.resetAt! : "",
          autoResume,
        },
      });
    }),
  );
type BackupModel = Effect.Success<ReturnType<typeof makeNukoBackupModel>>;
type Runs = ReadonlyArray<OrchestrationV2Run>;
const noProviderAnswersSoTheBackupDeclines = (
  about: string,
  told: (runs: Runs) => Parameters<BackupModel["onDomainEvent"]>[0],
) =>
  Story.perform(
    `the backup declines ${about}`,
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const backup = yield* makeNukoBackupModel(
        yield* ProjectionStore.ProjectionStoreV2,
        orchestrator,
      );
      const step = yield* backup.onDomainEvent(
        told((yield* orchestrator.getThreadProjection(bot)).runs),
      );
      if (step !== undefined) yield* Fiber.join(step);
    }),
  );
const runEvent = (type: "run.created" | "run.updated", payload: OrchestrationV2Run) => ({
  id: EventId.make(`event:${type}`),
  type,
  threadId: bot,
  occurredAt: payload.requestedAt,
  payload,
});
const declinesOnceItIsBackInTheQueue = noProviderAnswersSoTheBackupDeclines(
  "when the message is back in the queue",
  (runs) =>
    runEvent(
      "run.created",
      runs.find(({ status }) => status === "queued")!,
    ),
);
const declinesTheFirstTurnLate = noProviderAnswersSoTheBackupDeclines(
  "the first turn late",
  ([first]) => runEvent("run.updated", { ...first!, startedAt: null }),
);
const backgroundWorkWakes = Story.when(
  Thread.queue(bot, "The build ended", {
    createdBy: "agent",
    creationSource: "provider",
    notification: { source: { kind: "background_task" }, outcome: "updated", summary: "Build" },
  }),
);

// Regression for 8a4bc51ab
describe("what the owner sent to a Bot whose turn for somebody else fails", () => {
  it.effect.each([
    { was: "joined that turn unread", sends: ownerJoins("pending") },
    { was: "was dropped unread by the agent", sends: ownerJoins("cancelled") },
    { was: "waited in the queue", sends: ownerQueues("And the poster?") },
  ])("8a4bc51ab runs next, once, before what Bots sent, when it $was", ({ was, sends }) =>
    story(
      was,
      messagesBot(other, bot, "TWO", QUEUE),
      sends,
      fails(),
      starts(/And the poster/),
      messagesBot(other, bot, "THREE", QUEUE),
      answers(bot, "Poster done."),
      starts(/TWO/),
      answers(bot, "Two done."),
      starts(/THREE/),
      assertTurnOfEachMessage({
        ONE: "failed",
        "And the poster?": "completed",
        TWO: "completed",
        THREE: "running",
      }),
    ),
  );

  it.effect("8a4bc51ab is not sent again when the Bot had read it before the failure", () =>
    story(
      "read",
      ownerJoins("completed"),
      fails(),
      Story.advance("1 hour"),
      Story.projection(bot, ({ runs }) =>
        assert.deepEqual(
          runs.map(({ status }) => status),
          ["failed"],
        ),
      ),
    ),
  );

  it.effect("8a4bc51ab fails on its own turn, once each, when the provider stays broken", () =>
    story(
      "stays-broken",
      ownerJoins("pending"),
      ownerQueues("And the menu?"),
      fails(),
      starts(/And the poster/),
      fails({ message: "Still broken" }),
      starts(/And the menu/),
      fails({ message: "Still broken" }),
      Story.advance("1 hour"),
      Story.runs(bot, ["failed", "failed", "failed"]),
      Story.projection(bot, ({ messages, turnItems }) => {
        for (const text of ["And the poster?", "And the menu?"]) {
          const { runId } = messages.find((message) => message.text === text)!;
          const errors = turnItems.filter((item) => item.type === "error" && item.runId === runId);
          assert.lengthOf(errors, 1, text);
          assert.include(JSON.stringify(errors[0]), "Still broken");
        }
      }),
    ),
  );

  it.effect("8a4bc51ab stays held when the owner's Stop held it before the failure", () =>
    story(
      "stopped",
      ownerQueues("And the poster?"),
      ownerStops,
      turnStops,
      messagesBot(other, bot, "TWO", QUEUE),
      starts(/TWO/),
      fails(),
      Story.advance("1 hour"),
      assertTurnOfEachMessage({
        ONE: "interrupted",
        TWO: "failed",
        "And the poster?": "queued:held",
      }),
    ),
  );

  it.effect.each([
    { by: "another Bot stops the turn", receipt: "pending", stops: anotherBotStops("the turn") },
    { by: "another Bot stops the turn", receipt: "cancelled", stops: anotherBotStops("the turn") },
    {
      by: "another Bot stops the thread",
      receipt: "pending",
      stops: anotherBotStops("the thread"),
    },
  ] as const)(
    "8a4bc51ab runs next when $by and the agent reported it as $receipt",
    ({ by, receipt, stops }) =>
      story(
        `${by}-${receipt}`,
        messagesBot(other, bot, "TWO", QUEUE),
        ownerQueues("And the menu?"),
        ownerJoins("pending"),
        stops,
        receipt === "cancelled" ? reports(receipt) : [],
        turnStops,
        starts(/And the poster/),
        answers(bot, "Poster done."),
        starts(/TWO/),
        answers(bot, "Two done."),
        starts(/And the menu/),
        assertTurnOfEachMessage({
          ONE: "interrupted",
          "And the poster?": "completed",
          TWO: "completed",
          "And the menu?": "running",
        }),
      ),
  );

  it.effect("8a4bc51ab runs after the owner's next message when that one replaced the turn", () =>
    story(
      "replaced",
      ownerJoins("pending"),
      later,
      Story.when(Thread.restart(bot, "Do the header first")),
      turnStops,
      starts(/Do the header first/),
      answers(bot, "Header done."),
      starts(/And the poster/),
      assertTurnOfEachMessage({
        ONE: "interrupted",
        "Do the header first": "completed",
        "And the poster?": "running",
      }),
    ),
  );

  it.effect.each([
    { receipt: "pending", also: "nobody else does", alsoStops: [] },
    { receipt: "cancelled", also: "nobody else does", alsoStops: [] },
    { receipt: "pending", also: "a Bot does too", alsoStops: anotherBotStops("the turn") },
  ] as const)(
    "8a4bc51ab stays in the queue when the owner stops the turn, the agent reported it as $receipt and $also",
    ({ receipt, also, alsoStops }) =>
      story(
        `owner-stops-${receipt}-${also}`,
        ownerJoins("pending"),
        ownerStops,
        alsoStops,
        receipt === "cancelled" ? reports(receipt) : [],
        turnStops,
        Story.advance("1 hour"),
        assertTurnOfEachMessage({ ONE: "interrupted", "And the poster?": "queued:held" }),
        Story.when(Thread.resumeQueue(bot)),
        starts(/And the poster/),
      ),
  );

  it.effect.each([
    { was: "joined the limited turn unread", sends: ownerJoins("pending") },
    { was: "waited behind a Bot's message", sends: ownerQueues("And the poster?") },
  ])("8a4bc51ab waits for the usage limit and runs at its reset when it $was", ({ was, sends }) =>
    story(
      was,
      messagesBot(other, bot, "TWO", QUEUE),
      sends,
      fails({ class: "usage_limit", resetInMs: 60 * 60_000 }),
      Story.advance("30 minutes"),
      Story.resumeQueuedRuns(),
      assertTurnOfEachMessage({ ONE: "failed", TWO: "queued", "And the poster?": "queued" }),
      Story.advance("31 minutes"),
      starts(/And the poster/),
      answers(bot, "Poster done."),
      starts(/TWO/),
    ),
  );

  it.effect("8a4bc51ab runs after the reset when auto-resume was turned off before it", () =>
    story(
      "auto-resume-off",
      ownerQueues("And the poster?"),
      fails({ class: "usage_limit", resetInMs: 60 * 60_000 }),
      turnsAutoResume(true),
      Story.resumeQueuedRuns(),
      turnsAutoResume(false),
      Story.advance("62 minutes"),
      starts(/And the poster/),
      assertTurnOfEachMessage({ ONE: "failed", "And the poster?": "running" }),
    ),
  );

  it.effect.each([
    { until: "the backup declines", decided: declinesOnceItIsBackInTheQueue, last: [] },
    {
      until: "the owner removed that backup meanwhile",
      decided: [setsBackup(null), declinesOnceItIsBackInTheQueue],
      last: [],
    },
    {
      until: "another Bot writes",
      decided: messagesBot(other, bot, "TWO", QUEUE),
      last: [answers(bot, "Poster done."), starts(/TWO/)],
    },
  ])(
    "8a4bc51ab waits while the Bot's backup may take the failed turn, and runs next once $until",
    ({ until, decided, last }) =>
      story(
        until,
        hasABackup,
        ownerJoins("pending"),
        fails(),
        assertTurnOfEachMessage({ ONE: "failed", "And the poster?": "queued" }),
        decided,
        starts(/And the poster/),
        last,
      ),
  );

  it.effect("8a4bc51ab still waits for the backup when a report of background work waits too", () =>
    story(
      "with-a-report",
      hasABackup,
      ownerQueues("And the poster?"),
      later,
      backgroundWorkWakes,
      fails(),
      assertTurnOfEachMessage({
        ONE: "failed",
        "And the poster?": "queued",
        "The build ended": "queued",
      }),
      declinesOnceItIsBackInTheQueue,
      starts(/And the poster/),
    ),
  );

  it.effect("8a4bc51ab waits for the backup of the newest failed turn, not of an older one", () =>
    story(
      "late-decision",
      hasABackup,
      fails(),
      messagesBot(other, bot, "TWO", QUEUE),
      starts(/TWO/),
      ownerJoins("pending"),
      fails(),
      declinesTheFirstTurnLate,
      assertTurnOfEachMessage({ ONE: "failed", TWO: "failed", "And the poster?": "queued" }),
      declinesOnceItIsBackInTheQueue,
      starts(/And the poster/),
    ),
  );
});
