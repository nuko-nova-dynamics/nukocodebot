import { makeBotWakeBatch } from "../nuko/botWakeBatch.ts";
import { nukoStageWorkerEnds } from "../nuko/workerHeldEnds.ts";
import { SqlClient } from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Queue from "effect/Queue";
import * as Deferred from "effect/Deferred";
import * as Stream from "effect/Stream";
import {
  EventId,
  NodeId,
  ProviderDriverKind,
  ProviderSessionId,
  RuntimeRequestId,
  TurnItemId,
} from "@t3tools/contracts";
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
import * as TestClock from "effect/testing/TestClock";
import { nukoBotThreadReadParams } from "../nuko/botThreadRead.ts";
import { restartContinuations } from "../nuko/restartContinuation.testkit.ts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as BotService from "./BotService.ts";
import { botLayer, makeOrchestration, model, provideBots } from "./BotTestkit.ts";
import { beforeEach } from "vite-plus/test";
import { setNukoOwner } from "../nuko/owner.ts";

// These tests assert the text Julio's installs get.
beforeEach(() => setNukoOwner({ name: "Julio", pronouns: "he" }));

const bot = { enabled: true, muteChildren: false } as const;

const milestone = (
  id: string,
  fields:
    | {
        readonly threadId: string;
        readonly type?: "thread.run_settled" | "thread.needs_input";
        readonly requestId?: RuntimeRequestId;
        readonly kind?: "approval" | "user_input";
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
        requestId: fields.requestId ?? (`request:${id}` as never),
        kind: fields.kind ?? "approval",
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
const setupWorker = (leaderTitle?: string) => {
  const key = fixtureId++;
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread(`bot-local-progress-${key}`, {
    botConfig: bot,
    ...(leaderTitle === undefined ? {} : { title: leaderTitle }),
  });
  const worker = orchestration.addThread(`worker-local-progress-${key}`, {
    groupedUnderThreadId: leader.id,
    pendingBackgroundTasks: [{ taskId: "review", kind: "subagent" }],
  });
  const recorded = new Map<RunId, OrchestrationV2Run>();
  const record = Effect.fn("test.recordWorkerRun")(function* (
    ordinal: number,
    origin: "julio" | "monitor" | "delegated" | ThreadId,
    text = "The build still has work to do.",
    staged = true,
    /** How the turn ended. A restart that cuts a turn ends it as cancelled. */
    outcome: "completed" | "failed" | "cancelled" | "interrupted" = "completed",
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
            : origin === "delegated"
              ? {
                  delegatedCompletion: {
                    parentRunId: RunId.make("worker-1"),
                    generation: ordinal,
                    taskIds: [NodeId.make(`task-${ordinal}`)],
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

it.effect.each([
  ["a successful idle compaction", "agent", "server", "beforeCacheExpires", "completed", false, 0],
  ["a failed idle compaction run", "agent", "server", "beforeCacheExpires", "failed", false, 1],
  ["a completed run whose compaction failed", "agent", "server", undefined, "completed", true, 1],
  ["a /compact someone typed", "user", "web", undefined, "completed", false, 1],
] as const)(
  "after a routine's quiet result, only real work wakes its Bot: %s",
  ([, createdBy, creationSource, idleCompaction, outcome, failedItem, wakes]) => {
    const { orchestration, leader, worker, record, stage } = setupWorker();
    worker.pendingBackgroundTasks = [];
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const sql = yield* SqlClient;
      const routine = yield* record(1, "monitor", "NOTHING TO REPORT");
      // The routine layer took this end; the compaction after it is a separate turn.
      yield* bots.forgetWorkerEnd(worker.id, routine.runId);
      yield* bots.addWatch(leader.id, { threadId: worker.id, reason: "manual" });
      yield* TestClock.adjust("1 minute");
      const compact = yield* record(2, "julio", "", false, outcome);
      const run = orchestration.workerRuns.get(compact.runId)!.run;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${run.userMessageId}, ${worker.id}, ${run.id}, 'user', 0,
          ${compact.occurredAt}, ${compact.occurredAt},
          ${JSON.stringify({ createdBy, creationSource, idleCompaction, text: "/compact", attachments: [] })})
      `;
      if (failedItem)
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items
            (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
          VALUES ('compaction-item', ${worker.id}, ${run.id}, 1, 'compaction', 'failed',
            ${compact.occurredAt}, '{}')
        `;
      yield* stage(compact);
      yield* bots.handleMilestone(compact);
      assert.lengthOf(orchestration.sent, wakes);
      // Housekeeping does not end the watch either.
      assert.lengthOf(yield* bots.watches(leader.id), wakes === 0 ? 1 : 0);
    }).pipe(provideBots(orchestration));
  },
);

it.effect.each([
  [
    "new comments on a watched PR with a queued wake while the worker runs other work",
    "#506: new comments",
    "running-with-wake",
    0,
  ],
  [
    "new comments on two watched PRs with a queued wake while it runs",
    "#506: new comments; #508: new comments",
    "running-two-prs",
    0,
  ],
  [
    "new comments whose prior turn ended while the wake run is queued",
    "#506: new comments",
    "ended-after-with-wake",
    0,
  ],
  [
    "new comments on a watched PR that started the worker's turn",
    "#506: new comments",
    "started-by-wake",
    0,
  ],
  [
    "new comments while the worker runs unrelated work with no wake run",
    "#506: new comments",
    "running-no-wake",
    1,
  ],
  [
    "new comments while the worker is idle with no wake run",
    "#506: new comments",
    "ended-before",
    1,
  ],
  [
    "failed checks while the worker runs",
    "#506: checks failed, new comments",
    "running-with-wake",
    1,
  ],
] as const)(
  "pull request news wakes the Bot unless the watched worker has an active or queued wake handling it: %s",
  ([, summary, worker, wakes]) => {
    const { orchestration, worker: thread, record } = setupWorker();
    thread.pendingBackgroundTasks = [];
    const watchedPr = (number: number) => ({
      host: "github.com",
      repository: "nuko-nova-dynamics/nuko",
      number,
      url: `https://github.com/nuko-nova-dynamics/nuko/pull/${number}`,
      source: "created" as const,
      linkedAt: "2026-11-19T23:00:00.000Z",
      watch: {
        startedAt: "2026-11-19T23:00:00.000Z",
        headSha: null,
        failedChecks: [],
        passed: false,
        passedChecks: [],
        remarksThrough: "2026-11-19T23:55:00.000Z",
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      },
      snapshot: {
        state: "open" as const,
        title: `PR #${number}`,
        headBranch: `pr-${number}`,
        baseBranch: "main",
        isDraft: false,
        updatedAt: "2026-11-19T23:55:00.000Z",
        syncedAt: "2026-11-19T23:55:00.000Z",
        reviewDecision: null,
        checksState: "passing" as const,
        mergeability: "mergeable" as const,
      },
      stack: null,
    });
    thread.pullRequests =
      worker === "running-two-prs" ? [watchedPr(506), watchedPr(508)] : [watchedPr(506)];
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const wakeMessage = MessageId.make("message:pr-watch:fixture");
      const base = milestone(`pr.watch_wake:${wakeMessage}`, { threadId: thread.id });
      const arrived = DateTime.makeUnsafe(base.occurredAt);
      const other = yield* record(1, "julio", "", false);
      const entry = orchestration.workerRuns.get(other.runId)!;
      const isRunningOther =
        worker === "running-with-wake" ||
        worker === "running-two-prs" ||
        worker === "running-no-wake";
      entry.run = {
        ...entry.run,
        status: isRunningOther || worker === "started-by-wake" ? "running" : "completed",
        startedAt: DateTime.subtract(arrived, { minutes: 1 }),
        completedAt:
          worker === "ended-after-with-wake"
            ? DateTime.add(arrived, { seconds: 1 })
            : worker === "ended-before"
              ? DateTime.subtract(arrived, { seconds: 1 })
              : null,
        ...(worker === "started-by-wake" ? { userMessageId: wakeMessage } : {}),
      };
      entry.messages = [
        ...entry.messages,
        { id: wakeMessage, text: '- 1 new comment:\n  - reviewer: "Small nit"' },
      ];
      if (
        worker === "running-with-wake" ||
        worker === "running-two-prs" ||
        worker === "ended-after-with-wake"
      ) {
        const wakeRunId = RunId.make(`run:wake:${other.runId}`);
        orchestration.workerRuns.set(wakeRunId, {
          threadId: thread.id,
          run: {
            ...entry.run,
            id: wakeRunId,
            ordinal: 2,
            status: "queued",
            userMessageId: wakeMessage,
            startedAt: null,
            completedAt: null,
          },
          messages: [],
        });
      }
      thread.activeRunId = isRunningOther || worker === "started-by-wake" ? other.runId : null;
      const event = {
        ...base,
        actor: { type: "system", label: "pull request watch" },
        type: "pr.watch_wake",
        threadId: thread.id,
        pullRequests:
          worker === "running-two-prs"
            ? [
                { host: "github.com", repository: "nuko-nova-dynamics/nuko", number: 506 },
                { host: "github.com", repository: "nuko-nova-dynamics/nuko", number: 508 },
              ]
            : [{ host: "github.com", repository: "nuko-nova-dynamics/nuko", number: 506 }],
        outcome: "updated",
        summary,
        watchEnded: false,
      } as MilestoneEvent;
      yield* bots.handleMilestone(event);
      assert.lengthOf(orchestration.sent, wakes);
    }).pipe(provideBots(orchestration));
  },
);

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
  "a still-working lead's delegated-completion turn wakes only its owning Bot when it needs action and holds pure progress",
  () => {
    const { orchestration, leader, worker, record } = setupWorker("Nico");
    const observer = orchestration.addThread("other-bot-delegated", {
      title: "Observer",
      botConfig: bot,
    });
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.addWatch(observer.id, { threadId: worker.id, reason: "manual" });
      yield* TestClock.adjust("10 seconds");
      // Pure progress on a subagent completion stays silent.
      yield* bots.handleMilestone(
        yield* record(
          1,
          "delegated",
          "PR 4 is merged. Still waiting on PR 2, PR 3 and PR 7. This isn't the final report.",
        ),
      );
      assert.lengthOf(orchestration.sent, 0);

      // A time-limited sign-in relay addressed to Nico wakes Nico at once (without a '?')
      // and does not wake an unrelated manual observer.
      yield* TestClock.adjust("10 seconds");
      yield* bots.handleMilestone(
        yield* record(
          2,
          "delegated",
          "Nico, the Neon sign-in for boxes is ready. Please pass this to Julio:\nhttps://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fexample.test",
        ),
      );
      assert.lengthOf(orchestration.sent, 1);
      assert.strictEqual(orchestration.sent[0]!.threadId, leader.id);
      assert.include(orchestration.sent[0]!.text, "Read run 2");

      // Explicit NEEDS BOT: structural marker wakes Nico at once even past no cooldown.
      yield* TestClock.adjust("10 seconds");
      yield* bots.handleMilestone(
        yield* record(3, "delegated", "NEEDS BOT: Ready for Tailscale grant verification."),
      );
      assert.lengthOf(orchestration.sent, 2);
      assert.strictEqual(orchestration.sent[1]!.threadId, leader.id);
      assert.include(orchestration.sent[1]!.text, "Read run 3");

      // Julio-started reply addressed to the owning Bot wakes only the named Bot, keeping an
      // unrelated manual observer quiet (S5 + S9).
      yield* TestClock.adjust("10 seconds");
      yield* bots.handleMilestone(yield* record(4, "julio", "Nico, the report is ready."));
      assert.lengthOf(orchestration.sent, 3);
      assert.strictEqual(orchestration.sent[2]!.threadId, leader.id);
      assert.include(orchestration.sent[2]!.text, "Read run 4");
    }).pipe(provideBots(orchestration));
  },
);

// Dec 8 2026: the JWC Bot was woken 10 times in two hours by "replied and is still working"
// updates and acted on 2.
it.effect(
  "a still-working worker's later replies start no Bot turn; its end wakes once with the newest",
  () => {
    const { orchestration, leader, worker, record } = setupWorker();
    const observer = orchestration.addThread("other-bot", { botConfig: bot });
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.addWatch(observer.id, { threadId: worker.id, reason: "manual" });
      for (let n = 1; n <= 5; n += 1) {
        yield* TestClock.adjust("10 seconds");
        // A reply that asks something wakes at once.
        yield* bots.handleMilestone(
          yield* record(n, leader.id, n === 1 ? "Started. Which branch should I use?" : undefined),
        );
      }
      assert.lengthOf(orchestration.sent, 1);
      assert.include(orchestration.sent[0]!.text, "Read run 1");
      // Past the cooldown, the four "still working" replies still start no turn.
      yield* TestClock.adjust("11 minutes");
      yield* bots.flushWorkerReplies();
      assert.lengthOf(orchestration.sent, 1);

      // The end wakes both watching Bots once; only the one the worker replied to gets the reply.
      worker.pendingBackgroundTasks = [];
      yield* bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
      assert.deepStrictEqual(
        orchestration.sent.map(({ threadId }) => threadId).toSorted(),
        [leader.id, leader.id, observer.id].toSorted(),
      );
      const ends = orchestration.sent.slice(1);
      assert.isTrue(ends.every(({ text }) => text.includes("turn completed.")));
      const leaderEnd = ends.find(({ threadId }) => threadId === leader.id)!;
      assert.include(leaderEnd.text, "Earlier reply in run 5. It replied to your message.");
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
      // Only a reply that asks something is sent before the worker's end.
      yield* bots.handleMilestone(yield* record(1, "julio", "Which base should I use?"));
      assert.lengthOf(orchestration.sent, 0);
      note(2_000);
      leader.activeRunId = null;
      yield* bots.flushWorkerReplies(leader.id);
      assert.lengthOf(orchestration.sent, 0);
      yield* TestClock.adjust("2 seconds");
      yield* bots.handleMilestone(yield* record(2, "julio", "Should I rebase first?"));
      assert.lengthOf(orchestration.sent, 1);
      assert.include(orchestration.sent[0]!.text, "It replied to a message Julio typed");
    }).pipe(provideBots(orchestration));
  },
);

it.effect.each([
  { ends: "after", sends: "the question, then the quiet reply with the end" },
  { ends: "before", sends: "both with the end" },
] as const)(
  "a quiet reply held behind a question while the Bot reads, with the end $ends it is sent, wakes $sends",
  ({ ends }) => {
    const { orchestration, leader, worker, record } = setupWorker();
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const active = RunId.make("reading-worker");
      leader.activeRunId = active;
      nukoBotThreadReadParams(
        {
          environmentId: EnvironmentId.make("env:here"),
          thread: {
            threadId: leader.id,
            providerInstanceId: model.instanceId,
            providerSessionId: "test",
            bot: true,
          },
          nukoCallerRun: { id: active, enteredAt: 0 },
        },
        "t3_thread_read",
        { threadId: worker.id },
      );
      yield* TestClock.adjust("1 second");
      yield* bots.handleMilestone(yield* record(1, leader.id, "Which base should I use?"));
      yield* TestClock.adjust("1 second");
      yield* bots.handleMilestone(yield* record(2, leader.id, "Still running the review."));
      assert.lengthOf(orchestration.sent, 0);
      leader.activeRunId = null;
      if (ends === "after") {
        yield* bots.flushWorkerReplies(leader.id);
        assert.lengthOf(orchestration.sent, 1);
        assert.include(orchestration.sent[0]!.text, "Read run 1");
      }
      // The still-working reply waited behind the question and reaches the Bot with the end.
      worker.pendingBackgroundTasks = [];
      yield* bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
      const end = orchestration.sent.at(-1)!.text;
      assert.lengthOf(orchestration.sent, ends === "after" ? 2 : 1);
      assert.include(end, "Earlier reply in run 2. It replied to your message.");
      if (ends === "before") assert.include(end, "Earlier reply in run 1.");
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
  "the reactor puts the newest line of a running Bot turn's chat on the Bot, steers and sends included",
  () => {
    const orchestration = makeOrchestration();
    const runId = RunId.make("run:generoso-32");
    const generoso = orchestration.addThread("thread:generoso", {
      botConfig: {
        ...bot,
        messagedAt: "2026-12-06T03:32:00.000Z",
        messagePreview: "v7 is up, in two private versions.",
      },
      activeRunId: runId,
    });
    return Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const dispatched: Array<{ readonly threadId: ThreadId; readonly nukoBotChain?: unknown }> =
        [];
      const reactorLayer = BotWake.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            orchestration.layer,
            MilestoneHub.layer,
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(events),
              dispatch: (command) =>
                Effect.sync(() => {
                  if (command.type !== "thread.metadata.update") return;
                  dispatched.push(command);
                  const chatLine = command.nukoBotChain?.chatLine;
                  if (chatLine != null && generoso.botConfig !== null)
                    generoso.botConfig = { ...generoso.botConfig, chatLine };
                }) as never,
            }),
          ),
        ),
      );
      const reply: OrchestrationV2DomainEvent = {
        type: "message.updated",
        threadId: generoso.id,
        payload: {
          id: MessageId.make("reply"),
          threadId: generoso.id,
          runId,
          nodeId: null,
          role: "assistant",
          text: "No. It's profitable. The question is who pays for the engineering.",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          createdAt: DateTime.makeUnsafe("2026-12-06T03:50:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-06T03:50:00.000Z"),
        },
      } as unknown as OrchestrationV2DomainEvent;
      const julioSays = (
        id: string,
        at: string,
        text: string,
        fields: { readonly inputIntent?: string; readonly status?: string } = {},
      ): OrchestrationV2DomainEvent =>
        ({
          type: "turn-item.updated",
          threadId: generoso.id,
          payload: {
            id: TurnItemId.make(`item-${id}`),
            type: "user_message",
            messageId: MessageId.make(id),
            threadId: generoso.id,
            runId,
            nodeId: null,
            text,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            inputIntent: "steer",
            status: "completed",
            startedAt: DateTime.makeUnsafe(at),
            updatedAt: DateTime.makeUnsafe(at),
            ...fields,
          },
        }) as unknown as OrchestrationV2DomainEvent;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* BotWake.BotWakeReactor).start();
          // Run 32 still runs: its reply came, and Julio steered twice after it.
          yield* Queue.offerAll(events, [
            reply,
            julioSays(
              "steer-1",
              "2026-12-06T03:52:00.000Z",
              "so you are saying its not profitable",
            ),
            julioSays("steer-2", "2026-12-06T03:54:00.000Z", "ehhh sooo the issue here is…"),
            // A queued follow-up is not in the chat until its turn starts.
            julioSays("queued", "2026-12-06T03:55:00.000Z", "and after that, the pricing", {
              inputIntent: "queued_turn",
              status: "pending",
            }),
            // A late update of an older message does not replace the newer line.
            julioSays(
              "steer-1",
              "2026-12-06T03:52:00.000Z",
              "so you are saying its not profitable",
            ),
          ]);
          // Let the reactor take every event; each step finishes without waiting on a clock.
          for (let step = 0; step < 100; step += 1) yield* Effect.yieldNow;
          // The reply still becomes the hover's progress line; the list's line is Julio's steer.
          assert.deepStrictEqual(
            dispatched
              .map((command) => command.nukoBotChain)
              .filter((chain) => (chain as { chatLine?: unknown }).chatLine !== undefined),
            [
              {
                chatLine: {
                  at: "2026-12-06T03:52:00.000Z",
                  text: "so you are saying its not profitable",
                  byUser: true,
                },
              },
              {
                chatLine: {
                  at: "2026-12-06T03:54:00.000Z",
                  text: "ehhh sooo the issue here is…",
                  byUser: true,
                },
              },
            ],
          );
        }).pipe(Effect.provide(reactorLayer)),
      );
    }).pipe(provideBots(orchestration));
  },
);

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

it.effect("holds the worker end until delegated delivery settles", () => {
  const { orchestration, leader, worker, record } = setupWorker();
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    const sql = yield* SqlClient;
    worker.pendingBackgroundTasks = [];
    yield* TestClock.adjust("1 second");
    worker.activeRunId = RunId.make("run:worker-1");
    const taskAt = yield* DateTime.now;
    const owner = yield* record(1, "monitor");
    const taskId = NodeId.make("review");
    const task: OrchestrationV2Subagent = {
      id: taskId,
      origin: "app_owned",
      createdBy: "agent",
      threadId: worker.id,
      runId: owner.runId,
      parentNodeId: taskId,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: model.instanceId,
      providerThreadId: null,
      childThreadId: ThreadId.make("child"),
      nativeTaskRef: null,
      prompt: "Review the change",
      title: null,
      model: null,
      status: "completed",
      result: "Review result",
      startedAt: taskAt,
      completedAt: taskAt,
      updatedAt: taskAt,
      completionWake: "always",
      completionDelivery: { state: "claimed", observedByRunId: null },
    };
    const initial = orchestration.workerRuns.get(owner.runId)!;
    const delegatedCompletion = {
      disposition: "open" as const,
      nextGeneration: 2,
      delivery: { generation: 1, messageId: MessageId.make("delivery-1"), taskIds: [taskId] },
    };
    const deliveryMessage = (runId: RunId) => ({
      id: MessageId.make("delivery-1"),
      runId,
      role: "user" as const,
      delegatedCompletion: { parentRunId: owner.runId, taskIds: [taskId], generation: 1 },
    });
    orchestration.subagents.set(worker.id, [task]);
    orchestration.workerRuns.set(owner.runId, {
      ...initial,
      run: { ...initial.run, delegatedCompletion },
      messages: [deliveryMessage(owner.runId)],
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES (${owner.runId}, ${worker.id}, 1, 'claude', 'completed',
        ${owner.occurredAt}, ${owner.occurredAt}, ${JSON.stringify({ delegatedCompletion })})
    `;
    worker.activeRunId = null;
    yield* bots.handleMilestone(owner);
    assert.lengthOf(orchestration.sent, 0, "the spawning run must stay held");

    const final = yield* record(2, "monitor");
    const finalFile = orchestration.workerRuns.get(final.runId)!;
    const input = deliveryMessage(final.runId);
    orchestration.workerRuns.set(final.runId, {
      ...finalFile,
      run: { ...finalFile.run, userMessageId: input.id },
      messages: [input],
    });
    orchestration.subagents.set(worker.id, []);
    orchestration.workerRuns.set(owner.runId, {
      ...initial,
      run: {
        ...initial.run,
        delegatedCompletion: { disposition: "open", nextGeneration: 2, delivery: null },
      },
    });
    yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${owner.runId}`;
    yield* bots.handleMilestone(final);
    const released = yield* bots.settledAfterBackgroundWork({
      type: "provider-thread.updated",
      threadId: worker.id,
    } as OrchestrationV2DomainEvent);
    if (released !== undefined) yield* bots.handleMilestone(released, true);
    assert.deepStrictEqual(
      orchestration.sent.map(({ commandId }) => commandId),
      [`bot-wake:run:${final.runId}:${leader.id}`],
    );
  }).pipe(provideBots(orchestration));
});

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

it.effect(
  "BotWakeReactor leaves Claude plugin ui.ask prompts live while still releasing model questions",
  () => {
    const orchestration = makeOrchestration();
    const leader = orchestration.addThread("thread:plugin-ask-bot", { botConfig: bot });
    return Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const released: Array<RuntimeRequestId> = [];
      const modelReleased = yield* Deferred.make<void>();
      const pluginRequestId = RuntimeRequestId.make("req:plugin-secret-approval");
      const modelRequestId = RuntimeRequestId.make("req:model-question");
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      const sessionId = ProviderSessionId.make("session:plugin-ask-bot");
      const reactorLayer = BotWake.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            orchestration.layer,
            MilestoneHub.layer,
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(events),
              dispatch: (command) => {
                if (command.type === "runtime-request.release-to-message") {
                  released.push(command.requestId);
                  if (command.requestId === modelRequestId) {
                    return Deferred.succeed(modelReleased, undefined).pipe(
                      Effect.as({ sequence: 1 } as never),
                    );
                  }
                }
                return Effect.succeed({ sequence: 1 } as never);
              },
            }),
          ),
        ),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* BotWake.BotWakeReactor).start();
          yield* TestClock.adjust(0);
          const now = yield* DateTime.now;
          const pluginRef = {
            driver: claudeDriver,
            nativeId: "toolu_plugin_1ad489a73f364c85aab8a2d74d181dac",
            strength: "strong" as const,
          };
          const modelRef = {
            driver: claudeDriver,
            nativeId: "toolu_01MGB3Mp4nLQYi5evyn7ax56",
            strength: "strong" as const,
          };
          yield* Queue.offer(events, {
            id: EventId.make("plugin-ask-req"),
            type: "runtime-request.updated",
            threadId: leader.id,
            nodeId: NodeId.make("node:plugin-ask"),
            driver: claudeDriver,
            occurredAt: now,
            payload: {
              id: pluginRequestId,
              nodeId: NodeId.make("node:plugin-ask"),
              providerTurnId: null,
              nativeRequestRef: pluginRef,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "live", providerSessionId: sessionId },
              createdAt: now,
              resolvedAt: null,
            },
          });
          yield* Queue.offer(events, {
            id: EventId.make("plugin-ask-item"),
            type: "turn-item.updated",
            threadId: leader.id,
            nodeId: NodeId.make("node:plugin-ask"),
            driver: claudeDriver,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item:plugin-ask"),
              type: "user_input_request",
              threadId: leader.id,
              runId: null,
              nodeId: NodeId.make("node:plugin-ask"),
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: pluginRef,
              parentItemId: null,
              ordinal: 1,
              status: "waiting",
              title: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              requestId: pluginRequestId,
              questions: [
                {
                  id: "Let Claude use ELEVENLABS_API_KEY for this?",
                  header: "Secrets",
                  question: "Let Claude use ELEVENLABS_API_KEY for this?",
                  options: [
                    { label: "Always allow", description: "Always allow" },
                    { label: "Don't allow", description: "Don't allow" },
                  ],
                },
              ],
            },
          });
          yield* Queue.offer(events, {
            id: EventId.make("model-ask-req"),
            type: "runtime-request.updated",
            threadId: leader.id,
            nodeId: NodeId.make("node:model-ask"),
            driver: claudeDriver,
            occurredAt: now,
            payload: {
              id: modelRequestId,
              nodeId: NodeId.make("node:model-ask"),
              providerTurnId: null,
              nativeRequestRef: modelRef,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "live", providerSessionId: sessionId },
              createdAt: now,
              resolvedAt: null,
            },
          });
          yield* Deferred.await(modelReleased);
          assert.deepStrictEqual(released, [modelRequestId]);
        }).pipe(Effect.provide(reactorLayer)),
      );
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "tells a Bot to have the user answer a local worker's Claude plugin prompt on its card",
  () => {
    const orchestration = makeOrchestration();
    const bot = orchestration.addThread("thread:bot-plugin-worker", {
      botConfig: { enabled: true, muteChildren: false },
    });
    const worker = orchestration.addThread("thread:worker-plugin-ask", {
      lineage: { parentThreadId: bot.id },
      groupedUnderThreadId: bot.id,
    });
    const requestId = RuntimeRequestId.make("req:worker-plugin");
    const now = DateTime.nowUnsafe();
    orchestration.runtimeRequests.set(`${worker.id}:${requestId}`, {
      id: requestId,
      nodeId: NodeId.make("node:worker-plugin"),
      providerTurnId: null,
      nativeRequestRef: {
        driver: ProviderDriverKind.make("claudeAgent"),
        nativeId: "toolu_plugin_1ad489a73f364c85aab8a2d74d181dac",
        strength: "strong",
      },
      kind: "user_input",
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: ProviderSessionId.make("session:worker"),
      },
      createdAt: now,
      resolvedAt: null,
    });
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.addWatch(bot.id, { threadId: worker.id, reason: "launched" });
      yield* bots.handleMilestone(
        milestone("worker-plugin-ask", {
          threadId: worker.id,
          type: "thread.needs_input",
          requestId,
          kind: "user_input",
        }),
      );
      assert.lengthOf(orchestration.sent, 1);
      const wakeText = orchestration.sent[0]?.text ?? "";
      assert.include(wakeText, "user-only approval prompt");
      assert.include(wakeText, "cannot answer it with t3_pending_request");
      assert.include(wakeText, worker.id);
      assert.notInclude(wakeText, "and answer it, or ask the user first");
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "records wake_superseded avoided work when a still-working quiet progress reply skips waking the Bot",
  () => {
    const { orchestration, leader, worker, record } = setupWorker();
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const sql = yield* SqlClient;
      yield* bots.addWatch(leader.id, { threadId: worker.id, reason: "launched" });
      yield* bots.handleMilestone(yield* record(1, leader.id, "Still running tests, almost done."));
      assert.lengthOf(orchestration.sent, 0);

      const rows = yield* sql<{ readonly kind: string; readonly estimated_tokens_saved: number }>`
        SELECT kind, estimated_tokens_saved FROM nuko_rsi_avoided_work
        WHERE bot_thread_id = ${leader.id}
      `;
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0]?.kind, "wake_superseded");
      assert.isAbove(rows[0]?.estimated_tokens_saved ?? 0, 0);
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "records wake_coalesced and wake_superseded avoided work when flushWakes batches and supersedes wakes",
  () => {
    const orchestration = makeOrchestration();
    const leader = orchestration.addThread("bot-avoided-batch", { botConfig: bot });
    const env = EnvironmentId.make("env:here");
    const w1 = ThreadId.make("worker-avoided-1");
    const w2 = ThreadId.make("worker-avoided-2");
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const sql = yield* SqlClient;
      const batch = makeBotWakeBatch(sql);
      const now = Date.parse("2026-12-09T12:00:00.000Z");
      yield* TestClock.setTime(now);
      // Queue a supersedable stall alert for w1, then terminal ends for w1 and w2, all in one batch window.
      yield* batch.queue(
        leader.id,
        {
          key: "stall-w1",
          text: "Worker 1 stalled",
          notification: {
            source: { kind: "system" },
            outcome: "updated",
            summary: "Worker 1 stalled",
            detail: "Worker 1 stalled",
          },
        },
        now,
        undefined,
        undefined,
        { environmentId: env, threadId: w1 },
        true,
      );
      yield* batch.queue(
        leader.id,
        {
          key: "end-w1",
          text: "Worker 1 completed",
          notification: {
            source: { kind: "system" },
            outcome: "completed",
            summary: "Worker 1 completed",
            detail: "Worker 1 completed",
          },
        },
        now + 100,
        undefined,
        { environmentId: env, threadId: w1 },
      );
      // Deliver a terminal end for w2 urgently so flushWakes runs on all 3 queued wakes together.
      yield* bots.wakeLinkedLaunch({
        botThreadId: leader.id,
        key: "end-w2",
        text: "Worker 2 completed",
        notification: {
          source: { kind: "system" },
          outcome: "completed",
          summary: "Worker 2 completed",
          detail: "Worker 2 completed",
        },
        ends: [],
        urgent: true,
        worker: { environmentId: env, threadId: w2, phase: "end" },
      });
      assert.lengthOf(orchestration.sent, 1);

      const rows = yield* sql<{ readonly kind: string; readonly estimated_tokens_saved: number }>`
        SELECT kind, estimated_tokens_saved FROM nuko_rsi_avoided_work
        WHERE bot_thread_id = ${leader.id}
        ORDER BY kind ASC
      `;
      assert.deepStrictEqual(
        rows.map((r) => r.kind),
        ["wake_coalesced", "wake_superseded"],
      );
    }).pipe(provideBots(orchestration));
  },
);
