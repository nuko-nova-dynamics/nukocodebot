import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { hasFreshSettleBlocker, loadSweepAuxLocks } from "./autoSettle/dbGuards.ts";
import { listNoticesNoLongerInReview } from "./botChat/chiefNotice.ts";
import { ensureRuleCopies, makeRuleCopies } from "./botChat/ruleCopies.ts";
import {
  ensureBotChatTables,
  findSave,
  insertSave,
  listChiefReviewQuestions,
  listOpenSourcedQuestions,
  listUnannouncedRows,
  listUndeliveredQuestions,
} from "./botChat/store.ts";
import { selectTrackedBoxForOrphanReap } from "./boxes/lifetime.ts";
import { ensureLifetimeTables, pullRequestsOf, readLifetime } from "./boxes/lifetimeStore.ts";
import { boxStore, boxesIn, insertBox, isDeletedBox, readBox } from "./boxes/store.ts";
import { ensureCheckBacksTable, listDueOrStartingCheckBacks } from "./checkBacks/store.ts";
import { readActiveControlRules } from "./memory/controlRules.ts";
import {
  ensureUserDeliveryOutboxTable,
  hasOutboxDeliveryForMessage,
} from "./notifications/userDeliveryOutbox.ts";
import { ensureOpenWorkTable, makeOpenWorkStore } from "./openWork/openWorkStore.ts";
import {
  activeOccurrences,
  ensureRoutineTables,
  isRoutineRunThread,
  listRoutineOwners,
  readAwayState,
} from "./routines/routineStore.ts";
import {
  ensureRsiTables,
  getRsiBudget,
  listKnownRsiBotIds,
  setImprovementApprovalQuestionId,
} from "./rsi/store.ts";
import { ensureCopyTables } from "./standby/copyStore.ts";
import { ensureHandBackTables, readHandBackHistory } from "./standby/handBack.ts";
import { selectIncomingStandbyOwner } from "./standby/StandbyService.ts";
import { chiefBot } from "./tellChief.ts";
import { ensureWatcherTable, listWatchers } from "./watchers/watcherStore.ts";
import {
  ensureWorkerHeldEnds,
  makeWorkerHeldEnds,
  openWorkerDeliveryOwners,
} from "./workerHeldEnds.ts";
import { sweepWorkerMoves } from "./workerMove/recovery.ts";
import { guardLinkedWorkerWake, peerRow, workerMoveStore } from "./workerMove/store.ts";

const withWalFileDb = <A, E>(
  use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-reader-pool-" });
    const filename = path.join(dir, "state.sqlite");
    const layer = NodeSqliteClient.layer({
      filename,
      readerWorker: true,
      writerWorker: true,
    });
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      return yield* use(sql);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const assertSerializedBehindWriter = <A, E, EWrite>(
  sql: SqlClient.SqlClient,
  write: Effect.Effect<void, EWrite>,
  read: Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void, EWrite | SqlError.SqlError>();
    const release = yield* Deferred.make<void>();
    const readStarted = yield* Deferred.make<void>();
    const writer = yield* Effect.forkChild(
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* write;
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          }),
        )
        .pipe(Effect.onError((cause) => Deferred.failCause(started, cause))),
    );
    yield* Deferred.await(started);
    let readDone = false;
    const readerFiber = yield* Effect.forkChild(
      Deferred.succeed(readStarted, undefined).pipe(
        Effect.andThen(read),
        Effect.tap(() =>
          Effect.sync(() => {
            readDone = true;
          }),
        ),
      ),
    );
    yield* Deferred.await(readStarted);
    yield* sql`SELECT 1 AS ok`.pipe(NodeSqliteClient.readOnly);
    yield* sql`SELECT 1 AS ok`.pipe(NodeSqliteClient.readOnly);
    assert.isFalse(readDone);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(writer);
    return yield* Fiber.join(readerFiber);
  });

describe("Nuko reader-pool SELECTs under a held writer lock", () => {
  it.live("plain Nuko SELECTs return while the writer holds a transaction", () =>
    withWalFileDb((sql) =>
      Effect.gen(function* () {
        yield* ensureCopyTables(sql);
        yield* ensureHandBackTables(sql);
        yield* workerMoveStore;
        yield* boxStore;
        yield* ensureLifetimeTables(sql);
        yield* ensureBotChatTables(sql);
        yield* ensureRuleCopies(sql, undefined);
        yield* ensureWorkerHeldEnds(sql);
        yield* ensureOpenWorkTable(sql);
        yield* ensureRoutineTables(sql);
        yield* ensureCheckBacksTable(sql);
        yield* ensureWatcherTable(sql);
        yield* ensureUserDeliveryOutboxTable(sql);
        yield* ensureRsiTables(sql);
        yield* sql`
          CREATE TABLE IF NOT EXISTS orchestration_v2_projection_threads (
            thread_id TEXT PRIMARY KEY,
            deleted_at TEXT,
            archived_at TEXT,
            created_at TEXT NOT NULL,
            payload_json TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE TABLE IF NOT EXISTS orchestration_v2_projection_messages (
            message_id TEXT PRIMARY KEY,
            run_id TEXT
          )
        `;
        yield* sql`
          CREATE TABLE IF NOT EXISTS orchestration_v2_projection_runs (
            thread_id TEXT NOT NULL,
            run_id TEXT NOT NULL,
            status TEXT NOT NULL,
            payload_json TEXT NOT NULL
          )
        `;

        const botId = ThreadId.make("bot-reader-1");
        const workerId = ThreadId.make("worker-reader-1");
        const envId = EnvironmentId.make("env-peer-1");
        const taskId = ScheduledTaskId.make("task-reader-1");
        const nowIso = "2026-12-25T10:00:00.000Z";

        yield* sql`
          INSERT INTO nuko_standby_home
            (bot, standby, enrollment_id, snapshot_json, revision, acknowledged_revision, last_copied_at, reason, reverse_session_id)
          VALUES (${botId}, ${envId}, 'enr-1', '{}', 1, 1, ${nowIso}, NULL, 'sess-1')
        `;
        yield* sql`
          INSERT INTO nuko_worker_move_peers
            (thread_id, move_id, owner_environment, owner_thread, state, data)
          VALUES (${workerId}, 'move-1', ${envId}, ${botId}, 'active', '{}')
        `;
        yield* insertBox(sql, {
          id: "box-1",
          box_name: "box-one",
          size: 4,
          owner_environment: envId,
          caller_thread_id: botId,
          parent_thread_id: botId,
          depth: 1,
          expires_at: "2026-12-26T00:00:00.000Z",
          created_at: nowIso,
        });
        yield* readLifetime(sql, "box-1");
        yield* sql`
          INSERT INTO nuko_worker_held_ends (thread_id, run_id, ordinal, completed_at, provider_instance_id, held)
          VALUES (${workerId}, 'run-1', 1, ${nowIso}, 'prov-1', 1)
        `;

        const blockedRows = yield* assertSerializedBehindWriter(
          sql,
          sql`UPDATE nuko_boxes SET size = 4 WHERE id = 'box-1'`.pipe(Effect.asVoid),
          sql<{ id: string }>`SELECT id FROM nuko_boxes WHERE id = 'box-1'`,
        );
        assert.strictEqual(blockedRows[0]?.id, "box-1");

        const writerEnteredAfter = yield* Deferred.make<void>();
        const releaseAfter = yield* Deferred.make<void>();
        const holderAfter = yield* Effect.forkChild(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`UPDATE nuko_boxes SET size = 8 WHERE id = 'box-1'`;
              yield* Deferred.succeed(writerEnteredAfter, undefined);
              yield* Deferred.await(releaseAfter);
            }),
          ),
        );
        yield* Deferred.await(writerEnteredAfter);

        const openWork = makeOpenWorkStore(sql);
        let guardRan = false;
        const [
          peer,
          _moved,
          box,
          boxes,
          deletedBox,
          lifetime,
          prs,
          heldEnds,
          deliveryOwners,
          unannounced,
          chiefQs,
          undelivered,
          sourced,
          openItems,
          liveLinked,
          owners,
          activeRuns,
          isRoutine,
          away,
          controlRules,
          auxLocks,
          dueCbs,
          watchers,
          hasOutbox,
          budget,
          knownBots,
          handBacks,
          chief,
          staleNotices,
        ] = yield* Effect.all([
          peerRow(sql, workerId),
          guardLinkedWorkerWake(
            sql,
            botId,
            envId,
            workerId,
          )(
            Effect.sync(() => {
              guardRan = true;
            }),
          ),
          readBox(sql, "box-1"),
          boxesIn(sql, "creating"),
          isDeletedBox(sql, envId),
          readLifetime(sql, "box-1"),
          pullRequestsOf(sql, "box-1"),
          makeWorkerHeldEnds(sql).all,
          openWorkerDeliveryOwners(sql, workerId, RunId.make("run-0")),
          listUnannouncedRows(sql, nowIso),
          listChiefReviewQuestions(sql),
          listUndeliveredQuestions(sql),
          listOpenSourcedQuestions(sql),
          openWork.allOpen,
          openWork.liveLinked,
          listRoutineOwners(sql),
          activeOccurrences(sql, taskId),
          isRoutineRunThread(sql, workerId),
          readAwayState(sql, nowIso),
          readActiveControlRules(sql, botId),
          loadSweepAuxLocks(sql),
          listDueOrStartingCheckBacks(sql, nowIso),
          listWatchers(sql),
          hasOutboxDeliveryForMessage(sql, botId, nowIso),
          getRsiBudget(sql, botId),
          listKnownRsiBotIds(sql),
          readHandBackHistory(sql, botId),
          chiefBot(sql),
          listNoticesNoLongerInReview(sql),
          sweepWorkerMoves(sql, () => Effect.void),
          makeRuleCopies({
            sql,
            memory: Option.none(),
            hindsightBank: undefined,
            destinations: [],
            removeSave: () => Effect.void,
          }).forgetRetired,
        ]);

        yield* Deferred.succeed(releaseAfter, undefined);
        yield* Fiber.join(holderAfter);

        assert.strictEqual(peer?.thread_id, workerId);
        assert.isTrue(guardRan);
        assert.strictEqual(box?.id, "box-1");
        assert.strictEqual(boxes.length, 1);
        assert.isFalse(deletedBox);
        assert.strictEqual(lifetime.box_row_id, "box-1");
        assert.deepStrictEqual(prs, []);
        assert.strictEqual(heldEnds.length, 1);
        assert.deepStrictEqual(deliveryOwners, []);
        assert.deepStrictEqual(unannounced, []);
        assert.deepStrictEqual(chiefQs, []);
        assert.deepStrictEqual(undelivered, []);
        assert.deepStrictEqual(sourced, []);
        assert.deepStrictEqual(openItems, []);
        assert.deepStrictEqual(liveLinked, []);
        assert.deepStrictEqual(owners, []);
        assert.deepStrictEqual(activeRuns, []);
        assert.isFalse(isRoutine);
        assert.strictEqual(away.lastUserActivityAt, nowIso);
        assert.deepStrictEqual(controlRules, []);
        assert.isTrue(auxLocks.hasHeldEnd(workerId));
        assert.deepStrictEqual(dueCbs, []);
        assert.deepStrictEqual(watchers, []);
        assert.isFalse(hasOutbox);
        assert.strictEqual(budget.botThreadId, botId);
        assert.deepStrictEqual(knownBots, []);
        assert.deepStrictEqual(handBacks, []);
        assert.isNull(chief);
        assert.deepStrictEqual(staleNotices, []);
      }),
    ),
  );

  it.live("readOnly helpers inside an open write transaction still see uncommitted writes", () =>
    withWalFileDb((sql) =>
      Effect.gen(function* () {
        yield* boxStore;
        const found = yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* insertBox(sql, {
              id: "box-tx-1",
              box_name: "box-tx",
              size: 2,
              owner_environment: "env-tx",
              caller_thread_id: "bot-tx",
              parent_thread_id: "bot-tx",
              depth: 1,
              expires_at: "2026-12-26T00:00:00.000Z",
              created_at: "2026-12-25T10:00:00.000Z",
            });
            return yield* readBox(sql, "box-tx-1");
          }),
        );
        assert.strictEqual(found?.id, "box-tx-1");
      }),
    ),
  );

  it.live(
    "reads that must see a write of the same step stay on the writer and fail if moved to reader",
    () =>
      withWalFileDb((sql) =>
        Effect.gen(function* () {
          yield* ensureWorkerHeldEnds(sql);
          yield* ensureBotChatTables(sql);
          yield* ensureRuleCopies(sql, undefined);
          yield* ensureOpenWorkTable(sql);
          yield* boxStore;
          yield* ensureCopyTables(sql);

          const botId = ThreadId.make("bot-writer-dep");
          const workerId = ThreadId.make("worker-writer-dep");
          const oldRun = RunId.make("run-old");
          const newRun = RunId.make("run-new");
          const nowIso = "2026-12-25T10:00:00.000Z";

          yield* sql`
            INSERT INTO nuko_worker_held_ends (thread_id, run_id, ordinal, completed_at, provider_instance_id, held)
            VALUES (${workerId}, ${oldRun}, 1, ${nowIso}, 'prov', 0)
          `;
          const seenHeld = yield* assertSerializedBehindWriter(
            sql,
            sql`UPDATE nuko_worker_held_ends SET run_id = ${newRun}, ordinal = 2 WHERE thread_id = ${workerId}`.pipe(
              Effect.asVoid,
            ),
            makeWorkerHeldEnds(sql).get(workerId),
          );
          assert.strictEqual(seenHeld?.runId, newRun);

          yield* insertSave(sql, {
            save_id: "save-writer-1",
            bot_thread_id: botId,
            created_at: nowIso,
            memory: "shared",
            text: "Shared rule",
            hindsight_bank: null,
            destinations: [],
            knowledge_id: null,
            rule_proposal_id: "prop-1",
            hindsight_document: null,
          });
          const seenSave = yield* assertSerializedBehindWriter(
            sql,
            sql`UPDATE nuko_memory_saves SET status = 'removed' WHERE save_id = 'save-writer-1'`.pipe(
              Effect.asVoid,
            ),
            findSave(sql, "save-writer-1"),
          );
          assert.strictEqual(seenSave?.status, "removed");

          const openWork = makeOpenWorkStore(sql);
          const seenOpenWork = yield* assertSerializedBehindWriter(
            sql,
            sql`
              INSERT INTO nuko_open_work
                (id, bot_thread_id, environment_id, thread_id, title, state, round, started_at, changed_at, last_activity_at)
              VALUES ('ow-writer-1', ${botId}, 'env-1', ${workerId}, 'Worker task', 'running', 1, ${nowIso}, ${nowIso}, ${nowIso})
            `.pipe(Effect.asVoid),
            openWork.byKey(botId, "env-1", workerId),
          );
          assert.strictEqual(seenOpenWork?.id, "ow-writer-1");

          const seenTracked = yield* assertSerializedBehindWriter(
            sql,
            sql`
              INSERT INTO nuko_boxes
                (id, box_id, box_name, size, owner_environment, caller_thread_id, kind, parent_thread_id, depth, state, step, expires_at, created_at)
              VALUES ('box-orphan-guard', 'ib-live-1', 'live', 4, 'env-1', ${botId}, 'launch', ${botId}, 1, 'creating', 'create', '2026-12-26T00:00:00.000Z', ${nowIso})
            `.pipe(Effect.asVoid),
            selectTrackedBoxForOrphanReap(sql, "ib-live-1", "box-orphan-guard"),
          );
          assert.strictEqual(seenTracked.length, 1);

          const seenStandby = yield* assertSerializedBehindWriter(
            sql,
            sql`
              INSERT INTO nuko_standby_copy (enrollment_id, home, bot, session_id, revision, snapshot_json)
              VALUES ('enr-writer-1', 'env-home', ${botId}, 'sess-1', 1, '{}')
            `.pipe(Effect.asVoid),
            selectIncomingStandbyOwner(sql, {
              enrollmentId: "enr-writer-1",
              home: "env-home",
              bot: botId,
            }),
          );
          assert.strictEqual(seenStandby[0]?.session_id, "sess-1");

          const seenFreshBlocker = yield* assertSerializedBehindWriter(
            sql,
            sql`
              INSERT INTO nuko_bot_questions
                (question_id, bot_thread_id, created_at, question, options_json, status, source_json)
              VALUES (
                'q-settle-block-1',
                ${botId},
                ${nowIso},
                'Need owner approval?',
                '[]',
                'open',
                ${JSON.stringify({ environmentId: "env-1", threadId: workerId, requestId: "req-1" })}
              )
            `.pipe(Effect.asVoid),
            hasFreshSettleBlocker(sql, botId, workerId, { includeLaunchClaims: false }),
          );
          assert.isTrue(seenFreshBlocker);
        }),
      ),
  );

  it.live("setImprovementApprovalQuestionId writes both branches on the writer pool", () =>
    withWalFileDb((sql) =>
      Effect.gen(function* () {
        yield* ensureRsiTables(sql);
        const botId = ThreadId.make("bot-rsi-writer");
        const nowIso = "2026-12-25T10:00:00.000Z";
        yield* sql`
          INSERT INTO nuko_rsi_improvements (
            id, bot_thread_id, domain, stage, risk_tier, title, hypothesis,
            target_artifact, change_summary, change_payload_json, created_at, updated_at
          ) VALUES (
            'imp-1', ${botId}, 'behavior', 'verified', 'medium', 'Test improvement', 'Hypothesis',
            'behavior', 'Summary', '{}', ${nowIso}, ${nowIso}
          )
        `;
        const attached = yield* setImprovementApprovalQuestionId(sql, botId, "imp-1", "q-1", 1);
        assert.isTrue(attached);
        const cleared = yield* setImprovementApprovalQuestionId(sql, botId, "imp-1", null);
        assert.isTrue(cleared);
      }),
    ),
  );
});
