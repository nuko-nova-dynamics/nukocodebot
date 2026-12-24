import { ChatImageAttachment, CommandId, MessageId, ProviderInstanceId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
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
const assertLatestStarted = (run: string) =>
  Story.projection(bot, ({ runs, thread }) => {
    assert.equal(runs.findLast(({ status }) => status === "running")?.modelSelection.model, run);
    assert.equal(thread.modelSelection.model, "newest");
  });
const joins = (text: string, name: string) => [
  Story.when(Thread.steer(bot, text, model(name))),
  Story.call(Provider.steerTurn, { threadId: bot }),
];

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

  it.effect("#292 stays after a wake from the agent's own background work", () =>
    story(
      "wake",
      backgroundWorkReports(bot, "Check the deploy", "BUILD_DONE"),
      ownerPicks("newest"),
      ends,
      Story.call(Provider.startTurn, { threadId: bot }),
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

  const twoWait = [
    Story.when(Thread.queue(bot, "And the footer", model("older"))),
    later,
    Story.when(Thread.queue(bot, "And the menu", model("newest"))),
    later,
  ];

  it.effect("#292 still wins when it waits too and the owner edits the older message", () =>
    story(
      "edited-before-a-newer-one",
      twoWait,
      Story.when(Thread.editQueued(bot, 0, { text: "And the imprint", ...model("older") })),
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
      twoWait,
      Story.when(Thread.promoteQueued(bot)),
      Story.call(Provider.steerTurn, { threadId: bot }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(bot, { status: "completed" })),
      ends,
      Story.turnStarts(bot, /And the menu/),
      assertRunsOn("newest"),
    ),
  );

  it.effect(
    "#292 stays through a Bot's backup, which a waiting message uses while it lasts",
    () => {
      const since = "2026-12-01T00:00:00.000Z";
      const switchesProvider = [
        Story.call(Provider.unloadThread, { threadId: bot }),
        Story.succeed(Provider.unloadThread),
      ];
      return story(
        "backup",
        Story.when(Thread.queue(bot, "And the footer", model("test-model"))),
        later,
        Story.emit(
          Provider.turnFailed(bot, { message: "Connection lost", class: "transport_error" }),
        ),
        Story.perform(
          "the Bot goes on with its backup",
          Effect.gen(function* () {
            const { dispatch, getThreadProjection } = yield* Orchestrator.OrchestratorV2;
            const { runs } = yield* getThreadProjection(bot);
            yield* dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("command:backup"),
              threadId: bot,
              messageId: MessageId.make("message:backup"),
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
        Story.when(Thread.resumeQueue(bot)),
        Story.turnStarts(bot, /And the footer/, { model: "backup" }),
        ends,
        Story.perform(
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
        ),
        Story.when(Thread.send(bot, "And the menu")),
        switchesProvider,
        Story.turnStarts(bot, /And the menu/, { model: "test-model" }),
        assertRunsOn("test-model"),
      );
    },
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

  it.effect.each([
    { kind: "output", delivery: "adapter_buffered" },
    { kind: "a report", delivery: "message_text" },
  ] as const)(
    "#292 stays on another provider after wakes with $kind, which run where the work was",
    ({ delivery }) => {
      const wakes = (summary: string) =>
        backgroundWorkReports(bot, "Check the deploy", summary, "completed", delivery);
      const runsWhereTheWorkWas = [
        Story.call(Provider.startTurn, { threadId: bot }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(bot)),
        assertLatestStarted("test-model"),
      ];
      const switchesProvider = [
        Story.call(Provider.unloadThread, { threadId: bot }),
        Story.succeed(Provider.unloadThread),
      ];
      return story(
        `wakes-${delivery}`,
        Story.when(Thread.queue(bot, "And the footer", model("newest", "claudeAgent"))),
        later,
        wakes("BUILD_DONE"),
        ends,
        switchesProvider,
        Story.turnStarts(bot, /And the footer/),
        ends,
        switchesProvider,
        runsWhereTheWorkWas,
        wakes("TESTS_DONE"),
        ends,
        runsWhereTheWorkWas,
        ends,
        Story.when(Thread.send(bot, "Now the menu")),
        switchesProvider,
        Story.turnStarts(bot, /Now the menu/),
        assertRunsOn("newest"),
      );
    },
  );
});
