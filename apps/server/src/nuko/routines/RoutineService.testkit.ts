/** Shared fixtures for RoutineService.test.ts and its moved regression tests. */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert } from "@effect/vitest";
import { ScheduledTaskId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schema from "effect/Schema";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerConfig from "../../config.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { catchUpRoutinePrompt } from "../catchUpRoutinePrompt.ts";
import * as RoutineService from "./RoutineService.ts";
import { botId, makeRoutineWorld, model } from "./RoutineTestkit.ts";
import { findOccurrenceByThread } from "./routineStore.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

export const fifteenMinutes = { type: "interval", everyMs: 15 * 60_000 } as const;

export const fiveMinutes = 5 * 60_000;

export const cheaper = { ...model, model: "gpt-5-mini" };

export const run = <A, E>(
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

export const services = Effect.all({
  routines: RoutineService.RoutineService,
  scheduled: ScheduledTaskService.ScheduledTaskService,
});

export const routineOf = (id: ScheduledTaskId) =>
  RoutineService.RoutineService.pipe(
    Effect.flatMap((routines) => routines.list()),
    Effect.map(({ routines }) => routines.find((routine) => routine.task.id === id)!),
  );

/**
 * Ends a catch-up routine run whose agent's verify last skipped on the maintenance lock, the way
 * `how` says, and returns the status the server recorded for the cycle.
 */
export const catchUpCycleAfterSkip = (
  how:
    | "continuation"
    | "cancelled work"
    | "continuation failed"
    | "continuation failed before start"
    | "continuation failed before start while retrying",
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-routine-restart-" });
    const directory = path.join(home, "catch-up");
    yield* fs.makeDirectory(directory);
    const world = makeRoutineWorld();
    return yield* run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const sql = yield* SqlClient.SqlClient;
        const routine = yield* routines.save(
          { botThreadId: botId, title: "Nuko nightly catch-up", prompt: catchUpRoutinePrompt },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: routine.task.id });
        const worker = world.launched.at(-1)!.threadId!;
        const startedAt = (yield* findOccurrenceByThread(sql, worker))!.startedAt;
        const cycle = `${DateTime.formatIsoDate(
          DateTime.makeZonedUnsafe(startedAt, { timeZone: DateTime.zoneMakeLocal() }),
        )}T01`;
        // The agent's verify loop met the updater's lock, then the update restarted the server.
        yield* fs.writeFileString(
          path.join(directory, "attempt.json"),
          encodeJson({
            id: "1d0f6ab4-2a43-4c8e-9a51-1e0f6b3c2d11",
            night: cycle.slice(0, 10),
            cycle,
            at: startedAt,
            threadId: worker,
            status: "skipped",
            step: null,
            reason: "Another maintenance job is running.",
            logPath: path.join(directory, "verify.log"),
            commit: null,
            upstream: { main: null },
          }),
        );
        const cut = world.finishRun(worker, "completed", "Retrying verify in the background.");
        if (how === "cancelled work") {
          // The server did not continue the run, and its restart cancelled the loop it awaited.
          cut.restartCancelledBackgroundWork = [
            { kind: "shell", label: "Retry verify", awaited: true },
          ];
          yield* routines.handleRunSettled({
            threadId: worker,
            runId: cut.id,
            outcome: "completed",
          });
        } else if (how === "continuation failed before start while retrying") {
          const resumed = world.startReportRun(worker, { kind: "system" });
          resumed.restartContinuationOfRunId = cut.id;
          (resumed as { startedAt: DateTime.Utc | null }).startedAt = null;
          const releaseRetry = world.holdRestart(resumed.id);
          world.finishRun(worker, "failed", null);
          yield* routines.handleRunSettled({
            threadId: worker,
            runId: resumed.id,
            outcome: "failed",
          });
          releaseRetry();
          for (let attempt = 0; attempt < 50; attempt += 1) {
            yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
            if (
              (yield* routineOf(routine.task.id)).lastResult !== null &&
              (yield* fs.exists(path.join(directory, "last.json")))
            )
              break;
          }
        } else {
          const release = world.holdRestart(cut.id);
          yield* routines.handleRunSettled({
            threadId: worker,
            runId: cut.id,
            outcome: "completed",
          });
          const resumed = world.startReportRun(worker, { kind: "system" });
          resumed.restartContinuationOfRunId = cut.id;
          if (how === "continuation failed before start") {
            (resumed as { startedAt: DateTime.Utc | null }).startedAt = null;
          }
          release();
          yield* routines.reconcile();
          if (how === "continuation failed before start") {
            world.finishRun(worker, "failed", null);
            yield* routines.reconcile();
          } else {
            const outcome = how === "continuation" ? "completed" : "failed";
            // Its new verify loop is not listed on the thread yet when the continuation ends.
            world.finishRun(worker, outcome, "The verify retry loop is running again.");
            yield* routines.handleRunSettled({ threadId: worker, runId: resumed.id, outcome });
          }
        }
        const last = decodeJson(yield* fs.readFileString(path.join(directory, "last.json"))) as {
          readonly cycle: string;
          readonly status: string;
        };
        assert.strictEqual(last.cycle, cycle);
        const notices = (yield* fs.exists(path.join(home, "maintenance-failures")))
          ? yield* fs.readDirectory(path.join(home, "maintenance-failures"))
          : [];
        return { status: last.status, notices: notices.length };
      }),
    ).pipe(Effect.provide(ServerConfig.layerTest(home, home)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

export const catchUpFailureSettledByBothPaths = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-routine-restart-" });
    const directory = path.join(home, "catch-up");
    yield* fs.makeDirectory(directory);
    const world = makeRoutineWorld();
    return yield* run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const sql = yield* SqlClient.SqlClient;
        const routine = yield* routines.save(
          { botThreadId: botId, title: "Nuko nightly catch-up", prompt: catchUpRoutinePrompt },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: routine.task.id });
        const worker = world.launched.at(-1)!.threadId!;
        const startedAt = (yield* findOccurrenceByThread(sql, worker))!.startedAt;
        const cycle = `${DateTime.formatIsoDate(
          DateTime.makeZonedUnsafe(startedAt, { timeZone: DateTime.zoneMakeLocal() }),
        )}T01`;
        yield* fs.writeFileString(
          path.join(directory, "attempt.json"),
          encodeJson({
            id: "1d0f6ab4-2a43-4c8e-9a51-1e0f6b3c2d11",
            night: cycle.slice(0, 10),
            cycle,
            at: startedAt,
            threadId: worker,
            status: "skipped",
            step: null,
            reason: "Another maintenance job is running.",
            logPath: path.join(directory, "verify.log"),
            commit: null,
            upstream: { main: null },
          }),
        );
        const cut = world.finishRun(worker, "completed", "Retrying verify in the background.");
        const resumed = world.startReportRun(worker, { kind: "system" });
        resumed.restartContinuationOfRunId = cut.id;
        (resumed as { startedAt: DateTime.Utc | null }).startedAt = null;
        world.finishRun(worker, "failed", null);
        const bothChecked = yield* Deferred.make<void>();
        let arrived = 0;
        world.gateThreadRecords((threadId, fields, filter) => {
          const options = filter as { messageRoles?: ReadonlyArray<string>; messageIds?: unknown };
          if (
            threadId !== worker ||
            !fields.includes("messages") ||
            options.messageRoles?.includes("user") !== true ||
            options.messageIds !== undefined
          ) {
            return Effect.void;
          }
          arrived += 1;
          if (arrived === 2) {
            return Deferred.succeed(bothChecked, undefined).pipe(Effect.asVoid);
          }
          return Deferred.await(bothChecked);
        });
        yield* Effect.all(
          [
            routines.reconcile(),
            routines.handleRunSettled({
              threadId: worker,
              runId: resumed.id,
              outcome: "failed",
            }),
          ],
          { concurrency: "unbounded" },
        );
        world.gateThreadRecords(undefined);
        const occurrence = yield* findOccurrenceByThread(sql, worker);
        const settledRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM nuko_routine_runs
          WHERE thread_id = ${worker} AND state = 'settled'
        `;
        const last = decodeJson(yield* fs.readFileString(path.join(directory, "last.json"))) as {
          readonly cycle: string;
          readonly status: string;
        };
        const notices = yield* fs.readDirectory(path.join(home, "maintenance-failures"));
        return {
          state: occurrence?.state ?? null,
          resultKind: occurrence?.resultKind ?? null,
          lastCycle: last.cycle,
          lastStatus: last.status,
          settledRows: settledRows[0]?.count ?? 0,
          notices: notices.length,
        };
      }),
    ).pipe(Effect.provide(ServerConfig.layerTest(home, home)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

export const catchUpFailureAfterLastWriteFailure = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-routine-outbox-" });
    const directory = path.join(home, "catch-up");
    yield* fs.makeDirectory(directory);
    const last = path.join(directory, "last.json");
    yield* fs.makeDirectory(last);
    const queue = path.join(home, "maintenance-failures");
    const world = makeRoutineWorld();
    return yield* run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const sql = yield* SqlClient.SqlClient;
        const routine = yield* routines.save(
          { botThreadId: botId, title: "Nuko nightly catch-up", prompt: catchUpRoutinePrompt },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: routine.task.id });
        const worker = world.launched.at(-1)!.threadId!;
        const run = world.finishRun(worker, "failed", "Verify failed three times.");
        yield* routines.handleRunSettled({
          threadId: worker,
          runId: run.id,
          outcome: "failed",
        });
        const occurrence = yield* findOccurrenceByThread(sql, worker);
        const beforeRetry = {
          settled: occurrence?.state ?? null,
          queueExists: yield* fs.exists(queue),
          noticeFiles: (yield* fs.exists(queue)) ? yield* fs.readDirectory(queue) : [],
        };
        yield* fs.remove(last, { recursive: true });
        yield* routines.reconcile();
        const afterRetryNoticeFiles = yield* fs.readDirectory(queue);
        const lastResult = decodeJson(yield* fs.readFileString(last)) as {
          readonly status: string;
        };
        const settledRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM nuko_routine_runs
          WHERE thread_id = ${worker} AND state = 'settled'
        `;
        const outboxRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM nuko_maintenance_failure_outbox
        `;
        yield* routines.reconcile();
        const afterSecondRetryNoticeFiles = yield* fs.readDirectory(queue);
        return {
          beforeSettled: beforeRetry.settled,
          beforeQueueExists: beforeRetry.queueExists,
          beforeNoticeFiles: beforeRetry.noticeFiles,
          afterRetryNoticeFiles,
          afterSecondRetryNoticeFiles,
          lastStatus: lastResult.status,
          settledRows: settledRows[0]?.count ?? 0,
          outboxRows: outboxRows[0]?.count ?? 0,
          sent: world.sent.length,
        };
      }),
    ).pipe(Effect.provide(ServerConfig.layerTest(home, home)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

export const catchUpFailureWithFailedSettlement = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-routine-settle-" });
    const world = makeRoutineWorld();
    return yield* run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const sql = yield* SqlClient.SqlClient;
        const routine = yield* routines.save(
          { botThreadId: botId, title: "Nuko nightly catch-up", prompt: catchUpRoutinePrompt },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: routine.task.id });
        const worker = world.launched.at(-1)!.threadId!;
        yield* sql`
          CREATE TRIGGER fail_routine_settlement
          BEFORE UPDATE OF state ON nuko_routine_runs
          WHEN NEW.state = 'settled'
          BEGIN SELECT RAISE(ABORT, 'settlement failed'); END
        `;
        const run = world.finishRun(worker, "failed", "Verify failed three times.");
        const handled = yield* routines.handleRunSettled({
          threadId: worker,
          runId: run.id,
          outcome: "failed",
        });
        const occurrence = yield* findOccurrenceByThread(sql, worker);
        const outboxRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM nuko_maintenance_failure_outbox
        `;
        return {
          handled,
          state: occurrence?.state ?? null,
          lastResult: (yield* routineOf(routine.task.id)).lastResult,
          outboxRows: outboxRows[0]?.count ?? 0,
          queueExists: yield* fs.exists(path.join(home, "maintenance-failures")),
          lastExists: yield* fs.exists(path.join(home, "catch-up", "last.json")),
          sent: world.sent.length,
        };
      }),
    ).pipe(Effect.provide(ServerConfig.layerTest(home, home)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

export const catchUpFailureOutboxAcrossRestart = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-routine-restart-outbox-" });
    const directory = path.join(home, "catch-up");
    yield* fs.makeDirectory(directory);
    const last = path.join(directory, "last.json");
    const queue = path.join(home, "maintenance-failures");
    const dbPath = path.join(home, "state.sqlite");
    yield* fs.makeDirectory(last);
    const world1 = makeRoutineWorld();
    const first = yield* Effect.scoped(
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const sql = yield* SqlClient.SqlClient;
        const routine = yield* routines.save(
          { botThreadId: botId, title: "Nuko nightly catch-up", prompt: catchUpRoutinePrompt },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: routine.task.id });
        const worker = world1.launched.at(-1)!.threadId!;
        const run = world1.finishRun(worker, "failed", "Verify failed three times.");
        yield* routines.handleRunSettled({
          threadId: worker,
          runId: run.id,
          outcome: "failed",
        });
        const occurrence = yield* findOccurrenceByThread(sql, worker);
        const outboxRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM nuko_maintenance_failure_outbox
        `;
        return {
          state: occurrence?.state ?? null,
          outboxRows: outboxRows[0]?.count ?? 0,
          queueExists: yield* fs.exists(queue),
          sent: world1.sent.length,
        };
      }).pipe(
        Effect.provide(world1.layer),
        Effect.provideService(ServerActivation, Effect.never),
        Effect.provide(
          Layer.mergeAll(
            SqlitePersistence.layerFromPath(dbPath),
            ServerConfig.layerTest(home, home),
          ),
        ),
      ),
    );
    yield* fs.remove(last, { recursive: true });
    const world2 = makeRoutineWorld();
    const second = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* RoutineService.RoutineService;
        const sql = yield* SqlClient.SqlClient;
        const outboxRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM nuko_maintenance_failure_outbox
        `;
        return { outboxRows: outboxRows[0]?.count ?? 0 };
      }).pipe(
        Effect.provide(world2.layer),
        Effect.provideService(ServerActivation, Effect.never),
        Effect.provide(
          Layer.mergeAll(
            SqlitePersistence.layerFromPath(dbPath),
            ServerConfig.layerTest(home, home),
          ),
        ),
      ),
    );
    const lastResult = decodeJson(yield* fs.readFileString(last)) as {
      readonly status: string;
    };
    const noticeFiles = yield* fs.readDirectory(queue);
    return {
      firstSettled: first.state,
      firstOutboxRows: first.outboxRows,
      firstQueueExists: first.queueExists,
      firstSent: first.sent,
      secondOutboxRows: second.outboxRows,
      lastStatus: lastResult.status,
      noticeFiles,
    };
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
