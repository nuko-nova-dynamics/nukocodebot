import * as SlowClock from "../../../testkit/slowClock.ts";
// oxlint-disable effecttsgo/node-builtin-import -- Temporary git repo fixtures for project-Bot heartbeat replay tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type MilestoneEvent, MilestoneId } from "@t3tools/contracts/milestones";
import {
  NUKO_HEARTBEAT_CHECKLIST,
  ROUTINE_NEEDS_OWNER_NOW,
} from "@t3tools/contracts/nuko/routines";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { ensureBotWakeBatch, makeBotWakeBatch } from "../botWakeBatch.ts";
import { dreamLaunchParts } from "../memory/dream.ts";
import {
  ensureMorningBriefTable,
  morningBriefRunText,
  recordBriefMailExtractionsFromRun,
  recordPendingBriefMailThreads,
} from "../morningBrief.ts";
import { ensureBotChatTables } from "../botChat/store.ts";
import { ensureOpenWorkTable, makeOpenWorkStore } from "../openWork/openWorkStore.ts";
import { loadBriefMailExtractionCache, type SentMailThread } from "../promises/sentMail.ts";
import { nukoWorkerHandlesPullRequestNews } from "../workerPullRequestNews.ts";
import { NukoGh } from "../pullRequests/github.ts";
import { attentionSignature } from "../routines/checklist.ts";
import {
  canSkipUnchangedHeartbeat,
  HEARTBEAT_UNCHANGED_SKIP_REASON,
  heartbeatSnapshotFingerprint,
  type HeartbeatSnapshot,
} from "../routines/heartbeat.ts";
import * as RoutineService from "../routines/RoutineService.ts";
import { botId, commandFor, makeRoutineWorld, model, scratch } from "../routines/RoutineTestkit.ts";
import { findRoutineOwner } from "../routines/routineStore.ts";
import { routineLaunches } from "../routines/routineTasks.ts";
import { shouldSkipVoiceCheck, VOICE_CHECK_INSUFFICIENT_PAIRS_REASON } from "../voice/check.ts";
import { readGithub } from "../watchers/sources.ts";

const runRoutine = <A, E>(
  world: ReturnType<typeof makeRoutineWorld>,
  body: Effect.Effect<
    A,
    E,
    RoutineService.RoutineService | ScheduledTaskService.ScheduledTaskService | SqlClient.SqlClient
  >,
) =>
  body.pipe(
    Effect.provide(world.layer),
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  );

const baseSnapshot = (overrides?: Partial<HeartbeatSnapshot>): HeartbeatSnapshot => ({
  at: "2026-12-08T10:00:00.000Z",
  today: "2026-12-08",
  openWork: [],
  openWorkHidden: 0,
  goals: [],
  projects: [],
  routines: [],
  lastHeartbeat: { kind: "nothing", text: "", at: "2026-12-08T09:00:00.000Z" },
  nuko: null,
  pullRequests: { open: [], total: 0 },
  ...overrides,
});

describe("Nuko deterministic pre-gates and wake deduplication", () => {
  it("fingerprints heartbeat snapshots stably across wall-clock ticks and invalidates on real state or day changes", () => {
    const first = heartbeatSnapshotFingerprint(
      baseSnapshot({ at: "2026-12-08T10:00:00.000Z" }),
      NUKO_HEARTBEAT_CHECKLIST,
    );
    const nextHour = heartbeatSnapshotFingerprint(
      baseSnapshot({
        at: "2026-12-08T11:00:00.000Z",
        lastHeartbeat: { kind: "nothing", text: "", at: "2026-12-08T10:00:00.000Z" },
      }),
      NUKO_HEARTBEAT_CHECKLIST,
    );
    assert.strictEqual(first, nextHour);

    // Day boundary change must invalidate so newly overdue goals wake immediately.
    const nextDay = heartbeatSnapshotFingerprint(
      baseSnapshot({ at: "2026-12-09T00:05:00.000Z", today: "2026-12-09" }),
      NUKO_HEARTBEAT_CHECKLIST,
    );
    assert.notStrictEqual(first, nextDay);

    // New PR or state change must invalidate.
    const prChanged = heartbeatSnapshotFingerprint(
      baseSnapshot({
        pullRequests: {
          total: 1,
          open: [
            {
              url: "https://github.com/acme/app/pull/42",
              title: "Fix deploy",
              repo: "acme/app",
              state: "blocked",
              why: "CI failing",
              updatedAt: "2026-12-08T10:15:00.000Z",
            },
          ],
        },
      }),
      NUKO_HEARTBEAT_CHECKLIST,
    );
    assert.notStrictEqual(first, prChanged);

    // Gate enforces all safety guards (manual, custom checklist, assigned projects, failure, PR error).
    assert.isTrue(
      canSkipUnchangedHeartbeat({
        isManual: false,
        checklistPrompt: NUKO_HEARTBEAT_CHECKLIST,
        isChief: true,
        hasProjects: false,
        lastHeartbeat: { kind: "nothing", text: "", at: "2026-12-08T09:00:00.000Z" },
        pullRequests: { open: [], total: 0 },
        previousHash: first,
        currentHash: nextHour,
      }),
    );
    assert.isFalse(
      canSkipUnchangedHeartbeat({
        isManual: false,
        checklistPrompt: NUKO_HEARTBEAT_CHECKLIST,
        isChief: true,
        hasProjects: true,
        lastHeartbeat: { kind: "nothing", text: "", at: "2026-12-08T09:00:00.000Z" },
        pullRequests: { open: [], total: 0 },
        previousHash: first,
        currentHash: nextHour,
      }),
    );
    assert.isFalse(
      canSkipUnchangedHeartbeat({
        isManual: true,
        checklistPrompt: NUKO_HEARTBEAT_CHECKLIST,
        isChief: true,
        hasProjects: true,
        lastHeartbeat: { kind: "nothing", text: "", at: "2026-12-08T09:00:00.000Z" },
        pullRequests: { open: [], total: 0 },
        previousHash: first,
        currentHash: nextHour,
      }),
    );
    assert.isFalse(
      canSkipUnchangedHeartbeat({
        isManual: false,
        checklistPrompt: "Custom checklist: check Stripe balance.",
        isChief: true,
        hasProjects: true,
        lastHeartbeat: { kind: "nothing", text: "", at: "2026-12-08T09:00:00.000Z" },
        pullRequests: { open: [], total: 0 },
        previousHash: first,
        currentHash: nextHour,
      }),
    );
    assert.isFalse(
      canSkipUnchangedHeartbeat({
        isManual: false,
        checklistPrompt: NUKO_HEARTBEAT_CHECKLIST,
        isChief: false,
        hasProjects: true,
        lastHeartbeat: { kind: "nothing", text: "", at: "2026-12-08T09:00:00.000Z" },
        pullRequests: null,
        previousHash: first,
        currentHash: nextHour,
      }),
    );
    // Never skip if the previous heartbeat reported a Gap: or worker list was truncated.
    assert.isFalse(
      canSkipUnchangedHeartbeat({
        isManual: false,
        checklistPrompt: NUKO_HEARTBEAT_CHECKLIST,
        isChief: true,
        hasProjects: false,
        lastHeartbeat: {
          kind: "attention",
          text: "Gap: could not reach GitHub API.",
          at: "2026-12-08T09:00:00.000Z",
        },
        pullRequests: { open: [], total: 0 },
        previousHash: first,
        currentHash: nextHour,
      }),
    );
    assert.isFalse(
      canSkipUnchangedHeartbeat({
        isManual: false,
        checklistPrompt: NUKO_HEARTBEAT_CHECKLIST,
        isChief: true,
        hasProjects: false,
        lastHeartbeat: { kind: "nothing", text: "", at: "2026-12-08T09:00:00.000Z" },
        pullRequests: { open: [], total: 0 },
        previousHash: first,
        currentHash: nextHour,
        workersTruncated: true,
      }),
    );
    assert.isFalse(
      canSkipUnchangedHeartbeat({
        isManual: false,
        checklistPrompt: NUKO_HEARTBEAT_CHECKLIST,
        isChief: true,
        hasProjects: false,
        lastHeartbeat: { kind: "failed", text: "timeout", at: "2026-12-08T09:00:00.000Z" },
        pullRequests: { open: [], total: 0 },
        previousHash: first,
        currentHash: nextHour,
      }),
    );
    assert.isFalse(
      canSkipUnchangedHeartbeat({
        isManual: false,
        checklistPrompt: NUKO_HEARTBEAT_CHECKLIST,
        isChief: true,
        hasProjects: true,
        lastHeartbeat: { kind: "nothing", text: "", at: "2026-12-08T09:00:00.000Z" },
        pullRequests: { error: "gh rate limited" },
        previousHash: first,
        currentHash: nextHour,
      }),
    );
  });

  it.effect(
    "skips unchanged scheduled heartbeats with zero LLM launches and wakes immediately when state changes",
    () => {
      const world = makeRoutineWorld();
      world.bot.botConfig = { enabled: true, muteChildren: false };
      return Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-08T12:00:00.000Z"));
        const routines = yield* RoutineService.RoutineService;
        const launches = yield* ThreadLaunchService.ThreadLaunchService;
        const sql = yield* SqlClient.SqlClient;
        yield* ensureOpenWorkTable(sql);
        yield* ensureBotChatTables(sql);
        const hb = yield* routines.save({ botThreadId: botId, kind: "heartbeat" }, { kind: "bot" });

        const fireScheduled = (tick: number) =>
          launches.launch({
            commandId: commandFor(hb.task.id, `${tick}:scheduled`),
            projectId: scratch,
            title: "Heartbeat",
            modelSelection: model,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            initialMessage: {
              messageId: MessageId.make(`hb-msg:${tick}`),
              scheduledTaskId: hb.task.id,
              text: NUKO_HEARTBEAT_CHECKLIST,
              attachments: [],
            },
            createdBy: "agent",
            creationSource: "server",
          });

        // Tick 1: first-ever scheduled heartbeat runs and commits lastHeartbeatHash on clean settlement.
        // Also persist the heartbeat's own worker thread in orchestration_v2_projection_threads
        // (mirroring real server behavior) to prove it does NOT bust the next tick's fingerprint.
        yield* sql`
          CREATE TABLE IF NOT EXISTS nuko_link_health (
            environment_id TEXT PRIMARY KEY,
            unreachable_since TEXT
          )
        `;
        yield* sql`
          INSERT INTO peer_environment_links (
            environment_id, secret_name, label, urls_json, access, linked_at, expires_at, last_error, fenced
          )
          VALUES (
            'env:peer1', 'peer-secret-1', 'mac-studio', '["https://peer1.ts.net:4773"]',
            'full-access', '2026-12-01T12:00:00.000Z', '2026-12-28T12:00:00.000Z', NULL, 0
          )
        `;
        yield* fireScheduled(1);
        assert.strictEqual(world.launched.length, 1);
        const firstThread = world.launched[0]!.threadId!;
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          )
          VALUES (
            ${firstThread}, ${scratch}, 'Heartbeat', 'codex', 'full-access', 'default',
            '2026-12-08T12:00:00.000Z', '2026-12-08T12:00:05.000Z',
            ${JSON.stringify({ groupedUnderThreadId: botId })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          )
          VALUES (
            'msg:hb-1', ${firstThread}, NULL, NULL, 'user', 0,
            '2026-12-08T12:00:00.000Z', '2026-12-08T12:00:00.000Z',
            ${JSON.stringify({ scheduledTaskId: hb.task.id })}
          )
        `;
        const firstSettled = world.finishRun(firstThread, "completed", "NOTHING TO REPORT");
        yield* routines.handleRunSettled({
          threadId: firstThread,
          runId: firstSettled.id,
          outcome: "completed",
        });
        const ownerAfterFirst = yield* findRoutineOwner(sql, hb.task.id);
        assert.isNotNull(ownerAfterFirst?.lastHeartbeatHash);

        // Simulate Tick 1's nuko_routine_runs row being pruned (>100 runs later) AFTER the
        // baseline hash was committed: its worker thread still stays excluded via scheduledTaskId.
        yield* sql`DELETE FROM nuko_routine_runs WHERE thread_id = ${firstThread}`;

        // Ticks 2..10 (9 more hours) with unchanged area: 0 LLM launches (9/9 skipped cleanly!).
        for (let tick = 2; tick <= 10; tick += 1) {
          yield* SlowClock.adjust("1 hour");
          const err = yield* Effect.flip(fireScheduled(tick));
          assert.include(String(err.cause), HEARTBEAT_UNCHANGED_SKIP_REASON);
        }
        assert.strictEqual(world.launched.length, 1);

        // Peer link going unreachable in nuko_link_health invalidates the fingerprint immediately.
        yield* sql`
          INSERT INTO nuko_link_health (environment_id, unreachable_since)
          VALUES ('env:peer1', '2026-12-08T21:15:00.000Z')
        `;
        yield* SlowClock.adjust("1 hour");
        yield* fireScheduled(11);
        assert.strictEqual(world.launched.length, 2);
        const secondThread = world.launched[1]!.threadId!;
        const secondSettled = world.finishRun(secondThread, "completed", "NOTHING TO REPORT");
        yield* routines.handleRunSettled({
          threadId: secondThread,
          runId: secondSettled.id,
          outcome: "completed",
        });

        // State changes (new open work item): Tick 12 launches immediately.
        world.bot.botConfig = {
          enabled: true,
          muteChildren: false,
          openWork: [
            {
              id: "ow-new",
              title: "Deploy billing fix",
              threadId: ThreadId.make("thread:billing"),
              state: "ended",
              outcome: "completed",
              startedAt: "2026-12-08T10:00:00.000Z",
              changedAt: "2026-12-08T10:30:00.000Z",
            },
          ],
        };
        yield* SlowClock.adjust("1 hour");
        yield* fireScheduled(12);
        assert.strictEqual(world.launched.length, 3);
      }).pipe(
        Effect.provide(routineLaunches.pipe(Layer.provideMerge(world.layer))),
        Effect.provideService(ServerActivation, Effect.never),
        Effect.provide(SqlitePersistence.layerMemory),
      );
    },
  );

  it.effect(
    "runs an unchanged scheduled heartbeat when its Bot waits for the owner's answer",
    () => {
      const world = makeRoutineWorld();
      world.bot.botConfig = { enabled: true, muteChildren: false };
      return Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-08T12:00:00.000Z"));
        const routines = yield* RoutineService.RoutineService;
        const launches = yield* ThreadLaunchService.ThreadLaunchService;
        const sql = yield* SqlClient.SqlClient;
        yield* ensureOpenWorkTable(sql);
        yield* ensureBotChatTables(sql);
        const hb = yield* routines.save({ botThreadId: botId, kind: "heartbeat" }, { kind: "bot" });
        const fire = (tick: number) =>
          launches.launch({
            commandId: commandFor(hb.task.id, `${tick}:scheduled`),
            projectId: scratch,
            title: "Heartbeat",
            modelSelection: model,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            initialMessage: {
              messageId: MessageId.make(`hb-msg:${tick}`),
              scheduledTaskId: hb.task.id,
              text: NUKO_HEARTBEAT_CHECKLIST,
              attachments: [],
            },
            createdBy: "agent",
            creationSource: "server",
          });
        const settle = Effect.fnUntraced(function* () {
          const threadId = world.launched.at(-1)!.threadId!;
          const settled = world.finishRun(threadId, "completed", "NOTHING TO REPORT");
          yield* routines.handleRunSettled({ threadId, runId: settled.id, outcome: "completed" });
        });
        yield* fire(1);
        yield* settle();
        yield* SlowClock.adjust("1 hour");
        assert.include(
          String((yield* Effect.flip(fire(2))).cause),
          HEARTBEAT_UNCHANGED_SKIP_REASON,
        );

        yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES ('request-1', ${botId}, 'node', 'user_input', 'pending',
          ${DateTime.formatIso(yield* DateTime.now)}, '{}')`;
        yield* SlowClock.adjust("1 hour");
        yield* fire(3);
        yield* settle();
        assert.include(world.sent.at(-1)!.text, "answer, and no open card shows it.");
      }).pipe(
        Effect.provide(routineLaunches.pipe(Layer.provideMerge(world.layer))),
        Effect.provideService(ServerActivation, Effect.never),
        Effect.provide(SqlitePersistence.layerMemory),
      );
    },
  );

  it("gates weekly voice checks deterministically when fewer than 2 edited pairs exist and no gap occurred", () => {
    assert.strictEqual(
      shouldSkipVoiceCheck({
        pairs: [],
        skipped: { unsent: 2, unchanged: 3, ambiguous: 0, gone: 0 },
        gap: null,
      }),
      "Fewer than 2 edited draft pairs this week (drafts left out: 2 never sent, 3 sent unchanged).",
    );
    assert.strictEqual(
      shouldSkipVoiceCheck({
        pairs: [
          {
            bot: "Nico",
            draftAt: "2026-12-08T09:00:00.000Z",
            thread: "thr_1",
            draft: "Hi",
            sent: "Hey",
          },
        ],
        skipped: { unsent: 0, unchanged: 0, ambiguous: 0, gone: 0 },
        gap: null,
      }),
      VOICE_CHECK_INSUFFICIENT_PAIRS_REASON,
    );
    // Must NOT skip when a gap needs to be reported to Alex.
    assert.isNull(
      shouldSkipVoiceCheck({
        pairs: [],
        skipped: { unsent: 0, unchanged: 0, ambiguous: 0, gone: 0 },
        gap: "behest unreachable",
      }),
    );
    // Must NOT skip when >= 2 edited pairs exist.
    assert.isNull(
      shouldSkipVoiceCheck({
        pairs: [
          {
            bot: "Nico",
            draftAt: "2026-12-08T09:00:00.000Z",
            thread: "thr_1",
            draft: "Draft 1",
            sent: "Sent 1",
          },
          {
            bot: "Nico",
            draftAt: "2026-12-08T10:00:00.000Z",
            thread: "thr_2",
            draft: "Draft 2",
            sent: "Sent 2",
          },
        ],
        skipped: { unsent: 0, unchanged: 0, ambiguous: 0, gone: 0 },
        gap: null,
      }),
    );
  });

  it.effect(
    "suppresses duplicate Bot wakes on repeated identical routine failures (2..4) and repeated non-urgent attention findings",
    () => {
      const world = makeRoutineWorld();
      return runRoutine(
        world,
        Effect.gen(function* () {
          const routines = yield* RoutineService.RoutineService;
          const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
          const created = yield* routines.save(
            { botThreadId: botId, title: "Watch deploy", prompt: "Check deploy status." },
            { kind: "user" },
          );

          const runReply = (text: string, outcome: "completed" | "failed" = "completed") =>
            Effect.gen(function* () {
              yield* SlowClock.adjust("10 minutes");
              yield* scheduled.runNow({ id: created.task.id });
              const threadId = world.launched.at(-1)!.threadId!;
              const settled = world.finishRun(threadId, outcome, text);
              yield* routines.handleRunSettled({ threadId, runId: settled.id, outcome });
            });

          // Attention dedup: strips explicitly labeled observation timestamps only; preserves case,
          // IDs, measured values, and unlabeled/leading deadlines.
          assert.strictEqual(
            attentionSignature("Checked at 2026-12-08T10:00:00Z: PR #99 is still waiting on CI"),
            attentionSignature("Checked at 2026-12-08T11:00:00Z: PR #99 is still waiting on CI"),
          );
          assert.notStrictEqual(
            attentionSignature("Checked at 2026-12-08T10:00:00Z -5°C sensor"),
            attentionSignature("Checked at 2026-12-08T10:10:00Z 5°C sensor"),
          );
          assert.notStrictEqual(
            attentionSignature("2026-12-10T18:00:00Z: Production TLS certificate expires"),
            attentionSignature("2026-12-12T18:00:00Z: Production TLS certificate expires"),
          );
          assert.notStrictEqual(
            attentionSignature("refs/heads/Release failed CI"),
            attentionSignature("refs/heads/release failed CI"),
          );
          assert.notStrictEqual(
            attentionSignature("Goal deadline moved to 2026-12-10T18:00:00Z"),
            attentionSignature("Goal deadline moved to 2026-12-12T18:00:00Z"),
          );
          assert.notStrictEqual(
            attentionSignature("Checked at 2026-12-08T10:00:00Z: worker-aaa latency 120ms"),
            attentionSignature("Checked at 2026-12-08T10:10:00Z: worker-aaa latency 2400ms"),
          );
          assert.notStrictEqual(
            attentionSignature("Checked at 2026-12-08T10:00:00Z: thread_abcdef12 stalled"),
            attentionSignature("Checked at 2026-12-08T10:10:00Z: thread_99999999 stalled"),
          );
          yield* runReply("Checked at 2026-12-08T10:00:00Z: PR #99 is still waiting on CI");
          assert.strictEqual(world.sent.length, 1);
          yield* runReply("Checked at 2026-12-08T10:10:00Z: PR #99 is still waiting on CI");
          yield* runReply("Checked at 2026-12-08T10:20:00Z: PR #99 is still waiting on CI");
          yield* runReply("Checked at 2026-12-08T10:30:00Z: PR #99 is still waiting on CI");
          assert.strictEqual(world.sent.length, 1);

          // Urgent NEEDS OWNER NOW always wakes immediately even if text repeats.
          yield* runReply(`${ROUTINE_NEEDS_OWNER_NOW}\nProduction DB disk at 96%.`);
          assert.strictEqual(world.sent.length, 2);

          // A clean NOTHING TO REPORT clears attention dedup so a later recurrence wakes again.
          yield* runReply("NOTHING TO REPORT");
          yield* runReply("Checked at 2026-12-08T11:00:00Z: PR #99 is still waiting on CI");
          assert.strictEqual(world.sent.length, 3);

          // Long replies (>4,000 chars) differing only past the clip boundary must NOT collide.
          const longPrefix = "Finding header: ".padEnd(4_100, "x");
          yield* runReply(`${longPrefix} tail finding A`);
          const afterLongA = world.sent.length;
          yield* runReply(`${longPrefix} tail finding B`);
          assert.strictEqual(world.sent.length, afterLongA + 1);

          // Failure dedup: 5 identical failures -> failure #1 wakes, #2..#4 suppressed (3 wakes saved), #5 auto-pauses & wakes.
          const sentBeforeFailures = world.sent.length;
          yield* runReply("2026-12-08T12:00:00Z HTTP 502 upstream timeout", "failed");
          assert.strictEqual(world.sent.length, sentBeforeFailures + 1);
          for (let i = 2; i <= 4; i += 1) {
            yield* runReply(`2026-12-08T12:0${i}:00Z HTTP 502 upstream timeout`, "failed");
            assert.strictEqual(world.sent.length, sentBeforeFailures + 1);
          }
          yield* runReply("2026-12-08T12:05:00Z HTTP 502 upstream timeout", "failed");
          assert.strictEqual(world.sent.length, sentBeforeFailures + 2);
          assert.include(world.sent.at(-1)!.text, "paused this routine after 5 identical failures");
        }),
      );
    },
  );

  it.effect(
    "supersedes stale progress/stall wakes in the same batch when a terminal end wake arrives",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureBotWakeBatch(sql);
        const batch = makeBotWakeBatch(sql);
        const worker = {
          environmentId: EnvironmentId.make("env-home"),
          threadId: ThreadId.make("worker-1"),
        };
        const other = {
          environmentId: EnvironmentId.make("env-home"),
          threadId: ThreadId.make("worker-2"),
        };

        // Queue an eligible stall wake for worker-1, a progress wake for worker-2, a terminal end
        // for worker-1, AND a later non-supersedable verifyEffect mismatch for worker-1.
        yield* batch.queue(
          botId,
          {
            key: "stall:worker-1",
            text: "worker-1 looks stalled at step 2.",
            notification: {
              source: { kind: "system" },
              outcome: "updated",
              summary: "worker-1 stalled",
              detail: "worker-1 looks stalled at step 2.",
            },
          },
          1_000,
          undefined,
          undefined,
          worker,
          true,
        );
        yield* batch.queue(
          botId,
          {
            key: "progress:worker-2",
            text: "worker-2 posted a progress update.",
            notification: {
              source: { kind: "system" },
              outcome: "updated",
              summary: "worker-2 progress",
              detail: "worker-2 posted a progress update.",
            },
          },
          2_000,
          undefined,
          undefined,
          other,
          true,
        );
        yield* batch.queue(
          botId,
          {
            key: "end:worker-1",
            text: "worker-1 completed: PR merged.",
            notification: {
              source: { kind: "system" },
              outcome: "completed",
              summary: "worker-1 completed",
              detail: "worker-1 completed: PR merged.",
            },
          },
          3_000,
          undefined,
          worker,
          worker,
        );
        yield* batch.queue(
          botId,
          {
            key: "verify-effect:worker-1",
            text: "worker-1 verifyEffect mismatch: ran locally instead of instabox.",
            notification: {
              source: { kind: "system" },
              outcome: "updated",
              summary: "worker-1 verifyEffect mismatch",
              detail: "worker-1 verifyEffect mismatch: ran locally instead of instabox.",
            },
          },
          3_500,
          undefined,
          undefined,
          worker,
          false,
        );

        const next = yield* batch.next(botId, "b-1", new Set());
        assert.isDefined(next);
        // Stale worker-1 stall text is dropped, while worker-2 progress, worker-1 end, AND the
        // non-supersedable verifyEffect mismatch are all preserved.
        assert.notInclude(next!.text, "looks stalled");
        assert.include(next!.text, "worker-2 posted a progress update.");
        assert.include(next!.text, "worker-1 completed: PR merged.");
        assert.include(next!.text, "verifyEffect mismatch");
        // All 4 underlying wake keys are marked delivered together when sent().
        assert.deepStrictEqual([...next!.keys].sort(), [
          "end:worker-1",
          "progress:worker-2",
          "stall:worker-1",
          "verify-effect:worker-1",
        ]);
        yield* batch.sent(next!.id, 4_000);
        assert.isUndefined(yield* batch.next(botId, "b-2", new Set()));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "short-circuits nightly dream launch cleanly when owner messages are below threshold",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const decision = yield* dreamLaunchParts({
          sql,
          projections: {
            findThread: () => Effect.succeed(null),
          } as never,
          botThreadId: botId,
          modelSelection: model,
          taskId: ScheduledTaskId.make("task:dream"),
          occurrenceId: "occ-dream-skip-1",
          startedAt: "2026-12-08T02:30:00.000Z",
          isolationOf: () => "claude",
          managedHooks: () => Effect.succeed(false),
        });
        assert.isTrue("skipReason" in decision);
        if ("skipReason" in decision) {
          assert.include(decision.skipReason, "Fewer than");
        }
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "guards active-stall marking against late delivery after activity resumes or run changes",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureOpenWorkTable(sql);
        const store = makeOpenWorkStore(sql);
        yield* store.open(
          {
            id: "ow-stall-1",
            botThreadId: botId,
            environmentId: "",
            threadId: ThreadId.make("worker:stall"),
            runId: "run-1",
            title: "Long job",
            machine: null,
            byOwner: 1,
            at: "2026-12-08T10:00:00.000Z",
          },
          "assignment",
        );
        // Worker resumes at 10:20 before a late stall alert from 10:00 finishes delivering.
        yield* store.touch("ow-stall-1", "2026-12-08T10:20:00.000Z");
        yield* store.markActiveStallAlerted("ow-stall-1", 1, {
          expectedRunId: "run-1",
          maxActivityAt: "2026-12-08T10:00:00.000Z",
        });
        assert.strictEqual((yield* store.byId("ow-stall-1"))?.stalled_woken, 0);

        // Matching run & current activity succeeds; later transition with touchActivity clears it.
        yield* store.markActiveStallAlerted("ow-stall-1", 1, {
          expectedRunId: "run-1",
          maxActivityAt: "2026-12-08T10:20:00.000Z",
        });
        assert.strictEqual((yield* store.byId("ow-stall-1"))?.stalled_woken, 2);

        yield* store.transition(
          "ow-stall-1",
          { round: 1, states: ["running"] },
          "running",
          "2026-12-08T10:35:00.000Z",
          { touchActivity: true },
        );
        assert.strictEqual((yield* store.byId("ow-stall-1"))?.stalled_woken, 0);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it("excludes volatile 24h spend from heartbeatSnapshotFingerprint while preserving actionable RSI state", () => {
    const baseSnapshot = {
      at: "2026-12-09T10:00:00.000Z",
      today: "2026-12-09",
      openWork: [],
      openWorkHidden: 0,
      goals: [],
      projects: [],
      routines: [],
      lastHeartbeat: null,
      nuko: null,
      pullRequests: { open: [], total: 0 },
      rsiSummary:
        "- Self-improvement (RSI): autonomous=on, open weaknesses=3, queued proposals=1, active experiments=0, ready for independent review=0, awaiting Alex=0, 24h experiment spend=$12.34/$10.00.",
    };
    const sameStateDifferentSpend = {
      ...baseSnapshot,
      at: "2026-12-09T11:00:00.000Z",
      rsiSummary:
        "- Self-improvement (RSI): autonomous=on, open weaknesses=3, queued proposals=1, active experiments=0, ready for independent review=0, awaiting Alex=0, 24h experiment spend=$987.65/$10.00.",
    };
    const actionableRsiChange = {
      ...baseSnapshot,
      at: "2026-12-09T11:00:00.000Z",
      rsiSummary:
        "- Self-improvement (RSI): autonomous=on, open weaknesses=4, queued proposals=1, active experiments=0, ready for independent review=0, awaiting Alex=0, 24h experiment spend=$12.34/$10.00.",
    };
    assert.strictEqual(
      heartbeatSnapshotFingerprint(baseSnapshot, NUKO_HEARTBEAT_CHECKLIST),
      heartbeatSnapshotFingerprint(sameStateDifferentSpend, NUKO_HEARTBEAT_CHECKLIST),
    );
    assert.notStrictEqual(
      heartbeatSnapshotFingerprint(baseSnapshot, NUKO_HEARTBEAT_CHECKLIST),
      heartbeatSnapshotFingerprint(actionableRsiChange, NUKO_HEARTBEAT_CHECKLIST),
    );
  });

  it.effect(
    "records routine_dedup avoided work when a routine is skipped because the prior run is still working",
    () => {
      const world = makeRoutineWorld();
      return runRoutine(
        world,
        Effect.gen(function* () {
          const routines = yield* RoutineService.RoutineService;
          const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
          const sql = yield* SqlClient.SqlClient;
          const saved = yield* routines.save(
            { botThreadId: botId, title: "Watch CI", prompt: "Check CI" },
            { kind: "user" },
          );

          // Run 1 launches and stays running.
          yield* scheduled.runNow({ id: saved.task.id });
          // Run 2 skips because Run 1 is still working -> must record routine_dedup in nuko_rsi_avoided_work.
          yield* SlowClock.adjust("1 minute");
          const skipped = yield* scheduled.runNow({ id: saved.task.id });
          assert.strictEqual(skipped.task.lastRunStatus, "failed");

          const rows = yield* sql<{
            readonly kind: string;
            readonly estimated_tokens_saved: number;
          }>`
            SELECT kind, estimated_tokens_saved FROM nuko_rsi_avoided_work
            WHERE bot_thread_id = ${botId}
          `;
          assert.strictEqual(rows.length, 1);
          assert.strictEqual(rows[0]?.kind, "routine_dedup");
          assert.isAbove(rows[0]?.estimated_tokens_saved ?? 0, 0);
        }),
      );
    },
  );

  it.effect(
    "EXP-003 equivalence: project-owning Bot skips unchanged idle heartbeats, ignores volatile worker updated_at, injects worker/link/PR state, and wakes on any project PR change",
    () => {
      const tempRepo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-exp003-repo-"));
      NodeFS.mkdirSync(NodePath.join(tempRepo, ".git"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tempRepo, ".git", "config"),
        '[remote "origin"]\n\turl = https://github.com/acme/proj.git\n',
      );
      const projId = ProjectId.make("project:exp003");
      const world = makeRoutineWorld();
      world.bot.botConfig = {
        enabled: true,
        muteChildren: false,
        projects: [{ projectId: projId, environmentId: EnvironmentId.make("env:here") }],
      };
      let prCommentCount = 1;
      const ghMock = {
        run: () =>
          Effect.succeed(
            JSON.stringify({
              data: {
                r0: {
                  nameWithOwner: "acme/proj",
                  isPrivate: true,
                  pullRequests: {
                    totalCount: 1,
                    nodes: [
                      {
                        url: "https://github.com/acme/proj/pull/99",
                        number: 99,
                        title: "Ship pre-gates",
                        isDraft: false,
                        mergeable: "MERGEABLE",
                        reviewDecision: "APPROVED",
                        updatedAt: "2026-12-08T12:00:00Z",
                        headRefOid: "c".repeat(40),
                        author: { login: "teammate" },
                        reviewRequests: {
                          totalCount: 0,
                          pageInfo: { hasNextPage: false },
                          nodes: [],
                        },
                        comments: {
                          totalCount: prCommentCount,
                          pageInfo: { hasNextPage: false },
                          nodes: Array.from({ length: prCommentCount }, (_, idx) => ({
                            id: `c-${idx + 1}`,
                            updatedAt: `2026-12-08T11:0${idx}:00Z`,
                          })),
                        },
                        reviews: {
                          totalCount: 1,
                          pageInfo: { hasNextPage: false },
                          nodes: [
                            { id: "r-1", updatedAt: "2026-12-08T11:10:00Z", state: "APPROVED" },
                          ],
                        },
                        commits: {
                          nodes: [
                            {
                              commit: {
                                statusCheckRollup: {
                                  state: "SUCCESS",
                                  contexts: { pageInfo: { hasNextPage: false }, nodes: [] },
                                },
                              },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            }),
          ),
      };

      const projectLayer = Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          Effect.succeed(
            id === projId
              ? Option.some({ id: projId, title: "Acme Proj", workspaceRoot: tempRepo } as never)
              : Option.some({ id } as never),
          ),
      });

      return Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-08T12:00:00.000Z"));
        const routines = yield* RoutineService.RoutineService;
        const launches = yield* ThreadLaunchService.ThreadLaunchService;
        const sql = yield* SqlClient.SqlClient;
        yield* ensureOpenWorkTable(sql);
        yield* ensureBotChatTables(sql);
        const hb = yield* routines.save({ botThreadId: botId, kind: "heartbeat" }, { kind: "bot" });

        // Insert a local worker grouped under the Bot to verify both pre-injection and updated_at scrubbing.
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES (
            'thread:local-worker', ${projId}, 'Refactor cache', 'codex', 'full-access', 'default',
            '2026-12-08T11:00:00.000Z', '2026-12-08T11:30:00.000Z',
            ${JSON.stringify({ groupedUnderThreadId: botId })}
          )
        `;

        const fireScheduled = (tick: number) =>
          launches.launch({
            commandId: commandFor(hb.task.id, `${tick}:scheduled`),
            projectId: scratch,
            title: "Heartbeat",
            modelSelection: model,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            initialMessage: {
              messageId: MessageId.make(`exp003-hb:${tick}`),
              scheduledTaskId: hb.task.id,
              text: NUKO_HEARTBEAT_CHECKLIST,
              attachments: [],
            },
            createdBy: "agent",
            creationSource: "server",
          });

        // Tick 1 launches and pre-injects local workers + project PRs into prompt.
        yield* fireScheduled(1);
        assert.strictEqual(world.launched.length, 1);
        const firstLaunch = world.launched[0]!;
        assert.include(firstLaunch.initialMessage!.text, "acme/proj#99 (ready, checks passed");
        assert.include(firstLaunch.initialMessage!.text, '"Refactor cache"');
        const firstSettled = world.finishRun(
          firstLaunch.threadId!,
          "completed",
          "NOTHING TO REPORT",
        );
        yield* routines.handleRunSettled({
          threadId: firstLaunch.threadId!,
          runId: firstSettled.id,
          outcome: "completed",
        });

        // Benign updated_at bump on local worker must NOT bust the fingerprint.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET updated_at = '2026-12-08T12:45:00.000Z'
          WHERE thread_id = 'thread:local-worker'
        `;

        // Ticks 2..7 (6 idle hours on a project-owning Bot): 6/6 skipped cleanly (was 0/6 before EXP-003!).
        let skipped = 0;
        for (let tick = 2; tick <= 7; tick += 1) {
          yield* SlowClock.adjust("1 hour");
          const err = yield* Effect.flip(fireScheduled(tick));
          assert.include(String(err.cause), HEARTBEAT_UNCHANGED_SKIP_REASON);
          skipped += 1;
        }
        assert.strictEqual(skipped, 6);
        assert.strictEqual(world.launched.length, 1);

        // Real project PR change (teammate leaves a comment): Tick 8 wakes LLM immediately!
        prCommentCount = 2;
        yield* SlowClock.adjust("1 hour");
        yield* fireScheduled(8);
        assert.strictEqual(world.launched.length, 2);
        const tick8Launch = world.launched[1]!;
        const tick8Settled = world.finishRun(
          tick8Launch.threadId!,
          "completed",
          "NOTHING TO REPORT",
        );
        yield* routines.handleRunSettled({
          threadId: tick8Launch.threadId!,
          runId: tick8Settled.id,
          outcome: "completed",
        });

        // A resolved runtime request must NOT bust the fingerprint (filtered by status IN ('pending', 'waiting')).
        yield* sql`
          INSERT INTO orchestration_v2_projection_runtime_requests (
            runtime_request_id, thread_id, node_id, kind, status, created_at, resolved_at, payload_json
          ) VALUES (
            'req:resolved-1', 'thread:local-worker', 'node-1', 'approval', 'resolved',
            '2026-12-08T19:00:00.000Z', '2026-12-08T19:01:00.000Z', '{}'
          )
        `;
        yield* SlowClock.adjust("1 hour");
        const skipAfterResolved = yield* Effect.flip(fireScheduled(9));
        assert.include(String(skipAfterResolved.cause), HEARTBEAT_UNCHANGED_SKIP_REASON);
        assert.strictEqual(world.launched.length, 2);

        // A new pending approval request MUST bust the fingerprint immediately!
        yield* sql`
          INSERT INTO orchestration_v2_projection_runtime_requests (
            runtime_request_id, thread_id, node_id, kind, status, created_at, resolved_at, payload_json
          ) VALUES (
            'req:pending-1', 'thread:local-worker', 'node-2', 'approval', 'pending',
            '2026-12-08T20:10:00.000Z', NULL, '{}'
          )
        `;
        yield* SlowClock.adjust("1 hour");
        yield* fireScheduled(10);
        assert.strictEqual(world.launched.length, 3);
        const tick10Launch = world.launched[2]!;
        const tick10Settled = world.finishRun(
          tick10Launch.threadId!,
          "completed",
          "NOTHING TO REPORT",
        );
        yield* routines.handleRunSettled({
          threadId: tick10Launch.threadId!,
          runId: tick10Settled.id,
          outcome: "completed",
        });

        // A running worker that crosses the stall threshold (active -> stalled) MUST bust the hash,
        // even when a queued follow-up turn exists at a higher ordinal!
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
          ) VALUES
            ('run:active-1', 'thread:local-worker', 1, 'codex', NULL, 'running',
             '2026-12-08T21:55:00.000Z', NULL, '{}'),
            ('run:queued-2', 'thread:local-worker', 2, 'codex', NULL, 'queued',
             '2026-12-08T21:56:00.000Z', NULL, '{}')
        `;
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET updated_at = '2026-12-08T21:56:00.000Z'
          WHERE thread_id = 'thread:local-worker'
        `;
        yield* SlowClock.adjust("1 hour");
        yield* fireScheduled(11);
        assert.strictEqual(world.launched.length, 4);
        const tick11Launch = world.launched[3]!;
        assert.notInclude(tick11Launch.initialMessage!.text, "stalled");
        const tick11Settled = world.finishRun(
          tick11Launch.threadId!,
          "completed",
          "NOTHING TO REPORT",
        );
        yield* routines.handleRunSettled({
          threadId: tick11Launch.threadId!,
          runId: tick11Settled.id,
          outcome: "completed",
        });
        // Now advance 1 hour without updating thread:local-worker -> active ordinal 1 crosses
        // WORKER_STALL_THRESHOLD_MS despite queued ordinal 2 -> bucket flips active -> stalled -> wakes!
        yield* SlowClock.adjust("1 hour");
        yield* fireScheduled(12);
        assert.strictEqual(world.launched.length, 5);
        assert.include(world.launched[4]!.initialMessage!.text, "stalled");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            NodeFS.rmSync(tempRepo, { recursive: true, force: true });
          }),
        ),
        Effect.provide(
          Layer.fresh(routineLaunches).pipe(
            Layer.provideMerge(Layer.merge(world.layer, projectLayer)),
          ),
        ),
        Effect.provideService(NukoGh, ghMock),
        Effect.provideService(ServerActivation, Effect.never),
        Effect.provide(SqlitePersistence.layerMemory),
      );
    },
  );

  it.effect(
    "EXP-003 equivalence: sent-mail extraction cache, idle watched-worker PR-comment dedup, and GitHub issue semantic digests",
    () =>
      Effect.gen(function* () {
        // 1. Morning brief sent-mail extraction cache equivalence (SQLite occurrence-keyed pending inputs).
        const sql = yield* SqlClient.SqlClient;
        yield* ensureMorningBriefTable(sql);

        const steadyThreads: ReadonlyArray<SentMailThread> = Array.from(
          { length: 10 },
          (_, idx) => ({
            id: `thr_s_${idx}`,
            subject: `Thread ${idx}`,
            messages: [
              {
                from: "alex@acme.test",
                to: `person${idx}@acme.test`,
                sentByOwner: true,
                at: "2026-12-01T10:00:00.000Z",
                text: `Body for thread ${idx}: ${"content ".repeat(60)}`,
              },
            ],
          }),
        );
        const coldFacts = {
          now: "2026-12-08T08:00:00.000Z",
          since: "2026-12-07T08:00:00.000Z",
          bots: [],
          routines: [],
          lastNight: null,
          behestWeb: "https://atmybehest.com",
          sentMail: { threads: steadyThreads, events: [], gap: null },
        };
        const coldPrompt = morningBriefRunText(coldFacts);
        yield* recordPendingBriefMailThreads(sql, "occ:exp003-brief-1", coldFacts, coldFacts.now);
        yield* recordBriefMailExtractionsFromRun(sql, {
          occurrenceId: "occ:exp003-brief-1",
          briefReply:
            "Your promises:\n- Follow up on thread 0 ([mail](https://atmybehest.com/threads/thr_s_0)).",
          nowIso: "2026-12-08T08:01:00.000Z",
          classifiedKind: "attention",
        });
        const warmPrompt = morningBriefRunText({
          ...coldFacts,
          now: "2026-12-09T08:00:00.000Z",
          since: "2026-12-08T08:00:00.000Z",
          mailExtractionCache: yield* loadBriefMailExtractionCache(sql),
        });
        assert.isBelow(warmPrompt.length, coldPrompt.length * 0.45);

        // 2. Idle watched worker PR-comment wake dedup vs escalation preservation.
        const workerId = ThreadId.make("thread:watched-idle-worker");
        const wakeMsgId = MessageId.make("message:pr-watch:77");
        const prEvent: Extract<MilestoneEvent, { type: "pr.watch_wake" }> = {
          id: MilestoneId.make(`pr.watch_wake:${wakeMsgId}`),
          type: "pr.watch_wake",
          occurredAt: "2026-12-09T12:00:00.000Z",
          projectId: null,
          parentThreadId: null,
          isSubagentChild: false,
          actor: { type: "system", label: "pull request watch" },
          threadId: workerId,
          pullRequests: [{ host: "github.com", repository: "acme/app", number: 77 }],
          outcome: "updated",
          summary: "#77: new comments",
          watchEnded: false,
        };
        const projections = {
          findThread: () =>
            Effect.succeed({
              id: workerId,
              deletedAt: null,
              archivedAt: null,
              pendingRuntimeRequest: null,
              pendingBackgroundTasks: [
                { taskId: "pull-request-watch:acme/app#77", kind: "monitor" },
              ],
              pullRequests: [
                {
                  host: "github.com",
                  repository: "acme/app",
                  number: 77,
                  url: "https://github.com/acme/app/pull/77",
                  source: "created",
                  linkedAt: "2026-12-09T10:00:00.000Z",
                  watch: { startedAt: "2026-12-09T10:00:00.000Z" },
                  snapshot: {
                    state: "open",
                    title: "Fix cache",
                    headBranch: "fix-cache",
                    baseBranch: "main",
                    isDraft: false,
                    updatedAt: "2026-12-09T11:55:00.000Z",
                    syncedAt: "2026-12-09T11:55:00.000Z",
                    reviewDecision: "approved",
                    checksState: "passing",
                    mergeability: "clean",
                  },
                  stack: null,
                },
              ],
            } as never),
          getThreadRecords: (_id: ThreadId, fields: ReadonlyArray<string>) =>
            Effect.succeed(
              (fields.includes("messages")
                ? { messages: [{ id: wakeMsgId, text: "- 1 new comment:\n  - dev: nit" }] }
                : {
                    runs: [
                      {
                        id: RunId.make("run:wake:77"),
                        threadId: workerId,
                        ordinal: 2,
                        status: "running",
                        providerInstanceId: ProviderInstanceId.make("codex"),
                        userMessageId: wakeMsgId,
                        startedAt: DateTime.makeUnsafe("2026-12-09T12:00:01.000Z"),
                        completedAt: null,
                      },
                    ],
                  }) as never,
            ),
        };
        assert.isTrue(yield* nukoWorkerHandlesPullRequestNews(prEvent, projections));

        // 3. GitHub watcher semantic digests suppress volatile issue churn and fire on semantic changes.
        const ghStart = {
          type: "github" as const,
          repos: { "acme/app": { since: "2026-12-01T00:00:00Z", seen: [] } },
        };
        const baseItem = {
          number: 5,
          updated_at: "2026-12-01T01:00:00Z",
          title: "Issue 5",
          body: "Initial body",
          state: "open",
          comments: 1,
          labels: [{ name: "triage" }],
          user: { login: "octo" },
          html_url: "https://github.com/acme/app/issues/5",
        };
        const r1 = readGithub(ghStart, "acme/app", JSON.stringify([baseItem]));
        const r2 = readGithub(
          r1.cursor as typeof ghStart,
          "acme/app",
          JSON.stringify([{ ...baseItem, updated_at: "2026-12-01T02:00:00Z" }]),
        );
        const r3 = readGithub(
          r2.cursor as typeof ghStart,
          "acme/app",
          JSON.stringify([{ ...baseItem, updated_at: "2026-12-01T03:00:00Z", comments: 2 }]),
        );
        assert.lengthOf(r1.events, 1);
        assert.lengthOf(r2.events, 0);
        assert.lengthOf(r3.events, 1);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
