import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  NUKO_BOT_APPROVAL_GRACE_MS,
  type NukoBotNotifications,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  ensureRoutineTables,
  insertRoutineOwner,
  updateRoutineOwner,
} from "../routines/routineStore.ts";

import { nukoRelaySnapshot } from "./relay.ts";

const botId = ThreadId.make("thread:nico");
const bot = (notifications?: NukoBotNotifications, asked: ReadonlyArray<string> = []) => ({
  id: botId,
  lineage: { parentThreadId: null },
  botConfig: {
    enabled: true,
    muteChildren: false,
    ...(notifications ? { notifications } : {}),
    approvalQuestions: asked.map((requestId) => ({
      threadId: worker().id,
      requestId: RuntimeRequestId.make(requestId),
      question: "Deploy?",
      askedAt: "2026-11-28T17:00:00.000Z",
    })),
  },
});
const worker = (requestId = "req-1", createdAt = "2026-11-28T17:00:00.000Z") => ({
  id: ThreadId.make("thread:fix-login"),
  lineage: { parentThreadId: null },
  botConfig: null,
  pendingRuntimeRequest: {
    id: requestId,
    kind: "command",
    createdAt: DateTime.makeUnsafe(createdAt),
  },
});
const threadsWith = (
  notifications?: NukoBotNotifications,
  asked: ReadonlyArray<string> = [],
  archivedAt: string | null = null,
) =>
  ({
    getThreadShell: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === worker().id
          ? { ...worker(), groupedUnderThreadId: botId, archivedAt: null }
          : {
              ...bot(notifications, asked),
              groupedUnderThreadId: null,
              archivedAt,
              title: "Nico",
              modelSelection: { model: "showcase" },
            },
      ),
    getThreadRecords: () => Effect.succeed({ turnItems: [] }),
  }) as never;
const snapshot = (phase: string) => ({ state: { phase }, subagentWait: null, reason: "snapshot" });
const noRepublish = () => Effect.void;
const noon = Date.parse("2026-11-28T17:00:00.000Z");

it.effect("publishes no card for what a Bot's settings keep from notifying", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(noon);
    // A Bot with nothing stored notifies as before.
    const plain = yield* nukoRelaySnapshot(
      threadsWith(),
      Option.some(bot()),
      snapshot("completed"),
      noRepublish,
    );
    assert.deepEqual(plain.state, { phase: "completed" });

    const listOnly = { message: "list" } as const;
    const message = yield* nukoRelaySnapshot(
      threadsWith(listOnly),
      Option.some(bot(listOnly)),
      snapshot("completed"),
      noRepublish,
    );
    assert.isNull(message.state);
    // A worker's finished run follows upstream's mute switch instead.
    const finished = yield* nukoRelaySnapshot(
      threadsWith(listOnly),
      Option.some(worker()),
      snapshot("completed"),
      noRepublish,
    );
    assert.deepEqual(finished.state, { phase: "completed" });

    const quiet = {
      quietHours: { start: "22:00", end: "07:00", timeZone: "America/New_York" },
    } as const;
    yield* TestClock.setTime(Date.parse("2026-11-29T04:30:00.000Z"));
    const night = yield* nukoRelaySnapshot(
      threadsWith(quiet),
      Option.some(bot(quiet)),
      snapshot("waiting_for_input"),
      noRepublish,
    );
    assert.isNull(night.state);
  }),
);

it.effect("holds a worker's approval until it is Julio's, then follows the approval setting", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(noon + 60_000);
    const republished: Array<string> = [];
    const republish = (threadId: ThreadId) => Effect.sync(() => void republished.push(threadId));

    // The Bot's grace period is still running: no card, and one republish when it ends.
    const early = yield* nukoRelaySnapshot(
      threadsWith(),
      Option.some(worker()),
      snapshot("waiting_for_approval"),
      republish,
    );
    assert.isNull(early.state);
    yield* TestClock.adjust(NUKO_BOT_APPROVAL_GRACE_MS);
    assert.deepEqual(republished, [worker().id]);
    const due = yield* nukoRelaySnapshot(
      threadsWith(),
      Option.some(worker()),
      snapshot("waiting_for_approval"),
      republish,
    );
    assert.deepEqual(due.state, { phase: "waiting_for_approval" });

    // The Bot asked Julio: the worker is republished and its approval shows at once.
    yield* nukoRelaySnapshot(
      threadsWith({}, ["req-2"]),
      Option.some(bot({}, ["req-2"])),
      snapshot("running"),
      republish,
    );
    assert.deepEqual(republished, [worker().id, worker().id]);
    const asked = yield* nukoRelaySnapshot(
      threadsWith({}, ["req-2"]),
      Option.some(worker("req-2", "2026-11-28T17:03:00.000Z")),
      snapshot("waiting_for_approval"),
      republish,
    );
    assert.deepEqual(asked.state, { phase: "waiting_for_approval" });

    // Once it is his, "list only" keeps it off the phone.
    const listed = yield* nukoRelaySnapshot(
      threadsWith({ approval: "list" }, ["req-2"]),
      Option.some(worker("req-2", "2026-11-28T17:03:00.000Z")),
      snapshot("waiting_for_approval"),
      republish,
    );
    assert.isNull(listed.state);
  }),
);

it.effect(
  "2. classifies a Bot by its own current settings, which the awareness snapshot lacks",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(noon);
      // The relay's snapshot of the Bot has no botConfig; its shell has message at list only.
      const snapshotOnly = { id: botId, lineage: { parentThreadId: null }, botConfig: null };
      const finished = yield* nukoRelaySnapshot(
        threadsWith({ message: "list" }),
        Option.some(snapshotOnly),
        snapshot("completed"),
        noRepublish,
      );
      assert.isNull(finished.state);
    }),
);

it.effect("3. shows a routine change waiting for Julio on the Bot's card at notify only", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(noon);
    const sql = yield* SqlClient.SqlClient;
    yield* ensureRoutineTables(sql);
    const taskId = ScheduledTaskId.make("scheduled-task:fast");
    yield* insertRoutineOwner(sql, taskId, botId);
    yield* updateRoutineOwner(sql, taskId, {
      pending: {
        title: "Check CI every minute",
        prompt: "Check CI.",
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: null,
        enabled: true,
        requestedAt: "2026-11-28T16:59:00.000Z",
      },
    });
    const card = (notifications: NukoBotNotifications) =>
      nukoRelaySnapshot(
        threadsWith(notifications),
        Option.some(bot(notifications)),
        {
          state: null as { readonly phase: string; readonly threadTitle?: string } | null,
          subagentWait: null,
        },
        noRepublish,
      ).pipe(
        Effect.provideService(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
        } as never),
      );
    assert.deepInclude((yield* card({ routine: "notify" })).state, {
      phase: "waiting_for_approval",
      threadTitle: "Check CI every minute",
    });
    assert.isNull((yield* card({})).state);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("4. treats an archived Bot as gone, so its worker's approval publishes as before", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(noon + 60_000);
    const pending = yield* nukoRelaySnapshot(
      threadsWith({}, [], "2026-11-28T16:00:00.000Z"),
      Option.some(worker("req-9")),
      snapshot("waiting_for_approval"),
      noRepublish,
    );
    assert.deepEqual(pending.state, { phase: "waiting_for_approval" });
  }),
);
