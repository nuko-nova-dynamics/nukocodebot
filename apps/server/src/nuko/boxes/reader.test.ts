import * as SlowClock from "../../../testkit/slowClock.ts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import type { InstaboxClientShape } from "./instabox.ts";
import { ensureLifetimeTables, readLifetime, updateLifetime } from "./lifetimeStore.ts";
import type { PeerBoxRequestsResult } from "./peer.ts";
import { IDLE_READ_MS, makeBoxReader } from "./reader.ts";
import { boxStore, insertBox, readBox, updateBox } from "./store.ts";

const owner = EnvironmentId.make("owner-env");

const setup = Effect.fn(function* (state: string, answers: Array<PeerBoxRequestsResult>) {
  const sql = yield* boxStore;
  yield* insertBox(sql, {
    id: "box-a",
    box_name: "nuko-box-a",
    size: 4,
    owner_environment: owner,
    caller_thread_id: "caller",
    parent_thread_id: null,
    depth: 1,
    expires_at: "2099-01-01T00:00:00Z",
    created_at: "2026-12-09T20:00:00Z",
  });
  yield* updateBox(sql, "box-a", {
    state: "ready",
    box_id: "m_a",
    environment_id: "env-a",
    box_url: "https://a.example",
  });
  const reads: Array<string> = [];
  const identities: Array<string> = [];
  const retold: Array<string> = [];
  const retired: Array<string> = [];
  const nested: Array<string> = [];
  const instabox = {
    list: () =>
      Effect.succeed([
        { id: "m_a", name: "nuko-box-a", state, vcpus: 4, metadata: {}, createdAt: null },
      ]),
  } as unknown as InstaboxClientShape;
  const reader = makeBoxReader({
    sql,
    instabox,
    ownerEnvironmentId: owner,
    controller: {
      nested: (request) => Effect.sync(() => void nested.push(request.id)),
      failNested: () => Effect.void,
      retellNested: (id) => Effect.sync(() => void retold.push(id)),
      retireNested: (id) => Effect.sync(() => void retired.push(id)),
    },
    read: (environmentId, identify) =>
      Effect.sync(() => {
        reads.push(environmentId);
        identities.push(identify.box);
        return answers.shift() ?? { turnRunning: false, requests: [] };
      }),
  });
  return { reader, reads, nested, identities, retold, retired, sql };
});

const pending = {
  id: "req-1",
  threadId: "t-on-a",
  boxName: "nuko-box-b",
  size: 4,
  state: "pending" as const,
  repository: null,
  environmentId: null,
  childThreadId: null,
  error: null,
};

it.effect("reads an awake box, hands a pending request on once, then backs off when idle", () =>
  Effect.gen(function* () {
    const { reader, reads, nested, identities } = yield* setup("running", [
      { turnRunning: true, requests: [pending] },
      { turnRunning: false, requests: [{ ...pending, state: "attaching" }] },
      { turnRunning: false, requests: [] },
    ]);
    yield* reader.tick();
    expect(nested).toEqual(["req-1"]);
    // Each read tells the box who it is again.
    expect(identities).toEqual(["nuko-box-a"]);
    // Busy: due again after a minute, not before.
    yield* reader.tick();
    assert.equal(reads.length, 1);
    yield* SlowClock.adjust("61 seconds");
    yield* reader.tick();
    assert.equal(reads.length, 2);
    yield* SlowClock.adjust("61 seconds");
    yield* reader.tick();
    assert.equal(reads.length, 3);
    // Idle: not read again until past the box's 10-minute auto-suspend.
    yield* SlowClock.adjust("5 minutes");
    yield* reader.tick();
    assert.equal(reads.length, 3);
    yield* SlowClock.adjust(IDLE_READ_MS);
    yield* reader.tick();
    assert.equal(reads.length, 4);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("never reads a box that is asleep", () =>
  Effect.gen(function* () {
    const { reader, reads } = yield* setup("suspended", []);
    yield* reader.tick();
    yield* SlowClock.adjust("2 minutes");
    yield* reader.tick();
    assert.equal(reads.length, 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a box still waiting on a child box that failed here is told again", () =>
  Effect.gen(function* () {
    const { reader, nested, retold, sql } = yield* setup("running", [
      { turnRunning: true, requests: [pending] },
      { turnRunning: true, requests: [{ ...pending, state: "attaching" }] },
    ]);
    yield* insertBox(sql, {
      id: "req-1",
      box_name: "nuko-box-b",
      size: 4,
      owner_environment: owner,
      caller_thread_id: "caller",
      kind: "nested",
      parent_thread_id: "t-on-a",
      parent_environment_id: "env-a",
      depth: 2,
      expires_at: "2099-01-01T00:00:00Z",
      created_at: "2026-12-09T20:00:00Z",
    });
    yield* updateBox(sql, "req-1", { state: "failed", last_error: "boot stalled" });
    yield* reader.tick();
    expect(nested).toEqual([]);
    expect(retold).toEqual(["req-1"]);
    // Also when it took the box but missed the failure that followed.
    yield* SlowClock.adjust("61 seconds");
    yield* reader.tick();
    expect(retold).toEqual(["req-1", "req-1"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a nested box goes when its parent box is gone, and stays while the parent lives", () =>
  Effect.gen(function* () {
    const { reader, retired, sql } = yield* setup("running", []);
    yield* insertBox(sql, {
      id: "box-child",
      box_name: "nuko-box-child",
      size: 4,
      owner_environment: owner,
      caller_thread_id: "caller",
      kind: "nested",
      parent_thread_id: "t-on-a",
      parent_environment_id: "env-a",
      depth: 2,
      expires_at: "2099-01-01T00:00:00Z",
      created_at: "2026-12-09T20:01:00Z",
    });
    yield* updateBox(sql, "box-child", {
      state: "ready",
      box_id: "m_child",
      environment_id: "env-c",
    });
    yield* reader.tick();
    expect(retired).toEqual([]);
    yield* updateBox(sql, "box-a", { state: "deleted" });
    yield* reader.tick();
    expect(retired).toEqual(["box-child"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a nested box learns its thread and its task's end from its parent box, and still goes with it",
  () =>
    Effect.gen(function* () {
      const delegated = {
        ...pending,
        id: "box-child",
        state: "delegated" as const,
        environmentId: "env-c",
        childThreadId: "t-on-c",
      };
      const { reader, retired, sql } = yield* setup("running", [
        { turnRunning: false, requests: [delegated] },
        { turnRunning: true, requests: [{ ...delegated, taskEndedAt: "2026-12-09T20:30:00Z" }] },
        { turnRunning: false, requests: [{ ...delegated, taskEndedAt: "2026-12-09T20:30:00Z" }] },
      ]);
      yield* ensureLifetimeTables(sql);
      yield* insertBox(sql, {
        id: "box-child",
        box_name: "nuko-box-child",
        size: 4,
        owner_environment: owner,
        caller_thread_id: "caller",
        kind: "nested",
        parent_thread_id: "t-on-a",
        parent_environment_id: "env-a",
        depth: 2,
        expires_at: "2099-01-01T00:00:00Z",
        created_at: "2026-12-09T20:01:00Z",
      });
      yield* updateBox(sql, "box-child", {
        state: "ready",
        box_id: "m_child",
        environment_id: "env-c",
      });
      // A rule pass made its lifetime row before the thread was known: it starts as watching.
      assert.equal((yield* readLifetime(sql, "box-child")).watching, 1);
      yield* reader.tick();
      assert.equal((yield* readBox(sql, "box-child"))?.thread_id, "t-on-c");
      const running = yield* readLifetime(sql, "box-child");
      assert.equal(running.watching, 0, "its end comes from the parent box, not a watch");
      assert.isNull(running.turn_ended_at);
      yield* SlowClock.adjust(IDLE_READ_MS);
      yield* reader.tick();
      assert.equal((yield* readLifetime(sql, "box-child")).turn_ended_at, "2026-12-09T20:30:00Z");
      // A delete found the thread running later and cleared the clock: it starts from that change.
      yield* updateLifetime(sql, "box-child", {
        turn_ended_at: null,
        thread_updated_at: "2026-12-09T21:10:00Z",
      });
      yield* SlowClock.adjust(IDLE_READ_MS);
      yield* reader.tick();
      assert.equal((yield* readLifetime(sql, "box-child")).turn_ended_at, "2026-12-09T21:10:00Z");
      // The parent box going first still retires it.
      yield* updateBox(sql, "box-a", { state: "deleted" });
      yield* reader.tick();
      expect(retired).toEqual(["box-child"]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
