import { assert, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { badgeState, boxSummaryFor } from "./badge.ts";
import { boxCostUsd, diskHourlyUsd, runningHourlyUsd } from "./cost.ts";
import type { InstaboxBox } from "./instabox.ts";
import { boxStore, insertBox, updateBox } from "./store.ts";
import {
  ensureUsageTables,
  readBoxUsage,
  readSpend,
  recordGone,
  recordObservation,
  todaySpendUsd,
} from "./usage.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse("2026-12-09T15:00:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const box = (overrides: Partial<InstaboxBox> = {}): InstaboxBox => ({
  id: "m_a",
  name: "nuko-box-a",
  state: "running",
  vcpus: 4,
  memMib: 8192,
  diskGib: 40,
  metadata: { role: "nuko-worker", "managed-by": "nuko" },
  createdAt: iso(T0),
  runStartedAt: iso(T0),
  updatedAt: iso(T0),
  ...overrides,
});

const tables = Effect.gen(function* () {
  const sql = yield* boxStore;
  yield* ensureUsageTables(sql);
  return sql;
});

const all = (nowMs: number) => ({ fromMs: 0, toMs: nowMs, nowMs });

it("prices running time by vCPUs and memory, and existing time by disk", () => {
  const shape = { vcpus: 4, memMib: 8192, diskGib: 40 };
  expect(runningHourlyUsd(shape)).toBeCloseTo(4 * 0.004 + 8 * 0.00225, 10);
  expect(diskHourlyUsd(shape)).toBeCloseTo(0.0044, 10);
  // 2 hours running out of 10 existing: 2 * 0.034 + 10 * 0.0044.
  expect(boxCostUsd(shape, { runningMs: 2 * HOUR, existingMs: 10 * HOUR })).toBeCloseTo(
    0.068 + 0.044,
    10,
  );
});

it.effect("records a run from runStartedAt to the pause instabox reports in updatedAt", () =>
  Effect.gen(function* () {
    const sql = yield* tables;
    yield* recordObservation(sql, box(), T0 + 5 * MIN);
    yield* recordObservation(sql, box(), T0 + 10 * MIN);
    // Paused at +12; seen paused at +15.
    yield* recordObservation(
      sql,
      box({ state: "suspended", runStartedAt: null, updatedAt: iso(T0 + 12 * MIN) }),
      T0 + 15 * MIN,
    );
    const now = T0 + HOUR;
    const spend = yield* readSpend(sql, all(now), true);
    expect(spend.runningHours * 60).toBeCloseTo(12, 6);
    expect(spend.usd).toBeCloseTo(
      boxCostUsd(
        { vcpus: 4, memMib: 8192, diskGib: 40 },
        { runningMs: 12 * MIN, existingMs: HOUR },
      ),
      10,
    );
    // Looking again at the same moment changes nothing.
    yield* recordObservation(
      sql,
      box({ state: "suspended", runStartedAt: null, updatedAt: iso(T0 + 12 * MIN) }),
      T0 + 15 * MIN,
    );
    expect((yield* readSpend(sql, all(now), true)).runningHours * 60).toBeCloseTo(12, 6);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("splits a pause between two looks and starts the new run at runStartedAt", () =>
  Effect.gen(function* () {
    const sql = yield* tables;
    yield* recordObservation(sql, box(), T0);
    // Paused and woken again between looks: the old run ends halfway, before the new one starts.
    yield* recordObservation(sql, box({ runStartedAt: iso(T0 + 4 * MIN) }), T0 + 5 * MIN);
    yield* recordObservation(sql, box({ runStartedAt: iso(T0 + 4 * MIN) }), T0 + 10 * MIN);
    const runs = yield* sql<{ started_ms: number; ended_ms: number; open: number }>`
      SELECT started_ms, ended_ms, open FROM nuko_box_runs ORDER BY started_ms
    `;
    assert.deepStrictEqual(
      runs.map((run) => [(run.started_ms - T0) / MIN, (run.ended_ms - T0) / MIN, run.open]),
      [
        [0, 2.5, 0],
        [4, 10, 1],
      ],
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("counts an open run only one look past the last time it was seen running", () =>
  Effect.gen(function* () {
    const sql = yield* tables;
    yield* recordObservation(sql, box(), T0);
    // Two minutes later the run is still running.
    expect((yield* readSpend(sql, all(T0 + 2 * MIN), true)).runningHours * 60).toBeCloseTo(2, 6);
    // The server stopped looking for hours: no more than one look is guessed.
    expect((yield* readSpend(sql, all(T0 + 3 * HOUR), true)).runningHours * 60).toBeCloseTo(5, 6);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("stops a deleted box's disk and run, and windows spend to a day", () =>
  Effect.gen(function* () {
    const sql = yield* tables;
    yield* recordObservation(sql, box(), T0 + HOUR);
    // Missing from a listing two hours later: gone one look after it was last seen, not hours.
    yield* recordGone(sql, "m_a", T0 + 3 * HOUR);
    // A box the ledger saw deleted stops at that moment.
    yield* recordObservation(sql, box({ id: "m_b" }), T0 + HOUR);
    yield* recordGone(sql, "m_b", T0 + 3 * HOUR, T0 + HOUR + 2 * MIN);
    const later = T0 + 10 * HOUR;
    const spend = yield* readSpend(sql, all(later), true);
    const [a, b] = spend.perBox;
    expect(a?.existingMs).toBe(HOUR + 5 * MIN);
    expect(a?.runningMs).toBe(HOUR + 5 * MIN);
    expect(b?.existingMs).toBe(HOUR + 2 * MIN);
    expect(b?.runningMs).toBe(HOUR + 2 * MIN);
    // A window after it was gone holds nothing.
    const after = yield* readSpend(sql, { fromMs: T0 + 4 * HOUR, toMs: later, nowMs: later }, true);
    expect(after.boxes).toBe(0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("counts other devices' boxes only for the org-wide spend", () =>
  Effect.gen(function* () {
    const sql = yield* tables;
    yield* TestClock.setTime(T0 + HOUR);
    yield* insertBox(sql, {
      id: "mine",
      box_name: "nuko-box-a",
      size: 4,
      owner_environment: "owner",
      caller_thread_id: "caller",
      parent_thread_id: null,
      depth: 1,
      expires_at: iso(T0 + 7 * 24 * HOUR),
      created_at: iso(T0),
    });
    yield* sql`UPDATE nuko_boxes SET box_id = 'm_a', state = 'ready' WHERE id = 'mine'`;
    yield* recordObservation(sql, box(), T0 + HOUR);
    yield* recordObservation(
      sql,
      box({ id: "m_fleet", name: "fleet-box", metadata: { role: "nuko-worker" } }),
      T0 + HOUR,
    );
    const mine = yield* readSpend(sql, all(T0 + HOUR), false);
    const org = yield* readSpend(sql, all(T0 + HOUR), true);
    expect(mine.boxes).toBe(1);
    expect(org.boxes).toBe(2);
    expect(org.usd).toBeCloseTo(mine.usd * 2, 10);
    // The daily stop uses the same numbers.
    expect(yield* todaySpendUsd(sql, T0 + HOUR, true)).toBeCloseTo(org.usd, 10);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("shows a ready box as running, asleep or gone from instabox's last answer", () => {
  expect(badgeState("creating", null, null, null)).toBe("starting");
  expect(badgeState("ready", null, null, null)).toBe("running");
  expect(badgeState("ready", null, "running", null)).toBe("running");
  expect(badgeState("ready", null, "suspended", null)).toBe("asleep");
  expect(badgeState("ready", null, "suspended", T0)).toBe("deleted");
  expect(badgeState("failed", null, null, null)).toBe("deleting");
  expect(badgeState("deleted", iso(T0), "running", null)).toBe("deleted");
});

it.effect("answers the badge for the box behind an environment, and nothing for others", () =>
  Effect.gen(function* () {
    const sql = yield* tables;
    yield* insertBox(sql, {
      id: "mine",
      box_name: "nuko-box-a",
      size: 4,
      owner_environment: "owner",
      caller_thread_id: "caller",
      parent_thread_id: null,
      depth: 1,
      expires_at: iso(T0 + 7 * 24 * HOUR),
      created_at: iso(T0),
    });
    yield* sql`
      UPDATE nuko_boxes SET box_id = 'm_a', state = 'ready', environment_id = 'box-env'
      WHERE id = 'mine'
    `;
    yield* recordObservation(sql, box(), T0 + HOUR);
    yield* TestClock.setTime(T0 + HOUR);
    const summary = yield* boxSummaryFor(sql, "box-env");
    assert.isNotNull(summary);
    expect(summary?.state).toBe("running");
    expect(summary?.box).toBe("nuko-box-a");
    expect(summary?.costUsd).toBeCloseTo(
      boxCostUsd({ vcpus: 4, memMib: 8192, diskGib: 40 }, { runningMs: HOUR, existingMs: HOUR }),
      10,
    );
    expect(yield* boxSummaryFor(sql, "other-env")).toBeNull();
    // Deleted by the owner at +1 h: hours later the badge says deleted and costs no more.
    yield* sql`
      UPDATE nuko_boxes SET state = 'deleted', ended_at = ${iso(T0 + HOUR)} WHERE id = 'mine'
    `;
    yield* TestClock.setTime(T0 + 5 * HOUR);
    const deleted = yield* boxSummaryFor(sql, "box-env");
    expect(deleted?.state).toBe("deleted");
    expect(deleted?.hourlyUsd).toBe(0);
    expect(deleted?.costUsd).toBeCloseTo(summary?.costUsd ?? Number.NaN, 10);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a look that arrives after the ledger deleted the box does not reopen it", () =>
  Effect.gen(function* () {
    const sql = yield* tables;
    yield* insertBox(sql, {
      id: "mine",
      box_name: "nuko-box-a",
      size: 4,
      owner_environment: "owner",
      caller_thread_id: "caller",
      parent_thread_id: null,
      depth: 1,
      expires_at: iso(T0 + 7 * 24 * HOUR),
      created_at: iso(T0),
    });
    yield* updateBox(sql, "mine", { box_id: "m_a" });
    yield* recordObservation(sql, box(), T0 + 5 * MIN);
    // The delete: the ledger row ends at +30, and the usage row with it.
    yield* updateBox(sql, "mine", { state: "deleted", ended_at: iso(T0 + 30 * MIN) });
    yield* recordGone(sql, "m_a", T0 + 30 * MIN, T0 + 30 * MIN);
    // A slow `instabox get` that started before the delete answers "running" after it.
    yield* recordObservation(sql, box(), T0 + 31 * MIN);
    const recorded = yield* readBoxUsage(sql, "m_a");
    assert.equal(recorded?.usage.gone_ms, T0 + 30 * MIN);
    const spend = yield* readSpend(sql, all(T0 + 2 * HOUR), true);
    expect(spend.usd).toBeCloseTo(
      boxCostUsd(
        { vcpus: 4, memMib: 8192, diskGib: 40 },
        // Last seen running at +5: the run is taken to go on one look more, to +10.
        { runningMs: 10 * MIN, existingMs: 30 * MIN },
      ),
      10,
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a first look taken before the ledger's delete and recorded after it is saved closed",
  () =>
    Effect.gen(function* () {
      const sql = yield* tables;
      yield* insertBox(sql, {
        id: "mine",
        box_name: "nuko-box-a",
        size: 4,
        owner_environment: "owner",
        caller_thread_id: "caller",
        parent_thread_id: null,
        depth: 1,
        expires_at: iso(T0 + 7 * 24 * HOUR),
        created_at: iso(T0),
      });
      yield* updateBox(sql, "mine", {
        box_id: "m_a",
        state: "deleted",
        ended_at: iso(T0 + 30 * MIN),
      });
      // The org listing saw it running at +29; the delete at +30 landed before this was recorded.
      yield* recordObservation(sql, box(), T0 + 29 * MIN);
      const recorded = yield* readBoxUsage(sql, "m_a");
      assert.equal(recorded?.usage.gone_ms, T0 + 30 * MIN);
      assert.isTrue(recorded!.runs.every((run) => run.open === 0));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.live("a delete that lands while a look is being recorded still closes that look's run", () =>
  Effect.gen(function* () {
    const sql = yield* tables;
    yield* insertBox(sql, {
      id: "mine",
      box_name: "nuko-box-a",
      size: 4,
      owner_environment: "owner",
      caller_thread_id: "caller",
      parent_thread_id: null,
      depth: 1,
      expires_at: iso(T0 + 7 * 24 * HOUR),
      created_at: iso(T0),
    });
    yield* updateBox(sql, "mine", { box_id: "m_a" });
    const deleteBox = Effect.gen(function* () {
      yield* updateBox(sql, "mine", { state: "deleted", ended_at: iso(T0 + 30 * MIN) });
      yield* recordGone(sql, "m_a", T0 + 30 * MIN, T0 + 30 * MIN);
    });
    // The delete runs on its own fiber, released just before the look writes its usage row.
    const go = yield* Deferred.make<void>();
    const deleter = yield* Effect.forkChild(Deferred.await(go).pipe(Effect.andThen(deleteBox)));
    let fired = false;
    const racing = new Proxy(sql, {
      apply: (target, self, args: [TemplateStringsArray, ...Array<unknown>]) => {
        const query = Reflect.apply(target, self, args) as Effect.Effect<unknown>;
        if (fired || !args[0].join("?").includes("INSERT INTO nuko_box_usage")) return query;
        fired = true;
        return Deferred.succeed(go, undefined).pipe(
          Effect.andThen(Fiber.await(deleter).pipe(Effect.timeoutOption("200 millis"))),
          Effect.andThen(query),
        );
      },
    });
    yield* recordObservation(racing, box(), T0 + 29 * MIN);
    yield* Fiber.join(deleter);
    assert.isTrue(fired);
    const recorded = yield* readBoxUsage(sql, "m_a");
    assert.equal(recorded?.usage.gone_ms, T0 + 30 * MIN);
    assert.isTrue(recorded!.runs.every((run) => run.open === 0));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
