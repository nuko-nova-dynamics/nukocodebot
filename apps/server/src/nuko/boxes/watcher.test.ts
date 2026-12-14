import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { type InstaboxBox, InstaboxError } from "./instabox.ts";
import { boxStore, insertBox } from "./store.ts";
import { ensureUsageTables, readSpend } from "./usage.ts";
import { boxSpendWatcherEnabled, observeLedger, observeOrg } from "./watcher.ts";

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const T0 = Date.parse("2026-12-09T15:00:00.000Z");
const MIN = 60_000;

const box = (id: string, metadata: Record<string, string> = {}): InstaboxBox => ({
  id,
  name: id,
  state: "running",
  vcpus: 4,
  memMib: 8192,
  diskGib: 40,
  metadata: { role: "nuko-worker", ...metadata },
  createdAt: iso(T0),
  runStartedAt: iso(T0),
  updatedAt: iso(T0),
});

const tables = Effect.gen(function* () {
  const sql = yield* boxStore;
  yield* ensureUsageTables(sql);
  return sql;
});

it("runs the spend watcher only where the setting turns it on", () => {
  expect(boxSpendWatcherEnabled({})).toBe(false);
  expect(boxSpendWatcherEnabled({ NUKO_BOX_SPEND_WATCHER: "1" })).toBe(true);
  expect(boxSpendWatcherEnabled({ NUKO_BOX_SPEND_WATCHER: "true" })).toBe(true);
  expect(boxSpendWatcherEnabled({ NUKO_BOX_SPEND_WATCHER: "0" })).toBe(false);
});

it.effect("records every worker box in the org with one listing, whoever made it", () =>
  Effect.gen(function* () {
    const sql = yield* tables;
    const asked: Array<Record<string, string>> = [];
    let listed = [
      box("m_nuko", { "managed-by": "nuko" }),
      box("m_exec", { "managed-by": "executor" }),
    ];
    const instabox = {
      list: (meta: Readonly<Record<string, string>>) =>
        Effect.sync(() => {
          asked.push({ ...meta });
          return listed;
        }),
    };
    yield* TestClock.setTime(T0 + 5 * MIN);
    expect(yield* observeOrg(sql, instabox)).toEqual({ seen: 2, gone: 0 });
    // The Executor box is deleted; the next look finds it gone.
    listed = [box("m_nuko", { "managed-by": "nuko" })];
    yield* TestClock.setTime(T0 + 10 * MIN);
    expect(yield* observeOrg(sql, instabox)).toEqual({ seen: 1, gone: 1 });
    expect(asked).toEqual([{ role: "nuko-worker" }, { role: "nuko-worker" }]);
    const gone = yield* sql<{ box_id: string; gone_ms: number | null }>`
      SELECT box_id, gone_ms FROM nuko_box_usage ORDER BY box_id
    `;
    expect(gone).toEqual([
      // Seen at +5, missing at +10: taken as gone halfway.
      { box_id: "m_exec", gone_ms: T0 + 7.5 * MIN },
      { box_id: "m_nuko", gone_ms: null },
    ]);
    // A failed listing records nothing and marks nothing gone.
    const failing = {
      list: () => Effect.fail(new InstaboxError({ op: "ls", message: "offline" })),
    };
    yield* Effect.flip(observeOrg(sql, failing));
    expect(
      (yield* readSpend(sql, { fromMs: 0, toMs: T0 + 10 * MIN, nowMs: T0 + 10 * MIN }, true)).boxes,
    ).toBe(2);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("looks at this server's own live boxes one by one, and not at ended ones", () =>
  Effect.gen(function* () {
    const sql = yield* tables;
    const row = (id: string, boxId: string) =>
      insertBox(sql, {
        id,
        box_name: id,
        size: 4,
        owner_environment: "owner",
        caller_thread_id: "caller",
        parent_thread_id: null,
        depth: 1,
        expires_at: "2099-01-01T00:00:00.000Z",
        created_at: iso(T0),
      }).pipe(Effect.andThen(sql`UPDATE nuko_boxes SET box_id = ${boxId} WHERE id = ${id}`));
    yield* row("live", "m_live");
    yield* row("vanished", "m_vanished");
    yield* row("flaky", "m_flaky");
    yield* row("ended", "m_ended");
    yield* sql`UPDATE nuko_boxes SET ended_at = ${iso(T0)} WHERE id = 'ended'`;
    const asked: Array<string> = [];
    let live = true;
    const instabox = {
      get: (id: string) =>
        Effect.suspend(() => {
          asked.push(id);
          if (id === "m_flaky") return Effect.fail(new InstaboxError({ op: "get", message: "x" }));
          return Effect.succeed(id === "m_live" && live ? box("m_live") : null);
        }),
    };
    yield* TestClock.setTime(T0 + 5 * MIN);
    // The flaky box is read at the next look.
    expect(yield* observeLedger(sql, instabox)).toEqual({ seen: 1, gone: 1 });
    expect(asked.toSorted()).toEqual(["m_flaky", "m_live", "m_vanished"]);
    asked.length = 0;
    yield* TestClock.setTime(T0 + 10 * MIN);
    yield* observeLedger(sql, instabox);
    // The vanished box is not asked about again, and its disk counted until it was found gone.
    expect(asked.toSorted()).toEqual(["m_flaky", "m_live"]);
    const vanished = yield* sql<{ gone_ms: number; created_ms: number }>`
      SELECT gone_ms, created_ms FROM nuko_box_usage WHERE box_id = 'm_vanished'
    `;
    expect(vanished).toEqual([{ gone_ms: T0 + 5 * MIN, created_ms: T0 }]);
    // The live box is deleted outside Nuko and found missing two hours later: it is taken to be
    // gone one look after it was last seen, not at the late look.
    live = false;
    yield* TestClock.setTime(T0 + 130 * MIN);
    yield* observeLedger(sql, instabox);
    const deletedOutside = yield* sql<{ gone_ms: number }>`
      SELECT gone_ms FROM nuko_box_usage WHERE box_id = 'm_live'
    `;
    expect(deletedOutside).toEqual([{ gone_ms: T0 + 15 * MIN }]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
