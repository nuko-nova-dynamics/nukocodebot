import { EventId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { deriveTaskGrantFromOwnerTurn } from "../constitution/lineage.ts";
import {
  ensureOpenWorkTable,
  expectRead,
  makeOpenWorkStore,
  OPEN_WORK_BY_JULIO,
  OPEN_WORK_NOT_JULIO,
  OPEN_WORK_ORIGIN_UNKNOWN,
  type OpenWorkOrigin,
} from "./openWorkStore.ts";
import { reportedPullRequestLinkIdentity, stageReportedPullRequest } from "./reportedPullRequests.ts";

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

const serializeGrant = (value: unknown): string => JSON.stringify(value);

it.effect("reconciles post-report holds on settled items and preserves PR bindings across watches", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureOpenWorkTable(sql);
    const store = makeOpenWorkStore(sql);
    const botId = ThreadId.make("bot");
    const workerId = ThreadId.make("worker");
    const projectId = ProjectId.make("proj-1");
    const approval = deriveTaskGrantFromOwnerTurn({
      byJulio: true,
      originBotThreadId: botId,
      originRunId: "bot-run-1",
      grantedAtMs: 1_000,
      ownerMessage: "Yes, build and ship it.",
    })!;
    yield* store.open(
      {
        ...launch("run-1", 0),
        byJulio: OPEN_WORK_BY_JULIO,
        mergeGrantJson: serializeGrant(approval),
      },
      "assignment",
    );
    const running = (yield* store.byKey("bot", "", "worker"))!;
    const prLink = {
      host: "github.com",
      repository: "acme/web",
      number: 88,
      url: "https://github.com/acme/web/pull/88",
      linkedAt: at(1),
      source: "created" as const,
      snapshot: null,
    };
    yield* sql`
      INSERT INTO nuko_open_work_pull_requests
        (thread_id, pr_key, linked_at, item_id, round, run_id, project_id, link_identity, origin_event_id, assignment_generation)
      VALUES (${workerId}, ${"github.com:acme/web#88"}, ${prLink.linkedAt}, ${running.id}, ${running.round},
        ${running.run_id}, ${projectId}, ${reportedPullRequestLinkIdentity(prLink as never)}, ${"ev-1"}, ${running.assignment_generation})
    `;

    // Watching the PR emits thread.pull-request-synced with `watch` set; the authorization binding must remain.
    yield* stageReportedPullRequest(
      sql,
      { findThread: () => Effect.succeed(null) },
      {
        id: EventId.make("ev-watch"),
        type: "thread.pull-request-synced",
        threadId: workerId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        occurredAt: DateTime.makeUnsafe(2_000),
        payload: {
          projectId,
          archivedAt: null,
          deletedAt: null,
          pullRequests: [
            {
              ...prLink,
              watch: { until: "checks", createdAt: at(2) },
            },
          ],
        } as never,
      } as never,
    );
    const afterWatch = yield* store.byBotAndPullRequestUrl("bot", prLink.url);
    assert.strictEqual(afterWatch.length, 1);

    // Mark the OpenWork item reported, then relay a post-report hold ("don't merge") via followUp.
    yield* store.transition(running.id, expectRead(running), "ended", at(3), {
      outcome: "completed",
    });
    const endedRow = (yield* store.byKey("bot", "", "worker"))!;
    yield* store.transition(endedRow.id, expectRead(endedRow), "reported", at(4));

    const hold = deriveTaskGrantFromOwnerTurn({
      byJulio: true,
      originBotThreadId: botId,
      originRunId: "bot-run-2",
      grantedAtMs: 5_000,
      ownerMessage: "Hold on, don't merge this yet.",
    })!;
    const holdJson = serializeGrant(hold);
    yield* store.open(
      {
        ...launch("run-2", 5),
        byJulio: OPEN_WORK_BY_JULIO,
        mergeGrantJson: holdJson,
        reconcileGrant: () => holdJson,
      },
      "followUp",
    );
    const afterHold = yield* store.byBotAndPullRequestUrl("bot", prLink.url);
    assert.strictEqual(afterHold.length, 1);
    assert.include(afterHold[0]!.merge_grant_json ?? "", '"mergeWithheld":true');
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
