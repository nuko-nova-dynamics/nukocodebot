import {
  ChatImageAttachment,
  CommandId,
  EventId,
  MessageId,
  ProviderInstanceId,
  TurnItemId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import { backgroundWorkReports, createsBots } from "./ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const model = (name: string, provider = "codex") => ({
  modelSelection: { instanceId: ProviderInstanceId.make(provider), model: name },
});
const image = ChatImageAttachment.make({
  type: "image",
  id: "footer",
  name: "footer.png",
  mimeType: "image/png",
  sizeBytes: 4,
});
const later = Story.advance("1 second");

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const story = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({
    name,
    openEnded: true,
    providers: { codex: { reportsSteerAcceptance: true }, claudeAgent: {} },
  })(
    ...flat([
      createsBots(bot),
      Story.when(Thread.send(bot, "Check the deploy")),
      Story.turnStarts(bot, /Check the deploy/),
      steps,
    ]),
  );
const ownerPicks = (name: string) => [
  later,
  Story.when(Thread.setModel(bot, model(name).modelSelection)),
  Story.call(Provider.applyModelSelection, { threadId: bot }),
  Story.succeed(Provider.applyModelSelection),
  later,
];
const ends = Story.emit(Provider.turnCompleted(bot));
const assertRunsOn = (run: string, thread = run) =>
  Story.projection(bot, (projection) =>
    assert.deepEqual(
      [projection.runs.at(-1)?.modelSelection.model, projection.thread.modelSelection.model],
      [run, thread],
    ),
  );
const joins = (text: string, name: string) => [
  Story.when(Thread.steer(bot, text, model(name))),
  Story.call(Provider.steerTurn, { threadId: bot }),
];

const since = "2026-12-01T00:00:00.000Z";
const switchesProvider = [
  Story.call(Provider.unloadThread, { threadId: bot }),
  Story.succeed(Provider.unloadThread),
];
const goesToItsBackup = [
  Story.emit(Provider.turnFailed(bot, { message: "Connection lost", class: "transport_error" })),
  Story.perform(
    "the Bot goes on with its backup",
    Effect.gen(function* () {
      const { dispatch, getThreadProjection } = yield* Orchestrator.OrchestratorV2;
      const { runs } = yield* getThreadProjection(bot);
      yield* dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:backup"),
        threadId: bot,
        messageId: MessageId.make(`nuko-backup:${runs[0]!.id}`),
        text: "",
        attachments: [],
        ...model("backup", "claudeAgent"),
        nukoOntoBackup: { reason: "provider_down", since },
        manualContinuationOfRunId: runs[0]!.id,
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
    }),
  ),
  switchesProvider,
  Story.turnStarts(bot, undefined, { model: "backup" }),
  ends,
];
const returnsToMain = Story.perform(
  "the main provider is back",
  Effect.flatMap(Orchestrator.OrchestratorV2, ({ dispatch }) =>
    dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make("command:main-again"),
      threadId: bot,
      ...model("test-model"),
      nukoOnBackupSince: since,
    }),
  ),
);
const waits = (...messages: ReadonlyArray<readonly [text: string, model: string]>) =>
  messages.map(([text, name]) => [Story.when(Thread.queue(bot, text, model(name))), later]);

// Regression for #292
describe("the owner's newest model pick", () => {
  it.effect("#292 wins over the model a waiting message was sent with", () =>
    story(
      "waiting",
      Story.when(Thread.queue(bot, "And the footer", model("test-model"))),
      ownerPicks("newest"),
      ends,
      Story.turnStarts(bot, /And the footer/),
      assertRunsOn("newest"),
    ),
  );

  it.effect("#292 wins when it came with a newer message that joined the turn", () =>
    story(
      "newer-message",
      Story.when(Thread.queue(bot, "And the footer", model("older"))),
      later,
      joins("Stop at the header", "newest"),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(bot, { status: "completed" })),
      ends,
      Story.turnStarts(bot, /And the footer/),
      assertRunsOn("newest"),
    ),
  );

  it.effect.each([
    { how: "nobody read", answer: Story.succeed(Provider.steerTurn) },
    { how: "the agent declined", answer: Story.fail(Provider.steerTurn, Provider.steerDeclined()) },
  ])("#292 wins over the model of a message that $how", ({ how, answer }) =>
    story(
      how,
      joins("And the footer", "older"),
      answer,
      ownerPicks("newest"),
      ends,
      Story.turnStarts(bot, /And the footer/),
      assertRunsOn("newest"),
    ),
  );

  it.effect("#292 still wins after the owner edits the waiting message", () =>
    story(
      "edited",
      Story.when(Thread.queue(bot, "And the footer", model("older"))),
      ownerPicks("newest"),
      Story.when(Thread.editQueued(bot, 0, { text: "And the menu", ...model("older") })),
      ends,
      Story.turnStarts(bot, /And the menu/),
      assertRunsOn("newest"),
    ),
  );

  const twoWait = (first: string, second: string) => [
    Story.when(Thread.queue(bot, first, model("older"))),
    later,
    Story.when(Thread.queue(bot, second, model("newest"))),
    later,
  ];

  it.effect("#292 still wins when it waits too and the owner edits the older message", () =>
    story(
      "edited-before-a-newer-one",
      twoWait("And the footer", "And the menu"),
      Story.when(Thread.editQueued(bot, 0, { text: "And the imprint", ...model("older") })),
      ends,
      Story.turnStarts(bot, /And the imprint/),
      ends,
      Story.turnStarts(bot, /And the menu/),
      assertRunsOn("newest"),
    ),
  );

  it.effect(
    "#292 still wins when it names the thread's model and is moved ahead of an older one",
    () =>
      story(
        "moved-ahead",
        Story.when(Thread.queue(bot, "And the footer", model("newest"))),
        twoWait("And the menu", "And the imprint"),
        Story.when(Thread.reorderQueued(bot, 2, 1)),
        ends,
        Story.turnStarts(bot, /And the footer/),
        ends,
        Story.turnStarts(bot, /And the imprint/),
        ends,
        Story.turnStarts(bot, /And the menu/),
        assertRunsOn("newest"),
      ),
  );

  it.effect("#292 still wins when it waits too and the older message joins the turn", () =>
    story(
      "promoted-before-a-newer-one",
      twoWait("And the footer", "And the menu"),
      Story.when(Thread.promoteQueued(bot)),
      Story.call(Provider.steerTurn, { threadId: bot }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(bot, { status: "completed" })),
      ends,
      Story.turnStarts(bot, /And the menu/),
      assertRunsOn("newest"),
    ),
  );

  it.effect("#292 stays through a Bot's backup, which a waiting message uses while it lasts", () =>
    story(
      "backup",
      waits(["And the footer", "test-model"]),
      goesToItsBackup,
      Story.when(Thread.resumeQueue(bot)),
      Story.turnStarts(bot, /And the footer/, { model: "backup" }),
      ends,
      later,
      Story.when(Thread.send(bot, "Thanks", model("backup", "claudeAgent"))),
      Story.turnStarts(bot, /Thanks/, { model: "backup" }),
      ends,
      returnsToMain,
      Story.when(Thread.send(bot, "And the menu")),
      switchesProvider,
      Story.turnStarts(bot, /And the menu/, { model: "test-model" }),
      assertRunsOn("test-model"),
    ),
  );

  it.effect("#292 brings a Bot back from its backup when it names the main model", () =>
    story(
      "backup-with-another-model-waiting",
      waits(["And the footer", "older"], ["Last", "test-model"]),
      goesToItsBackup,
      Story.when(Thread.resumeQueue(bot)),
      switchesProvider,
      Story.turnStarts(bot, /And the footer/, { model: "older" }),
      ends,
      Story.turnStarts(bot, /Last/),
      assertRunsOn("test-model"),
    ),
  );

  it.effect("#292 still wins when a message between it and an older pick is cancelled", () =>
    story(
      "cancelled-between",
      waits(["And the footer", "older"], ["And the menu", "test-model"], ["Last", "test-model"]),
      Story.when(Thread.cancelQueued(bot, 1)),
      ends,
      Story.turnStarts(bot, /And the footer/, { model: "older" }),
      ends,
      Story.turnStarts(bot, /Last/),
      assertRunsOn("test-model"),
    ),
  );

  it.effect("#292 still wins when it is moved ahead of the messages it waited behind", () =>
    story(
      "moved-to-the-front",
      waits(["And the footer", "older"], ["And the menu", "test-model"], ["Last", "test-model"]),
      Story.when(Thread.reorderQueued(bot, 2, 0)),
      ends,
      Story.turnStarts(bot, /Last/, { model: "test-model" }),
      ends,
      Story.turnStarts(bot, /And the footer/, { model: "test-model" }),
      ends,
      Story.turnStarts(bot, /And the menu/),
      assertRunsOn("test-model"),
    ),
  );

  it.effect(
    "#292 is not what a waiting message names when the thread was on that model anyway",
    () =>
      story(
        "no-pick",
        Story.when(Thread.queue(bot, "And the footer", model("test-model"))),
        Story.perform(
          "the Bot goes to its backup",
          Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
            orchestrator.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make("command:on-backup"),
              threadId: bot,
              nukoBotChain: {
                onBackup: {
                  main: model("backup").modelSelection,
                  backup: model("test-model").modelSelection,
                  reason: "provider_down",
                  since: "2026-12-01T00:00:00.000Z",
                },
              },
            }),
          ),
        ),
        Story.perform(
          "the server changes the model by itself",
          Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
            orchestrator.dispatch({
              type: "thread.model-selection.set",
              commandId: CommandId.make("command:return"),
              threadId: bot,
              ...model("backup"),
              nukoOnBackupSince: "2026-12-01T00:00:00.000Z",
            }),
          ),
        ),
        Story.call(Provider.applyModelSelection, { threadId: bot }),
        Story.succeed(Provider.applyModelSelection),
        ends,
        Story.turnStarts(bot, /And the footer/),
        assertRunsOn("backup"),
      ),
  );

  it.effect("#292 takes a waiting message along to another provider after a usage limit", () =>
    story(
      "usage-limit",
      Story.when(
        Thread.queue(bot, "And the footer", { ...model("test-model"), attachments: [image] }),
      ),
      Story.emit(
        Provider.turnFailed(bot, {
          message: "You have hit your usage limit.",
          class: "usage_limit",
          resetInMs: 3_600_000,
        }),
      ),
      later,
      Story.when(Thread.send(bot, "Go on here", model("newest", "claudeAgent"))),
      Story.call(Provider.unloadThread, { threadId: bot }),
      Story.succeed(Provider.unloadThread),
      Story.turnStarts(bot, /Go on here/),
      ends,
      Story.call(Provider.startTurn, {
        threadId: bot,
        model: "newest",
        text: /And the footer/,
        attachments: ["footer.png"],
      }),
      Story.projection(bot, ({ runs, thread }) => {
        assert.isTrue(runs.slice(1).every((run) => run.modelSelection.model === "newest"));
        assert.equal(thread.modelSelection.model, "newest");
      }),
    ),
  );

  it.effect("#292 can come with the waiting message itself", () =>
    story(
      "with-the-message",
      ownerPicks("older"),
      Story.when(Thread.queue(bot, "And the footer", model("newest"))),
      later,
      ends,
      Story.turnStarts(bot, /And the footer/),
      assertRunsOn("newest"),
    ),
  );
});

// Regression for #316
describe("a report of background work", () => {
  const claude = (name: string) => model(name, "claudeAgent");
  const reports = backgroundWorkReports(bot, "Check the deploy", "BUILD_DONE");
  const collects = [
    Story.call(Provider.startTurn, { threadId: bot, model: "test-model", text: "BUILD_DONE" }),
    Story.succeed(Provider.startTurn),
    Story.emit(Provider.turnRunning(bot)),
  ];
  const moves = [
    later,
    Story.when(Thread.send(bot, "And the footer", claude("newest"))),
    switchesProvider,
    Story.turnStarts(bot, /And the footer/, { model: "newest" }),
  ];
  const goesOnWithThePick = [
    ends,
    Story.when(Thread.send(bot, "Now the menu")),
    switchesProvider,
    Story.turnStarts(bot, /Now the menu/, { model: "newest" }),
    assertRunsOn("newest"),
  ];

  it.effect("#316 is collected by the agent that did the work, and the owner's pick stays", () =>
    story(
      "late",
      ends,
      moves,
      ends,
      reports,
      collects,
      assertRunsOn("test-model", "newest"),
      goesOnWithThePick,
    ),
  );

  const hitsItsLimit = Story.emit(
    Provider.turnFailed(bot, {
      message: "You have hit your usage limit.",
      class: "usage_limit",
      resetInMs: 3_600_000,
    }),
  );
  const assertWaits = Story.projection(bot, ({ runs }) =>
    assert.equal(runs.filter(({ status }) => status === "queued").length, 1),
  );
  it.effect.each<{ readonly where: string; readonly steps: Nested; readonly thread: string }>([
    { where: "the thread moved on and rests", steps: [moves, ends], thread: "newest" },
    { where: "the thread is still there", steps: [], thread: "test-model" },
  ])("#316 waits for the reset when $where", ({ where, steps, thread }) =>
    story(
      where,
      hitsItsLimit,
      later,
      steps,
      reports,
      later,
      assertWaits,
      Story.advance("61 minutes"),
      collects,
      assertRunsOn("test-model", thread),
    ),
  );

  it.effect("#316 lets the messages behind it go first while that agent is at its limit", () =>
    story(
      "limited",
      hitsItsLimit,
      moves,
      reports,
      later,
      Story.when(Thread.queue(bot, "And the menu", claude("newest"))),
      ends,
      Story.turnStarts(bot, /And the menu/, { model: "newest" }),
      ends,
      Story.projection(bot, ({ runs }) => assert.equal(runs.at(-2)?.status, "queued")),
      Story.advance("61 minutes"),
      collects,
      assertRunsOn("test-model", "newest"),
    ),
  );

  it.effect("#316 comes after a message of the owner that waits already", () =>
    story(
      "owner-first",
      reports,
      later,
      Story.when(Thread.queue(bot, "And the menu", model("test-model"))),
      ends,
      Story.turnStarts(bot, /And the menu/),
      ends,
      collects,
      assertRunsOn("test-model"),
    ),
  );

  const waitsWhileTheThreadMoves = [
    Story.when(Thread.queue(bot, "And the footer", claude("newest"))),
    later,
    reports,
    ends,
    switchesProvider,
    Story.turnStarts(bot, /And the footer/, { model: "newest" }),
  ];
  const goal = Story.perform(
    "the turn has an active goal",
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`
        UPDATE orchestration_v2_projection_provider_threads
        SET payload_json = json_set(
          payload_json, '$.goal', json('{"objective":"Finish the page","status":"active"}')
        )
        WHERE provider_instance_id = 'claudeAgent'
      `,
    ),
  );
  const second = backgroundWorkReports(bot, "Check the deploy", "SECOND_DONE");
  const collectsBoth = [
    collects,
    ends,
    Story.call(Provider.startTurn, { threadId: bot, model: "test-model", text: "SECOND_DONE" }),
    Story.succeed(Provider.startTurn),
    Story.emit(Provider.turnRunning(bot)),
  ];
  it.effect.each<{ readonly order: string; readonly steps: Nested }>([
    {
      order: "it waited while the thread moved",
      steps: [waitsWhileTheThreadMoves, ends, collects],
    },
    {
      order: "it arrives while the new agent works",
      steps: [ends, moves, reports, ends, collects],
    },
    {
      order: "a failed turn pauses the queue",
      steps: [
        waitsWhileTheThreadMoves,
        Story.emit(Provider.turnFailed(bot, { message: "Broken", class: "provider_error" })),
        collects,
      ],
    },
    { order: "the new agent works on a goal", steps: [ends, moves, goal, reports, ends, collects] },
    {
      order: "a second one follows while the first waits",
      steps: [ends, moves, reports, later, second, ends, collectsBoth],
    },
    {
      order: "a second one follows while the first is collected",
      steps: [ends, moves, ends, reports, collects, later, second, ends, collectsBoth.slice(2)],
    },
  ])("#316 is collected once and leaves the pick alone when $order", ({ order, steps }) =>
    story(order, steps, assertRunsOn("test-model", "newest"), goesOnWithThePick),
  );

  it.effect("#316 is collected once when the thread returned to that agent first", () =>
    story(
      "returned",
      ends,
      moves,
      later,
      Story.when(Thread.queue(bot, "And the menu", model("test-model"))),
      later,
      reports,
      ends,
      switchesProvider,
      Story.turnStarts(bot, /And the menu/, { model: "test-model" }),
      ends,
      collects,
      assertRunsOn("test-model"),
    ),
  );

  it.effect("#316 goes to the session that did the work, not to a fresh one", () =>
    story(
      "fresh-session",
      ends,
      later,
      Story.when(Thread.send(bot, "Start over", { freshContext: true })),
      Story.turnStarts(bot, /Start over/),
      ends,
      reports,
      collects,
      Story.projection(bot, ({ runs }) =>
        assert.equal(runs.at(-1)?.providerThreadId, runs[0]?.providerThreadId),
      ),
    ),
  );

  const twoAccounts = (name: string, steps: (setBusy: (value: boolean) => Steps) => Nested) => {
    let busy = false;
    const setBusy = (value: boolean) =>
      Story.perform(
        value ? "the session holds a report" : "the report was collected",
        Effect.sync(() => {
          busy = value;
        }),
      );
    return Story.make({
      name,
      openEnded: true,
      providers: {
        codex: {
          continuationKey: "one",
          capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
          hasPendingBackgroundWork: Effect.sync(() => busy),
        },
        codexToo: { driver: "codex", continuationKey: "one" },
      },
    })(
      ...flat([
        createsBots(bot),
        Story.when(Thread.send(bot, "Check the deploy")),
        Story.turnStarts(bot, /Check the deploy/),
        setBusy(true),
        reports,
        later,
        Story.when(Thread.queue(bot, "And the menu", model("newest", "codexToo"))),
        steps(setBusy),
      ]),
    );
  };
  const switchesAccount = (setBusy: (value: boolean) => Steps) => [
    collects,
    setBusy(false),
    ends,
    Story.turnStarts(bot, /And the menu/, { model: "newest" }),
    assertRunsOn("newest"),
  ];

  it.effect("#316 is collected before a switch that needs the session it sits in", () =>
    twoAccounts("two-accounts", (setBusy) => [
      ends,
      assertRunsOn("newest", "test-model"),
      switchesAccount(setBusy),
    ]),
  );

  it.effect("#316 lets such a switch wait for the reset, and the chat says until when", () =>
    twoAccounts("two-accounts-limited", (setBusy) => [
      hitsItsLimit,
      later,
      Story.projection(bot, ({ runs, turnItems }) => {
        assert.deepEqual(
          runs.slice(1).map((run) => [run.status, run.queueHeld === true]),
          [
            ["queued", false],
            ["queued", false],
          ],
        );
        const lines = turnItems.flatMap((item) =>
          item.type === "system_notice" && item.title === "Your message is waiting"
            ? [item.message]
            : [],
        );
        assert.lengthOf(lines, 1);
        assert.match(lines[0]!, /usage limit until .*your message right after it/su);
      }),
      Story.advance("61 minutes"),
      switchesAccount(setBusy),
    ]),
  );

  const compacts = Story.perform(
    "the new agent compacts its history",
    Effect.gen(function* () {
      const { getThreadProjection } = yield* Orchestrator.OrchestratorV2;
      const { runs, turnItems } = yield* getThreadProjection(bot);
      const run = runs.at(-1)!;
      const prompt = turnItems.findLast(({ runId }) => runId === run.id)!;
      const { id: _id, ...rest } = prompt;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("event:compaction"),
            type: "turn-item.updated",
            threadId: bot,
            runId: run.id,
            occurredAt: yield* DateTime.now,
            payload: {
              ...rest,
              id: TurnItemId.make("compaction"),
              type: "compaction",
              providerThreadId: run.providerThreadId,
              driver: "claudeAgent",
              status: "completed",
            },
          },
        ],
      } as never);
    }),
  );
  it.effect.each<{ readonly what: string; readonly steps: Nested; readonly sameSession: boolean }>([
    { what: "keeps its session", steps: [], sameSession: true },
    { what: "gets a new one after a compaction", steps: [compacts], sameSession: false },
  ])(
    "#316 when the thread returns after a report, the agent hears what it missed and $what",
    ({ what, steps, sameSession }) =>
      story(
        what,
        ends,
        moves,
        steps,
        ends,
        reports,
        collects,
        ends,
        later,
        Story.when(Thread.send(bot, "Back again", model("test-model"))),
        switchesProvider,
        Story.turnStarts(bot, /Back again/, { model: "test-model" }),
        Story.projection(bot, ({ runs, contextHandoffs }) => {
          assert.equal(runs.at(-1)?.providerThreadId === runs[0]?.providerThreadId, sameSession);
          const handoff = contextHandoffs.find(({ id }) => id === runs.at(-1)?.contextHandoffId);
          assert.include(JSON.stringify(handoff), "And the footer");
        }),
      ),
  );

  it.effect("#316 leaves a Bot on its backup", () =>
    story(
      "backup-with-a-report",
      goesToItsBackup,
      reports,
      collects,
      Story.projection(bot, ({ thread }) => {
        assert.equal(thread.modelSelection.model, "backup");
        assert.deepInclude(thread.botConfig, {
          onBackup: {
            reason: "provider_down",
            since,
            main: model("test-model").modelSelection,
            backup: model("backup", "claudeAgent").modelSelection,
          },
        });
      }),
    ),
  );

  it.effect("#316 as text runs on the model picked since", () =>
    story(
      "text",
      later,
      backgroundWorkReports(bot, "Check the deploy", "BUILD_DONE", "completed", "message_text"),
      ownerPicks("newest"),
      ends,
      Story.turnStarts(bot, /BUILD_DONE/, { model: "newest" }),
      assertRunsOn("newest"),
    ),
  );
});
