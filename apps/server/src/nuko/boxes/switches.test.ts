import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { effectiveSwitch, switchStore, writeSelf, writeSwitch } from "./switches.ts";

const parents: Record<string, string> = { child: "parent", grandchild: "child" };
const parentOf = (threadId: string) => Effect.succeed(parents[threadId] ?? null);
const set = (scope: "thread" | "project", id: string, on: boolean, size = 4) =>
  Effect.gen(function* () {
    const sql = yield* switchStore;
    yield* writeSwitch(sql, { scope, id, on, size, setBy: "test", setAt: "2026-12-09T20:00:00Z" });
  });

it.effect("a thread's switch beats its parents', which beat its project's, then the box's", () =>
  Effect.gen(function* () {
    const sql = yield* switchStore;
    const read = (threadId: string) =>
      effectiveSwitch(sql, { threadId, projectId: "project-1", parentOf });

    assert.deepEqual(yield* read("grandchild"), { on: false, size: 4, from: null });
    yield* writeSelf(sql, {
      box_name: "nuko-box-a",
      owner_environment: "owner",
      depth: 1,
      switch_size: 2,
      set_at: "2026-12-09T20:00:00Z",
    });
    assert.deepEqual(yield* read("grandchild"), { on: true, size: 2, from: "box" });
    yield* set("project", "project-1", true, 8);
    assert.deepEqual(yield* read("grandchild"), { on: true, size: 8, from: "project" });
    // A delegated child inherits its parent's switch, off included.
    yield* set("thread", "parent", false);
    assert.deepEqual(yield* read("grandchild"), { on: false, size: 4, from: "parent" });
    yield* set("thread", "child", true, 4);
    assert.deepEqual(yield* read("grandchild"), { on: true, size: 4, from: "parent" });
    yield* set("thread", "grandchild", false);
    assert.deepEqual(yield* read("grandchild"), { on: false, size: 4, from: "thread" });
    yield* set("thread", "grandchild", true, 2);
    assert.deepEqual(yield* read("grandchild"), { on: true, size: 2, from: "thread" });
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
