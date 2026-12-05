import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";
import { SqlClient } from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  LINKED_CANCEL_AUDIT_AGE_MS,
  LINKED_CANCEL_AUDIT_CAP,
  LINKED_CANCEL_PENDING_CAP,
  makeLinkedCancelAudit,
  type SuppressedLinkedCancel,
} from "./linkedCancelAudit.ts";

const row = (index: number): SuppressedLinkedCancel => ({
  botThreadId: ThreadId.make("bot"),
  environmentId: EnvironmentId.make("peer"),
  threadId: ThreadId.make("worker"),
  cancelledRunId: RunId.make(`run-${String(index).padStart(4, "0")}`),
  replacementRunId: RunId.make("replacement"),
  cancelledAtMs: 0,
  reason: "superseded_by_newer_observed_run",
});

it.effect("caps retention deterministically without churn or expired resurrection on replay", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const audit = makeLinkedCancelAudit(sql);
    const state = sql<{ count: number; oldest: string | null }>`SELECT
      count(*) AS count, min(cancelled_run_id) AS oldest FROM nuko_linked_cancel_audit`;
    const newToOld = Array.from({ length: LINKED_CANCEL_AUDIT_CAP + 2 }, (_, i) =>
      row(LINKED_CANCEL_AUDIT_CAP + 1 - i),
    );
    for (let i = 0; i < newToOld.length; i += LINKED_CANCEL_PENDING_CAP) {
      audit.offer(newToOld.slice(i, i + LINKED_CANCEL_PENDING_CAP));
      yield* audit.flush;
    }
    expect(yield* state).toEqual([{ count: LINKED_CANCEL_AUDIT_CAP, oldest: "run-0002" }]);

    const restarted = makeLinkedCancelAudit(sql);
    const changes = sql<{ writes: number }>`SELECT total_changes() AS writes`;
    const before = yield* changes;
    restarted.offer([row(0), row(1), row(2), row(LINKED_CANCEL_AUDIT_CAP + 1)]);
    yield* restarted.flush;
    expect(yield* state).toEqual([{ count: LINKED_CANCEL_AUDIT_CAP, oldest: "run-0002" }]);
    expect(yield* changes).toEqual(before);

    yield* TestClock.adjust(LINKED_CANCEL_AUDIT_AGE_MS + 1);
    restarted.offer([row(0), row(1), row(2)]);
    yield* restarted.flush;
    expect(yield* state).toEqual([{ count: 0, oldest: null }]);
    const refreshed = { ...row(0), cancelledAtMs: LINKED_CANCEL_AUDIT_AGE_MS + 1 };
    restarted.offer([
      refreshed,
      { ...refreshed, botThreadId: ThreadId.make("another-bot") },
      { ...refreshed, environmentId: EnvironmentId.make("another-peer") },
      { ...refreshed, threadId: ThreadId.make("another-worker") },
      refreshed,
    ]);
    yield* restarted.flush;
    expect(yield* state).toEqual([{ count: 4, oldest: "run-0000" }]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("does not grow the pending buffer after its private limit", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const audit = makeLinkedCancelAudit(sql);
    const overLimit = Array.from({ length: LINKED_CANCEL_PENDING_CAP + 3 }, (_, index) =>
      row(index),
    );
    audit.offer(overLimit);
    yield* audit.flush;
    const rows = yield* sql<{ count: number; newest: string }>`SELECT
      count(*) AS count, max(cancelled_run_id) AS newest FROM nuko_linked_cancel_audit`;
    expect(rows).toEqual([{ count: LINKED_CANCEL_PENDING_CAP, newest: "run-0255" }]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("validates offers arriving during a warning on the next drain", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const audit = makeLinkedCancelAudit(sql);
    const stale = (index: number) => ({
      ...row(index),
      cancelledAtMs: -LINKED_CANCEL_AUDIT_AGE_MS - 1,
    });
    const rows = sql<{ id: string }>`SELECT cancelled_run_id AS id
      FROM nuko_linked_cancel_audit ORDER BY cancelled_run_id`;
    let warned = false;
    const logger = Logger.make(({ message }) => {
      if (
        !Array.isArray(message) ||
        message[0] !== "Linked cancellation audit dropped observations"
      )
        return;
      warned = true;
      audit.offer([stale(2), { ...row(3), cancelledAtMs: LINKED_CANCEL_AUDIT_AGE_MS }, row(4)]);
    });

    audit.offer([row(0), stale(1)]);
    yield* audit.flush.pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
    expect(warned).toBe(true);
    expect(yield* rows).toEqual([{ id: "run-0000" }]);
    yield* audit.flush;
    expect(yield* rows).toEqual([{ id: "run-0000" }, { id: "run-0004" }]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
