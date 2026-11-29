import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  ensureOpenWorkTable,
  expectRead,
  makeOpenWorkStore,
  OPEN_WORK_BY_JULIO,
  OPEN_WORK_NOT_JULIO,
  OPEN_WORK_ORIGIN_UNKNOWN,
  type OpenWorkOrigin,
} from "./openWorkStore.ts";

const at = (minute: number) => `2026-11-29T14:${String(minute).padStart(2, "0")}:00.000Z`;
const key = { botThreadId: "bot", environmentId: "", threadId: "worker" };
const launch = (runId: string, minute: number) => ({
  ...key,
  id: "item",
  runId,
  title: "Build",
  machine: null,
  byJulio: OPEN_WORK_NOT_JULIO as OpenWorkOrigin,
  at: at(minute),
});

/** A store with one item that ended in round 1; `old` is that row as a slow writer read it. */
const ended = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureOpenWorkTable(sql);
  const store = makeOpenWorkStore(sql);
  yield* store.open(launch("run-1", 0), "assignment");
  const running = (yield* store.byKey("bot", "", "worker"))!;
  yield* store.transition(running.id, expectRead(running), "ended", at(1), {
    outcome: "completed",
  });
  const old = (yield* store.byKey("bot", "", "worker"))!;
  return { store, old };
});

it.effect("a report that read the old round cannot settle a follow-up that already ended", () =>
  Effect.gen(function* () {
    const { store, old } = yield* ended;
    // While the report was checked, a follow-up started and ended.
    assert.isTrue(yield* store.open(launch("run-2", 2), "followUp"));
    const second = (yield* store.byKey("bot", "", "worker"))!;
    yield* store.transition(second.id, expectRead(second), "ended", at(3), {
      outcome: "failed",
    });
    assert.isFalse(yield* store.transition(old.id, expectRead(old), "reported", at(4)));
    assert.strictEqual((yield* store.byKey("bot", "", "worker"))!.state, "ended");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a dismissal that read the old round cannot close the running follow-up", () =>
  Effect.gen(function* () {
    const { store, old } = yield* ended;
    assert.isTrue(yield* store.open(launch("run-2", 2), "followUp"));
    const closed = yield* store.transition(old.id, expectRead(old), "closed", at(3), {
      reason: "Dismissed by Julio.",
      closedBy: "julio",
    });
    assert.isFalse(closed);
    assert.strictEqual((yield* store.byKey("bot", "", "worker"))!.state, "running");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a follow-up that read the row before a dismissal cannot reopen it", () =>
  Effect.gen(function* () {
    const { store, old } = yield* ended;
    yield* store.transition(old.id, expectRead(old), "closed", at(2), {
      reason: "Dismissed by Julio.",
      closedBy: "julio",
    });
    // The paused follow-up writes from what it read.
    const reopened = yield* store.reopen(old, {
      runId: "run-2",
      machine: null,
      byJulio: OPEN_WORK_NOT_JULIO,
      at: at(3),
    });
    assert.isFalse(reopened);
    // Read again, a follow-up never reopens a settled item.
    assert.isFalse(yield* store.open(launch("run-2", 3), "followUp"));
    assert.strictEqual((yield* store.byKey("bot", "", "worker"))!.state, "closed");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a replayed launch of work that ended, was reported or was dismissed changes nothing",
  () =>
    Effect.gen(function* () {
      const { store, old } = yield* ended;
      assert.isFalse(yield* store.open(launch("run-1", 2), "assignment"));
      yield* store.transition(old.id, expectRead(old), "closed", at(3), {
        reason: "Dismissed by Julio.",
        closedBy: "julio",
      });
      assert.isFalse(yield* store.open(launch("run-1", 4), "assignment"));
      const row = (yield* store.byKey("bot", "", "worker"))!;
      assert.deepStrictEqual([row.state, row.round], ["closed", 1]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a follow-up keeps who asked for the work; only a new assignment resets it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureOpenWorkTable(sql);
    const store = makeOpenWorkStore(sql);
    const origin = Effect.map(store.byKey("bot", "", "worker"), (row) => row!.by_julio);
    const end = Effect.gen(function* () {
      const row = (yield* store.byKey("bot", "", "worker"))!;
      yield* store.transition(row.id, expectRead(row), "ended", at(row.round * 10), {
        outcome: "completed",
      });
    });
    yield* store.open({ ...launch("run-1", 0), byJulio: OPEN_WORK_BY_JULIO }, "assignment");
    yield* end;
    // A wake leads the Bot to a follow-up: the item is still the one Julio asked for.
    yield* store.open(launch("run-2", 11), "followUp");
    assert.strictEqual(yield* origin, OPEN_WORK_BY_JULIO);
    yield* end;
    yield* store.open({ ...launch("run-3", 21), byJulio: OPEN_WORK_ORIGIN_UNKNOWN }, "followUp");
    assert.strictEqual(yield* origin, OPEN_WORK_BY_JULIO);
    const row = (yield* store.byKey("bot", "", "worker"))!;
    yield* store.transition(row.id, expectRead(row), "closed", at(30), {
      reason: "Done.",
      closedBy: "bot",
    });
    // A new assignment of the same worker is new work, with its own origin.
    yield* store.open(launch("run-4", 31), "assignment");
    assert.strictEqual(yield* origin, OPEN_WORK_NOT_JULIO);
    yield* end;
    // Julio's own follow-up makes it his.
    yield* store.open({ ...launch("run-5", 41), byJulio: OPEN_WORK_BY_JULIO }, "followUp");
    assert.strictEqual(yield* origin, OPEN_WORK_BY_JULIO);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
