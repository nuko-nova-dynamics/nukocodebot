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

it.effect(
  "enforces CAS round guards against stale transitions, reopens, and replayed launches",
  () =>
    Effect.gen(function* () {
      const { store, old } = yield* ended;
      // Replaying the original launch does not alter an ended row.
      assert.isFalse(yield* store.open(launch("run-1", 2), "assignment"));
      // A follow-up advances the round; stale reads from round 1 cannot close or report it.
      assert.isTrue(yield* store.open(launch("run-2", 2), "followUp"));
      assert.isFalse(
        yield* store.transition(old.id, expectRead(old), "closed", at(3), {
          reason: "Dismissed by Julio.",
          closedBy: "julio",
        }),
      );
      const second = (yield* store.byKey("bot", "", "worker"))!;
      yield* store.transition(second.id, expectRead(second), "ended", at(3), { outcome: "failed" });
      assert.isFalse(yield* store.transition(old.id, expectRead(old), "reported", at(4)));
      assert.strictEqual((yield* store.byKey("bot", "", "worker"))!.state, "ended");

      // Closing the current round blocks both stale reopen and fresh follow-up opens.
      const endedSecond = (yield* store.byKey("bot", "", "worker"))!;
      yield* store.transition(endedSecond.id, expectRead(endedSecond), "closed", at(5), {
        reason: "Dismissed by Julio.",
        closedBy: "julio",
      });
      assert.isFalse(
        yield* store.reopen(old, {
          runId: "run-3",
          machine: null,
          byJulio: OPEN_WORK_NOT_JULIO,
          at: at(6),
        }),
      );
      assert.isFalse(yield* store.open(launch("run-3", 6), "followUp"));
      assert.isFalse(yield* store.open(launch("run-2", 7), "assignment"));
      assert.strictEqual((yield* store.byKey("bot", "", "worker"))!.state, "closed");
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
    yield* store.open(launch("run-4", 31), "assignment");
    assert.strictEqual(yield* origin, OPEN_WORK_NOT_JULIO);
    yield* end;
    yield* store.open({ ...launch("run-5", 41), byJulio: OPEN_WORK_BY_JULIO }, "followUp");
    assert.strictEqual(yield* origin, OPEN_WORK_BY_JULIO);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
