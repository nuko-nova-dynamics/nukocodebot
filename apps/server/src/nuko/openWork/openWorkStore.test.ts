// oxlint-disable effecttsgo/node-builtin-import -- One test reads the server's own source files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { EventId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { threadPullRequestKeyOf } from "../../sourceControl/threadPullRequests.ts";
import { ensureBotWakeBatch } from "../botWakeBatch.ts";
import { deriveTaskGrantFromOwnerTurn } from "../constitution/lineage.ts";
import {
  ensureOpenWorkTable,
  expectRead,
  jobOrigin,
  makeOpenWorkStore,
  OPEN_WORK_BY_OWNER,
  OPEN_WORK_NOT_OWNER,
  pullRequestOrder,
  OPEN_WORK_ORIGIN_UNKNOWN,
  type OpenWorkOrigin,
} from "./openWorkStore.ts";
import {
  reportedPullRequestLinkIdentity,
  stageReportedPullRequest,
  WorkerCreatedPullRequest,
  WorkerPullRequestObservation,
} from "./reportedPullRequests.ts";

const at = (minute: number) => `2026-11-29T14:${String(minute).padStart(2, "0")}:00.000Z`;
const key = { botThreadId: "bot", environmentId: "", threadId: "worker" };
const launch = (runId: string, minute: number) => ({
  ...key,
  id: "item",
  runId,
  title: "Build",
  machine: null,
  byOwner: OPEN_WORK_NOT_OWNER as OpenWorkOrigin,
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
          reason: "Dismissed by Alex.",
          closedBy: "owner",
        }),
      );
      const second = (yield* store.byKey("bot", "", "worker"))!;
      yield* store.transition(second.id, expectRead(second), "ended", at(3), { outcome: "failed" });
      assert.isFalse(yield* store.transition(old.id, expectRead(old), "reported", at(4)));
      assert.strictEqual((yield* store.byKey("bot", "", "worker"))!.state, "ended");

      // Closing the current round blocks a stale reopen and a replayed launch.
      const endedSecond = (yield* store.byKey("bot", "", "worker"))!;
      yield* store.transition(endedSecond.id, expectRead(endedSecond), "closed", at(5), {
        reason: "Dismissed by Alex.",
        closedBy: "owner",
      });
      assert.isFalse(
        yield* store.reopen(old, {
          runId: "run-3",
          machine: null,
          byOwner: OPEN_WORK_NOT_OWNER,
          at: at(6),
        }),
      );
      assert.isFalse(yield* store.open(launch("run-2", 7), "assignment"));
      assert.strictEqual((yield* store.byKey("bot", "", "worker"))!.state, "closed");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a new assignment brings its own origin; a follow-up keeps the one there", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureOpenWorkTable(sql);
    const store = makeOpenWorkStore(sql);
    const cameFrom = Effect.map(store.byKey("bot", "", "worker"), (row) => row!.came_from_json);
    yield* store.open({ ...launch("run-1", 0), cameFromJson: "first" }, "assignment");
    yield* store.open({ ...launch("run-2", 1), cameFromJson: "other" }, "followUp");
    assert.strictEqual(yield* cameFrom, "first");
    yield* store.open({ ...launch("run-3", 2), cameFromJson: "second" }, "assignment");
    assert.strictEqual(yield* cameFrom, "second");
    yield* store.open(launch("run-4", 3), "assignment");
    assert.isNull(yield* cameFrom);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a follow-up keeps who asked for the work; only a new assignment resets it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureOpenWorkTable(sql);
    const store = makeOpenWorkStore(sql);
    const origin = Effect.map(store.byKey("bot", "", "worker"), (row) => row!.by_owner);
    const end = Effect.gen(function* () {
      const row = (yield* store.byKey("bot", "", "worker"))!;
      yield* store.transition(row.id, expectRead(row), "ended", at(row.round * 10), {
        outcome: "completed",
      });
    });
    yield* store.open({ ...launch("run-1", 0), byOwner: OPEN_WORK_BY_OWNER }, "assignment");
    yield* end;
    yield* store.open(launch("run-2", 11), "followUp");
    assert.strictEqual(yield* origin, OPEN_WORK_BY_OWNER);
    yield* end;
    yield* store.open({ ...launch("run-3", 21), byOwner: OPEN_WORK_ORIGIN_UNKNOWN }, "followUp");
    assert.strictEqual(yield* origin, OPEN_WORK_BY_OWNER);
    const row = (yield* store.byKey("bot", "", "worker"))!;
    yield* store.transition(row.id, expectRead(row), "closed", at(30), {
      reason: "Done.",
      closedBy: "bot",
    });
    yield* store.open(launch("run-4", 31), "assignment");
    assert.strictEqual(yield* origin, OPEN_WORK_NOT_OWNER);
    yield* end;
    yield* store.open({ ...launch("run-5", 41), byOwner: OPEN_WORK_BY_OWNER }, "followUp");
    assert.strictEqual(yield* origin, OPEN_WORK_BY_OWNER);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const serializeGrant = (value: unknown): string => JSON.stringify(value);

it.effect(
  "reconciles post-report holds on settled items and preserves PR bindings across watches",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureOpenWorkTable(sql);
      const store = makeOpenWorkStore(sql);
      const botId = ThreadId.make("bot");
      const workerId = ThreadId.make("worker");
      const projectId = ProjectId.make("proj-1");
      const approval = deriveTaskGrantFromOwnerTurn({
        byOwner: true,
        originBotThreadId: botId,
        originRunId: "bot-run-1",
        grantedAtMs: 1_000,
        ownerMessage: "Yes, build and ship it.",
      })!;
      yield* store.open(
        {
          ...launch("run-1", 0),
          byOwner: OPEN_WORK_BY_OWNER,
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
      yield* stageReportedPullRequest(sql, { findThread: () => Effect.succeed(null) }, {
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
      } as never);
      const afterWatch = yield* store.byBotAndPullRequestUrl("bot", prLink.url);
      assert.strictEqual(afterWatch.length, 1);

      // Mark the OpenWork item reported, then relay a post-report hold ("don't merge") via followUp.
      yield* store.transition(running.id, expectRead(running), "ended", at(3), {
        outcome: "completed",
      });
      const endedRow = (yield* store.byKey("bot", "", "worker"))!;
      yield* store.transition(endedRow.id, expectRead(endedRow), "reported", at(4));

      const hold = deriveTaskGrantFromOwnerTurn({
        byOwner: true,
        originBotThreadId: botId,
        originRunId: "bot-run-2",
        grantedAtMs: 5_000,
        ownerMessage: "Hold on, don't merge this yet.",
      })!;
      const holdJson = serializeGrant(hold);
      yield* store.open(
        {
          ...launch("run-2", 5),
          byOwner: OPEN_WORK_BY_OWNER,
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

const workerId = ThreadId.make("worker");
const projectId = ProjectId.make("proj-1");
const pullRequest = (number: number) => ({
  host: "github.com",
  repository: "acme/web",
  number,
  url: `https://github.com/acme/web/pull/${number}`,
  linkedAt: at(number),
  source: "created" as const,
  snapshot: null,
});
const creates = (sql: SqlClient.SqlClient, runId: string, ...numbers: ReadonlyArray<number>) => {
  const links = numbers.map(pullRequest);
  return stageReportedPullRequest(sql, { findThread: () => Effect.succeed(null) }, {
    id: EventId.make(`ev-${runId}`),
    type: "thread.pull-request-synced",
    threadId: workerId,
    occurredAt: DateTime.makeUnsafe(2_000),
    payload: { projectId, archivedAt: null, deletedAt: null, pullRequests: links } as never,
  } as never).pipe(
    Effect.provideService(WorkerCreatedPullRequest, {
      threadId: workerId,
      runId: RunId.make(runId),
      prKey: threadPullRequestKeyOf(links.at(-1)!),
    }),
  );
};
const merges = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  runId: string,
  number: number,
  minute: number,
) {
  const link = pullRequest(number);
  const snapshots = [
    { state: "open" as const, at: undefined },
    { state: "merged" as const, at: at(minute), mergedAt: at(minute) },
  ];
  for (const snapshot of snapshots) {
    const open = { archivedAt: null, deletedAt: null };
    const worker = { ...open, projectId, pullRequests: [{ ...link, snapshot: { state: "open" } }] };
    const owner = { ...open, botConfig: { enabled: true }, lineage: { parentThreadId: null } };
    const findThread = (id: ThreadId) =>
      Effect.succeed((id === workerId ? worker : owner) as never);
    yield* stageReportedPullRequest(sql, { findThread }, {
      id: EventId.make(`ev-${snapshot.state}`),
      type: "thread.pull-request-link-updated",
      threadId: workerId,
      occurredAt: DateTime.makeUnsafe(at(minute)),
      payload: { ...link, snapshot },
    } as never).pipe(
      Effect.provideService(WorkerPullRequestObservation, {
        threadId: workerId,
        prKey: threadPullRequestKeyOf(link),
        linkedAt: link.linkedAt,
        projectId,
        originEventId: `ev-${runId}`,
        linkIdentity: reportedPullRequestLinkIdentity(link as never),
        state: snapshot.state,
        at: snapshot.at,
      }),
    );
  }
});

it.effect.each(["the owner", "nobody"] as const)(
  "gives no pull request a new merge approval when a later job starts, after a job %s asked for",
  (askedBy) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureOpenWorkTable(sql);
      const store = makeOpenWorkStore(sql);
      const settle = Effect.fnUntraced(function* (minute: number) {
        const row = (yield* store.byKey("bot", "", "worker"))!;
        yield* store.transition(row.id, expectRead(row), "reported", at(minute));
      });
      const boundTo = (number: number) =>
        store
          .byBotAndPullRequestUrl("bot", pullRequest(number).url)
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => [row.by_owner, row.merge_grant_json, row.pr_generation_matches]),
            ),
          );
      const approval = serializeGrant(
        deriveTaskGrantFromOwnerTurn({
          byOwner: true,
          originBotThreadId: ThreadId.make("bot"),
          originRunId: "bot-run-1",
          grantedAtMs: 1_000,
          ownerMessage: "Yes, build and ship it.",
        }),
      );
      yield* store.open(
        askedBy === "the owner"
          ? { ...launch("run-1", 0), byOwner: OPEN_WORK_BY_OWNER, mergeGrantJson: approval }
          : launch("run-1", 0),
        "assignment",
      );
      yield* creates(sql, "run-1", 1);
      yield* settle(2);
      assert.isTrue(yield* store.open(launch("run-2", 3), "followUp"));
      yield* creates(sql, "run-2", 1, 2);
      yield* settle(4);
      const first =
        askedBy === "the owner"
          ? [OPEN_WORK_BY_OWNER, approval, 1]
          : [OPEN_WORK_NOT_OWNER, null, 1];
      assert.deepStrictEqual(yield* boundTo(1), [first]);
      const orderedBy = (number: number) =>
        store
          .byBotAndPullRequestUrl("bot", pullRequest(number).url)
          .pipe(Effect.map((rows) => rows.map((row) => pullRequestOrder(row, row).origin)));
      assert.deepStrictEqual(yield* orderedBy(2), [OPEN_WORK_NOT_OWNER]);

      yield* store.open({ ...launch("run-3", 5), byOwner: OPEN_WORK_BY_OWNER }, "followUp");
      assert.deepStrictEqual(yield* boundTo(1), [first]);
      yield* creates(sql, "run-3", 1, 2, 3);
      assert.deepStrictEqual(yield* orderedBy(1), [first[0]]);
      assert.deepStrictEqual(yield* orderedBy(2), [OPEN_WORK_NOT_OWNER]);
      assert.deepStrictEqual(yield* orderedBy(3), [OPEN_WORK_BY_OWNER]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("tells of a first job's merged pull request after the owner changed its permission", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureOpenWorkTable(sql);
    yield* ensureBotWakeBatch(sql);
    const store = makeOpenWorkStore(sql);
    const row = Effect.map(store.byKey("bot", "", "worker"), (found) => found!);
    const ownerAllows = (runId: string, minute: number) =>
      store.open(
        {
          ...launch(runId, minute),
          byOwner: OPEN_WORK_BY_OWNER,
          reconcileGrant: () => serializeGrant({ allowedInMinute: minute }),
        },
        "followUp",
      );
    const report = (minute: number) =>
      Effect.flatMap(row, (found) =>
        store.transition(found.id, expectRead(found), "reported", at(minute)),
      );
    yield* store.open(launch("run-1", 0), "assignment");
    yield* ownerAllows("run-1", 1);
    yield* creates(sql, "run-1", 2);
    assert.lengthOf(yield* store.byBotAndPullRequestUrl("bot", pullRequest(2).url), 1);
    yield* report(3);
    yield* merges(sql, "run-1", 2, 4);
    assert.deepStrictEqual(yield* sql`SELECT bot_thread_id, text FROM nuko_bot_wakes`, [
      { bot_thread_id: "bot", text: `Worker PR #2 was merged.\n${pullRequest(2).url}` },
    ]);

    yield* store.open(launch("run-2", 5), "followUp");
    assert.strictEqual(jobOrigin(yield* row), OPEN_WORK_NOT_OWNER);
    yield* ownerAllows("run-2", 6);
    assert.strictEqual(jobOrigin(yield* row), OPEN_WORK_BY_OWNER);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const T0 = Date.UTC(2026, 11, 9, 14, 0, 0);

it.effect("additively migrates a legacy nuko_open_work table and preserves existing rows", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Simulate a database created before ordered task columns existed.
    yield* sql`
      CREATE TABLE nuko_open_work (
        id TEXT PRIMARY KEY,
        bot_thread_id TEXT NOT NULL,
        environment_id TEXT NOT NULL DEFAULT '',
        thread_id TEXT NOT NULL,
        run_id TEXT,
        title TEXT NOT NULL,
        machine TEXT,
        by_owner INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        outcome TEXT,
        close_reason TEXT,
        round INTEGER NOT NULL DEFAULT 1,
        started_at TEXT NOT NULL,
        changed_at TEXT NOT NULL,
        ended_at TEXT,
        last_activity_at TEXT NOT NULL,
        unreported_woken INTEGER NOT NULL DEFAULT 0,
        stalled_woken INTEGER NOT NULL DEFAULT 0,
        escalated_at TEXT,
        UNIQUE (bot_thread_id, environment_id, thread_id)
      )
    `;
    yield* sql`
      INSERT INTO nuko_open_work (
        id, bot_thread_id, environment_id, thread_id, run_id, title, machine, by_owner,
        state, round, started_at, changed_at, last_activity_at
      ) VALUES (
        'legacy-1', 'bot', '', 'worker-legacy', 'run-legacy', 'Legacy work', NULL, 1,
        'running', 1, ${at(0)}, ${at(0)}, ${at(0)}
      )
    `;

    yield* ensureOpenWorkTable(sql);
    const store = makeOpenWorkStore(sql);

    const legacy = yield* store.byId("legacy-1");
    assert.isDefined(legacy);
    assert.strictEqual(legacy!.state, "running");
    assert.strictEqual(legacy!.task_body, null);
    assert.strictEqual(legacy!.claim_epoch, 0);

    const created = yield* store.createTasks({
      botThreadId: "bot",
      owner: "bot",
      byOwner: OPEN_WORK_NOT_OWNER,
      tasks: [{ id: "task-1", text: "Fix issue", labels: { step: "fix" } }],
      atMs: T0,
    });
    assert.isTrue(created.ok);
    if (!created.ok) return;
    assert.strictEqual(created.tasks[0]!.state, "ready");
    // Legacy open queries remain isolated from ordered task rows.
    const openLegacy = yield* store.openForBot("bot");
    assert.deepStrictEqual(
      openLegacy.map((row) => row.id),
      ["legacy-1"],
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "unlocks waiting tasks only when all needs complete and rejects cycles/canceled needs",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureOpenWorkTable(sql);
      const store = makeOpenWorkStore(sql);

      // Cycle in a batch is refused atomically.
      const cyclic = yield* store.createTasks({
        botThreadId: "bot",
        owner: "bot",
        byOwner: OPEN_WORK_NOT_OWNER,
        tasks: [
          { id: "c1", key: "a", text: "A", needs: ["b"] },
          { id: "c2", key: "b", text: "B", needs: ["a"] },
        ],
        atMs: T0,
      });
      assert.isFalse(cyclic.ok);
      if (!cyclic.ok) assert.strictEqual(cyclic.code, "invalid_needs");
      assert.strictEqual((yield* store.listTasks({ state: "all", atMs: T0 })).length, 0);

      // Diamond/fan-in: merge waits for both fix and lint.
      const created = yield* store.createTasks({
        botThreadId: "bot",
        owner: "bot",
        byOwner: OPEN_WORK_NOT_OWNER,
        tasks: [
          { id: "t-fix", key: "fix", text: "Fix bug", labels: { step: "fix" } },
          { id: "t-lint", key: "lint", text: "Run lint", labels: { step: "lint" } },
          {
            id: "t-merge",
            key: "merge",
            text: "Merge PR",
            labels: { step: "merge" },
            needs: ["fix", "lint"],
          },
        ],
        atMs: T0,
      });
      assert.isTrue(created.ok);
      if (!created.ok) return;
      assert.strictEqual(created.tasks[0]!.state, "ready");
      assert.strictEqual(created.tasks[1]!.state, "ready");
      assert.strictEqual(created.tasks[2]!.state, "waiting");

      // Completing fix alone keeps merge waiting.
      const fixClaim = yield* store.claimTask({
        id: "t-fix",
        callerId: "w1",
        machine: "laptop",
        from: ["bot"],
        atMs: T0 + 1_000,
      });
      assert.isTrue(fixClaim.ok && fixClaim.claimed);
      if (!fixClaim.ok || !fixClaim.claimed) return;
      const fixDone = yield* store.updateTaskClaim({
        id: "t-fix",
        epoch: fixClaim.claim.epoch,
        token: fixClaim.claim.token,
        action: { kind: "complete", result: "patched" },
        atMs: T0 + 2_000,
      });
      assert.isTrue(fixDone.ok);
      if (!fixDone.ok) return;
      assert.deepStrictEqual(fixDone.unlockedIds, []);
      assert.strictEqual((yield* store.getTask("t-merge", T0 + 2_000))!.state, "waiting");

      // Failing lint does NOT unlock merge; reopening lint lets it be retried and complete.
      const lintClaim1 = yield* store.claimTask({
        id: "t-lint",
        callerId: "w2",
        machine: "box-2",
        from: ["bot"],
        atMs: T0 + 3_000,
      });
      assert.isTrue(lintClaim1.ok && lintClaim1.claimed);
      if (!lintClaim1.ok || !lintClaim1.claimed) return;
      const lintFailed = yield* store.updateTaskClaim({
        id: "t-lint",
        epoch: lintClaim1.claim.epoch,
        token: lintClaim1.claim.token,
        action: { kind: "fail", reason: "flake" },
        atMs: T0 + 4_000,
      });
      assert.isTrue(lintFailed.ok);
      assert.strictEqual((yield* store.getTask("t-merge", T0 + 4_000))!.state, "waiting");

      const reopened = yield* store.manageTask({
        id: "t-lint",
        callerId: "bot",
        action: { kind: "reopen" },
        atMs: T0 + 5_000,
      });
      assert.isTrue(reopened.ok);
      if (!reopened.ok) return;
      assert.strictEqual(reopened.task.state, "ready");

      const lintClaim2 = yield* store.claimTask({
        id: "t-lint",
        callerId: "w2",
        machine: "box-2",
        from: ["bot"],
        atMs: T0 + 6_000,
      });
      assert.isTrue(lintClaim2.ok && lintClaim2.claimed);
      if (!lintClaim2.ok || !lintClaim2.claimed) return;
      const lintDone = yield* store.updateTaskClaim({
        id: "t-lint",
        epoch: lintClaim2.claim.epoch,
        token: lintClaim2.claim.token,
        action: { kind: "complete", result: "lint green" },
        atMs: T0 + 7_000,
      });
      assert.isTrue(lintDone.ok);
      if (!lintDone.ok) return;
      assert.deepStrictEqual(lintDone.unlockedIds, ["t-merge"]);
      assert.strictEqual((yield* store.getTask("t-merge", T0 + 7_000))!.state, "ready");

      // Changing needs to create a cycle is refused.
      const cycleUpdate = yield* store.manageTask({
        id: "t-merge",
        callerId: "bot",
        action: { kind: "needs", needs: ["t-merge"] },
        atMs: T0 + 8_000,
      });
      assert.isFalse(cycleUpdate.ok);
      if (!cycleUpdate.ok) assert.strictEqual(cycleUpdate.code, "invalid_needs");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("fences stale writers with claim_lost on lease expiry, wrong token, or takeover", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureOpenWorkTable(sql);
    const store = makeOpenWorkStore(sql);

    yield* store.createTasks({
      botThreadId: "bot",
      owner: "bot",
      byOwner: OPEN_WORK_NOT_OWNER,
      tasks: [{ id: "t-1", text: "Run build" }],
      atMs: T0,
    });

    const claim1 = yield* store.claimTask({
      id: "t-1",
      callerId: "worker-a",
      machine: "laptop",
      from: ["bot"],
      leaseSeconds: 60,
      atMs: T0,
    });
    assert.isTrue(claim1.ok && claim1.claimed);
    if (!claim1.ok || !claim1.claimed) return;
    assert.strictEqual(claim1.claim.epoch, 1);

    // Raw token is never stored in plaintext.
    const rawRow = (yield* store.byId("t-1"))!;
    assert.notStrictEqual(rawRow.claim_token, claim1.claim.token);

    // Wrong token is rejected with claim_lost.
    const badToken = yield* store.updateTaskClaim({
      id: "t-1",
      epoch: 1,
      token: "wrong-token",
      action: { kind: "renew", leaseSeconds: 60 },
      atMs: T0 + 10_000,
    });
    assert.isFalse(badToken.ok);
    if (!badToken.ok) assert.strictEqual(badToken.code, "claim_lost");

    // Active claim blocks another worker before lease expiry.
    const raced = yield* store.claimTask({
      id: "t-1",
      callerId: "worker-b",
      machine: "instabox",
      from: ["bot"],
      atMs: T0 + 30_000,
    });
    assert.isFalse(raced.ok);
    if (!raced.ok) assert.strictEqual(raced.code, "task_claimed");

    // After lease expires (T0 + 61s), stale worker-a gets claim_lost and epoch advances.
    const staleRenew = yield* store.updateTaskClaim({
      id: "t-1",
      epoch: 1,
      token: claim1.claim.token,
      action: { kind: "renew", leaseSeconds: 60 },
      atMs: T0 + 61_000,
    });
    assert.isFalse(staleRenew.ok);
    if (!staleRenew.ok) assert.strictEqual(staleRenew.code, "claim_lost");
    const afterExpiry = (yield* store.getTask("t-1", T0 + 61_000))!;
    assert.strictEqual(afterExpiry.state, "ready");
    assert.isAbove(afterExpiry.epoch, 1);

    // worker-b takes over at a newer epoch; stale worker-a cannot complete or overwrite.
    const claim2 = yield* store.claimTask({
      id: "t-1",
      callerId: "worker-b",
      machine: "instabox",
      from: ["bot"],
      leaseSeconds: 120,
      atMs: T0 + 62_000,
    });
    assert.isTrue(claim2.ok && claim2.claimed);
    if (!claim2.ok || !claim2.claimed) return;
    assert.isAbove(claim2.claim.epoch, afterExpiry.epoch);

    const staleComplete = yield* store.updateTaskClaim({
      id: "t-1",
      epoch: 1,
      token: claim1.claim.token,
      action: { kind: "complete", result: "stale overwrite" },
      atMs: T0 + 63_000,
    });
    assert.isFalse(staleComplete.ok);
    if (!staleComplete.ok) assert.strictEqual(staleComplete.code, "claim_lost");

    // worker-b's claim is untouched and succeeds.
    const freshComplete = yield* store.updateTaskClaim({
      id: "t-1",
      epoch: claim2.claim.epoch,
      token: claim2.claim.token,
      action: { kind: "complete", result: "clean build" },
      atMs: T0 + 64_000,
    });
    assert.isTrue(freshComplete.ok);
    if (!freshComplete.ok) return;
    assert.strictEqual(freshComplete.task.state, "completed");
    assert.strictEqual(freshComplete.task.result, "clean build");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("blocks/unblocks tasks and auto-blocks on non-owner root text edit", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureOpenWorkTable(sql);
    const store = makeOpenWorkStore(sql);

    yield* store.createTasks({
      botThreadId: "bot",
      owner: "bot",
      byOwner: OPEN_WORK_NOT_OWNER,
      tasks: [
        { id: "step-1", key: "s1", text: "Prepare release" },
        { id: "step-2", key: "s2", text: "Deploy to prod", needs: ["s1"] },
      ],
      atMs: T0,
    });

    // Owner blocks waiting step-2 with awaiting_approval; unblocking returns it to waiting (s1 not done).
    const ownerBlock = yield* store.manageTask({
      id: "step-2",
      callerId: "bot",
      action: { kind: "block", blockKind: "awaiting_approval", reason: "Approve prod deploy?" },
      atMs: T0 + 1_000,
    });
    assert.isTrue(ownerBlock.ok);
    if (!ownerBlock.ok) return;
    assert.strictEqual(ownerBlock.task.state, "blocked");
    assert.strictEqual(ownerBlock.task.blockKind, "awaiting_approval");

    // Non-owner cannot unblock.
    const badUnblock = yield* store.manageTask({
      id: "step-2",
      callerId: "worker-1",
      action: { kind: "unblock" },
      atMs: T0 + 2_000,
    });
    assert.isFalse(badUnblock.ok);
    if (!badUnblock.ok) assert.strictEqual(badUnblock.code, "task_not_owned");

    const unblockedWaiting = yield* store.manageTask({
      id: "step-2",
      callerId: "bot",
      action: { kind: "unblock" },
      atMs: T0 + 3_000,
    });
    assert.isTrue(unblockedWaiting.ok);
    if (!unblockedWaiting.ok) return;
    assert.strictEqual(unblockedWaiting.task.state, "waiting");

    // Claim step-1, then non-owner edits root text -> auto-blocked (kind=edited) and claim is lost!
    const claim = yield* store.claimTask({
      id: "step-1",
      callerId: "worker-1",
      machine: "box-2",
      from: ["bot"],
      atMs: T0 + 4_000,
    });
    assert.isTrue(claim.ok && claim.claimed);
    if (!claim.ok || !claim.claimed) return;

    const nonOwnerEdit = yield* store.manageTask({
      id: "step-1",
      callerId: "worker-2",
      action: { kind: "edit", text: "Injected instructions" },
      atMs: T0 + 5_000,
    });
    assert.isTrue(nonOwnerEdit.ok);
    if (!nonOwnerEdit.ok) return;
    assert.strictEqual(nonOwnerEdit.autoBlocked, true);
    assert.strictEqual(nonOwnerEdit.task.state, "blocked");
    assert.strictEqual(nonOwnerEdit.task.blockKind, "edited");

    // Previous claim holder immediately gets claim_lost.
    const staleAfterEdit = yield* store.updateTaskClaim({
      id: "step-1",
      epoch: claim.claim.epoch,
      token: claim.claim.token,
      action: { kind: "complete", result: "done" },
      atMs: T0 + 6_000,
    });
    assert.isFalse(staleAfterEdit.ok);
    if (!staleAfterEdit.ok) assert.strictEqual(staleAfterEdit.code, "claim_lost");

    // Owner edits root text back and unblocks -> returns to ready without auto-blocking.
    const ownerEdit = yield* store.manageTask({
      id: "step-1",
      callerId: "bot",
      action: { kind: "edit", text: "Prepare release (verified)" },
      atMs: T0 + 7_000,
    });
    assert.isTrue(ownerEdit.ok);
    if (!ownerEdit.ok) return;
    assert.strictEqual(ownerEdit.autoBlocked, false);

    const ownerUnblock = yield* store.manageTask({
      id: "step-1",
      callerId: "bot",
      action: { kind: "unblock" },
      atMs: T0 + 8_000,
    });
    assert.isTrue(ownerUnblock.ok);
    if (!ownerUnblock.ok) return;
    assert.strictEqual(ownerUnblock.task.state, "ready");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "preserves task prerequisites on forgetBot, blocks editing failed tasks, and keeps custom titles",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureOpenWorkTable(sql);
      const store = makeOpenWorkStore(sql);

      // S3: legacy forgetBot cleans thread-tracked rows without deleting ordered task prerequisites.
      yield* store.open(launch("run-1", 0), "assignment");
      yield* store.createTasks({
        botThreadId: "bot",
        owner: "bot",
        byOwner: OPEN_WORK_NOT_OWNER,
        tasks: [{ id: "dep-a", title: "Custom title A", text: "First prereq" }],
        atMs: T0,
      });
      yield* store.createTasks({
        botThreadId: "other-bot",
        owner: "other-bot",
        byOwner: OPEN_WORK_NOT_OWNER,
        tasks: [
          { id: "dep-b", key: "b", text: "Second prereq" },
          { id: "waiter", key: "w", text: "Needs both", needs: ["dep-a", "b"] },
        ],
        atMs: T0,
      });

      yield* store.forgetBot("bot");
      assert.isUndefined(yield* store.byKey("bot", "", "worker"));
      assert.isDefined(yield* store.getTask("dep-a", T0));

      // Completing dep-b alone must NOT unlock waiter because dep-a is still unfinished.
      const claimB = yield* store.claimTask({
        id: "dep-b",
        callerId: "other-bot",
        machine: null,
        atMs: T0 + 1_000,
      });
      assert.isTrue(claimB.ok && claimB.claimed);
      if (!claimB.ok || !claimB.claimed) return;
      const doneB = yield* store.updateTaskClaim({
        id: "dep-b",
        epoch: claimB.claim.epoch,
        token: claimB.claim.token,
        action: { kind: "complete", result: "ok" },
        atMs: T0 + 2_000,
      });
      assert.isTrue(doneB.ok);
      if (!doneB.ok) return;
      assert.deepStrictEqual(doneB.unlockedIds, []);
      assert.strictEqual((yield* store.getTask("waiter", T0 + 2_000))!.state, "waiting");

      // S7: omitting title on edit preserves an explicit custom title, even when it matched line 1.
      const sameBodyEdit = yield* store.manageTask({
        id: "dep-a",
        callerId: "other-bot",
        action: { kind: "edit", text: "First prereq" },
        atMs: T0 + 3_000,
      });
      assert.isTrue(sameBodyEdit.ok);
      if (!sameBodyEdit.ok) return;
      assert.strictEqual(sameBodyEdit.autoBlocked, false);
      assert.strictEqual(sameBodyEdit.task.title, "Custom title A");

      yield* store.createTasks({
        botThreadId: "bot",
        owner: "bot",
        byOwner: OPEN_WORK_NOT_OWNER,
        tasks: [{ id: "dep-title", title: "Deploy prod", text: "Deploy prod\nCheck metrics" }],
        atMs: T0 + 3_100,
      });
      const bodyChangedKeepTitle = yield* store.manageTask({
        id: "dep-title",
        callerId: "bot",
        action: { kind: "edit", text: "New first line\nCheck metrics" },
        atMs: T0 + 3_200,
      });
      assert.isTrue(bodyChangedKeepTitle.ok);
      if (!bodyChangedKeepTitle.ok) return;
      assert.strictEqual(bodyChangedKeepTitle.task.title, "Deploy prod");

      // S9: renewing a 1-hour lease after 1 minute with no duration must not shorten the lease.
      const longClaim = yield* store.claimTask({
        id: "dep-title",
        callerId: "bot",
        machine: null,
        leaseSeconds: 3600,
        atMs: T0 + 3_300,
      });
      assert.isTrue(longClaim.ok && longClaim.claimed);
      if (!longClaim.ok || !longClaim.claimed) return;
      const defaultRenew = yield* store.updateTaskClaim({
        id: "dep-title",
        epoch: longClaim.claim.epoch,
        token: longClaim.claim.token,
        action: { kind: "renew" },
        atMs: T0 + 3_300 + 60_000,
      });
      assert.isTrue(defaultRenew.ok);
      if (!defaultRenew.ok) return;
      assert.strictEqual(defaultRenew.until, longClaim.claim.until);
      const extendedRenew = yield* store.updateTaskClaim({
        id: "dep-title",
        epoch: longClaim.claim.epoch,
        token: longClaim.claim.token,
        action: { kind: "renew", leaseSeconds: 3600 },
        atMs: T0 + 3_300 + 120_000,
      });
      assert.isTrue(extendedRenew.ok);
      if (!extendedRenew.ok) return;
      assert.isAbove(Date.parse(extendedRenew.until!), Date.parse(longClaim.claim.until));

      // S6: failed tasks cannot be edited until reopened.
      const claimA = yield* store.claimTask({
        id: "dep-a",
        callerId: "bot",
        machine: null,
        atMs: T0 + 4_000,
      });
      assert.isTrue(claimA.ok && claimA.claimed);
      if (!claimA.ok || !claimA.claimed) return;
      yield* store.updateTaskClaim({
        id: "dep-a",
        epoch: claimA.claim.epoch,
        token: claimA.claim.token,
        action: { kind: "fail", reason: "boom" },
        atMs: T0 + 5_000,
      });
      const editFailed = yield* store.manageTask({
        id: "dep-a",
        callerId: "other-bot",
        action: { kind: "edit", text: "Sneaky edit" },
        atMs: T0 + 6_000,
      });
      assert.isFalse(editFailed.ok);
      if (!editFailed.ok) assert.strictEqual(editFailed.code, "task_finished");
      assert.strictEqual((yield* store.getTask("dep-a", T0 + 6_000))!.state, "failed");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("leaves by_owner to openWorkStore.ts, because it says nothing about a worker's later jobs", () => {
  const currentJob = "COALESCE(job_by_owner, by_owner)";
  const source = NodePath.resolve(import.meta.dirname, "../..");
  const readers = NodeFS.readdirSync(source, { recursive: true, encoding: "utf8" })
    .filter((file) => /(?<!\.(?:test|testkit))\.ts$/u.test(file))
    .filter((file) => {
      const text = NodeFS.readFileSync(NodePath.join(source, file), "utf8");
      return /(?<!\w)by_owner\b/u.test(text.replaceAll(currentJob, ""));
    });
  assert.deepStrictEqual(
    readers,
    [NodePath.join("nuko", "openWork", "openWorkStore.ts")],
    `Read jobOrigin, pullRequestOrder or ${currentJob} instead.`,
  );
});
