import { makeWorkerHeldEnds, nukoStageWorkerEnds } from "../nuko/workerHeldEnds.ts";
import { SqlClient } from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as OpenWork from "../nuko/openWork/OpenWorkService.ts";
import { ensureOpenWorkTable, makeOpenWorkStore } from "../nuko/openWork/openWorkStore.ts";
import * as Queue from "effect/Queue";
import * as Deferred from "effect/Deferred";
import * as Stream from "effect/Stream";
import { EventId, NodeId, ProviderDriverKind, TurnItemId } from "@t3tools/contracts";
import * as BotWake from "./BotWakeReactor.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type MilestoneEvent,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  MilestoneId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { nukoBotThreadReadParams } from "../nuko/botThreadRead.ts";
import { restartContinuations } from "../nuko/restartContinuation.testkit.ts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as BotService from "./BotService.ts";
import { botLayer, makeOrchestration, model, provideBots } from "./BotTestkit.ts";

const bot = { enabled: true, muteChildren: false } as const;

const milestone = (
  id: string,
  fields:
    | {
        readonly threadId: string;
        readonly type?: "thread.run_settled" | "thread.needs_input";
        /** The run whose agent step the thread is. */
        readonly stepOf?: string;
      }
    | { readonly workflowRunId: string },
): MilestoneEvent => {
  const envelope = {
    id: MilestoneId.make(id),
    occurredAt: "2026-11-20T00:00:00.000Z",
    projectId: ProjectId.make("project:a"),
    parentThreadId: null,
    actor: { type: "agent" as const },
    isSubagentChild: false,
  };
  if ("workflowRunId" in fields) {
    return {
      ...envelope,
      type: "workflow.run_ended",
      projectId: null,
      threadId: null,
      workflowRunId: fields.workflowRunId,
      workflow: "release",
      runTitle: "Release",
      parentWorkflowRunId: null,
      outcome: "completed",
      detail: null,
    };
  }
  const thread = {
    ...envelope,
    ...(fields.stepOf === undefined ? {} : { workflowRunId: fields.stepOf }),
  };
  return fields.type === "thread.needs_input"
    ? {
        ...thread,
        type: "thread.needs_input",
        threadId: ThreadId.make(fields.threadId),
        requestId: `request:${id}` as never,
        kind: "approval",
      }
    : {
        ...thread,
        type: "thread.run_settled",
        threadId: ThreadId.make(fields.threadId),
        runId: RunId.make(`run:${id}`),
        outcome: "completed",
      };
};

const stageCompletion = Effect.fnUntraced(function* (
  event: Extract<MilestoneEvent, { type: "thread.run_settled" }>,
  run: OrchestrationV2Run,
) {
  yield* nukoStageWorkerEnds(yield* SqlClient, [
    {
      sequence: run.ordinal,
      commandId: null,
      event: {
        id: EventId.make(`completion:${run.id}`),
        type: "run.updated",
        threadId: run.threadId,
        runId: event.runId,
        occurredAt: run.completedAt!,
        payload: run,
      },
    },
  ]);
});

/** A turn that ended, staged as the event transaction stages it. */
const completeFixtureMilestone = Effect.fnUntraced(function* (
  id: string,
  thread: ThreadId,
  outcome: "completed" | "failed" | "cancelled" = "completed",
) {
  const ended = milestone(id, { threadId: thread });
  if (ended.type !== "thread.run_settled") return yield* Effect.die("expected a run settlement");
  const event = { ...ended, outcome };
  const at = DateTime.makeUnsafe(event.occurredAt);
  yield* stageCompletion(event, {
    id: event.runId,
    threadId: thread,
    ordinal: 1,
    status: outcome,
    providerInstanceId: model.instanceId,
    modelSelection: model,
    providerThreadId: null,
    rootNodeId: null,
    activeAttemptId: null,
    userMessageId: MessageId.make(`input:${id}`),
    requestedAt: at,
    startedAt: at,
    completedAt: at,
    checkpointId: null,
    contextHandoffId: null,
  });
  return event;
});

it.effect("keeps a Bot's memory in its own folder and refuses writes from other threads", () => {
  const orchestration = makeOrchestration();
  const botThread = orchestration.addThread("../bot", { botConfig: bot });
  orchestration.addThread("thread:plain");
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    assert.deepStrictEqual(yield* bots.readFiles({ threadId: botThread.id }), {
      preferences: "",
      notes: [],
    });
    const refused = yield* bots
      .writeNote({
        threadId: ThreadId.make("thread:plain"),
        slug: "plan",
        title: "Plan",
        summary: "",
        body: "x",
      })
      .pipe(Effect.flip);
    assert.strictEqual(refused.reason, "not_a_bot");

    // A Bot from before notes were split keeps its notes.md as the note "notes".
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;
    const botFolder = path.join(baseDir, "bots", "thread-~2e~2e~2fbot");
    yield* fileSystem.makeDirectory(botFolder, { recursive: true });
    yield* fileSystem.writeFileString(path.join(botFolder, "notes.md"), "# Old plan\n");

    yield* bots.writeNote({
      threadId: botThread.id,
      slug: "release",
      title: "Release 2.1",
      summary: "What ships and when",
      body: "Tag on Friday.",
    });
    yield* bots.appendPreference({ threadId: botThread.id, text: "Use pnpm" });
    yield* bots.appendPreference({ threadId: botThread.id, text: "  Small PRs  " });
    const files = yield* bots.readFiles({ threadId: botThread.id });
    assert.strictEqual(files.preferences, "Use pnpm\nSmall PRs\n");
    assert.deepStrictEqual(files.notes.map(({ slug, title }) => [slug, title]).sort(), [
      ["notes", "Notes"],
      ["release", "Release 2.1"],
    ]);
    assert.strictEqual(
      (yield* bots.readNote({ threadId: botThread.id, slug: "notes" })).body,
      "# Old plan\n",
    );
    assert.deepStrictEqual(
      (yield* bots.searchNotes({ threadId: botThread.id, query: "friday" })).map(
        ({ slug, excerpt }) => [slug, excerpt],
      ),
      [["release", "Tag on Friday."]],
    );
    yield* bots.deleteNote({ threadId: botThread.id, slug: "notes" });
    const missing = yield* bots
      .readNote({ threadId: botThread.id, slug: "notes" })
      .pipe(Effect.flip);
    assert.strictEqual(missing.reason, "note_not_found");

    // An archived Bot keeps its memory but can no longer change it.
    botThread.archivedAt = "2026-11-20T00:00:00.000Z";
    assert.isFalse(yield* bots.isBot(botThread.id));

    // "../bot" cannot climb out: its folder name is escaped.
    assert.deepStrictEqual(yield* fileSystem.readDirectory(path.join(baseDir, "bots")), [
      "thread-~2e~2e~2fbot",
    ]);
  }).pipe(provideBots(orchestration));
});

it.effect("hides expired temporary notes from the index, search, and direct reads", () => {
  const orchestration = makeOrchestration();
  const botThread = orchestration.addThread("thread:bot-expiry", {
    title: "Chief",
    botConfig: bot,
  });
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    yield* TestClock.setTime(Date.parse("2026-12-05T10:00:00Z"));
    yield* bots.writeNote({
      threadId: botThread.id,
      slug: "freeze",
      title: "Launch freeze",
      summary: "No merges during launch",
      body: "Hold production deploys.",
      until: "2026-12-05",
    });

    // Editing without specifying `until` (e.g. from web/mobile editors) preserves the existing expiry.
    yield* bots.writeNote({
      threadId: botThread.id,
      slug: "freeze",
      title: "Launch freeze updated",
      summary: "No merges during launch",
      body: "Hold production deploys until sign-off.",
    });

    const active = yield* bots.readFiles({ threadId: botThread.id });
    assert.strictEqual(active.notes.length, 1);
    assert.strictEqual(active.notes[0]?.until, "2026-12-05");
    assert.strictEqual(
      (yield* bots.searchNotes({ threadId: botThread.id, query: "production" })).length,
      1,
    );
    assert.strictEqual(
      (yield* bots.readNote({ threadId: botThread.id, slug: "freeze" })).until,
      "2026-12-05",
    );

    // Passing `until: null` explicitly clears the expiry and makes the note permanent.
    yield* bots.writeNote({
      threadId: botThread.id,
      slug: "freeze-permanent",
      title: "Temporary then permanent",
      summary: "Starts temporary",
      body: "Body",
      until: "2026-12-05",
    });
    yield* bots.writeNote({
      threadId: botThread.id,
      slug: "freeze-permanent",
      title: "Now permanent",
      summary: "Cleared expiry",
      body: "Body",
      until: null,
    });
    assert.strictEqual(
      (yield* bots.readNote({ threadId: botThread.id, slug: "freeze-permanent" })).until,
      undefined,
    );

    yield* TestClock.setTime(Date.parse("2026-12-06T12:00:00Z"));
    const afterExpiry = yield* bots.readFiles({ threadId: botThread.id });
    assert.deepStrictEqual(
      afterExpiry.notes.map((note) => note.slug),
      ["freeze-permanent"],
    );
    // Stored slugs include hidden expired notes so web/mobile new-note slug allocation never collides.
    assert.deepStrictEqual(afterExpiry.takenNoteSlugs?.toSorted(), ["freeze", "freeze-permanent"]);
    assert.strictEqual(
      (yield* bots.searchNotes({ threadId: botThread.id, query: "production" })).length,
      0,
    );
    const expired = yield* bots
      .readNote({ threadId: botThread.id, slug: "freeze" })
      .pipe(Effect.flip);
    assert.strictEqual(expired.reason, "note_not_found");

    // Editing an already-expired note without `until` must keep it expired rather than resurrecting it.
    yield* bots.writeNote({
      threadId: botThread.id,
      slug: "freeze",
      title: "Launch freeze edited after expiry",
      summary: "Still expired",
      body: "Updated body.",
    });
    const stillExpired = yield* bots
      .readNote({ threadId: botThread.id, slug: "freeze" })
      .pipe(Effect.flip);
    assert.strictEqual(stillExpired.reason, "note_not_found");
  }).pipe(provideBots(orchestration));
});

it.effect(
  "wakes a Bot when its workers or a watched run reaches a milestone, and not once it is archived",
  () => {
    const orchestration = makeOrchestration();
    const leader = orchestration.addThread("thread:bot", { botConfig: bot });
    orchestration.addThread("thread:worker", { groupedUnderThreadId: leader.id });
    orchestration.addThread("thread:plain-worker", {
      groupedUnderThreadId: orchestration.addThread("thread:plain-leader").id,
    });
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.addWatch(leader.id, { workflowRunId: "run:release", reason: "manual" });

      yield* bots.handleMilestone(milestone("other", { threadId: "thread:other" }));
      // A leader that is not a Bot is never woken.
      yield* bots.handleMilestone(milestone("plain", { threadId: "thread:plain-worker" }));
      yield* bots.handleMilestone(
        milestone("ask", { threadId: "thread:worker", type: "thread.needs_input" }),
      );
      yield* bots.handleMilestone(
        yield* completeFixtureMilestone("done", ThreadId.make("thread:worker")),
      );
      // A watched run's agent step asking wakes the Bot; its turn ending neither wakes nor ends it.
      yield* bots.handleMilestone(
        milestone("step-ask", {
          threadId: "thread:step",
          type: "thread.needs_input",
          stepOf: "run:release",
        }),
      );
      yield* bots.handleMilestone(
        milestone("step-done", { threadId: "thread:step", stepOf: "run:release" }),
      );
      assert.lengthOf(yield* bots.watches(leader.id), 1);
      yield* bots.handleMilestone(milestone("release", { workflowRunId: "run:release" }));
      assert.deepStrictEqual(
        orchestration.sent.map((message) => [message.threadId, message.commandId]),
        [
          [leader.id, "bot-wake:ask:thread:bot"],
          [leader.id, "bot-wake:run:run:done:thread:bot"],
          [leader.id, "bot-wake:step-ask:thread:bot"],
          [leader.id, "bot-wake:release:thread:bot"],
        ],
      );
      assert.include(orchestration.sent[0]!.text, "waits for an approval");
      assert.include(orchestration.sent[0]!.text, "t3_bot_approval"); // nuko: the Bot answers it
      // The settled run's watch ended; workers stay watched with no watch at all.
      assert.deepStrictEqual(yield* bots.watches(leader.id), []);

      // Settling is not how a Bot is put away; archiving is.
      leader.settledOverride = "settled";
      yield* bots.handleMilestone(
        yield* completeFixtureMilestone("after-settle", ThreadId.make("thread:worker")),
      );
      assert.strictEqual(orchestration.sent.length, 5);
      leader.archivedAt = "2026-01-01T00:00:00.000Z";
      yield* bots.handleMilestone(
        yield* completeFixtureMilestone("after-archive", ThreadId.make("thread:worker")),
      );
      assert.strictEqual(orchestration.sent.length, 5);
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "starts a Bot from a thread with a handoff, taking the thread and its workers as workers",
  () => {
    const orchestration = makeOrchestration();
    const source = orchestration.addThread("thread:source", { title: "Fix the flaky test" });
    orchestration.addThread("thread:helper", { groupedUnderThreadId: source.id });
    orchestration.addThread("thread:child", {
      lineage: { parentThreadId: source.id },
    });
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const { threadId } = yield* bots.start({ threadId: source.id });

      const [launched] = orchestration.launched;
      assert.deepStrictEqual(
        [launched?.threadId, launched?.projectId],
        [threadId, ProjectId.make("project:scratch")],
      );
      assert.strictEqual(launched?.creationSource, "server");
      assert.include(launched?.text, "Context handoff (full_thread_summary)");
      assert.deepStrictEqual(orchestration.threads.get(threadId)?.botConfig, bot);
      assert.isTrue(yield* bots.isBot(threadId));
      assert.isNull(source.botConfig);
      assert.deepStrictEqual(
        orchestration.dispatched.map((command) => command.threadId),
        [ThreadId.make("thread:helper"), source.id],
      );
      assert.strictEqual(source.groupedUnderThreadId, threadId);

      for (const refused of [threadId, ThreadId.make("thread:child")]) {
        const error = yield* bots.start({ threadId: refused }).pipe(Effect.flip);
        assert.strictEqual(error.reason, "cannot_start");
      }
    }).pipe(provideBots(orchestration));
  },
);

it.effect("creates a Bot outside any project, from instructions or with a greeting", () => {
  const orchestration = makeOrchestration();
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    const { threadId } = yield* bots.create({
      title: "Chief of staff",
      instructions: "  Keep me posted on every project.  ",
      modelSelection: model,
    });

    const [launched] = orchestration.launched;
    assert.deepStrictEqual(
      [launched?.threadId, launched?.projectId],
      [threadId, ProjectId.make("project:scratch")],
    );
    assert.strictEqual(launched?.creationSource, "server");
    assert.include(launched?.text, "Keep me posted on every project.");
    assert.isTrue(yield* bots.isBot(threadId));
    assert.strictEqual(
      (yield* bots.readFiles({ threadId })).preferences,
      "Keep me posted on every project.\n",
    );

    // Without instructions the Bot greets instead: no first turn runs until the user replies.
    const greeter = yield* bots.create({
      title: "New Bot",
      instructions: "",
      modelSelection: model,
    });
    assert.isUndefined(orchestration.launched[1]?.text);
    assert.strictEqual(orchestration.threads.get(greeter.threadId)?.botConfig?.greets, true);

    // Each Bot sees the user's other Bots, never itself.
    assert.deepStrictEqual(yield* bots.otherBots(threadId), [
      { threadId: greeter.threadId, name: "New Bot" },
    ]);
  }).pipe(provideBots(orchestration));
});

// nuko:
it.effect("creates a Bot with a home project on its own machine, and refuses one elsewhere", () => {
  const orchestration = makeOrchestration();
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    const homeProject = {
      environmentId: EnvironmentId.make("env:here"),
      projectId: ProjectId.make("project:mwa"),
    };
    const { threadId } = yield* bots.create({
      title: "MWA",
      instructions: "Look after the Miami Web AI repos.",
      modelSelection: model,
      nukoChain: { homeProject },
    });
    // It still launches in scratch; the home only moves where its turns run.
    assert.strictEqual(orchestration.launched[0]?.projectId, ProjectId.make("project:scratch"));
    assert.deepStrictEqual(
      orchestration.threads.get(threadId)?.botConfig?.homeProject,
      homeProject,
    );

    const refused = yield* bots
      .create({
        title: "Elsewhere",
        instructions: "",
        modelSelection: model,
        nukoChain: {
          homeProject: { ...homeProject, environmentId: EnvironmentId.make("env:far") },
        },
      })
      .pipe(Effect.flip);
    assert.strictEqual(refused.reason, "cannot_start");
    assert.lengthOf(orchestration.launched, 1);
  }).pipe(provideBots(orchestration));
});

let fixtureId = 0;
const setupWorker = () => {
  const key = fixtureId++;
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread(`bot-local-progress-${key}`, { botConfig: bot });
  const worker = orchestration.addThread(`worker-local-progress-${key}`, {
    groupedUnderThreadId: leader.id,
    pendingBackgroundTasks: [{ taskId: "review", kind: "subagent" }],
  });
  const recorded = new Map<RunId, OrchestrationV2Run>();
  const record = Effect.fn("test.recordWorkerRun")(function* (
    ordinal: number,
    origin: "julio" | "monitor" | ThreadId,
    text = "The build still has work to do.",
    staged = true,
    /** How the turn ended. A restart that cuts a turn ends it as cancelled. */
    outcome: "completed" | "cancelled" | "interrupted" = "completed",
  ) {
    const event = milestone(`worker-${ordinal}`, { threadId: worker.id });
    if (event.type !== "thread.run_settled") return yield* Effect.die("expected a settled run");
    const now = yield* DateTime.now;
    const inputId = MessageId.make(`worker-input-${ordinal}`);
    const run: OrchestrationV2Run = {
      id: event.runId,
      threadId: worker.id,
      ordinal,
      status: outcome,
      providerInstanceId: model.instanceId,
      userMessageId: inputId,
      startedAt: now,
      completedAt: now,
      modelSelection: model,
      providerThreadId: null,
      rootNodeId: null,
      activeAttemptId: null,
      requestedAt: now,
      checkpointId: null,
      contextHandoffId: null,
    };
    recorded.set(event.runId, run);
    if (staged) yield* stageCompletion(event, run);
    orchestration.workerRuns.set(event.runId, {
      threadId: worker.id,
      run,
      messages: [
        {
          id: inputId,
          role: "user",
          createdBy: origin === "julio" ? "user" : "agent",
          creationSource: origin === "julio" ? "web" : "server",
          ...(origin === "monitor"
            ? {
                notification: {
                  source: { kind: "monitor" as const },
                  outcome: "updated" as const,
                  summary: "CI still running",
                },
              }
            : origin !== "julio"
              ? { senderThreadId: origin }
              : {}),
        },
        { role: "assistant", streaming: false, text },
      ],
    });
    worker.latestRunId = event.runId;
    return { ...event, outcome, occurredAt: DateTime.formatIso(now) };
  });
  /** The continuation recovery dispatched for the cut run `source`: `run` is its turn. */
  const continues = (source: RunId, run: RunId, fields: Partial<OrchestrationV2Run> = {}) => {
    const cut = orchestration.workerRuns.get(source)!;
    cut.messages = [
      ...cut.messages,
      { id: MessageId.make(`message:restart-continuation:${source}`), runId: run },
    ];
    const entry = orchestration.workerRuns.get(run)!;
    entry.run = { ...entry.run, restartContinuationOfRunId: source, ...fields };
  };
  /** The event transaction stages a turn's end as the turn ends. */
  const stage = (event: Extract<MilestoneEvent, { type: "thread.run_settled" }>) =>
    stageCompletion(event, recorded.get(event.runId)!);
  return { orchestration, leader, worker, record, continues, stage };
};

it.effect("a monitor's 60 substantive replies in an hour start zero intermediate Bot turns", () => {
  const { orchestration, worker, record } = setupWorker();
  worker.pendingBackgroundTasks = [{ taskId: "ci", kind: "monitor", awaited: true }];
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    for (let n = 1; n <= 60; n += 1) {
      yield* TestClock.adjust("1 minute");
      yield* bots.handleMilestone(yield* record(n, "monitor", "Checked, CI still running."));
      yield* bots.flushWorkerReplies();
    }
    assert.lengthOf(orchestration.sent, 0);
  }).pipe(provideBots(orchestration));
});

it.effect(
  "coalesces five direct replies in a minute to one Bot turn and sends only the newest when due",
  () => {
    const { orchestration, leader, worker, record } = setupWorker();
    const observer = orchestration.addThread("other-bot", { botConfig: bot });
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.addWatch(observer.id, { threadId: worker.id, reason: "manual" });
      for (let n = 1; n <= 5; n += 1) {
        yield* TestClock.adjust("10 seconds");
        // A first reply that asks something wakes at once, as a later reply does.
        yield* bots.handleMilestone(
          yield* record(n, leader.id, n === 1 ? "Started. Which branch should I use?" : undefined),
        );
      }
      assert.lengthOf(orchestration.sent, 1);
      assert.include(orchestration.sent[0]!.text, "It replied to your message.");
      yield* TestClock.adjust("9 minutes");
      yield* bots.flushWorkerReplies();
      assert.lengthOf(orchestration.sent, 1);
      yield* TestClock.adjust("20 seconds");
      yield* bots.flushWorkerReplies();
      assert.lengthOf(orchestration.sent, 2);
      assert.include(orchestration.sent[1]!.text, "Read run 5");
      assert.deepStrictEqual(
        orchestration.sent.map(({ threadId }) => threadId),
        [leader.id, leader.id],
      );
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "drops a deferred local reply when the Bot reads it after the worker's run completes",
  () => {
    const { orchestration, leader, worker, record } = setupWorker();
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const active = RunId.make("reading-worker");
      leader.activeRunId = active;
      const note = (enteredAt: number) =>
        nukoBotThreadReadParams(
          {
            environmentId: EnvironmentId.make("env:here"),
            thread: {
              threadId: leader.id,
              providerInstanceId: model.instanceId,
              providerSessionId: "test",
              bot: true,
            },
            nukoCallerRun: { id: active, enteredAt },
          },
          "t3_thread_read",
          { threadId: worker.id },
        );
      note(0);
      yield* TestClock.adjust("1 second");
      yield* bots.handleMilestone(yield* record(1, "julio"));
      assert.lengthOf(orchestration.sent, 0);
      note(2_000);
      leader.activeRunId = null;
      yield* bots.flushWorkerReplies(leader.id);
      assert.lengthOf(orchestration.sent, 0);
      yield* TestClock.adjust("2 seconds");
      yield* bots.handleMilestone(yield* record(2, "julio"));
      assert.lengthOf(orchestration.sent, 1);
      assert.include(orchestration.sent[0]!.text, "It replied to a message Julio typed");
    }).pipe(provideBots(orchestration));
  },
);

it.effect.each(["finished", "archived", "deleted"] as const)(
  "recovers a %s worker's held end and pending reply after the Bot service restarts",
  (ending) => {
    const { orchestration, leader, worker, record } = setupWorker();
    // An explicit watch has no grouping to fall back to.
    worker.groupedUnderThreadId = null;
    const layer = botLayer(orchestration);
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        yield* bots.addWatch(leader.id, { threadId: worker.id, reason: "manual" });
        yield* bots.handleMilestone(yield* record(1, leader.id, "Started. Which base?"));
        yield* TestClock.adjust("10 seconds");
        yield* bots.handleMilestone(yield* record(2, leader.id));
        assert.lengthOf(orchestration.sent, 1);
      }).pipe(Effect.provide(layer));

      if (ending === "finished") worker.pendingBackgroundTasks = [];
      if (ending === "archived") worker.archivedAt = "2026-11-30T06:00:00Z";
      if (ending === "deleted") worker.deletedAt = "2026-11-30T06:00:00Z";

      yield* Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        if (ending === "finished") {
          yield* bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
        } else {
          const event = yield* bots.settledAfterBackgroundWork({
            type: ending === "archived" ? "thread.archived" : "thread.deleted",
            threadId: worker.id,
          } as OrchestrationV2DomainEvent);
          assert.isDefined(event);
          yield* bots.handleMilestone(event!, true);
        }
        yield* bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
        assert.lengthOf(orchestration.sent, 2);
        assert.include(
          orchestration.sent[1]!.text,
          "Earlier reply in run 2. It replied to your message.",
        );
        assert.strictEqual(
          orchestration.sent[1]!.commandId,
          `bot-wake:run:run:worker-2:${leader.id}`,
        );
        assert.deepStrictEqual(yield* bots.watches(leader.id), []);
      }).pipe(Effect.provide(Layer.fresh(layer)));
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-restart-" }).pipe(
          Layer.provideMerge(
            Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, SqlitePersistence.layerMemory),
          ),
        ),
      ),
    );
  },
);

it.effect("holds a worker's end while Nuko continues the worker after a restart", () => {
  const { orchestration, leader, worker, record } = setupWorker();
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    const restart = yield* restartContinuations;
    const settle = (event: MilestoneEvent) => bots.handleMilestone(event, true);
    // Run 1 completed while its subagent still worked, so its end is held.
    const first = yield* record(1, "monitor");
    yield* bots.handleMilestone(first);
    assert.lengthOf(orchestration.sent, 0);
    // A restart cut the subagent; recovery plans to continue the worker.
    worker.pendingBackgroundTasks = [];
    yield* restart.plan(worker.id, first.runId);
    yield* bots.recoverWorkerEnds(settle);
    assert.lengthOf(orchestration.sent, 0, "not finished: Nuko continues it");
    yield* restart.settle;
    const continued = yield* record(2, "julio");
    yield* bots.handleMilestone(continued);
    yield* bots.recoverWorkerEnds(settle);
    assert.deepStrictEqual(
      orchestration.sent.map(({ commandId }) => commandId),
      [`bot-wake:run:${continued.runId}:${leader.id}`],
    );
  }).pipe(provideBots(orchestration));
});

it.effect.each([
  { next: "continues", wakes: "its Bots once, with the continuation's end" },
  { next: "gives up", wakes: "its Bots with interrupted" },
] as const)(
  "when a restart cuts a worker's turn and Nuko $next after another restart, wakes $wakes",
  ({ next }) => {
    const { orchestration, leader, worker, record, continues, stage } = setupWorker();
    const observer = orchestration.addThread(`observer-${next}`, { botConfig: bot });
    worker.pendingBackgroundTasks = [];
    const layer = botLayer(orchestration);
    const scan = BotService.BotService.pipe(
      Effect.flatMap((bots) =>
        bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true)),
      ),
    );
    return Effect.gen(function* () {
      const restart = yield* restartContinuations;
      const cut = yield* Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        yield* bots.addWatch(observer.id, { threadId: worker.id, reason: "manual" });
        const cut = yield* record(1, "julio", "Working on it.", true, "cancelled");
        yield* restart.plan(worker.id, cut.runId);
        yield* bots.handleMilestone(cut);
        yield* scan;
        return cut;
      }).pipe(Effect.provide(layer));
      assert.lengthOf(orchestration.sent, 0);
      // The server restarts again before the continuation runs; the cut end is on disk.
      const continued =
        next === "continues" ? yield* record(2, "julio", "Done.", false) : undefined;
      if (continued !== undefined)
        continues(cut.runId, continued.runId, { status: "running", completedAt: null });
      yield* restart.settle;
      yield* Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        yield* scan;
        if (continued !== undefined) {
          assert.lengthOf(orchestration.sent, 0, "the cut end wakes nobody");
          assert.lengthOf(yield* bots.watches(observer.id), 1);
          const entry = orchestration.workerRuns.get(continued.runId)!;
          entry.run = { ...entry.run, status: "completed", completedAt: yield* DateTime.now };
          yield* stage(continued);
          yield* bots.handleMilestone(continued);
          yield* scan;
        }
        assert.deepStrictEqual(
          orchestration.sent.map(({ threadId }) => threadId).toSorted(),
          [leader.id, observer.id].toSorted(),
        );
        const runId = continued?.runId ?? cut.runId;
        for (const { commandId } of orchestration.sent) assert.include(commandId, `run:${runId}:`);
        if (continued === undefined)
          for (const { text } of orchestration.sent) assert.include(text, "turn interrupted.");
        assert.deepStrictEqual(yield* bots.watches(observer.id), []);
      }).pipe(Effect.provide(Layer.fresh(layer)));
    }).pipe(Effect.provide(restartTestServices));
  },
);

it.effect.each([
  { next: "declines", end: "that turn's end, interrupted" },
  { next: "continues", end: "the continuation's end" },
] as const)(
  "when two restarts in a row cut a later turn before any Bot heard of it and recovery $next, tells the Bot once: $end",
  ({ next }) => {
    const { orchestration, leader, worker, record, continues, stage } = setupWorker();
    const layer = botLayer(orchestration);
    const settle = (bots: BotService.BotService["Service"]) => (event: MilestoneEvent) =>
      bots.handleMilestone(event, true);
    return Effect.gen(function* () {
      const restart = yield* restartContinuations;
      // Turn 1 completed while its subagent still worked, so its end is held.
      const second = yield* Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        yield* bots.handleMilestone(yield* record(1, "monitor"));
        // The first restart cuts turn 2 and plans its continuation in the same write. The
        // second restart comes before the reactor handled turn 2's settle.
        worker.pendingBackgroundTasks = [];
        const second = yield* record(2, "julio", "Working on it.", true, "cancelled");
        yield* restart.plan(worker.id, second.runId);
        return second;
      }).pipe(Effect.provide(layer));
      const continued =
        next === "continues" ? yield* record(3, "julio", "Done.", false) : undefined;
      if (continued !== undefined) continues(second.runId, continued.runId);
      yield* restart.settle;
      yield* Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        yield* bots.recoverWorkerEnds(settle(bots));
        if (continued !== undefined) {
          yield* stage(continued);
          yield* bots.handleMilestone(continued);
        }
        // Long enough for every later scan to have told any end it would ever tell.
        yield* TestClock.adjust("20 minutes");
        yield* bots.recoverWorkerEnds(settle(bots), "retry");
        yield* bots.recoverWorkerEnds(settle(bots), "stale");
        assert.deepStrictEqual(
          orchestration.sent.map(({ commandId }) => commandId),
          [`bot-wake:run:${continued?.runId ?? second.runId}:${leader.id}`],
        );
        assert.include(
          orchestration.sent[0]!.text,
          continued === undefined ? "turn interrupted." : "turn completed.",
        );
      }).pipe(Effect.provide(Layer.fresh(layer)));
    }).pipe(Effect.provide(restartTestServices));
  },
);

it.effect(
  "when the server stops after a continuation failed to start and before its retry was written, tells the Bot interrupted",
  () => {
    const { orchestration, leader, worker, record, continues } = setupWorker();
    worker.pendingBackgroundTasks = [];
    const layer = botLayer(orchestration);
    const scans = BotService.BotService.pipe(
      Effect.flatMap((bots) => {
        const settle = (event: MilestoneEvent) => bots.handleMilestone(event, true);
        return bots
          .recoverWorkerEnds(settle, "retry")
          .pipe(Effect.andThen(bots.recoverWorkerEnds(settle, "stale")));
      }),
    );
    return Effect.gen(function* () {
      const restart = yield* restartContinuations;
      const { cut, failed } = yield* Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        const cut = yield* record(1, "julio", "Working on it.", true, "cancelled");
        yield* restart.plan(worker.id, cut.runId);
        yield* bots.handleMilestone(cut);
        // The continuation failed before its prompt. The server stops before writing the retry.
        const failed = yield* record(2, "julio", "", false);
        continues(cut.runId, failed.runId, { status: "failed", startedAt: null });
        yield* restart.settle;
        return { cut, failed };
      }).pipe(Effect.provide(layer));
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("1 minute");
        yield* scans;
        assert.lengthOf(orchestration.sent, 0, "the retry may still be written");
        yield* TestClock.adjust("2 minutes");
        yield* scans;
        assert.deepStrictEqual(
          orchestration.sent.map(({ commandId }) => commandId),
          [`bot-wake:run:${cut.runId}:${leader.id}`],
        );
        assert.include(orchestration.sent[0]!.text, "turn interrupted.");
        // The end is final: a retry written this late finds its place taken and never runs.
        yield* restart.plan(worker.id, failed.runId);
        assert.isTrue(Option.isNone(yield* restart.next));
      }).pipe(Effect.provide(Layer.fresh(layer)));
    }).pipe(Effect.provide(restartTestServices));
  },
);

it.effect("a cut turn's settle that arrives after its continuation started wakes no Bot", () => {
  const { orchestration, worker, record, continues } = setupWorker();
  const observer = orchestration.addThread("observer-late", { botConfig: bot });
  worker.pendingBackgroundTasks = [];
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    const restart = yield* restartContinuations;
    yield* bots.addWatch(observer.id, { threadId: worker.id, reason: "manual" });
    const cut = yield* record(1, "julio", "Working on it.", true, "cancelled");
    yield* restart.plan(worker.id, cut.runId);
    // The continuation started and its effect settled before the reactor saw the cancel.
    const continued = yield* record(2, "julio", "Still working.", false);
    continues(cut.runId, continued.runId, { status: "running", completedAt: null });
    yield* restart.settle;
    yield* bots.handleMilestone(cut);
    yield* bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
    assert.lengthOf(orchestration.sent, 0);
    assert.lengthOf(yield* bots.watches(observer.id), 1);
  }).pipe(provideBots(orchestration));
});

it.effect(
  "a Stop on a continuation that has not started tells the Bot the turn was cancelled",
  () => {
    const { orchestration, leader, worker, record, continues } = setupWorker();
    worker.pendingBackgroundTasks = [];
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const restart = yield* restartContinuations;
      const scan = bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
      const cut = yield* record(1, "julio", "Working on it.", true, "cancelled");
      yield* restart.plan(worker.id, cut.runId);
      yield* bots.handleMilestone(cut);
      // The continuation was dispatched, then stopped before it started: no milestone of its own.
      const stopped = yield* record(2, "julio", "", false);
      continues(cut.runId, stopped.runId, { status: "interrupted", startedAt: null });
      orchestration.stops.add(stopped.runId);
      yield* restart.settle;
      yield* scan;
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        [`bot-wake:run:${cut.runId}:${leader.id}`],
      );
      assert.include(orchestration.sent[0]!.text, "turn cancelled.");
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "keeps a cut turn's end while its continuation runs, and tells it when the next restart takes that start back",
  () => {
    const { orchestration, leader, worker, record, continues } = setupWorker();
    worker.pendingBackgroundTasks = [];
    const layer = botLayer(orchestration);
    const scan = BotService.BotService.pipe(
      Effect.flatMap((bots) =>
        bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true)),
      ),
    );
    return Effect.gen(function* () {
      const restart = yield* restartContinuations;
      const { cut, continued } = yield* Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        const cut = yield* record(1, "julio", "Working on it.", true, "cancelled");
        yield* restart.plan(worker.id, cut.runId);
        // The continuation is marked running before its provider has taken the prompt.
        const continued = yield* record(2, "julio", "", false);
        continues(cut.runId, continued.runId, { status: "running", completedAt: null });
        yield* restart.settle;
        yield* bots.handleMilestone(cut);
        yield* scan;
        return { cut, continued };
      }).pipe(Effect.provide(layer));
      assert.lengthOf(orchestration.sent, 0);
      // The server stops before the prompt is taken. Startup takes the start back, cancels the
      // continuation without an end of its own, and declines to continue it again.
      const entry = orchestration.workerRuns.get(continued.runId)!;
      entry.run = { ...entry.run, status: "cancelled", startedAt: null };
      yield* restart.plan(worker.id, continued.runId);
      yield* restart.settle;
      yield* scan.pipe(Effect.provide(Layer.fresh(layer)));
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        [`bot-wake:run:${cut.runId}:${leader.id}`],
      );
      assert.include(orchestration.sent[0]!.text, "turn interrupted.");
    }).pipe(Effect.provide(restartTestServices));
  },
);

it.effect(
  "a cut turn Nuko gave up on wakes no Bot while a turn a person started runs, and that turn's end wakes once",
  () => {
    const { orchestration, leader, worker, record, stage } = setupWorker();
    const observer = orchestration.addThread("observer-keep-going", { botConfig: bot });
    worker.pendingBackgroundTasks = [];
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const restart = yield* restartContinuations;
      const scan = bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
      yield* bots.addWatch(observer.id, { threadId: worker.id, reason: "manual" });
      const cut = yield* record(1, "julio", "Working on it.", true, "cancelled");
      yield* restart.plan(worker.id, cut.runId);
      yield* bots.handleMilestone(cut);
      // A person says "keep going" before the continuation is due, so recovery declines it.
      const next = yield* record(2, "julio", "Done.", false);
      const entry = orchestration.workerRuns.get(next.runId)!;
      entry.run = { ...entry.run, status: "running", completedAt: null };
      worker.activeRunId = next.runId;
      yield* restart.settle;
      yield* scan;
      assert.lengthOf(orchestration.sent, 0);
      assert.lengthOf(yield* bots.watches(observer.id), 1);
      entry.run = { ...entry.run, status: "completed", completedAt: yield* DateTime.now };
      worker.activeRunId = null;
      yield* stage(next);
      yield* bots.handleMilestone(next);
      yield* scan;
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId).toSorted(),
        [leader.id, observer.id].map((id) => `bot-wake:run:${next.runId}:${id}`).toSorted(),
      );
    }).pipe(provideBots(orchestration));
  },
);

it.effect("a Stop on a worker's running turn tells the Bot the turn was cancelled", () => {
  const { orchestration, leader, worker, record } = setupWorker();
  worker.pendingBackgroundTasks = [];
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    // A Stop ends a running turn as interrupted and leaves its request on the run.
    const stopped = yield* record(1, "julio", "Working on it.", true, "interrupted");
    orchestration.stops.add(stopped.runId);
    yield* bots.handleMilestone(stopped);
    assert.deepStrictEqual(
      orchestration.sent.map(({ commandId }) => commandId),
      [`bot-wake:run:${stopped.runId}:${leader.id}`],
    );
    assert.include(orchestration.sent[0]!.text, "turn cancelled.");
  }).pipe(provideBots(orchestration));
});

it.effect.each([
  { lost: true, end: "turn interrupted.", what: "background work the turn awaited" },
  { lost: false, end: "turn completed.", what: "nothing the turn awaited" },
] as const)(
  "a completed turn's held end tells $end when the restart cancelled $what and Nuko does not continue it",
  ({ lost, end }) => {
    const { orchestration, leader, worker, record } = setupWorker();
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const restart = yield* restartContinuations;
      const scan = bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
      const held = yield* record(1, "monitor");
      yield* bots.handleMilestone(held);
      // The restart ends the subagent and plans a continuation, which then declines.
      worker.pendingBackgroundTasks = [];
      if (lost) {
        const entry = orchestration.workerRuns.get(held.runId)!;
        entry.run = {
          ...entry.run,
          restartCancelledBackgroundWork: [{ kind: "subagent", label: "review" }],
        };
      }
      yield* restart.plan(worker.id, held.runId);
      yield* scan;
      assert.lengthOf(orchestration.sent, 0);
      yield* restart.settle;
      yield* scan;
      yield* scan;
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        [`bot-wake:run:${held.runId}:${leader.id}`],
      );
      assert.include(orchestration.sent[0]!.text, end);
    }).pipe(provideBots(orchestration));
  },
);

it.effect("an earlier turn's settle that arrives after a later turn ended wakes no Bot", () => {
  const { orchestration, leader, worker, record } = setupWorker();
  const observer = orchestration.addThread("observer-order", { botConfig: bot });
  worker.pendingBackgroundTasks = [];
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    yield* bots.addWatch(observer.id, { threadId: worker.id, reason: "manual" });
    const first = yield* record(1, "julio", "Stopped.", true, "cancelled");
    const second = yield* record(2, "julio", "Done.");
    // Turn 2 ended before the reactor reached turn 1's settle.
    yield* bots.handleMilestone(first);
    assert.lengthOf(orchestration.sent, 0);
    assert.lengthOf(yield* bots.watches(observer.id), 1);
    yield* bots.handleMilestone(second);
    assert.deepStrictEqual(
      orchestration.sent.map(({ commandId }) => commandId).toSorted(),
      [leader.id, observer.id].map((id) => `bot-wake:run:${second.runId}:${id}`).toSorted(),
    );
  }).pipe(provideBots(orchestration));
});

it.effect(
  "a held end an older build left tells the end of the continuation that ended after it",
  () => {
    const { orchestration, leader, worker, record, continues } = setupWorker();
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      // The older build held turn 1's completed end, continued its cut background work in turn
      // 2, and staged nothing when turn 2 was stopped. It exited before handling that settle.
      const held = yield* record(1, "monitor");
      yield* bots.handleMilestone(held);
      worker.pendingBackgroundTasks = [];
      // A Stop ends a running turn as interrupted and leaves its request on the run.
      const stopped = yield* record(2, "julio", "Working on it.", false, "interrupted");
      orchestration.stops.add(stopped.runId);
      continues(held.runId, stopped.runId);
      const scan = bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
      yield* scan;
      yield* scan;
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        [`bot-wake:run:${stopped.runId}:${leader.id}`],
      );
      assert.include(orchestration.sent[0]!.text, "turn cancelled.");
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "an archived worker's cut turn tells no end while its continuation's retry is due, and the continuation's end once",
  () => {
    const { orchestration, leader, worker, record, continues, stage } = setupWorker();
    worker.pendingBackgroundTasks = [];
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const restart = yield* restartContinuations;
      const scan = bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
      const cut = yield* record(1, "julio", "Working on it.", true, "cancelled");
      yield* restart.plan(worker.id, cut.runId);
      yield* bots.handleMilestone(cut);
      // The continuation failed before its prompt; its retry is due in a minute.
      const failed = yield* record(2, "julio", "", false);
      continues(cut.runId, failed.runId, { status: "failed", startedAt: null });
      yield* restart.settle;
      // Someone archives the worker during the backoff, then restores it before the retry runs.
      worker.archivedAt = DateTime.formatIso(yield* DateTime.now);
      yield* scan;
      assert.lengthOf(orchestration.sent, 0);
      worker.archivedAt = null;
      yield* restart.plan(worker.id, failed.runId);
      const continued = yield* record(3, "julio", "Done.", false);
      continues(failed.runId, continued.runId, { status: "running", completedAt: null });
      yield* restart.settle;
      yield* scan;
      assert.lengthOf(orchestration.sent, 0);
      const entry = orchestration.workerRuns.get(continued.runId)!;
      entry.run = { ...entry.run, status: "completed", completedAt: yield* DateTime.now };
      yield* stage(continued);
      yield* bots.handleMilestone(continued);
      yield* scan;
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        [`bot-wake:run:${continued.runId}:${leader.id}`],
      );
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "a continuation retry written just as its wait expires is followed, and only its end wakes",
  () => {
    const { orchestration, leader, worker, record, continues, stage } = setupWorker();
    worker.pendingBackgroundTasks = [];
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const restart = yield* restartContinuations;
      const sql = yield* SqlClient;
      const scan = bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
      const cut = yield* record(1, "julio", "Working on it.", true, "cancelled");
      yield* restart.plan(worker.id, cut.runId);
      yield* bots.handleMilestone(cut);
      const failed = yield* record(2, "julio", "", false);
      continues(cut.runId, failed.runId, { status: "failed", startedAt: null });
      yield* restart.settle;
      const continued = yield* record(3, "julio", "Done.", false);
      yield* TestClock.adjust("3 minutes");
      // The late retry wins: after the scan read no retry, it is written, runs and starts its
      // run, before the scan's own write takes the retry's place.
      yield* sql.unsafe(`
        CREATE TEMP TRIGGER retry_wins BEFORE INSERT ON orchestration_v2_effect_outbox
        WHEN NEW.command_id = 'command:nuko-continuation-retry-withdrawn:${failed.runId}'
        BEGIN
          INSERT INTO orchestration_v2_effect_outbox (effect_id, command_id, thread_id,
            effect_type, payload_json, status, attempt_count, available_at, created_at,
            updated_at, completed_at)
          VALUES (NEW.effect_id, 'command:restart-continuation-retry:${failed.runId}',
            NEW.thread_id, NEW.effect_type, NEW.payload_json, 'succeeded', 1, NEW.available_at,
            NEW.created_at, NEW.updated_at, NEW.created_at);
        END
      `);
      const stops = orchestration.stops;
      const stopped = stops.has.bind(stops);
      stops.has = (runId) => {
        if (
          runId === failed.runId &&
          orchestration.workerRuns.get(continued.runId)?.run.status !== "running"
        )
          continues(failed.runId, continued.runId, { status: "running", completedAt: null });
        return stopped(runId);
      };
      yield* scan;
      assert.lengthOf(orchestration.sent, 0, "the work goes on in the retried continuation");
      const entry = orchestration.workerRuns.get(continued.runId)!;
      entry.run = { ...entry.run, status: "completed", completedAt: yield* DateTime.now };
      yield* stage(continued);
      yield* bots.handleMilestone(continued);
      yield* scan;
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        [`bot-wake:run:${continued.runId}:${leader.id}`],
      );
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "a Stop on a worker's background work after its turn completed tells the Bot the turn was cancelled",
  () => {
    const { orchestration, leader, worker, record } = setupWorker();
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      // Turn 1 completed while its subagent still worked, so its end is held.
      const held = yield* record(1, "monitor");
      yield* bots.handleMilestone(held);
      assert.lengthOf(orchestration.sent, 0);
      // A person presses Stop: it lands on the completed turn and ends the subagent.
      orchestration.stops.add(held.runId);
      worker.pendingBackgroundTasks = [];
      yield* bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        [`bot-wake:run:${held.runId}:${leader.id}`],
      );
      assert.include(orchestration.sent[0]!.text, "turn cancelled.");
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "a completed turn's held end tells turn interrupted when a restart cut background work it awaited and continuing is off",
  () => {
    const { orchestration, leader, worker, record } = setupWorker();
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const held = yield* record(1, "monitor");
      yield* bots.handleMilestone(held);
      // The restart ends the subagent and records it. Nothing plans a continuation.
      worker.pendingBackgroundTasks = [];
      const entry = orchestration.workerRuns.get(held.runId)!;
      entry.run = {
        ...entry.run,
        restartCancelledBackgroundWork: [{ kind: "subagent", label: "review" }],
      };
      yield* bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        [`bot-wake:run:${held.runId}:${leader.id}`],
      );
      assert.include(orchestration.sent[0]!.text, "turn interrupted.");
    }).pipe(provideBots(orchestration));
  },
);

it.effect("a watch added while Nuko continues a cut turn hears where the work ended", () => {
  const { orchestration, worker, record } = setupWorker();
  const observer = orchestration.addThread("observer-during-wait", { botConfig: bot });
  worker.pendingBackgroundTasks = [];
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    const restart = yield* restartContinuations;
    const cut = yield* record(1, "julio", "Working on it.", true, "cancelled");
    yield* restart.plan(worker.id, cut.runId);
    yield* bots.handleMilestone(cut);
    yield* TestClock.adjust("1 minute");
    yield* bots.addWatch(observer.id, { threadId: worker.id, reason: "manual" });
    // Recovery declines to continue the turn.
    yield* restart.settle;
    yield* bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
    const told = orchestration.sent.filter(({ threadId }) => threadId === observer.id);
    assert.deepStrictEqual(
      told.map(({ commandId }) => commandId),
      [`bot-wake:run:${cut.runId}:${observer.id}`],
    );
    assert.include(told[0]!.text, "turn interrupted.");
    assert.deepStrictEqual(yield* bots.watches(observer.id), []);
  }).pipe(provideBots(orchestration));
});

it.effect(
  "a turn that failed while a later turn already runs wakes no Bot, and the later turn's end wakes once",
  () => {
    const { orchestration, leader, worker, record, stage } = setupWorker();
    worker.pendingBackgroundTasks = [];
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const failedTurn = yield* record(1, "julio", "It broke.", true, "cancelled");
      const entry = orchestration.workerRuns.get(failedTurn.runId)!;
      entry.run = { ...entry.run, status: "failed" };
      // Julio already sent the worker another message, which runs.
      const later = yield* record(2, "julio", "Fixed.", false);
      const laterEntry = orchestration.workerRuns.get(later.runId)!;
      laterEntry.run = { ...laterEntry.run, status: "running", completedAt: null };
      worker.activeRunId = later.runId;
      yield* bots.handleMilestone({ ...failedTurn, outcome: "failed" });
      yield* bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
      assert.lengthOf(orchestration.sent, 0);
      laterEntry.run = { ...laterEntry.run, status: "completed", completedAt: yield* DateTime.now };
      worker.activeRunId = null;
      yield* stage(later);
      yield* bots.handleMilestone(later);
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        [`bot-wake:run:${later.runId}:${leader.id}`],
      );
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "a cut turn of a thread no Bot watches keeps its end staged, so a watch added during the wait hears it",
  () => {
    const { orchestration, worker, record } = setupWorker();
    const observer = orchestration.addThread("observer-unled", { botConfig: bot });
    worker.groupedUnderThreadId = null;
    worker.pendingBackgroundTasks = [];
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const restart = yield* restartContinuations;
      const cut = yield* record(1, "julio", "Working on it.", true, "cancelled");
      yield* restart.plan(worker.id, cut.runId);
      // Nobody leads or watches the thread when its cut turn settles.
      yield* bots.handleMilestone(cut);
      yield* TestClock.adjust("1 minute");
      yield* bots.addWatch(observer.id, { threadId: worker.id, reason: "manual" });
      yield* restart.settle;
      yield* bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        [`bot-wake:run:${cut.runId}:${observer.id}`],
      );
      assert.include(orchestration.sent[0]!.text, "turn interrupted.");
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "a Stop on a completed turn's background work wakes no Bot until that work has stopped",
  () => {
    const { orchestration, leader, worker, record } = setupWorker();
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const scan = bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
      const held = yield* record(1, "monitor");
      yield* bots.handleMilestone(held);
      // The Stop is recorded on the completed turn; its subagent has not stopped yet.
      orchestration.stops.add(held.runId);
      yield* scan;
      assert.lengthOf(orchestration.sent, 0);
      worker.pendingBackgroundTasks = [];
      yield* scan;
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        [`bot-wake:run:${held.runId}:${leader.id}`],
      );
      assert.include(orchestration.sent[0]!.text, "turn cancelled.");
    }).pipe(provideBots(orchestration));
  },
);

it.effect("a later turn a restart cut replaces a held end, and only that turn's end wakes", () => {
  const { orchestration, leader, worker, record } = setupWorker();
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    const restart = yield* restartContinuations;
    const settle = (event: MilestoneEvent) => bots.handleMilestone(event, true);
    // Run 1 completed while its subagent worked; run 2 was running when the restart cut it.
    yield* bots.handleMilestone(yield* record(1, "monitor"));
    worker.pendingBackgroundTasks = [];
    const cut = yield* record(2, "julio", "Working on it.", true, "cancelled");
    yield* restart.plan(worker.id, cut.runId);
    yield* bots.handleMilestone(cut);
    yield* bots.recoverWorkerEnds(settle);
    assert.lengthOf(orchestration.sent, 0, "Nuko may still continue run 2");
    // Nuko gave up on run 2. Run 1 is never told as finished.
    yield* restart.settle;
    yield* bots.recoverWorkerEnds(settle);
    yield* bots.recoverWorkerEnds(settle);
    assert.deepStrictEqual(
      orchestration.sent.map(({ commandId }) => commandId),
      [`bot-wake:run:${cut.runId}:${leader.id}`],
    );
    assert.include(orchestration.sent[0]!.text, "turn interrupted.");
  }).pipe(provideBots(orchestration));
});

it.effect("the reactor delivers the end when the delegated task's turn item completes", () => {
  const { orchestration, worker, record } = setupWorker();
  return Effect.gen(function* () {
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const delivered = yield* Deferred.make<void>();
    const bots = yield* BotService.BotService;
    const held = yield* record(1, "monitor");
    yield* bots.handleMilestone(held);
    assert.lengthOf(orchestration.sent, 0);
    const reactorLayer = BotWake.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          orchestration.layer,
          MilestoneHub.layer,
          Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.fromQueue(events) }),
        ),
      ),
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* (yield* BotWake.BotWakeReactor).start();
        // Let the startup check see the occupied worker before delivering the live event.
        yield* TestClock.adjust(0);
        assert.lengthOf(orchestration.sent, 0);
        orchestration.onSend.notify = Deferred.succeed(delivered, undefined).pipe(Effect.asVoid);
        worker.pendingBackgroundTasks = [];
        const now = yield* DateTime.now;
        const taskId = NodeId.make("delegated-review");
        const driver = ProviderDriverKind.make("codex");
        yield* Queue.offer(events, {
          id: EventId.make("delegated-review-completed"),
          type: "turn-item.updated",
          threadId: worker.id,
          runId: held.runId,
          nodeId: taskId,
          driver,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("delegated-review-item"),
            type: "subagent",
            status: "completed",
            origin: "app_owned",
            subagentId: taskId,
            childThreadId: ThreadId.make("review-thread"),
            threadId: worker.id,
            runId: held.runId,
            nodeId: taskId,
            driver,
            providerInstanceId: model.instanceId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            title: "Review the change",
            prompt: "Review the change",
            result: "Review complete",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });
        yield* Deferred.await(delivered);
        assert.lengthOf(orchestration.sent, 1);
        assert.include(orchestration.sent[0]!.text, "turn completed.");
      }).pipe(Effect.provide(reactorLayer)),
    );
  }).pipe(provideBots(orchestration));
});

it.effect(
  "the reactor retries a held end whose wake failed and delivers it once, without a restart",
  () => {
    const { orchestration, leader, worker, record } = setupWorker();
    worker.pendingBackgroundTasks = [];
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const reactorLayer = BotWake.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            orchestration.layer,
            MilestoneHub.layer,
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
          ),
        ),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* BotWake.BotWakeReactor).start();
          yield* TestClock.adjust(0);
          orchestration.onSend.failures = 1;
          const ended = yield* record(1, "julio");
          yield* bots.handleMilestone(ended);
          assert.lengthOf(orchestration.sent, 0, "the live wake failed");
          // The failed wake stays queued, and the 5 s loop sends it again.
          yield* TestClock.adjust("10 seconds");
          assert.deepStrictEqual(
            orchestration.sent.map(({ commandId }) => commandId),
            [`bot-wake:run:${ended.runId}:${leader.id}`],
          );
          yield* TestClock.adjust("2 minutes");
          assert.lengthOf(orchestration.sent, 1, "delivered once");
        }).pipe(Effect.provide(reactorLayer)),
      );
    }).pipe(provideBots(orchestration));
  },
);

const restartTestServices = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-bot-recovery-",
}).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect(
  "startup skips three inherited finished runs and wakes once for a committed completion without a milestone",
  () => {
    const orchestration = makeOrchestration();
    const source = orchestration.addThread("handoff-source");
    const group = [
      source,
      orchestration.addThread("handoff-first", { groupedUnderThreadId: source.id }),
      orchestration.addThread("handoff-second", { groupedUnderThreadId: source.id }),
    ];
    const runtime = botLayer(orchestration);
    return Effect.gen(function* () {
      const sql = yield* SqlClient;
      const completed = (threadId: ThreadId, ordinal: number, time: number) => {
        const id = RunId.make(`${threadId}-run-${ordinal}`);
        const now = DateTime.makeUnsafe(time);
        orchestration.workerRuns.set(id, {
          threadId,
          run: {
            id,
            ordinal,
            status: "completed",
            providerInstanceId: model.instanceId,
            userMessageId: MessageId.make(`${id}-start`),
            startedAt: now,
            completedAt: now,
          },
          messages: [],
        });
        return id;
      };
      for (const thread of group) thread.latestRunId = completed(thread.id, 1, 1_000);
      const { threadId: botId } = yield* BotService.BotService.pipe(
        Effect.flatMap((bots) => bots.start({ threadId: source.id })),
        Effect.provide(runtime),
      );
      const recover = BotService.BotService.pipe(
        Effect.flatMap((bots) =>
          bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true)),
        ),
        Effect.provide(Layer.fresh(runtime)),
      );
      yield* recover;
      assert.lengthOf(orchestration.sent, 0);

      source.latestRunId = completed(source.id, 2, 3_000);
      const run = {
        ...orchestration.workerRuns.get(source.latestRunId)!.run,
        threadId: source.id,
      } as OrchestrationV2Run;
      yield* nukoStageWorkerEnds(sql, [
        {
          sequence: 2,
          commandId: null,
          event: {
            type: "run.updated",
            id: EventId.make("before-publication"),
            runId: run.id,
            threadId: source.id,
            occurredAt: run.completedAt!,
            payload: run,
          },
        },
      ]);
      yield* recover;
      yield* recover;
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        [`bot-wake:run:${source.latestRunId}:${botId}`],
      );
    }).pipe(Effect.provide(restartTestServices));
  },
);

it.effect(
  "the startup reactor marks recovered local open work ended before sending its one wake",
  () => {
    const { orchestration, leader, worker, record } = setupWorker();
    const runtime = OpenWork.layer.pipe(Layer.provideMerge(botLayer(orchestration)));
    return Effect.gen(function* () {
      const sql = yield* SqlClient;
      const store = makeOpenWorkStore(sql);
      const held = yield* record(1, "monitor");
      yield* ensureOpenWorkTable(sql);
      yield* store.open(
        {
          id: "offline-item",
          botThreadId: leader.id,
          environmentId: "",
          threadId: worker.id,
          runId: held.runId,
          title: worker.title,
          machine: null,
          byJulio: 0,
          at: held.occurredAt,
        },
        "assignment",
      );
      yield* BotService.BotService.pipe(
        Effect.flatMap((bots) => bots.handleMilestone(held)),
        Effect.provide(botLayer(orchestration)),
      );
      worker.pendingBackgroundTasks = [];
      yield* Effect.scoped(
        Effect.gen(function* () {
          const actual = yield* OpenWork.OpenWork;
          const delivered = yield* Deferred.make<void>();
          let recovered = false;
          orchestration.onSend.notify = Deferred.succeed(delivered, undefined).pipe(Effect.asVoid);
          const reactorLayer = BotWake.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                orchestration.layer,
                MilestoneHub.layer,
                Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
                Layer.succeed(OpenWork.OpenWork, {
                  ...actual,
                  onMilestone: (event) =>
                    actual.onMilestone(event).pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          recovered =
                            event.type === "thread.run_settled" && event.runId === held.runId;
                        }),
                      ),
                    ),
                }),
              ),
            ),
          );
          yield* BotWake.BotWakeReactor.pipe(
            Effect.flatMap((reactor) => reactor.start()),
            Effect.provide(reactorLayer),
          );
          yield* Deferred.await(delivered);
          assert.isTrue(recovered);
          assert.strictEqual((yield* store.byId("offline-item"))?.state, "ended");
          assert.lengthOf(orchestration.sent, 1);
        }),
      ).pipe(Effect.provide(runtime));
    }).pipe(Effect.provide(restartTestServices));
  },
);

it.effect(
  "a delegated task update before its run delivery marker cannot announce completion",
  () => {
    const { orchestration, leader, worker, record } = setupWorker();
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const held = yield* record(1, "monitor");
      yield* bots.handleMilestone(held);
      const at = yield* DateTime.now;
      const taskId = NodeId.make("detached-review");
      const driver = ProviderDriverKind.make("codex");
      const task: OrchestrationV2Subagent = {
        id: taskId,
        origin: "app_owned",
        createdBy: "agent",
        threadId: worker.id,
        runId: held.runId,
        parentNodeId: taskId,
        driver,
        providerInstanceId: model.instanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Review the change",
        title: null,
        model: null,
        status: "completed",
        result: "Review complete",
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        completionDelivery: { state: "claimed", observedByRunId: null },
      };
      worker.pendingBackgroundTasks = [];
      orchestration.subagents.set(worker.id, [task]);
      const recover = (event: OrchestrationV2DomainEvent) =>
        bots
          .settledAfterBackgroundWork(event)
          .pipe(
            Effect.flatMap((candidate) =>
              candidate === undefined ? Effect.void : bots.handleMilestone(candidate, true),
            ),
          );
      yield* recover({
        id: EventId.make("delegated-result"),
        type: "subagent.updated",
        threadId: worker.id,
        runId: held.runId,
        nodeId: taskId,
        driver,
        occurredAt: at,
        payload: task,
      });
      // A separate terminal card or provider update can also reach the reactor before the run marker.
      yield* recover({
        type: "provider-thread.updated",
        threadId: worker.id,
      } as OrchestrationV2DomainEvent);
      assert.lengthOf(orchestration.sent, 0);
      const parent = orchestration.workerRuns.get(held.runId)!;
      const marked: OrchestrationV2Run = {
        ...parent.run,
        threadId: worker.id,
        modelSelection: model,
        providerThreadId: null,
        rootNodeId: null,
        activeAttemptId: null,
        requestedAt: at,
        checkpointId: null,
        contextHandoffId: null,
        delegatedCompletion: {
          disposition: "open" as const,
          nextGeneration: 2,
          delivery: {
            generation: 1,
            messageId: MessageId.make("review-delivery"),
            taskIds: [taskId],
          },
        },
      };
      orchestration.workerRuns.set(held.runId, { ...parent, run: marked });
      yield* recover({
        id: EventId.make("delegated-delivery-reserved"),
        type: "run.updated",
        threadId: worker.id,
        runId: held.runId,
        occurredAt: at,
        payload: marked,
      });
      const result = yield* record(2, "monitor");
      yield* bots.handleMilestone(result);
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        [`bot-wake:run:${result.runId}:${leader.id}`],
      );
    }).pipe(provideBots(orchestration));
  },
);

const releaseWorkerEnd = (bots: BotService.BotService["Service"], threadId: ThreadId) =>
  bots
    .settledAfterBackgroundWork({
      type: "provider-thread.updated",
      threadId,
    } as OrchestrationV2DomainEvent)
    .pipe(
      Effect.flatMap((event) =>
        event === undefined ? Effect.void : bots.handleMilestone(event, true),
      ),
    );

const recoverEnds = (bots: BotService.BotService["Service"]) =>
  bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));

it.effect.each(["live event", "restart"] as const)(
  "a grouped worker with a pruned join receives one held end via %s",
  (release) => {
    const { orchestration, leader, worker, record } = setupWorker();
    const layer = botLayer(orchestration).pipe(Layer.provideMerge(SqlitePersistence.layerConfig));
    return Effect.gen(function* () {
      const hold = Effect.gen(function* () {
        const sql = yield* SqlClient;
        yield* sql`
        INSERT INTO orchestration_events
          (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind,
            payload_json, metadata_json, application_event_version)
        VALUES
          ('join', 'thread', ${worker.id}, 1, 'thread.metadata-updated',
           '1970-01-01T00:00:00.000Z', 'server', json_object('groupedUnderThreadId', ${leader.id}), '{}', 2)
      `;
        yield* TestClock.adjust("2 days");
        yield* sql`DELETE FROM orchestration_events WHERE event_id = 'join'`;
        const bots = yield* BotService.BotService;
        const end = yield* record(1, "monitor");
        yield* bots.handleMilestone(end);
        assert.strictEqual((yield* makeWorkerHeldEnds(sql).get(worker.id))?.held, 1);
        assert.lengthOf(orchestration.sent, 0);
        worker.pendingBackgroundTasks = [];
        if (release === "live event") yield* releaseWorkerEnd(bots, worker.id);
      });
      yield* hold.pipe(Effect.provide(layer));
      yield* Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        const sql = yield* SqlClient;
        yield* recoverEnds(bots);
        yield* releaseWorkerEnd(bots, worker.id);
        assert.lengthOf(orchestration.sent, 1);
        assert.strictEqual(orchestration.sent[0]?.threadId, leader.id);
        assert.isUndefined(yield* makeWorkerHeldEnds(sql).get(worker.id));
      }).pipe(Effect.provide(Layer.fresh(layer)));
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-held-end-db-" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
  },
);

it.effect("a Bot takes over a kept-open shell run and receives its end once", () => {
  const { orchestration, worker, record } = setupWorker();
  worker.groupedUnderThreadId = null;
  worker.pendingBackgroundTasks = [{ taskId: "shell", kind: "command", awaited: true }];
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    yield* bots.handleMilestone(yield* record(1, "monitor"));
    assert.lengthOf(orchestration.sent, 0);
    const { threadId } = yield* bots.start({ threadId: worker.id });
    worker.pendingBackgroundTasks = [];
    yield* releaseWorkerEnd(bots, worker.id);
    yield* recoverEnds(bots);
    assert.deepStrictEqual(
      orchestration.sent.map((message) => message.threadId),
      [threadId],
    );
  }).pipe(provideBots(orchestration));
});

it.effect(
  "a run delivered under B produces zero startup wakes after moving from A to B and back",
  () => {
    const { orchestration, leader: a, worker, record } = setupWorker();
    const b = orchestration.addThread("another-bot", { botConfig: bot });
    const layer = botLayer(orchestration);
    worker.pendingBackgroundTasks = [];
    return Effect.gen(function* () {
      worker.groupedUnderThreadId = b.id;
      yield* Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        yield* bots.handleMilestone(yield* record(1, "monitor"));
      }).pipe(Effect.provide(layer));
      worker.groupedUnderThreadId = a.id;
      yield* BotService.BotService.pipe(
        Effect.flatMap(recoverEnds),
        Effect.provide(Layer.fresh(layer)),
      );
      assert.deepStrictEqual(
        orchestration.sent.map((message) => message.threadId),
        [b.id],
      );
    }).pipe(Effect.provide(restartTestServices));
  },
);

it.effect.each([false, true])(
  "a new local watch waits for a real end, added during hold: %s",
  (held) => {
    const { orchestration, leader, worker, record } = setupWorker();
    worker.groupedUnderThreadId = null;
    if (!held) worker.pendingBackgroundTasks = [];
    const layer = botLayer(orchestration);
    return Effect.gen(function* () {
      const previous = yield* record(1, "monitor", "", held);
      yield* Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        if (held) yield* bots.handleMilestone(previous);
        yield* TestClock.adjust("1 second");
        yield* bots.addWatch(leader.id, { threadId: worker.id, reason: "manual" });
      }).pipe(Effect.provide(layer));
      yield* Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        yield* recoverEnds(bots);
        yield* releaseWorkerEnd(bots, worker.id);
        assert.lengthOf(orchestration.sent, 0);
        assert.lengthOf(yield* bots.watches(leader.id), 1);
        worker.pendingBackgroundTasks = [];
        if (held) yield* releaseWorkerEnd(bots, worker.id);
        else yield* bots.handleMilestone(yield* record(2, "monitor"));
        assert.lengthOf(orchestration.sent, 1);
        assert.lengthOf(yield* bots.watches(leader.id), 0);
      }).pipe(Effect.provide(Layer.fresh(layer)));
    }).pipe(Effect.provide(restartTestServices));
  },
);

const completionTask = (
  worker: ThreadId,
  runId: RunId,
  at: DateTime.Utc,
  status: OrchestrationV2Subagent["status"],
  state: "pending" | "claimed",
): OrchestrationV2Subagent => ({
  id: NodeId.make("review"),
  origin: "app_owned",
  createdBy: "agent",
  threadId: worker,
  runId,
  parentNodeId: NodeId.make("review"),
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: model.instanceId,
  providerThreadId: null,
  childThreadId: ThreadId.make("child"),
  nativeTaskRef: null,
  prompt: "Review the change",
  title: null,
  model: null,
  status,
  result: "Review result",
  startedAt: at,
  completedAt: at,
  updatedAt: at,
  completionWake: "settled_only",
  completionDelivery: { state, observedByRunId: null },
});

it.effect(
  "restart releases a claimed delegated result with a marker and no delivery run after its grace period",
  () => {
    const { orchestration, worker, record } = setupWorker();
    const layer = botLayer(orchestration);
    return Effect.gen(function* () {
      const end = yield* record(1, "monitor");
      const file = orchestration.workerRuns.get(end.runId)!;
      const task = completionTask(
        worker.id,
        end.runId,
        yield* DateTime.now,
        "completed",
        "claimed",
      );
      orchestration.subagents.set(worker.id, [task]);
      orchestration.workerRuns.set(end.runId, {
        ...file,
        run: {
          ...file.run,
          delegatedCompletion: {
            disposition: "open",
            nextGeneration: 2,
            delivery: {
              generation: 1,
              messageId: MessageId.make("reserved-not-delivered"),
              taskIds: [task.id],
            },
          },
        },
      });
      worker.pendingBackgroundTasks = [];
      yield* BotService.BotService.pipe(
        Effect.flatMap((bots) => bots.handleMilestone(end)),
        Effect.provide(layer),
      );
      yield* TestClock.adjust("1 millis");
      yield* Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        yield* recoverEnds(bots);
        assert.lengthOf(orchestration.sent, 0);
        yield* TestClock.adjust("30 seconds");
        yield* bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true), "retry");
        yield* recoverEnds(bots);
        assert.lengthOf(orchestration.sent, 1);
      }).pipe(Effect.provide(Layer.fresh(layer)));
    }).pipe(Effect.provide(restartTestServices));
  },
);

it.effect(
  "a delivery held in the queue after its provider is disabled releases the worker end with one wake",
  () => {
    const { orchestration, leader, worker, record } = setupWorker();
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      worker.pendingBackgroundTasks = [];
      const owner = yield* record(1, "monitor");
      const task = completionTask(
        worker.id,
        owner.runId,
        yield* DateTime.now,
        "completed",
        "claimed",
      );
      orchestration.subagents.set(worker.id, [task]);
      const ownerFile = orchestration.workerRuns.get(owner.runId)!;
      const messageId = MessageId.make("disabled-delivery");
      orchestration.workerRuns.set(owner.runId, {
        ...ownerFile,
        run: {
          ...ownerFile.run,
          delegatedCompletion: {
            disposition: "open",
            nextGeneration: 2,
            delivery: { generation: 1, messageId, taskIds: [task.id] },
          },
        },
      });
      const queued: OrchestrationV2Run = {
        ...(ownerFile.run as OrchestrationV2Run),
        id: RunId.make("run:disabled-delivery"),
        ordinal: 2,
        status: "queued",
        userMessageId: messageId,
        startedAt: null,
        completedAt: null,
      };
      const queue = (run: OrchestrationV2Run) =>
        orchestration.workerRuns.set(run.id, {
          threadId: worker.id,
          run,
          messages: [
            {
              id: messageId,
              runId: run.id,
              role: "user",
              delegatedCompletion: { parentRunId: owner.runId, taskIds: [task.id], generation: 1 },
            },
          ],
        });
      queue(queued);
      yield* bots.handleMilestone(owner);
      assert.lengthOf(orchestration.sent, 0, "a queued delivery holds the end");

      const held = { ...queued, queueHeld: true };
      queue(held);
      const candidate = yield* bots.settledAfterBackgroundWork({
        id: EventId.make("delivery-queue-held"),
        type: "run.updated",
        threadId: worker.id,
        runId: held.id,
        occurredAt: yield* DateTime.now,
        payload: held,
      });
      if (candidate !== undefined) yield* bots.handleMilestone(candidate, true);
      const wakes = [`bot-wake:run:${owner.runId}:${leader.id}`];
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        wakes,
      );
      yield* releaseWorkerEnd(bots, worker.id);
      yield* recoverEnds(bots);
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        wakes,
      );
    }).pipe(provideBots(orchestration));
  },
);

it.effect("a rolled-back run's reserved delivery does not hold a later worker end", () => {
  const { orchestration, leader, worker, record } = setupWorker();
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    const sql = yield* SqlClient;
    worker.pendingBackgroundTasks = [];
    yield* TestClock.adjust("1 second");
    const rolledBack = yield* record(1, "monitor", "", false);
    const file = orchestration.workerRuns.get(rolledBack.runId)!;
    const delegatedCompletion = {
      disposition: "open" as const,
      nextGeneration: 2,
      delivery: { generation: 1, messageId: MessageId.make("no-run"), taskIds: [] as NodeId[] },
    };
    const task = completionTask(
      worker.id,
      rolledBack.runId,
      yield* DateTime.now,
      "completed",
      "claimed",
    );
    delegatedCompletion.delivery.taskIds.push(task.id);
    orchestration.subagents.set(worker.id, [task]);
    orchestration.workerRuns.set(rolledBack.runId, {
      ...file,
      run: { ...file.run, status: "rolled_back", delegatedCompletion },
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES (${rolledBack.runId}, ${worker.id}, 1, 'codex', 'rolled_back',
        ${rolledBack.occurredAt}, ${rolledBack.occurredAt}, ${JSON.stringify({ delegatedCompletion })})
    `;
    const end = yield* record(2, "monitor");
    yield* bots.handleMilestone(end);
    assert.deepStrictEqual(
      orchestration.sent.map(({ commandId }) => commandId),
      [`bot-wake:run:${end.runId}:${leader.id}`],
    );
  }).pipe(provideBots(orchestration));
});

it.effect.each([
  { outcome: "completed", status: "completed" },
  { outcome: "failed", status: "failed" },
  { outcome: "timed out", status: "failed" },
  { outcome: "deleted", status: "cancelled" },
] as const)(
  "an unread settled-only delegate that $outcome during the turn does not hold the shell end",
  ({ outcome, status }) => {
    const { orchestration, worker, record } = setupWorker();
    worker.pendingBackgroundTasks = [{ taskId: "shell", kind: "command", awaited: true }];
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const taskAt = yield* DateTime.now;
      yield* TestClock.adjust("1 second");
      const end = yield* record(1, "monitor");
      const task = completionTask(worker.id, end.runId, taskAt, status, "pending");
      if (outcome === "deleted")
        orchestration.addThread("child").deletedAt = DateTime.formatIso(taskAt);
      orchestration.subagents.set(worker.id, [task]);
      yield* bots.handleMilestone(end);
      assert.lengthOf(orchestration.sent, 0);
      worker.pendingBackgroundTasks = [];
      yield* releaseWorkerEnd(bots, worker.id);
      yield* recoverEnds(bots);
      assert.lengthOf(orchestration.sent, 1);
    }).pipe(provideBots(orchestration));
  },
);

it.effect.each(["mailbox steer", "sibling follow-up", "slow live offer"] as const)(
  "holds the worker end until delegated delivery settles via %s",
  (scenario) => {
    const { orchestration, leader, worker, record } = setupWorker();
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const sql = yield* SqlClient;
      worker.pendingBackgroundTasks = [];
      yield* TestClock.adjust("1 second");
      worker.activeRunId = RunId.make("run:worker-1");
      const taskAt = yield* DateTime.now;
      const owner = yield* record(1, "monitor");
      const first = completionTask(worker.id, owner.runId, taskAt, "completed", "claimed");
      const second = { ...first, id: NodeId.make("sibling") };
      const initial = orchestration.workerRuns.get(owner.runId)!;
      const delivery = (taskId: NodeId, generation: number) => ({
        disposition: "open" as const,
        nextGeneration: generation + 1,
        delivery: {
          generation,
          messageId: MessageId.make(`delivery-${generation}`),
          taskIds: [taskId],
        },
      });
      const message = (runId: RunId, taskId: NodeId, generation: number) => ({
        id: MessageId.make(`delivery-${generation}`),
        runId,
        role: "user" as const,
        delegatedCompletion: { parentRunId: owner.runId, taskIds: [taskId], generation },
      });
      const reserve = Effect.fnUntraced(function* (taskId: NodeId, generation: number) {
        const delegatedCompletion = delivery(taskId, generation);
        orchestration.workerRuns.set(owner.runId, {
          ...initial,
          run: { ...initial.run, delegatedCompletion },
          messages: scenario === "mailbox steer" ? [message(owner.runId, taskId, generation)] : [],
        });
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES (${owner.runId}, ${worker.id}, 1, 'claude', 'completed',
            ${owner.occurredAt}, ${owner.occurredAt}, ${JSON.stringify({ delegatedCompletion })})
          ON CONFLICT(run_id) DO UPDATE SET payload_json = excluded.payload_json
        `;
      });
      const complete = Effect.fnUntraced(function* (
        ordinal: number,
        taskId: NodeId,
        generation: number,
      ) {
        const event = yield* record(ordinal, "monitor");
        const file = orchestration.workerRuns.get(event.runId)!;
        const input = message(event.runId, taskId, generation);
        orchestration.workerRuns.set(event.runId, {
          ...file,
          run: { ...file.run, userMessageId: input.id },
          messages: [input],
        });
        return event;
      });

      const earlierTask =
        scenario === "sibling follow-up"
          ? {
              ...second,
              completedAt: DateTime.makeUnsafe(0),
              completionDelivery: { state: "pending" as const, observedByRunId: null },
            }
          : { ...first, completionWake: "always" as const };
      orchestration.subagents.set(
        worker.id,
        scenario === "sibling follow-up" ? [first, earlierTask] : [earlierTask],
      );
      yield* reserve(first.id, 1);
      worker.activeRunId = null;
      yield* bots.handleMilestone(owner);
      assert.lengthOf(orchestration.sent, 0, "the spawning run must stay held");

      if (scenario === "slow live offer") {
        yield* TestClock.adjust("40 seconds");
        yield* bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true), "retry");
        yield* releaseWorkerEnd(bots, worker.id);
        assert.lengthOf(orchestration.sent, 0, "a live dispatch can still accept the offer");
      }

      const firstDelivery = yield* complete(2, first.id, 1);
      if (scenario === "sibling follow-up") {
        orchestration.subagents.set(worker.id, [
          {
            ...first,
            completionDelivery: { state: "delivered", observedByRunId: firstDelivery.runId },
          },
          second,
        ]);
        yield* reserve(second.id, 2);
        yield* bots.handleMilestone(firstDelivery);
        assert.lengthOf(orchestration.sent, 0, "D2 is reserved on the original run");
      }

      orchestration.subagents.set(worker.id, []);
      orchestration.workerRuns.set(owner.runId, {
        ...initial,
        run: {
          ...initial.run,
          delegatedCompletion: { disposition: "open", nextGeneration: 3, delivery: null },
        },
      });
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${owner.runId}`;
      const final =
        scenario === "sibling follow-up" ? yield* complete(3, second.id, 2) : firstDelivery;
      yield* bots.handleMilestone(final);
      yield* releaseWorkerEnd(bots, worker.id);
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        [`bot-wake:run:${final.runId}:${leader.id}`],
      );
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "background release before the completion milestone changes open work once and wakes once",
  () => {
    const { orchestration, leader, worker, record } = setupWorker();
    const runtime = OpenWork.layer.pipe(Layer.provideMerge(botLayer(orchestration)));
    return Effect.gen(function* () {
      const sql = yield* SqlClient;
      const store = makeOpenWorkStore(sql);
      const completion = yield* record(1, "monitor");
      yield* ensureOpenWorkTable(sql);
      yield* store.open(
        {
          id: "release-first",
          botThreadId: leader.id,
          environmentId: "",
          threadId: worker.id,
          runId: completion.runId,
          title: worker.title,
          machine: null,
          byJulio: 0,
          at: completion.occurredAt,
        },
        "assignment",
      );
      yield* sql`CREATE TEMP TABLE settlement_count (item TEXT)`;
      yield* sql`
      CREATE TEMP TRIGGER count_settlement AFTER UPDATE OF state ON nuko_open_work
      WHEN NEW.state = 'ended'
      BEGIN INSERT INTO settlement_count VALUES (NEW.id); END
    `;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const actual = yield* OpenWork.OpenWork;
          const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
          const delivered = yield* Deferred.make<void>();
          const observedBoth = yield* Deferred.make<void>();
          orchestration.onSend.notify = Deferred.succeed(delivered, undefined).pipe(Effect.asVoid);
          let calls = 0;
          const reactorLayer = BotWake.layer.pipe(
            Layer.provideMerge(MilestoneHub.layer),
            Layer.provide(
              Layer.mergeAll(
                orchestration.layer,
                Layer.mock(Orchestrator.OrchestratorV2)({
                  streamDomainEvents: Stream.fromQueue(events),
                }),
                Layer.succeed(OpenWork.OpenWork, {
                  ...actual,
                  onMilestone: (event) =>
                    actual
                      .onMilestone(event)
                      .pipe(
                        Effect.andThen(
                          Effect.suspend(() =>
                            ++calls === 2 ? Deferred.succeed(observedBoth, undefined) : Effect.void,
                          ),
                        ),
                        Effect.asVoid,
                      ),
                }),
              ),
            ),
          );
          yield* Effect.gen(function* () {
            const hub = yield* MilestoneHub.MilestoneHub;
            yield* (yield* BotWake.BotWakeReactor).start();
            yield* TestClock.adjust(0);
            assert.lengthOf(orchestration.sent, 0);
            worker.pendingBackgroundTasks = [];
            yield* Queue.offer(events, {
              type: "provider-thread.updated",
              threadId: worker.id,
            } as OrchestrationV2DomainEvent);
            yield* Deferred.await(delivered);
            assert.strictEqual((yield* store.byId("release-first"))?.state, "ended");
            yield* hub.publish(completion);
            yield* Deferred.await(observedBoth);
            assert.deepStrictEqual(yield* sql`SELECT item FROM settlement_count`, [
              { item: "release-first" },
            ]);
            assert.lengthOf(orchestration.sent, 1);
          }).pipe(Effect.provide(reactorLayer));
        }),
      ).pipe(Effect.provide(runtime));
    }).pipe(Effect.provide(restartTestServices));
  },
);

it.effect(
  "a worker's first still-working reply wakes no turn and reaches the Bot with its end",
  () => {
    const { orchestration, leader, worker, record } = setupWorker();
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.handleMilestone(
        yield* record(1, leader.id, "PR #111 is open, waiting on review."),
      );
      yield* TestClock.adjust("11 minutes");
      yield* bots.flushWorkerReplies();
      assert.lengthOf(orchestration.sent, 0);

      worker.pendingBackgroundTasks = [];
      yield* bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
      assert.lengthOf(orchestration.sent, 1);
      assert.include(
        orchestration.sent[0]!.text,
        "Earlier reply in run 1. It replied to your message.",
      );
    }).pipe(provideBots(orchestration));
  },
);

it.effect("a worker's first reply that asks a question still wakes the Bot", () => {
  const { orchestration, leader, record } = setupWorker();
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    yield* bots.handleMilestone(
      yield* record(1, leader.id, "The PR is open.\nShould I also bump the version?"),
    );
    assert.lengthOf(orchestration.sent, 1);
    assert.include(orchestration.sent[0]!.text, "It replied to your message.");
  }).pipe(provideBots(orchestration));
});

it.effect("ten wakes inside the batch window start one Bot turn", () => {
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread("thread:batch-bot", { botConfig: bot });
  const workers = Array.from({ length: 10 }, (_, n) =>
    orchestration.addThread(`thread:batch-worker-${n}`, { groupedUnderThreadId: leader.id }),
  );
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    for (const [n, worker] of workers.entries()) {
      yield* bots.handleMilestone(yield* completeFixtureMilestone(`batch-${n}`, worker.id));
      yield* TestClock.adjust("1 second");
    }
    yield* bots.flushWakeBatches();
    assert.lengthOf(orchestration.sent, 0);

    yield* TestClock.adjust("6 seconds");
    yield* bots.flushWakeBatches();
    assert.lengthOf(orchestration.sent, 1);
    assert.include(orchestration.sent[0]!.text, "10 updates arrived together");
    for (const worker of workers) assert.include(orchestration.sent[0]!.text, worker.id);

    // A repeat of a sent wake is not queued again.
    yield* bots.handleMilestone(yield* completeFixtureMilestone("batch-0", workers[0]!.id));
    yield* TestClock.adjust("1 minute");
    yield* bots.flushWakeBatches();
    assert.lengthOf(orchestration.sent, 1);
  }).pipe(provideBots(orchestration, 15_000));
});

it.effect("a worker's question skips the batch window and takes the waiting wakes along", () => {
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread("thread:urgent-bot", { botConfig: bot });
  orchestration.addThread("thread:urgent-done", { groupedUnderThreadId: leader.id });
  orchestration.addThread("thread:urgent-ask", { groupedUnderThreadId: leader.id });
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    yield* bots.handleMilestone(
      yield* completeFixtureMilestone("urgent-done", ThreadId.make("thread:urgent-done")),
    );
    assert.lengthOf(orchestration.sent, 0);
    yield* bots.handleMilestone(
      milestone("urgent-ask", { threadId: "thread:urgent-ask", type: "thread.needs_input" }),
    );
    assert.lengthOf(orchestration.sent, 1);
    assert.include(orchestration.sent[0]!.text, "2 updates arrived together");
    assert.include(orchestration.sent[0]!.text, "waits for an approval");
  }).pipe(provideBots(orchestration, 15_000));
});

it.effect("wakes a restart caught inside the batch window are sent after it", () => {
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread("thread:restart-bot", { botConfig: bot });
  orchestration.addThread("thread:restart-worker", { groupedUnderThreadId: leader.id });
  const layer = botLayer(orchestration, 15_000);
  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.handleMilestone(
        yield* completeFixtureMilestone("restart-done", ThreadId.make("thread:restart-worker")),
      );
      assert.lengthOf(orchestration.sent, 0);
    }).pipe(Effect.provide(layer));
    yield* Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* TestClock.adjust("20 seconds");
      yield* bots.flushWakeBatches();
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        [`bot-wake:run:run:restart-done:${leader.id}`],
      );
    }).pipe(Effect.provide(Layer.fresh(layer)));
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-batch-restart-" }).pipe(
        Layer.provideMerge(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, SqlitePersistence.layerMemory),
        ),
      ),
    ),
  );
});

it.effect("a batch watch wakes once when all its workers finish, and at once on a failure", () => {
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread("thread:batch-watch-bot", { botConfig: bot });
  const workers = ["a", "b", "c", "d"].map((name) =>
    orchestration.addThread(`thread:batch-watch-${name}`, { groupedUnderThreadId: leader.id }),
  );
  const home = EnvironmentId.make("env:here");
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    yield* bots.watchBatch(
      leader.id,
      workers.slice(0, 3).map((worker) => ({ environmentId: home, threadId: worker.id })),
    );
    yield* bots.handleMilestone(yield* completeFixtureMilestone("bw-a", workers[0]!.id));
    yield* bots.handleMilestone(yield* completeFixtureMilestone("bw-b", workers[1]!.id));
    // A worker outside the batch still wakes on its own.
    yield* bots.handleMilestone(yield* completeFixtureMilestone("bw-d", workers[3]!.id));
    assert.deepStrictEqual(
      orchestration.sent.map(({ commandId }) => commandId),
      [`bot-wake:run:run:bw-d:${leader.id}`],
    );
    yield* bots.handleMilestone(yield* completeFixtureMilestone("bw-c", workers[2]!.id));
    assert.lengthOf(orchestration.sent, 2);
    assert.include(orchestration.sent[1]!.text, "3 updates arrived together");

    // A failed worker lets the held ends out with its own. Past ten minutes, an earlier end of
    // the same worker no longer counts as this batch's.
    yield* TestClock.adjust("11 minutes");
    yield* bots.watchBatch(
      leader.id,
      workers.slice(0, 2).map((worker) => ({ environmentId: home, threadId: worker.id })),
    );
    yield* bots.handleMilestone(yield* completeFixtureMilestone("bw-a2", workers[0]!.id));
    assert.lengthOf(orchestration.sent, 2);
    yield* bots.handleMilestone(yield* completeFixtureMilestone("bw-b2", workers[1]!.id, "failed"));
    assert.lengthOf(orchestration.sent, 3);
    assert.include(orchestration.sent[2]!.text, "2 updates arrived together");
  }).pipe(provideBots(orchestration));
});

it.effect("a batch watch lets its held ends out after nine minutes", () => {
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread("thread:batch-cap-bot", { botConfig: bot });
  const done = orchestration.addThread("thread:batch-cap-done", {
    groupedUnderThreadId: leader.id,
  });
  const slow = orchestration.addThread("thread:batch-cap-slow", {
    groupedUnderThreadId: leader.id,
  });
  const home = EnvironmentId.make("env:here");
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    yield* bots.watchBatch(leader.id, [
      { environmentId: home, threadId: done.id },
      { environmentId: home, threadId: slow.id },
    ]);
    yield* bots.handleMilestone(yield* completeFixtureMilestone("cap-done", done.id));
    yield* TestClock.adjust("8 minutes");
    yield* bots.flushWakeBatches();
    assert.lengthOf(orchestration.sent, 0);
    yield* TestClock.adjust("2 minutes");
    yield* bots.flushWakeBatches();
    assert.deepStrictEqual(
      orchestration.sent.map(({ commandId }) => commandId),
      [`bot-wake:run:run:cap-done:${leader.id}`],
    );
  }).pipe(provideBots(orchestration));
});

it.effect("a refused batch goes out one wake at a time and holds back nothing", () => {
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread("thread:refused-bot", { botConfig: bot });
  orchestration.addThread("thread:refused-a", { groupedUnderThreadId: leader.id });
  orchestration.addThread("thread:refused-b", { groupedUnderThreadId: leader.id });
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    yield* bots.handleMilestone(
      yield* completeFixtureMilestone("refused-a", ThreadId.make("thread:refused-a")),
    );
    yield* bots.handleMilestone(
      yield* completeFixtureMilestone("refused-b", ThreadId.make("thread:refused-b")),
    );
    orchestration.onSend.failures = 1;
    yield* TestClock.adjust("20 seconds");
    yield* bots.flushWakeBatches();
    assert.deepStrictEqual(
      orchestration.sent.map(({ commandId }) => commandId),
      [`bot-wake:run:run:refused-a:${leader.id}`, `bot-wake:run:run:refused-b:${leader.id}`],
    );
    // A source repeating a sent wake a week later sends nothing.
    yield* TestClock.adjust("8 days");
    yield* bots.handleMilestone(
      yield* completeFixtureMilestone("refused-a", ThreadId.make("thread:refused-a")),
    );
    yield* TestClock.adjust("20 seconds");
    yield* bots.flushWakeBatches();
    assert.lengthOf(orchestration.sent, 2);
  }).pipe(provideBots(orchestration, 15_000));
});

it.effect("a first reply with a question mid-line wakes the Bot without the batch window", () => {
  const { orchestration, leader, record } = setupWorker();
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    yield* bots.handleMilestone(
      yield* record(1, leader.id, "Which branch should I use? I'll wait for your answer."),
    );
    assert.lengthOf(orchestration.sent, 1);
  }).pipe(provideBots(orchestration, 15_000));
});

it.effect("a worker that ended before its batch watch began counts as done", () => {
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread("thread:early-bot", { botConfig: bot });
  const fast = orchestration.addThread("thread:early-fast", { groupedUnderThreadId: leader.id });
  const slow = orchestration.addThread("thread:early-slow", { groupedUnderThreadId: leader.id });
  const home = EnvironmentId.make("env:here");
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    yield* bots.handleMilestone(yield* completeFixtureMilestone("early-fast", fast.id));
    yield* bots.watchBatch(leader.id, [
      { environmentId: home, threadId: fast.id },
      { environmentId: home, threadId: slow.id },
    ]);
    yield* bots.handleMilestone(yield* completeFixtureMilestone("early-slow", slow.id));
    assert.deepStrictEqual(
      orchestration.sent.map(({ commandId }) => commandId),
      [`bot-wake:run:run:early-fast:${leader.id}`, `bot-wake:run:run:early-slow:${leader.id}`],
    );
  }).pipe(provideBots(orchestration));
});

it.effect("a linked worker's stop lets its batch's held ends out at once", () => {
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread("thread:stop-bot", { botConfig: bot });
  const remote = EnvironmentId.make("env:remote");
  const [done, stopped] = [ThreadId.make("remote-done"), ThreadId.make("remote-stopped")];
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    for (const threadId of [done, stopped])
      yield* bots.addWatch(leader.id, { environmentId: remote, threadId, reason: "launched" });
    yield* bots.watchBatch(leader.id, [
      { environmentId: remote, threadId: done },
      { environmentId: remote, threadId: stopped },
    ]);
    const linked = (threadId: ThreadId, outcome: "completed" | "cancelled", ends: boolean) =>
      bots.wakeLinkedWorker({
        botThreadId: leader.id,
        target: { environmentId: remote, threadId },
        key: `linked:${threadId}:${outcome}`,
        text: `Watch update. Linked worker's turn ${outcome} (threadId "${threadId}").`,
        notification: { source: { kind: "system" }, outcome, summary: `turn ${outcome}` },
        ends: ends ? [{ environmentId: remote, threadId }] : [],
        subject: { environmentId: remote, threadId },
        ...(ends ? { worker: { environmentId: remote, threadId, phase: "end" as const } } : {}),
      });
    yield* linked(done, "completed", true);
    assert.lengthOf(orchestration.sent, 0);
    yield* linked(stopped, "cancelled", false);
    assert.lengthOf(orchestration.sent, 1);
    assert.include(orchestration.sent[0]!.text, "2 updates arrived together");
  }).pipe(provideBots(orchestration, 15_000));
});

it.effect("a batch-watched worker that ends its turn on a question wakes the Bot at once", () => {
  const { orchestration, leader, worker, record } = setupWorker();
  worker.pendingBackgroundTasks = [];
  const other = orchestration.addThread("thread:asking-other", { groupedUnderThreadId: leader.id });
  const home = EnvironmentId.make("env:here");
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    yield* bots.watchBatch(leader.id, [
      { environmentId: home, threadId: worker.id },
      { environmentId: home, threadId: other.id },
    ]);
    yield* bots.handleMilestone(yield* record(2, "julio", "Tests pass. Should I merge it?"));
    assert.lengthOf(orchestration.sent, 1);
  }).pipe(provideBots(orchestration, 15_000));
});

it.effect("a reused local worker that runs again is not done by its earlier end", () => {
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread("thread:reuse-bot", { botConfig: bot });
  const reused = orchestration.addThread("thread:reuse-a", { groupedUnderThreadId: leader.id });
  const other = orchestration.addThread("thread:reuse-b", { groupedUnderThreadId: leader.id });
  const home = EnvironmentId.make("env:here");
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    yield* bots.handleMilestone(yield* completeFixtureMilestone("reuse-a1", reused.id));
    assert.lengthOf(orchestration.sent, 1);
    reused.activeRunId = RunId.make("run:reuse-a2");
    yield* bots.watchBatch(leader.id, [
      { environmentId: home, threadId: reused.id },
      { environmentId: home, threadId: other.id },
    ]);
    yield* bots.handleMilestone(yield* completeFixtureMilestone("reuse-b", other.id));
    assert.lengthOf(orchestration.sent, 1, "the other worker's end waits for the reused one");
    reused.activeRunId = null;
    yield* bots.handleMilestone(yield* completeFixtureMilestone("reuse-a2", reused.id));
    assert.lengthOf(orchestration.sent, 2);
    assert.include(orchestration.sent[1]!.text, "2 updates arrived together");
  }).pipe(provideBots(orchestration));
});

it.effect("a later stop of a worker already counted done lets its held end out", () => {
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread("thread:redo-bot", { botConfig: bot });
  const first = orchestration.addThread("thread:redo-a", { groupedUnderThreadId: leader.id });
  const slow = orchestration.addThread("thread:redo-b", { groupedUnderThreadId: leader.id });
  const home = EnvironmentId.make("env:here");
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    yield* bots.watchBatch(leader.id, [
      { environmentId: home, threadId: first.id },
      { environmentId: home, threadId: slow.id },
    ]);
    yield* bots.handleMilestone(yield* completeFixtureMilestone("redo-a1", first.id));
    assert.lengthOf(orchestration.sent, 0);
    yield* bots.handleMilestone(yield* completeFixtureMilestone("redo-a2", first.id, "cancelled"));
    assert.lengthOf(orchestration.sent, 1);
    assert.include(orchestration.sent[0]!.text, "2 updates arrived together");
  }).pipe(provideBots(orchestration, 15_000));
});
