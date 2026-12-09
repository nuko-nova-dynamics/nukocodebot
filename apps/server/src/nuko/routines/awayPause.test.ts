import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ROUTINE_AWAY_THRESHOLD_MS,
  RunId,
  type ScheduledTaskId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { catchUpRoutinePrompt } from "../catchUpRoutinePrompt.ts";
import * as CheckBackService from "../checkBacks/CheckBackService.ts";
import * as IntentService from "../intents/IntentService.ts";
import * as HistorySearchService from "../memory/HistorySearchService.ts";
import * as ProposalService from "../proposals/ProposalService.ts";
import * as WaitService from "../waits/WaitService.ts";
import * as WatcherService from "../watchers/WatcherService.ts";
import { RoutineToolkit, routineToolHandlers } from "./mcp.ts";
import * as RoutineService from "./RoutineService.ts";
import { botId, makeRoutineWorld } from "./RoutineTestkit.ts";
import { defaultPauseWhenAway } from "./routineStore.ts";

const run = <A, E>(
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

const routineOf = (id: ScheduledTaskId) =>
  RoutineService.RoutineService.pipe(
    Effect.flatMap((routines) => routines.list()),
    Effect.map(({ routines }) => routines.find((routine) => routine.task.id === id)!),
  );

describe("Routine away-pause", () => {
  it("applies safe defaults so urgent alerts and maintenance stay running while away", () => {
    assert.isTrue(defaultPauseWhenAway({ kind: null, scheduleType: "interval", isCatchUp: false }));
    assert.isTrue(
      defaultPauseWhenAway({ kind: null, scheduleType: "fixed_time", isCatchUp: false }),
    );
    assert.isTrue(
      defaultPauseWhenAway({ kind: "dream", scheduleType: "fixed_time", isCatchUp: false }),
    );
    assert.isFalse(
      defaultPauseWhenAway({ kind: "heartbeat", scheduleType: "interval", isCatchUp: false }),
    );
    assert.isFalse(
      defaultPauseWhenAway({ kind: null, scheduleType: "fixed_time", isCatchUp: true }),
    );
    assert.isFalse(defaultPauseWhenAway({ kind: null, scheduleType: "webhook", isCatchUp: false }));
    assert.isFalse(defaultPauseWhenAway({ kind: null, scheduleType: "once", isCatchUp: false }));
  });

  it.effect(
    "pauses only eligible routines after 24h away, arms welcome-back on return, and resumes or keeps paused",
    () => {
      const world = makeRoutineWorld();
      return run(
        world,
        Effect.gen(function* () {
          const routines = yield* RoutineService.RoutineService;
          const scheduled = yield* ScheduledTaskService.ScheduledTaskService;

          // Recurring digest (pauses by default)
          const digest = yield* routines.save(
            {
              botThreadId: botId,
              title: "PR Queue Digest",
              prompt: "Summarize open PRs.",
              schedule: { type: "interval", everyMs: 3_600_000 },
            },
            { kind: "user" },
          );
          assert.isTrue(digest.pauseWhenAway);
          assert.isFalse(digest.pausedWhileAway);

          // Heartbeat (stays running by default)
          const heartbeat = yield* routines.save(
            { botThreadId: botId, kind: "heartbeat" },
            { kind: "user" },
          );
          assert.isFalse(heartbeat.pauseWhenAway);

          // Nightly catch-up (stays running by default)
          const catchUp = yield* routines.save(
            {
              botThreadId: botId,
              title: "Nuko nightly catch-up",
              prompt: catchUpRoutinePrompt,
              schedule: { type: "fixed_time", timeOfDay: "04:00" },
            },
            { kind: "user" },
          );
          assert.isFalse(catchUp.pauseWhenAway);

          // Webhook / mail watcher (stays running by default)
          const mailWatcher = yield* routines.save(
            {
              botThreadId: botId,
              title: "Urgent mail triage",
              prompt: "Check incoming mail: {{body}}",
              schedule: { type: "webhook" },
            },
            { kind: "user" },
          );
          assert.isFalse(mailWatcher.pauseWhenAway);

          // Custom recurring routine explicitly opted out
          const optedOut = yield* routines.save(
            {
              botThreadId: botId,
              title: "Critical uptime probe",
              prompt: "Check production health.",
              schedule: { type: "interval", everyMs: 3_600_000 },
              pauseWhenAway: false,
            },
            { kind: "user" },
          );
          assert.isFalse(optedOut.pauseWhenAway);

          // Before 24h elapses, nothing pauses.
          yield* TestClock.adjust(Duration.hours(12));
          const early = yield* routines.checkAwayPause();
          assert.strictEqual(early.pausedCount, 0);

          // After 24h+ without user activity, only the recurring digest pauses.
          yield* TestClock.adjust(Duration.millis(ROUTINE_AWAY_THRESHOLD_MS));
          const away = yield* routines.checkAwayPause();
          assert.strictEqual(away.pausedCount, 1);

          const listWhileAway = yield* routines.list();
          assert.strictEqual(listWhileAway.awayPause?.pausedCount, 1);
          assert.isFalse(listWhileAway.awayPause?.welcomeBackPending);

          assert.isFalse((yield* routineOf(digest.task.id)).task.enabled);
          assert.isTrue((yield* routineOf(digest.task.id)).pausedWhileAway);
          assert.isTrue((yield* routineOf(heartbeat.task.id)).task.enabled);
          assert.isTrue((yield* routineOf(catchUp.task.id)).task.enabled);
          assert.isTrue((yield* routineOf(mailWatcher.task.id)).task.enabled);
          assert.isTrue((yield* routineOf(optedOut.task.id)).task.enabled);

          // User returns -> arms welcome-back question.
          yield* TestClock.adjust(Duration.minutes(5));
          yield* routines.recordUserActivity(DateTime.formatIso(yield* DateTime.now));

          const listOnReturn = yield* routines.list();
          assert.strictEqual(listOnReturn.awayPause?.pausedCount, 1);
          assert.isTrue(listOnReturn.awayPause?.welcomeBackPending);

          // Clicking "Resume routines" re-enables it and clears welcome-back state.
          const resumed = yield* routines.resolveAwayPause({ action: "resume" });
          assert.strictEqual(resumed.resumedCount, 1);
          assert.strictEqual(resumed.keptPausedCount, 0);

          const digestAfterResume = yield* routineOf(digest.task.id);
          assert.isTrue(digestAfterResume.task.enabled);
          assert.isFalse(digestAfterResume.pausedWhileAway);
          const listAfterResume = yield* routines.list();
          assert.strictEqual(listAfterResume.awayPause?.pausedCount, 0);
          assert.isFalse(listAfterResume.awayPause?.welcomeBackPending);

          // Away again, then user chooses "Keep them paused".
          yield* TestClock.adjust(Duration.millis(ROUTINE_AWAY_THRESHOLD_MS + 60_000));
          assert.strictEqual((yield* routines.checkAwayPause()).pausedCount, 1);
          yield* TestClock.adjust(Duration.minutes(1));
          yield* routines.recordUserActivity();
          assert.isTrue((yield* routines.list()).awayPause?.welcomeBackPending);

          const kept = yield* routines.resolveAwayPause({ action: "keep_paused" });
          assert.strictEqual(kept.resumedCount, 0);
          assert.strictEqual(kept.keptPausedCount, 1);
          assert.isFalse((yield* routineOf(digest.task.id)).task.enabled);
          assert.isFalse((yield* routineOf(digest.task.id)).pausedWhileAway);
          assert.isFalse((yield* routines.list()).awayPause?.welcomeBackPending);

          // Re-enabling manually via scheduled task toggle clears pausedWhileAway too.
          yield* scheduled.setEnabled({ id: digest.task.id, enabled: true });
          yield* TestClock.adjust(Duration.millis(ROUTINE_AWAY_THRESHOLD_MS + 60_000));
          assert.strictEqual((yield* routines.checkAwayPause()).pausedCount, 1);
          yield* scheduled.setEnabled({ id: digest.task.id, enabled: true });
          assert.isFalse((yield* routineOf(digest.task.id)).pausedWhileAway);
          assert.strictEqual((yield* routines.list()).awayPause?.pausedCount, 0);
        }),
      );
    },
  );

  it.effect(
    "resets away-pause when converting a clock routine to a webhook, preserves keep_paused across pending approvals, and skips expired one-time tasks during resume",
    () => {
      const world = makeRoutineWorld();
      return run(
        world,
        Effect.gen(function* () {
          const routines = yield* RoutineService.RoutineService;
          const sql = yield* SqlClient.SqlClient;

          // 1. Clock routine converted to a webhook without explicit pauseWhenAway resets to false.
          const clock = yield* routines.save(
            {
              botThreadId: botId,
              title: "Inbox check",
              prompt: "Check inbox.",
              schedule: { type: "interval", everyMs: 3_600_000 },
              pauseWhenAway: true,
            },
            { kind: "user" },
          );
          assert.isTrue(clock.pauseWhenAway);
          const converted = yield* routines.save(
            {
              id: clock.task.id,
              botThreadId: botId,
              title: "Inbox watcher",
              prompt: "Check incoming mail: {{body}}",
              schedule: { type: "webhook" },
            },
            { kind: "user" },
          );
          assert.isFalse(converted.pauseWhenAway);

          // 2. Opted-in one-time task that expires while away must not block resuming other routines.
          const now = yield* DateTime.now;
          const oneTime = yield* routines.save(
            {
              botThreadId: botId,
              title: "One-off reminder",
              prompt: "Ping once.",
              schedule: {
                type: "once",
                runAt: DateTime.formatIso(DateTime.add(now, { hours: 2 })),
              },
              pauseWhenAway: true,
            },
            { kind: "user" },
          );
          const recurring = yield* routines.save(
            {
              botThreadId: botId,
              title: "Hourly rollup",
              prompt: "Roll up metrics.",
              schedule: { type: "interval", everyMs: 3_600_000 },
            },
            { kind: "user" },
          );

          yield* TestClock.adjust(Duration.millis(ROUTINE_AWAY_THRESHOLD_MS + 60_000));
          const away = yield* routines.checkAwayPause();
          assert.strictEqual(away.pausedCount, 2);

          // Both were paused; oneTime's runAt (2h) is now in the past (>24h elapsed).
          // Resuming must skip the expired one-time task and still resume the recurring routine.
          yield* routines.recordUserActivity();
          const resumed = yield* routines.resolveAwayPause({ action: "resume" });
          assert.strictEqual(resumed.resumedCount, 1);
          assert.strictEqual(resumed.keptPausedCount, 1);
          assert.isTrue((yield* routineOf(recurring.task.id)).task.enabled);
          assert.isFalse((yield* routineOf(oneTime.task.id)).task.enabled);
          assert.isFalse((yield* routineOf(oneTime.task.id)).pausedWhileAway);

          // 3. Pending faster-schedule approval on an away-paused routine honors "keep_paused".
          const proposed = yield* routines.save(
            {
              id: recurring.task.id,
              botThreadId: botId,
              schedule: { type: "interval", everyMs: 300_000 },
            },
            { kind: "bot" },
          );
          assert.isNotNull(proposed.pendingChange);
          yield* TestClock.adjust(Duration.millis(ROUTINE_AWAY_THRESHOLD_MS + 60_000));
          assert.strictEqual((yield* routines.checkAwayPause()).pausedCount, 1);
          yield* routines.recordUserActivity();
          yield* routines.resolveAwayPause({ action: "keep_paused" });

          const afterKeep = yield* routineOf(recurring.task.id);
          assert.isFalse(afterKeep.task.enabled);
          assert.isFalse(afterKeep.pendingChange?.enabled);

          const approved = yield* routines.decide({
            id: recurring.task.id,
            approve: true,
            from: "page",
            ...(afterKeep.pendingChange?.requestId === undefined
              ? {}
              : { requestId: afterKeep.pendingChange.requestId }),
          });
          assert.isFalse(approved.task.enabled);

          // 4. Crash-recovery reconciliation clears torn paused_while_away on an enabled task.
          yield* sql`UPDATE nuko_routines SET paused_while_away = 1 WHERE task_id = ${converted.task.id}`;
          yield* routines.reconcile();
          assert.isFalse((yield* routineOf(converted.task.id)).pausedWhileAway);

          // 5. Expired one-time task + archived Bot: unarchive still restores the recurring routine.
          const recurring2 = yield* routines.save(
            {
              botThreadId: botId,
              title: "Post-archive digest",
              prompt: "Digest.",
              schedule: { type: "interval", everyMs: 3_600_000 },
            },
            { kind: "user" },
          );
          const now2 = yield* DateTime.now;
          const expiringOnce = yield* routines.save(
            {
              botThreadId: botId,
              title: "Expiring once",
              prompt: "Once.",
              schedule: {
                type: "once",
                runAt: DateTime.formatIso(DateTime.add(now2, { hours: 1 })),
              },
              pauseWhenAway: true,
            },
            { kind: "user" },
          );
          yield* TestClock.adjust(Duration.millis(ROUTINE_AWAY_THRESHOLD_MS + 60_000));
          assert.strictEqual((yield* routines.checkAwayPause()).pausedCount, 2);
          world.bot.archivedAt = DateTime.formatIso(yield* DateTime.now);
          yield* routines.resolveAwayPause({ action: "resume" });
          assert.isFalse((yield* routineOf(expiringOnce.task.id)).pausedWithBot);
          assert.isTrue((yield* routineOf(recurring2.task.id)).pausedWithBot);

          world.bot.archivedAt = null;
          yield* routines.reconcile();
          assert.isTrue((yield* routineOf(recurring2.task.id)).task.enabled);
          assert.isFalse((yield* routineOf(expiringOnce.task.id)).task.enabled);
        }),
      );
    },
  );

  it.effect(
    "exposes pauseWhenAway (true/false/null) on t3_bot_routine_save and reports pauseWhenAway, default state, and pausedWhileAway in t3_bot_routine_list",
    () => {
      const world = makeRoutineWorld();
      Object.assign(world.bot, {
        activeRunId: RunId.make("run:bot"),
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const tools = McpHttpServer.toolkitRegistration(RoutineToolkit, routineToolHandlers).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.mock(BotService.BotService)({
            isBot: (threadId) => Effect.succeed(world.threads.get(threadId)?.botConfig != null),
          }),
        ),
        Layer.provide(
          Layer.mock(WatcherService.WatcherService)({ list: () => Effect.succeed([]) }),
        ),
        Layer.provide(Layer.mock(WaitService.WaitService)({})),
        Layer.provide(Layer.mock(CheckBackService.CheckBackService)({})),
        Layer.provide(Layer.mock(HistorySearchService.BotHistorySearchService)({})),
        Layer.provide(Layer.mock(IntentService.IntentService)({})),
        Layer.provide(Layer.mock(ProposalService.ProposalService)({})),
      );
      const clientInfo = { name: "away-pause-tools-test", version: "1" };
      const client = McpSchema.McpServerClient.of({
        clientId: 1,
        clientCapabilities: {},
        clientInfo,
        protocolVersion: "2025-06-18",
        initializePayload: { capabilities: {}, clientInfo, protocolVersion: "2025-06-18" },
        getClient: Effect.die("In-process calls need no client connection."),
      });

      interface ToolRoutine {
        readonly routineId: ScheduledTaskId;
        readonly title: string;
        readonly paused: boolean;
        readonly waitingForUser: boolean;
        readonly pauseWhenAway: boolean;
        readonly pauseWhenAwayIsDefault: boolean;
        readonly pausedWhileAway: boolean;
      }

      return Effect.gen(function* () {
        const routines = yield* RoutineService.RoutineService;
        const server = yield* McpServer.McpServer;
        const call = (name: string, args: object = {}) =>
          server.callTool({ name, arguments: args }).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              environmentId: EnvironmentId.make("env:here"),
              requestNamespace: botId,
              capabilities: new Set(["orchestration" as const]),
              issuedAt: 1,
              client: undefined,
              thread: {
                threadId: botId,
                bot: true,
                providerSessionId: `session:${botId}`,
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
            }),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

        const save = (args: object) =>
          call("t3_bot_routine_save", args).pipe(
            Effect.map((result) => {
              assert.isNotTrue(result.isError, JSON.stringify(result.content));
              return result.structuredContent as ToolRoutine;
            }),
          );
        const list = () =>
          call("t3_bot_routine_list").pipe(
            Effect.map((result) => {
              assert.isNotTrue(result.isError, JSON.stringify(result.content));
              return (result.structuredContent as { readonly routines: ReadonlyArray<ToolRoutine> })
                .routines;
            }),
          );

        // 1. Recurring interval routine defaults to pauseWhenAway: true (default).
        const mail = yield* save({
          title: "Hourly mail check",
          prompt: "Check urgent mail.",
          schedule: { type: "interval", everyMs: 3_600_000 },
        });
        assert.isTrue(mail.pauseWhenAway);
        assert.isTrue(mail.pauseWhenAwayIsDefault);
        assert.isFalse(mail.pausedWhileAway);

        // 2. Fixed-time routine created with explicit pauseWhenAway: false.
        const health = yield* save({
          title: "Nightly fleet health check",
          prompt: "Check fleet health.",
          schedule: { type: "fixed_time", timeOfDay: "03:00" },
          pauseWhenAway: false,
        });
        assert.isFalse(health.pauseWhenAway);
        assert.isFalse(health.pauseWhenAwayIsDefault);
        assert.isFalse(health.pausedWhileAway);

        // 3. Metadata-only update: opt out -> explicit true -> null restores default.
        const optedOut = yield* save({ routineId: mail.routineId, pauseWhenAway: false });
        assert.isFalse(optedOut.pauseWhenAway);
        assert.isFalse(optedOut.pauseWhenAwayIsDefault);

        const explicitTrue = yield* save({ routineId: mail.routineId, pauseWhenAway: true });
        assert.isTrue(explicitTrue.pauseWhenAway);
        assert.isFalse(explicitTrue.pauseWhenAwayIsDefault);

        const restored = yield* save({ routineId: mail.routineId, pauseWhenAway: null });
        assert.isTrue(restored.pauseWhenAway);
        assert.isTrue(restored.pauseWhenAwayIsDefault);

        // 4. Webhook routine defaults to false, overrides to true, null restores false.
        const webhook = yield* save({
          title: "Urgent alerts",
          prompt: "Handle alert: {{body}}",
          schedule: { type: "webhook" },
        });
        assert.isFalse(webhook.pauseWhenAway);
        assert.isTrue(webhook.pauseWhenAwayIsDefault);

        const webhookOn = yield* save({ routineId: webhook.routineId, pauseWhenAway: true });
        assert.isTrue(webhookOn.pauseWhenAway);
        assert.isFalse(webhookOn.pauseWhenAwayIsDefault);

        const webhookDefault = yield* save({ routineId: webhook.routineId, pauseWhenAway: null });
        assert.isFalse(webhookDefault.pauseWhenAway);
        assert.isTrue(webhookDefault.pauseWhenAwayIsDefault);

        // 5. After 24h away, t3_bot_routine_list reflects pausedWhileAway accurately.
        yield* TestClock.adjust(Duration.millis(ROUTINE_AWAY_THRESHOLD_MS + 60_000));
        assert.strictEqual((yield* routines.checkAwayPause()).pausedCount, 1);

        const listed = yield* list();
        const byId = new Map(listed.map((routine) => [routine.routineId, routine]));

        const mailListed = byId.get(mail.routineId)!;
        assert.isTrue(mailListed.paused);
        assert.isTrue(mailListed.pauseWhenAway);
        assert.isTrue(mailListed.pauseWhenAwayIsDefault);
        assert.isTrue(mailListed.pausedWhileAway);

        const healthListed = byId.get(health.routineId)!;
        assert.isFalse(healthListed.paused);
        assert.isFalse(healthListed.pauseWhenAway);
        assert.isFalse(healthListed.pauseWhenAwayIsDefault);
        assert.isFalse(healthListed.pausedWhileAway);

        const webhookListed = byId.get(webhook.routineId)!;
        assert.isFalse(webhookListed.paused);
        assert.isFalse(webhookListed.pauseWhenAway);
        assert.isTrue(webhookListed.pauseWhenAwayIsDefault);
        assert.isFalse(webhookListed.pausedWhileAway);

        // 6. Approving a webhook -> faster clock switch preserves an explicit pauseWhenAway: false,
        //    and omitting pauseWhenAway on a schedule-type switch resets to the new trigger's default.
        const pendingOptOut = yield* save({
          routineId: webhook.routineId,
          schedule: { type: "interval", everyMs: 600_000 },
          pauseWhenAway: false,
        });
        assert.isTrue(pendingOptOut.waitingForUser);
        // Live webhook stays untouched until approved.
        assert.isTrue(pendingOptOut.pauseWhenAwayIsDefault);

        const pendingBeforeApprove = yield* routineOf(webhook.routineId);
        const approvedOptOut = yield* routines.decide({
          id: webhook.routineId,
          approve: true,
          from: "page",
          ...(pendingBeforeApprove.pendingChange?.requestId === undefined
            ? {}
            : { requestId: pendingBeforeApprove.pendingChange.requestId }),
        });
        assert.isFalse(approvedOptOut.pauseWhenAway);
        assert.isFalse(approvedOptOut.pauseWhenAwayIsDefault);

        const webhookDefaultSwitch = yield* save({
          title: "Second webhook",
          prompt: "Handle alert: {{body}}",
          schedule: { type: "webhook" },
          pauseWhenAway: false,
        });
        yield* save({
          routineId: webhookDefaultSwitch.routineId,
          schedule: { type: "interval", everyMs: 600_000 },
        });
        const pendingSwitch = yield* routineOf(webhookDefaultSwitch.routineId);
        const approvedDefaultSwitch = yield* routines.decide({
          id: webhookDefaultSwitch.routineId,
          approve: true,
          from: "page",
          ...(pendingSwitch.pendingChange?.requestId === undefined
            ? {}
            : { requestId: pendingSwitch.pendingChange.requestId }),
        });
        assert.isTrue(approvedDefaultSwitch.pauseWhenAway);
        assert.isTrue(approvedDefaultSwitch.pauseWhenAwayIsDefault);
      }).pipe(
        Effect.provide(tools.pipe(Layer.provideMerge(world.layer))),
        Effect.provideService(ServerActivation, Effect.never),
        Effect.provide(SqlitePersistence.layerMemory),
      );
    },
  );
});
