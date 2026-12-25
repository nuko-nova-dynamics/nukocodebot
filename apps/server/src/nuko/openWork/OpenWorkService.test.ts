import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, beforeEach, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { MilestoneEvent } from "@t3tools/contracts/milestones";
import type { OrchestratorMcpThreadReadResult } from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as BotService from "../../bots/BotService.ts";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoRunLive } from "../botCallsInFlight.ts";
import { ensureBotWakeBatch } from "../botWakeBatch.ts";
import { nukoCaptureWithThreads } from "../botTurnNote.ts";
import { followLinkedWorker, LINKED_WORKER_WATCH_INTERVAL } from "../linkedWorkerWatches.ts";
import { restartContinuations } from "../restartContinuation.testkit.ts";
import { ensureRoutineTables } from "../routines/routineStore.ts";
import { workerEndWakeKey } from "../workerRunTold.ts";
import { type OpenWork } from "./OpenWorkService.ts";
import {
  ensureOpenWorkTable,
  expectRead,
  makeOpenWorkStore,
  workerLaunchClaims,
} from "./openWorkStore.ts";
import { bindingKey, claimReportedPullRequests } from "./reportedPullRequests.ts";
import { OPEN_WORK_THRESHOLDS } from "./thresholds.ts";
import { swapNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import {
  bot,
  other,
  worker,
  botRun,
  workerRun,
  remote,
  MINUTE,
  START,
  iso,
  world,
  sendMessage,
  settled,
  openWorkOf,
  provideSql,
  decodeListedDismiss,
  dismissTag,
  dismissClient,
  remoteRun,
  linkedAt,
  linkedScope,
  peerRead,
  delegateA,
  delegateB,
  startDelegates,
  endsTurn,
} from "./OpenWorkService.testkit.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

it.effect("reminds with the id, refuses a mark Alex never heard, and settles a real report", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const w = world();
    yield* TestClock.setTime(START);
    let id = "";
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        id = openWorkOf(w.shells.get(bot))[0]!.id;
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        yield* service.onMilestone(settled(worker, workerRun));
        endsTurn(w);
        yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
        yield* service.sweep;
      }),
    );
    assert.lengthOf(w.wakes, 1);
    assert.include(w.wakes[0]!.text, `id ${id}`);
    yield* w.start((service) => service.sweep);
    assert.lengthOf(w.wakes, 1);
    yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.sweep;
        const listed = openWorkOf(w.shells.get(bot))[0];
        assert.strictEqual(listed?.unreported, true);
        assert.isDefined(listed?.listedAt);
        assert.deepStrictEqual(w.messaged, []);
        const [log] = yield* sql<{ events: number; stamped: number }>`
          SELECT COUNT(*) AS events, SUM(payload_json LIKE '%"messagedAt"%') AS stamped
          FROM orchestration_events
        `;
        assert.isAbove(log!.events, 0);
        assert.strictEqual(log!.stamped, 0);
        const wakeRun = RunId.make("run-bot-wake");
        w.shells.get(bot)!.activeRunId = wakeRun;
        w.starts.set(`${bot}:${wakeRun}`, {
          text: w.wakes[0]!.text,
          createdBy: "agent",
          creationSource: "server",
        });
        assert.isTrue(
          "refused" in (yield* service.markReported({ botThreadId: bot, id, callerRun: null })),
        );
        const wakeCaller = { id: wakeRun, enteredAt: START };
        assert.isTrue(
          "refused" in
            (yield* service.markReported({ botThreadId: bot, id, callerRun: wakeCaller })),
        );
        w.sent.set(`${bot}:${wakeRun}`, [
          { text: "The deploy is still running.", at: START + 2 * 3_600_000 },
        ]);
        yield* service.onMilestone(settled(bot, wakeRun));
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "ended");
        const reportRun = RunId.make("run-bot-report");
        w.shells.get(bot)!.activeRunId = reportRun;
        w.starts.set(`${bot}:${reportRun}`, {
          text: "Open work update.",
          createdBy: "agent",
          creationSource: "server",
        });
        w.sent.set(`${bot}:${reportRun}`, [
          { text: "The login test is fixed.", at: START + 3 * 3_600_000 },
        ]);
        assert.deepStrictEqual(
          yield* service.markReported({
            botThreadId: bot,
            id,
            callerRun: { id: reportRun, enteredAt: START },
          }),
          { status: "reported" },
        );
        assert.deepStrictEqual(openWorkOf(w.shells.get(bot)), []);
      }),
    );
  }).pipe(provideSql),
);

const linkedEndTold = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  w: ReturnType<typeof world>,
  service: OpenWork["Service"],
  toldIn: RunId,
  how: "update" | "message" = "update",
) {
  yield* service.linkedOpened({
    ...linkedAt,
    title: "Audit",
    machine: "mac",
    callerRun: { id: botRun, enteredAt: START },
    kind: "assignment",
  });
  yield* service.linkedEnded({ ...linkedAt, outcome: "completed" });
  yield* ensureBotWakeBatch(sql);
  const key = workerEndWakeKey({ ...linkedAt, local: false });
  yield* sql`INSERT INTO nuko_bot_wakes
    (wake_key, bot_thread_id, text, notification_json, queued_at, sent_at, batch_id)
    VALUES (${key}, ${bot}, '', '{}', ${START}, ${START}, ${how === "update" ? "end-batch" : null})`;
  const told = {
    id: MessageId.make(how === "update" ? "bot-wake:end-batch" : "worker-says"),
    role: "user" as const,
    text: "Linked worker's turn completed.",
    createdBy: "agent" as const,
    creationSource: how === "update" ? ("server" as const) : ("mcp" as const),
    at: START,
  };
  w.runUserMessages.set(`${bot}:${toldIn}`, [told]);
});

it.effect("a Bot that took a worker's end is reminded once before the report is overdue", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const w = world();
    yield* TestClock.setTime(START);
    w.ownerRuns.add(botRun);
    yield* w.start((service) =>
      Effect.gen(function* () {
        const told = RunId.make("run-bot-took-end");
        w.runs.set(`${bot}:${told}`, { ordinal: 2, status: "completed" });
        w.starts.set(`${bot}:${told}`, {
          text: "Linked worker's turn completed.",
          createdBy: "agent",
          creationSource: "server",
        });
        yield* linkedEndTold(sql, w, service, told);
        w.shells.get(bot)!.activeRunId = null;
        yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
        yield* service.sweep;
        assert.deepStrictEqual(
          w.wakes.map((wake) => wake.notification.summary),
          ["Audit ended unreported"],
        );
        assert.isUndefined(openWorkOf(w.shells.get(bot))[0]?.unreported);
        yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs);
        yield* service.sweep;
        assert.lengthOf(w.wakes, 1);
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.unreported, true);
      }),
    );
  }).pipe(provideSql),
);

it.effect.each([
  { took: "the end update", by: "update", restarted: false, open: 0 },
  { took: "the end update before a restart", by: "update", restarted: true, open: 0 },
  { took: "only a message from the worker", by: "message", restarted: false, open: 1 },
] as const)(
  "once Alex's own turn took $took and replied, $open linked results wait for a report",
  ({ by, restarted, open }) =>
    Effect.gen(function* () {
      const w = world();
      const sql = yield* SqlClient.SqlClient;
      yield* TestClock.setTime(START);
      w.ownerRuns.add(botRun);
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* linkedEndTold(sql, w, service, botRun, by);
          const replied = restarted ? RunId.make("run-bot-continued") : botRun;
          if (restarted) {
            w.runs.set(`${bot}:${botRun}`, { ordinal: 1, status: "cancelled" });
            w.continuations.set(botRun, replied);
            w.starts.set(`${bot}:${replied}`, {
              text: "Continue where you left off.",
              createdBy: "agent",
              creationSource: "server",
            });
          }
          w.replies.set(`${bot}:${replied}`, [
            { text: "The audit is done.", at: START + 2 * MINUTE },
          ]);
          w.runs.set(`${bot}:${replied}`, {
            ordinal: 2,
            status: "completed",
            ...(restarted ? { restartContinuationOfRunId: botRun } : {}),
          });
          w.shells.get(bot)!.activeRunId = null;
          yield* SlowClock.adjust(2 * MINUTE);
          yield* service.onMilestone(settled(bot, replied));
          assert.lengthOf(openWorkOf(w.shells.get(bot)), open);
        }),
      );
    }).pipe(provideSql),
);

it.effect("a report the owner got stays reported when a restart cut the Bot's turn", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    w.ownerRuns.add(botRun);
    w.runs.set(`${bot}:${botRun}`, { ordinal: 1, status: "running" });
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        w.shells.get(worker)!.activeRunId = null;
        yield* service.onMilestone(settled(worker, workerRun));
        const id = openWorkOf(w.shells.get(bot))[0]!.id;
        assert.deepStrictEqual(
          yield* service.markReported({
            botThreadId: bot,
            id,
            callerRun: { id: botRun, enteredAt: START },
          }),
          { status: "pending" },
        );
        const continued = RunId.make("run-bot-continued");
        w.runs.set(`${bot}:${botRun}`, {
          ordinal: 1,
          status: "cancelled",
          completedAt: DateTime.makeUnsafe(START + 1),
        });
        yield* service.onMilestone(settled(bot, botRun, "cancelled"));
        w.starts.set(`${bot}:${continued}`, {
          text: "Continue where you left off.",
          createdBy: "agent",
          creationSource: "server",
        });
        w.continuations.set(botRun, continued);
        w.runs.set(`${bot}:${continued}`, {
          ordinal: 2,
          status: "completed",
          restartContinuationOfRunId: botRun,
          completedAt: DateTime.makeUnsafe(START + MINUTE),
        });
        w.replies.set(`${bot}:${continued}`, [
          { text: "The login test is fixed.", at: START + MINUTE },
        ]);
        w.shells.get(bot)!.activeRunId = null;
        yield* SlowClock.adjust(MINUTE);
        yield* service.onMilestone(settled(bot, continued));
        yield* SlowClock.adjust(70 * MINUTE);
        yield* service.sweep;
        yield* service.sweep;
      }),
    );
    assert.deepStrictEqual(
      openWorkOf(w.shells.get(bot)).map(({ state, unreported }) => ({ state, unreported })),
      [],
    );
  }).pipe(provideSql),
);

it.effect("marks a report from a turn no run is attested for once the owner was told", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    let id = "";
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        id = openWorkOf(w.shells.get(bot))[0]!.id;
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        yield* service.onMilestone(settled(worker, workerRun));
      }),
    );
    // Claude opened a turn by itself to report a finished background command: no run is attested.
    const ownTurn = RunId.make("run-bot-background-done");
    w.shells.get(bot)!.activeRunId = ownTurn;
    w.runs.set(`${bot}:${ownTurn}`, { ordinal: 2, status: "running" });
    yield* w.start((service) =>
      Effect.gen(function* () {
        assert.isTrue(
          "refused" in (yield* service.markReported({ botThreadId: bot, id, callerRun: null })),
        );
        w.sent.set(`${bot}:${ownTurn}`, [{ text: "The login test is fixed.", at: START + MINUTE }]);
        assert.deepStrictEqual(
          yield* service.markReported({ botThreadId: bot, id, callerRun: null }),
          { status: "reported" },
        );
        assert.deepStrictEqual(openWorkOf(w.shells.get(bot)), []);
      }),
    );
  }).pipe(provideSql),
);

it.effect(
  "bounds and rotates due PR claims while excluding unavailable owners, superseded rounds and expired reports",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureOpenWorkTable(sql);
      const at = iso(START);
      const addThread = (id: string, config: object | null = null, archived = false) =>
        sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
         created_at, updated_at, archived_at, payload_json)
        VALUES (${id}, 'fixture', ${id}, 'codex', 'full-access', 'default', ${at}, ${at},
          ${archived ? at : null}, ${JSON.stringify({ botConfig: config, lineage: { parentThreadId: null } })})`;
      yield* addThread("owner", { enabled: true });
      yield* addThread("archived", { enabled: true }, true);
      const liveLink = {
        host: "github.com",
        repository: "fixture/repo",
        number: 97,
        url: "https://github.com/fixture/repo/pull/97",
        linkedAt: at,
        source: "created",
        snapshot: { state: "open" },
      };
      const add = (
        id: string,
        options: {
          owner?: string;
          updated?: string;
          round?: number;
          capturedOpen?: number;
          state?: string;
          links?: object[];
        } = {},
      ) =>
        Effect.gen(function* () {
          yield* addThread(id);
          yield* sql`UPDATE orchestration_v2_projection_threads SET project_id = 'fixture',
            payload_json = json_set(payload_json, '$.settledOverride','settled', '$.pullRequests',json(${JSON.stringify(options.links ?? [liveLink])}))
            WHERE thread_id = ${id}`;
          yield* sql`INSERT INTO nuko_open_work
        (id,bot_thread_id,environment_id,thread_id,run_id,title,state,round,started_at,changed_at,last_activity_at)
        VALUES (${id},${options.owner ?? "owner"},'',${id},'run-1',${id},
          ${options.state ?? "reported"},${options.round ?? 1},${at},${options.updated ?? at},${at})`;
          yield* sql`INSERT INTO nuko_open_work_pull_requests (thread_id,pr_key,linked_at,item_id,round,run_id,host_open,project_id,link_identity,origin_event_id)
        VALUES (${id},'pr-key',${at},${id},1,'run-1',${options.capturedOpen ?? 1},'fixture',
          ${JSON.stringify([liveLink.host, liveLink.repository, liveLink.number, liveLink.url])},${id})`;
        });
      yield* add("aaa-unlinked", { links: [] });
      yield* add("aaa-manual", { links: [{ ...liveLink, source: "manual" }] });
      yield* add("aaa-already-merged", {
        links: [{ ...liveLink, snapshot: { state: "merged", mergedAt: at } }],
      });
      yield* add("aaa-archived", { owner: "archived" });
      yield* add("aaa-superseded", { round: 2 });
      yield* add("aaa-expired", {
        updated: iso(START - OPEN_WORK_THRESHOLDS.keepSettledMs - 1),
      });
      const store = makeOpenWorkStore(sql);
      const nextJob = Effect.fnUntraced(function* (id: string, settledAs: "reported" | "closed") {
        const next = { id, botThreadId: "owner", environmentId: "", threadId: id, runId: "run-2" };
        yield* store.open({ ...next, title: id, machine: null, byOwner: 0, at }, "followUp");
        const row = (yield* store.byId(id))!;
        yield* store.transition(row.id, expectRead(row), settledAs, at);
      });
      yield* add("aaa-closed-then-reported", { state: "closed" });
      yield* nextJob("aaa-closed-then-reported", "reported");
      const eligible = Array.from({ length: 19 }, (_, i) => `eligible-${i}`);
      for (const id of eligible) yield* add(id);
      yield* nextJob("eligible-0", "closed");
      const batches = [];
      for (let minute = 0; minute < 4; minute++)
        batches.push(yield* claimReportedPullRequests(sql, START + minute * MINUTE));
      assert.deepStrictEqual(
        batches.map((batch) => batch.size),
        [8, 8, 3, 0],
      );
      assert.deepStrictEqual(
        new Set(batches.flatMap((batch) => [...batch])),
        new Set(eligible.map((id) => bindingKey(id, "pr-key", at))),
      );
      assert.deepStrictEqual(yield* claimReportedPullRequests(sql, START + 5 * MINUTE), batches[0]);
      yield* sql`DELETE FROM nuko_open_work WHERE id LIKE 'eligible-%'`;
      assert.deepStrictEqual(yield* claimReportedPullRequests(sql, START + 15 * MINUTE), new Set());
    }).pipe(provideSql),
);

it.effect("checks a mark made in a watch-woken turn against what reached Alex", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    const scope = {
      environmentId: EnvironmentId.make("env-home"),
      capabilities: new Set<never>(),
      issuedAt: 0,
      requestNamespace: "test",
      thread: { bot: true, threadId: bot, providerSessionId: "s", providerInstanceId: "claude" },
      client: undefined,
    } as unknown as McpInvocationContext["Service"];
    const shells = {
      getThreadShell: (threadId: ThreadId) => Effect.succeed(w.shells.get(threadId) ?? null),
    } as unknown as ThreadManagementService.ThreadManagementService["Service"];
    yield* w.start((service) =>
      Effect.gen(function* () {
        const mark = (botThreadId: ThreadId, id: string) =>
          nukoCaptureWithThreads(shells)(
            "t3_bot_open_work_reported",
            McpInvocationContext.pipe(
              Effect.flatMap(({ nukoCallerRun }) =>
                service.markReported({ botThreadId, id, callerRun: nukoCallerRun ?? null }),
              ),
            ),
          ).pipe(Effect.provideService(McpInvocationContext, scope));
        yield* nukoRunLive(bot, botRun);
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        const id = openWorkOf(w.shells.get(bot))[0]!.id;
        assert.include((yield* mark(bot, id)) as { refused: string }, {
          refused: "It has not ended yet. Mark it once it ends and Alex has the outcome.",
        });
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        yield* service.onMilestone(settled(worker, workerRun));
        const wakeRun = RunId.make("run-bot-wake");
        w.shells.get(bot)!.activeRunId = wakeRun;
        yield* nukoRunLive(bot, wakeRun);
        w.runs.set(`${bot}:${botRun}`, { ordinal: 1, status: "completed" });
        w.runs.set(`${bot}:${wakeRun}`, { ordinal: 2, status: "running" });
        yield* SlowClock.adjust(1000);
        assert.include((yield* mark(bot, id)) as { refused: string }, {
          refused:
            "Alex has not heard from you since it ended. Tell him the outcome with send_to_user first, then mark it.",
        });
        assert.include((yield* mark(other, id)) as { refused: string }, {
          refused: `You have no open item "${id}".`,
        });
        w.sent.set(`${bot}:${wakeRun}`, [{ text: "The login test is fixed.", at: START + 1000 }]);
        assert.deepStrictEqual(yield* mark(bot, id), { status: "reported" });
        assert.deepStrictEqual(openWorkOf(w.shells.get(bot)), []);
      }),
    );
  }).pipe(provideSql),
);

it.effect("settles a mark in Alex's turn only on a finished reply of a completed turn", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        const id = openWorkOf(w.shells.get(bot))[0]!.id;
        yield* service.onMilestone(settled(worker, workerRun));
        for (const [ordinal, name, reply, outcome, left] of [
          [2, "run-alex-1", undefined, "completed", 1],
          [3, "run-alex-2", "The login test is fixed.", "interrupted", 1],
          [4, "run-alex-3", "The login test is fixed.", "completed", 0],
        ] as const) {
          const run = RunId.make(name);
          w.shells.get(bot)!.activeRunId = run;
          w.ownerRuns.add(run);
          assert.deepStrictEqual(
            yield* service.markReported({
              botThreadId: bot,
              id,
              callerRun: { id: run, enteredAt: START + MINUTE },
            }),
            { status: "pending" },
          );
          if (reply !== undefined)
            w.replies.set(`${bot}:${run}`, [{ text: reply, at: START + MINUTE }]);
          w.runs.set(`${bot}:${run}`, { ordinal, status: outcome });
          yield* service.onMilestone(settled(bot, run, outcome));
          assert.lengthOf(openWorkOf(w.shells.get(bot)), left);
        }
      }),
    );
  }).pipe(provideSql),
);

it.effect(
  "catches a worker that settled before its item existed, and one that settled while down",
  () =>
    Effect.gen(function* () {
      const w = world();
      yield* TestClock.setTime(START);
      const sql = yield* SqlClient.SqlClient;
      w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
      yield* w.start((service) => service.onDomainEvent(sendMessage(bot, worker, workerRun)));
      assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "ended");
      yield* sql`UPDATE nuko_open_work SET state = 'running', ended_at = NULL`;
      w.shells.get(worker)!.deletedAt = "2026-11-29T15:00:00.000Z";
      yield* w.start((service) => service.reconcile);
      const [row] = yield* sql<{ state: string; outcome: string }>`
      SELECT state, outcome FROM nuko_open_work
    `;
      assert.deepStrictEqual(row, { state: "ended", outcome: "unreadable" });
    }).pipe(provideSql),
);

it.effect("keeps a read or end of an earlier linked round from moving the current one", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    const first = RunId.make("run-remote-1");
    const second = RunId.make("run-remote-2");
    const at = { botThreadId: bot, environmentId: remote, threadId: worker };
    yield* w.start((service) =>
      Effect.gen(function* () {
        const opened = { ...at, title: "Build", machine: "builder", callerRun: null };
        yield* service.linkedOpened({ ...opened, runId: first, kind: "assignment" });
        yield* service.linkedOpened({ ...opened, runId: second, kind: "followUp" });
        yield* service.linkedRead({
          ...at,
          runId: first,
          title: "Build",
          activityAtMs: START,
          waitingForInput: true,
        });
        yield* service.linkedEnded({ ...at, runId: first, outcome: "failed" });
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");
        yield* service.linkedEnded({ ...at, runId: second, outcome: "completed" });
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.outcome, "completed");
      }),
    );
  }).pipe(provideSql),
);

const secondJob = Effect.fnUntraced(function* (
  where: "this machine" | "a linked machine",
  settledAs: "reported" | "closed",
  askedBy: "owner" | "wake",
) {
  const w = world();
  const [first, second] =
    where === "this machine"
      ? [workerRun, RunId.make("run-worker-2")]
      : [remoteRun(1), remoteRun(2)];
  const item = () => openWorkOf(w.shells.get(bot))[0];
  const send = (service: OpenWork["Service"], runId: RunId, kind: "assignment" | "followUp") => {
    if (where === "a linked machine")
      return service.linkedOpened({
        ...linkedAt,
        runId,
        title: "Audit",
        machine: "builder",
        callerRun: {
          id: w.shells.get(bot)!.activeRunId!,
          enteredAt: runId === first ? START : START + MINUTE,
        },
        kind,
      });
    w.runs.set(`${worker}:${runId}`, { ordinal: runId === first ? 1 : 2, status: "running" });
    w.shells.get(worker)!.activeRunId = runId;
    return service.onDomainEvent(sendMessage(bot, worker, runId, `message-${runId}`));
  };
  const end = (service: OpenWork["Service"], runId: RunId) => {
    if (where === "a linked machine")
      return service.linkedEnded({ ...linkedAt, runId, outcome: "completed" });
    w.runs.set(`${worker}:${runId}`, { ordinal: runId === first ? 1 : 2, status: "completed" });
    w.shells.get(worker)!.activeRunId = null;
    return service.onMilestone(settled(worker, runId));
  };
  const mark = (service: OpenWork["Service"]) =>
    service.markReported({ botThreadId: bot, id: item()!.id, callerRun: null });
  yield* TestClock.setTime(START);
  w.ownerRuns.add(botRun);
  yield* w.start((service) =>
    Effect.gen(function* () {
      yield* send(service, first, "assignment");
      yield* end(service, first);
      w.sent.set(`${bot}:${botRun}`, [{ text: "The login test is fixed.", at: START + 1 }]);
      if (settledAs === "reported")
        assert.deepStrictEqual(yield* mark(service), { status: "reported" });
      else yield* service.close({ botThreadId: bot, id: item()!.id, reason: "Done.", by: "bot" });
      assert.isUndefined(item());
      yield* SlowClock.adjust(MINUTE);
      const next = RunId.make("run-bot-2");
      w.runs.set(`${bot}:${botRun}`, { ordinal: 1, status: "completed" });
      w.runs.set(`${bot}:${next}`, { ordinal: 2, status: "running" });
      w.shells.get(bot)!.activeRunId = next;
      (askedBy === "owner" ? w.ownerRuns : w.wakeRuns).add(next);
      yield* send(service, second, "followUp");
      w.runs.set(`${bot}:${next}`, { ordinal: 2, status: "completed" });
      w.shells.get(bot)!.activeRunId = null;
    }),
  );
  return { w, item, mark, endSecond: (service: OpenWork["Service"]) => end(service, second) };
});

it.effect.each([
  ["this machine", "reported"],
  ["this machine", "closed"],
  ["a linked machine", "reported"],
  ["a linked machine", "closed"],
] as const)(
  "lists the second job of a worker on %s after its first was %s, also after a restart",
  ([where, settledAs]) =>
    Effect.gen(function* () {
      const { w, item } = yield* secondJob(where, settledAs, "owner");
      assert.strictEqual(item()?.state, "running");
      yield* w.start((service) => service.sweep);
      assert.strictEqual(item()?.state, "running");
      assert.lengthOf(w.wakes, 0);
    }).pipe(provideSql),
);

it.effect.each([
  ["this machine", "owner"],
  ["this machine", "wake"],
  ["a linked machine", "owner"],
  ["a linked machine", "wake"],
] as const)(
  "asks for the second job's own report, on %s, as work of the %s that asked for it",
  ([where, askedBy]) =>
    Effect.gen(function* () {
      const { w, item, mark, endSecond } = yield* secondJob(where, "reported", askedBy);
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* endSecond(service);
          assert.property(yield* mark(service), "refused");
          yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
          yield* service.sweep;
          yield* service.sweep;
          assert.lengthOf(w.wakes, 1);
          const says = { owner: "Alex asked for it", wake: "A routine result nobody asked for" };
          assert.include(w.wakes[0]!.text, says[askedBy]);
          assert.notInclude(w.wakes[0]!.text, says[askedBy === "owner" ? "wake" : "owner"]);
          w.sent.set(`${bot}:run-bot-2`, [
            { text: "Done too.", at: Date.parse(item()!.changedAt) + 1 },
          ]);
          assert.deepStrictEqual(yield* mark(service), { status: "reported" });
          assert.isUndefined(item());
        }),
      );
    }).pipe(provideSql),
);

it.effect("keeps a worker's local launch out of the task queue and fences a late finish", () =>
  Effect.gen(function* () {
    const w = world();
    Object.assign(w.shells.get(worker)!, { createdBy: "agent" });
    const sql = yield* SqlClient.SqlClient;
    const claims = workerLaunchClaims(sql);
    const child = ThreadId.make("mcp:launch:local");
    const sent = (run: string, id: string) => {
      const event = sendMessage(worker, child, RunId.make(run), id);
      Object.assign(event.payload, { createdBy: "agent", creationSource: "mcp" });
      return event;
    };
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sent("run:thread:local:ordinal:1", child));
        const original = (yield* claims.pending)[0]!;
        assert.strictEqual(original.bot_thread_id, worker);
        assert.deepStrictEqual(
          yield* makeOpenWorkStore(sql).expireLapsedTaskClaims(START + 86_400_000),
          [],
        );
        yield* service.onDomainEvent(sent("run:thread:local:ordinal:3", "follow-up"));
        yield* claims.follow(worker, "", child, "run:thread:local:ordinal:2");
        yield* claims.finish(original, "completed");
        const current = (yield* claims.pending)[0]!;
        assert.strictEqual(current.run_id, "run:thread:local:ordinal:3");
        assert.isFalse(yield* claims.current(original));
        yield* claims.finish(current, "completed");
        assert.lengthOf(yield* claims.pending, 0);
      }),
    );
  }).pipe(provideSql),
);

it.effect("starts work only for launches and hand-offs, never for answers or routine runs", () =>
  Effect.gen(function* () {
    const w = world();
    const sql = yield* SqlClient.SqlClient;
    const answer = RunId.make("run-worker-2");
    const routineThread = ThreadId.make("thread-routine-run");
    const routineRun = RunId.make("run-routine-1");
    w.runs.set(`${worker}:${answer}`, { ordinal: 2, status: "running" });
    w.runs.set(`${routineThread}:${routineRun}`, { ordinal: 1, status: "running" });
    yield* ensureRoutineTables(sql);
    yield* sql`
      INSERT INTO nuko_routine_runs (occurrence_id, task_id, thread_id, state, started_at)
      VALUES ('occurrence', 'task', ${routineThread}, 'running', '2026-11-29T14:00:00.000Z')
    `;
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, answer, "answer"));
        yield* service.onDomainEvent(sendMessage(bot, routineThread, routineRun, "routine"));
        assert.lengthOf(openWorkOf(w.shells.get(bot)), 0);
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun, "launch"));
        yield* service.onDomainEvent(sendMessage(bot, other, RunId.make("run-ana"), "ask"));
        yield* service.onDomainEvent(sendMessage(other, bot, RunId.make("run-nico"), "reply"));
      }),
    );
    assert.lengthOf(openWorkOf(w.shells.get(bot)), 2);
    assert.lengthOf(openWorkOf(w.shells.get(other)), 0);
  }).pipe(provideSql),
);

it.effect("keeps an open approval waiting and says whether a quiet linked machine answers", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    const run = RunId.make("run-remote-1");
    const at = { botThreadId: bot, environmentId: remote, threadId: worker, runId: run };
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.linkedOpened({
          ...at,
          title: "Build",
          machine: "builder",
          callerRun: null,
          kind: "assignment",
        });
        yield* service.linkedRead({
          ...at,
          title: "Build",
          activityAtMs: START,
          waitingForInput: true,
        });
        yield* service.linkedRead({
          ...at,
          title: "Build",
          activityAtMs: START + 1,
          waitingForInput: true,
        });
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "needsInput");
        yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.stalledMs + 5 * MINUTE);
        yield* service.sweep;
        assert.lengthOf(w.wakes, 0);
        yield* service.linkedRead({
          ...at,
          title: "Build",
          activityAtMs: undefined,
          waitingForInput: false,
        });
        yield* service.sweep;
        assert.lengthOf(w.wakes, 0);
        assert.isUndefined(openWorkOf(w.shells.get(bot))[0]?.stalled);
        for (let minute = 0; minute < 46; minute += 5) {
          yield* SlowClock.adjust(5 * MINUTE);
          yield* service.linkedRead({
            ...at,
            title: "Build",
            activityAtMs: undefined,
            waitingForInput: false,
          });
        }
        yield* service.sweep;
      }),
    );
    assert.lengthOf(w.wakes, 1);
    assert.include(w.wakes[0]!.text, "its machine answers");
  }).pipe(provideSql),
);

it.effect("retries refused wakes once available and never wakes an archived Bot", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* service.onMilestone(settled(worker, workerRun));
        endsTurn(w);
        w.refuseWakes.now = true;
        yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
        yield* service.sweep;
        assert.lengthOf(w.wakes, 0);
        w.refuseWakes.now = false;
        w.shells.get(bot)!.archivedAt = "2026-11-29T14:01:00.000Z";
        yield* service.sweep;
        assert.lengthOf(w.wakes, 0);
        w.shells.get(bot)!.archivedAt = null;
        yield* service.sweep;
        yield* service.sweep;
      }),
    );
    assert.lengthOf(w.wakes, 1);
  }).pipe(provideSql),
);

it.effect("wakes a stalled worker's Bot once, also after a restart", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.stalledMs);
        yield* service.sweep;
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.stalled, true);
      }),
    );
    yield* w.start((service) => service.sweep);
    assert.lengthOf(w.wakes, 1);
    assert.include(w.wakes[0]!.text, "no activity");
  }).pipe(provideSql),
);

it.effect("a worker that waits on a helper between turns is called stuck only after 3 hours", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        const shell = w.shells.get(worker)!;
        shell.activeRunId = null;
        shell.latestRunId = workerRun;
        shell.pendingBackgroundTasks = [{ taskId: "review", kind: "subagent" }];
        w.runs.set(`${worker}:${workerRun}`, {
          ordinal: 1,
          status: "completed",
          completedAt: DateTime.makeUnsafe(START),
        });
        yield* service.onMilestone(settled(worker, workerRun));
        for (let check = 0; check < 3; check += 1) {
          yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.stalledMs);
          yield* service.sweep;
          assert.isUndefined(openWorkOf(w.shells.get(bot))[0]?.stalled);
        }
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");
        assert.lengthOf(w.wakes, 0);

        yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.stalledMs);
        yield* service.sweep;
        yield* service.sweep;
      }),
    );
    assert.deepStrictEqual(
      w.wakes.map((wake) => wake.notification.summary),
      ["Fix flaky login test looks stalled"],
    );
  }).pipe(provideSql),
);

it.effect("a worker that also waits for an approval still raises the 45-minute alarm", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        const shell = w.shells.get(worker)!;
        shell.pendingBackgroundTasks = [{ taskId: "review", kind: "subagent" }];
        shell.pendingRuntimeRequest = { id: "approval" };
        yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.stalledMs);
        yield* service.sweep;
      }),
    );
    assert.lengthOf(w.wakes, 1);
  }).pipe(provideSql),
);

it.effect(
  "a linked worker that waits on a helper between turns is called stuck only after 3 hours",
  () =>
    Effect.gen(function* () {
      const w = world();
      yield* TestClock.setTime(START);
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.linkedOpened({
            ...linkedAt,
            title: "Audit",
            machine: "mac",
            callerRun: null,
            kind: "assignment",
          });
          const read = peerRead(1, false);
          const waiting = {
            ...read,
            thread: {
              ...read.thread,
              pendingBackgroundTasks: [{ taskId: "review", kind: "subagent" as const }],
            },
            recentRuns: read.recentRuns.map((run) => ({ ...run, completedAt: iso(START) })),
          };
          const follow = (minutes: number) =>
            SlowClock.adjust(10 * MINUTE).pipe(
              Effect.andThen(
                followLinkedWorker(
                  { readThread: () => Effect.succeed(waiting) },
                  { wakeLinkedWorker: () => Effect.void },
                  linkedScope,
                  bot,
                  linkedAt,
                  0,
                  service,
                ),
              ),
              Effect.andThen(service.sweep),
              Effect.repeat({ times: minutes / 10 - 1 }),
              Effect.orDie,
            );
          yield* follow(170);
          assert.lengthOf(w.wakes, 0);
          yield* follow(30);
        }),
      );
      assert.deepStrictEqual(
        w.wakes.map((wake) => wake.notification.summary),
        ["Audit looks stalled"],
      );
    }).pipe(provideSql),
);

it.effect(
  "versioned dismissal rejects stale rounds and read-only callers, and dismisses current round once",
  () =>
    Effect.gen(function* () {
      const w = world();
      yield* TestClock.setTime(START);
      const sql = yield* SqlClient.SqlClient;
      const store = makeOpenWorkStore(sql);
      yield* w.start((service) =>
        Effect.gen(function* () {
          const client = yield* dismissClient(service, true);
          const readOnly = yield* dismissClient(service, false);
          const dismiss = client[dismissTag];
          const unavailable = { status: "notAvailable" };
          const launch = {
            botThreadId: bot,
            environmentId: remote,
            threadId: worker,
            runId: workerRun,
            title: "Audit",
            machine: "Fixture host",
            callerRun: null,
            kind: "assignment" as const,
          };
          const list = Effect.gen(function* () {
            yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
            yield* service.sweep;
            yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs);
            yield* service.sweep;
          });
          yield* service.linkedOpened(launch);
          yield* service.linkedEnded({ ...launch, outcome: "completed" });
          yield* list;
          const [shown] = openWorkOf(w.shells.get(bot));
          const request = { threadId: bot, itemId: shown!.id, round: shown!.dismissRound! };
          assert.throws(() => decodeListedDismiss({ threadId: bot, itemId: request.itemId }));
          assert.deepStrictEqual(decodeListedDismiss(request), request);

          const again = { ...launch, runId: RunId.make("run-worker-2") };
          yield* service.linkedResumed(again);
          assert.deepStrictEqual(yield* dismiss(request), unavailable);
          yield* service.linkedEnded({ ...again, outcome: "completed" });
          yield* list;
          const nextRequest = { ...request, round: request.round + 1 };
          assert.deepStrictEqual(yield* dismiss(request), unavailable);
          const denied = yield* readOnly[dismissTag](nextRequest).pipe(Effect.flip);
          assert.strictEqual(denied._tag, "EnvironmentAuthorizationError");
          assert.strictEqual((yield* store.byId(request.itemId))?.state, "ended");

          const pair = yield* Effect.all([dismiss(nextRequest), dismiss(nextRequest)], {
            concurrency: 2,
          });
          assert.deepStrictEqual(pair.map(({ status }) => status).sort(), [
            "alreadyDismissed",
            "dismissed",
          ]);
          const closed = (yield* store.byId(request.itemId))!;
          assert.deepStrictEqual([closed.state, closed.closed_by], ["closed", "owner"]);
        }).pipe(Effect.scoped),
      );
    }).pipe(provideSql),
);

it.effect("shows what a Bot closed with its reason, and prunes settled items after a week", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    const sql = yield* SqlClient.SqlClient;
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        const id = openWorkOf(w.shells.get(bot))[0]!.id;
        assert.isTrue(
          yield* service.close({ botThreadId: bot, id, reason: "Not needed", by: "bot" }),
        );
        assert.isFalse(
          yield* service.close({ botThreadId: other, id, reason: "Not mine", by: "bot" }),
        );
        const closed = w.shells.get(bot)!.botConfig!.openWork!.find((item) => item.id === id);
        assert.deepStrictEqual(
          [closed?.state, closed?.reason, closed?.closedBy],
          ["closed", "Not needed", "bot"],
        );
        yield* service.onDomainEvent(sendMessage(bot, other, RunId.make("run-ana"), "ask"));
      }),
    );
    yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.keepSettledMs + MINUTE);
    yield* w.start((service) => service.sweep);
    const rows = yield* sql<{ thread_id: string; state: string }>`
      SELECT thread_id, state FROM nuko_open_work
    `;
    assert.deepStrictEqual(rows, [{ thread_id: other, state: "running" }]);
  }).pipe(provideSql),
);

it.effect("puts every escalated item on Alex's list, past the cap for others", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        for (let index = 0; index < 21; index += 1) {
          const at = {
            botThreadId: bot,
            environmentId: remote,
            threadId: ThreadId.make(`thread-remote-${index}`),
          };
          const runId = RunId.make(`run-remote-${index}`);
          yield* service.linkedOpened({
            ...at,
            runId,
            title: `Build ${index}`,
            machine: "builder",
            callerRun: null,
            kind: "assignment",
          });
          yield* service.linkedEnded({ ...at, runId, outcome: "completed" });
        }
        yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
        yield* service.sweep;
        yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs);
        yield* service.sweep;
      }),
    );
    const listed = openWorkOf(w.shells.get(bot)).filter((item) => item.unreported === true);
    assert.lengthOf(listed, 21);
  }).pipe(provideSql),
);

const endUnreported = Effect.fnUntraced(function* (
  origin: "owner" | "wake",
  listedBeforeFix = false,
  relayed?: { readonly run: RunId; readonly started: boolean; readonly beforeEndMs?: number },
) {
  const w = world();
  (origin === "owner" ? w.ownerRuns : w.wakeRuns).add(botRun);
  const sql = yield* SqlClient.SqlClient;
  yield* TestClock.setTime(START);
  yield* w.start((service) =>
    Effect.gen(function* () {
      yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
      w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
      yield* service.onMilestone(settled(worker, workerRun));
      w.shells.get(bot)!.activeRunId = null;
      if (relayed !== undefined) {
        yield* ensureBotWakeBatch(sql);
        const at = iso(START - (relayed.beforeEndMs ?? 0));
        const turn = JSON.stringify({ startedAt: relayed.started ? at : null });
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES ('run-relay', ${bot}, 9, 'claudeAgent', 'completed', ${at}, ${turn})`;
        yield* sql`INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
          VALUES (${`nuko-bot-reply:${relayed.run}:${bot}`}, ${bot}, 'run-relay', 'user', 0, ${at}, ${at}, '{}')`;
      }
      yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
      yield* service.sweep;
      yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs);
      if (listedBeforeFix) yield* sql`UPDATE nuko_open_work SET escalated_at = ${iso(START)}`;
      yield* service.sweep;
    }),
  );
  return { wakes: w.wakes.length, item: w.shells.get(bot)!.botConfig!.openWork?.[0] };
});

it.effect("closes work Alex never asked for instead of putting it on his list", () =>
  Effect.gen(function* () {
    const { wakes, item } = yield* endUnreported("wake");
    assert.strictEqual(wakes, 1);
    assert.deepStrictEqual(
      [item?.state, item?.closedBy, item?.unreported],
      ["closed", "bot", undefined],
    );
    assert.include(item?.reason, "nobody asked for it");
  }).pipe(provideSql),
);

it.effect("does not remind a Bot of unasked work whose reply it already took", () =>
  Effect.gen(function* () {
    const { wakes, item } = yield* endUnreported("wake", false, { run: workerRun, started: true });
    assert.strictEqual(wakes, 0);
    assert.deepStrictEqual([item?.state, item?.closedBy], ["closed", "bot"]);
  }).pipe(provideSql),
);

it.effect.each([
  ["Alex asked for the work", "owner", workerRun, true],
  ["the reply is from an earlier run", "wake", RunId.make("run-earlier"), true],
  ["the Bot has not taken the reply yet", "wake", workerRun, false],
  ["the run's background work ended after the reply", "wake", workerRun, true, 61_000],
] as const)("still reminds a Bot when %s", ([, origin, run, started, beforeEndMs = 0]) =>
  Effect.gen(function* () {
    const { wakes } = yield* endUnreported(origin, false, { run, started, beforeEndMs });
    assert.strictEqual(wakes, 1);
  }).pipe(provideSql),
);

it.effect("takes work Alex never asked for off his list where an older server put it", () =>
  Effect.gen(function* () {
    const { item } = yield* endUnreported("wake", true);
    assert.deepStrictEqual(
      [item?.state, item?.closedBy, item?.unreported],
      ["closed", "bot", undefined],
    );
  }).pipe(provideSql),
);

it.effect("still puts work Alex asked for on his list when it goes unreported", () =>
  Effect.gen(function* () {
    const { wakes, item } = yield* endUnreported("owner");
    assert.strictEqual(wakes, 1);
    assert.deepStrictEqual([item?.state, item?.unreported], ["ended", true]);
    assert.isDefined(item?.listedAt);
  }).pipe(provideSql),
);

it.effect(
  "follows a worker through a planned restart continuation and settles with its outcome",
  () =>
    Effect.gen(function* () {
      const w = world();
      const restart = yield* restartContinuations;
      yield* TestClock.setTime(START);
      const continuation = RunId.make("run-worker-continued");
      const shell = w.shells.get(worker)!;
      const item = () => openWorkOf(w.shells.get(bot))[0];
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "cancelled" });
          shell.activeRunId = null;
          yield* restart.plan(worker, workerRun);
          yield* service.onMilestone(settled(worker, workerRun, "cancelled"));
          yield* service.reconcile;
          assert.strictEqual(item()?.state, "running");
          w.runs.set(`${worker}:${continuation}`, {
            ordinal: 2,
            status: "running",
            restartContinuationOfRunId: workerRun,
          });
          w.continuations.set(workerRun, continuation);
          shell.activeRunId = continuation;
          yield* restart.settle;
          yield* service.reconcile;
          assert.strictEqual(item()?.state, "running");
          w.runs.set(`${worker}:${continuation}`, {
            ordinal: 2,
            status: "completed",
            restartContinuationOfRunId: workerRun,
          });
          shell.activeRunId = null;
          yield* service.onMilestone(settled(worker, continuation));
          assert.deepStrictEqual([item()?.state, item()?.outcome], ["ended", "completed"]);
        }),
      );
    }).pipe(provideSql),
);

it.effect(
  "distinguishes user Stop (cancelled) from declined restart continuation (interrupted)",
  () =>
    Effect.gen(function* () {
      const w1 = world();
      yield* w1.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          w1.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "interrupted" });
          w1.stops.add(workerRun);
          w1.shells.get(worker)!.activeRunId = null;
          yield* service.onMilestone(settled(worker, workerRun, "interrupted"));
          yield* service.reconcile;
          const [item] = openWorkOf(w1.shells.get(bot));
          assert.deepStrictEqual([item?.state, item?.outcome], ["ended", "cancelled"]);
        }),
      );
      const w2 = world();
      const restart = yield* restartContinuations;
      const worker2 = ThreadId.make("thread-worker-2");
      const run2 = RunId.make("run-worker-2");
      w2.shells.set(worker2, {
        lineage: { parentThreadId: null },
        id: worker2,
        title: "Build",
        botConfig: null,
        archivedAt: null,
        deletedAt: null,
        activeRunId: run2,
      });
      w2.runs.set(`${worker2}:${run2}`, { ordinal: 1, status: "running" });
      yield* w2.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker2, run2, "m2"));
          // Restart recovery cancels the run and plans its continuation in one write, so no
          // reconcile sees it cancelled with nothing planned.
          yield* restart.plan(worker2, run2);
          w2.runs.set(`${worker2}:${run2}`, { ordinal: 1, status: "cancelled" });
          w2.shells.get(worker2)!.activeRunId = null;
          // The startup reconcile can land here; one that does must keep the item running.
          yield* service.reconcile;
          yield* service.onMilestone(settled(worker2, run2, "cancelled"));
          assert.strictEqual(
            openWorkOf(w2.shells.get(bot)).find((item) => item.threadId === worker2)?.state,
            "running",
          );
          yield* restart.settle;
          yield* service.reconcile;
          const item = openWorkOf(w2.shells.get(bot)).find((entry) => entry.threadId === worker2);
          assert.deepStrictEqual([item?.state, item?.outcome], ["ended", "interrupted"]);
        }),
      );
    }).pipe(provideSql),
);

it.effect(
  "keeps running across a failing turn or cancelled queued follow-up when another turn supersedes it",
  () =>
    Effect.gen(function* () {
      const w = world();
      const later = RunId.make("run-worker-2");
      const queued = RunId.make("run-worker-3");
      const shell = w.shells.get(worker)!;
      const item = () => openWorkOf(w.shells.get(bot))[0];
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "failed" });
          w.runs.set(`${worker}:${later}`, { ordinal: 2, status: "running" });
          shell.activeRunId = later;
          yield* service.onMilestone(settled(worker, workerRun, "failed"));
          yield* service.sweep;
          assert.strictEqual(item()?.state, "running");

          w.runs.set(`${worker}:${queued}`, { ordinal: 3, status: "queued", startedAt: null });
          yield* service.onDomainEvent(sendMessage(bot, worker, queued, "message-3"));
          w.runs.set(`${worker}:${queued}`, { ordinal: 3, status: "cancelled", startedAt: null });
          yield* service.sweep;
          assert.strictEqual(item()?.state, "running");

          w.runs.set(`${worker}:${later}`, { ordinal: 2, status: "completed" });
          shell.activeRunId = null;
          yield* service.onMilestone(settled(worker, later));
          yield* service.sweep;
          assert.deepStrictEqual([item()?.state, item()?.outcome], ["ended", "completed"]);
        }),
      );
    }).pipe(provideSql),
);

it.effect("keeps a local worker waiting while another of its requests is still open", () =>
  Effect.gen(function* () {
    const w = world();
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        const event = (type: string) =>
          ({ type, threadId: worker, requestId: "request" }) as unknown as MilestoneEvent;
        w.shells.get(worker)!.pendingRuntimeRequest = { id: "second" };
        yield* service.onMilestone(event("thread.needs_input"));
        yield* service.onMilestone(event("thread.input_resolved"));
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "needsInput");
        w.shells.get(worker)!.pendingRuntimeRequest = null;
        yield* service.onMilestone(event("thread.input_resolved"));
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");
      }),
    );
  }).pipe(provideSql),
);

it.effect("reminds as Alex's request unless the work was attested as someone else's", () =>
  Effect.gen(function* () {
    const reminder = Effect.fnUntraced(function* (origin: "owner" | "wake" | "unknown") {
      const w = world();
      if (origin === "owner") w.ownerRuns.add(botRun);
      if (origin === "wake") w.wakeRuns.add(botRun);
      if (origin === "unknown") w.shells.get(bot)!.activeRunId = null;
      yield* TestClock.setTime(START);
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
          yield* service.onMilestone(settled(worker, workerRun));
          const wakeRun = RunId.make("run-bot-wake");
          const nextRun = RunId.make("run-worker-2");
          w.shells.get(bot)!.activeRunId = wakeRun;
          w.wakeRuns.add(wakeRun);
          w.runs.set(`${worker}:${nextRun}`, { ordinal: 2, status: "running" });
          yield* service.onDomainEvent(sendMessage(bot, worker, nextRun, "message-2"));
          w.runs.set(`${worker}:${nextRun}`, { ordinal: 2, status: "completed" });
          yield* service.onMilestone(settled(worker, nextRun));
          yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
          yield* service.sweep;
        }),
      );
      assert.lengthOf(w.wakes, 1);
      return w.wakes[0]!.text;
    }, provideSql);
    const alex = yield* reminder("owner");
    assert.include(alex, "Alex asked for it");
    assert.notInclude(alex, "t3_bot_open_work_close");
    const unknown = yield* reminder("unknown");
    assert.notInclude(unknown, "Alex asked for it");
    assert.include(unknown, "Tell him the outcome with send_to_user");
    assert.include(yield* reminder("wake"), "A routine result nobody asked for");

    // Another owner's reminders name them, with their pronouns.
    swapNukoOwner({ name: "Sam", pronouns: "they" });
    const sam = yield* reminder("owner");
    assert.include(sam, "Sam asked for it, and they have not heard from you since.");
    assert.include(sam, "Tell them the outcome with send_to_user");
    const samWake = yield* reminder("wake");
    assert.include(samWake, "If they asked for it or it needs them, tell them with send_to_user");
    assert.include(samWake, "and send them nothing.");
    assert.notInclude(sam + samWake, "Alex");
  }),
);

it.effect(
  "puts an ended linked item back to running with its reminders reset, and still stalls",
  () =>
    Effect.gen(function* () {
      const w = world();
      yield* TestClock.setTime(START);
      const run = RunId.make("run-remote-1");
      const at = { botThreadId: bot, environmentId: remote, threadId: worker, runId: run };
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.linkedOpened({
            ...at,
            title: "Audit",
            machine: "mac",
            callerRun: null,
            kind: "assignment",
          });
          yield* service.linkedEnded({ ...at, outcome: "completed" });
          endsTurn(w);
          yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
          yield* service.sweep;
          yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs);
          yield* service.sweep;
          assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.unreported, true);
          yield* service.linkedResumed({ ...at, runId: RunId.make("run-remote-2") });
          const [item] = openWorkOf(w.shells.get(bot));
          assert.deepStrictEqual(
            [item?.state, item?.unreported, item?.outcome],
            ["running", undefined, undefined],
          );
          yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.stalledMs);
          yield* service.sweep;
        }),
      );
      assert.deepStrictEqual(
        w.wakes.map((wake) => wake.notification.summary),
        ["Audit ended unreported", "Audit looks stalled"],
      );
    }).pipe(provideSql),
);

it.effect(
  "delivers the linked Bot's run 2 reply by the next watch poll and ends its work once at run 5",
  () =>
    Effect.gen(function* () {
      const w = world();
      const at = (time: string) => TestClock.setTime(Date.parse(`2026-11-30T${time}Z`));
      const wakes = new Map<string, BotService.BotWake>();
      let watched = true;
      const review = { taskId: "review", kind: "subagent" as const };
      const read = (n: number, pending: boolean): OrchestratorMcpThreadReadResult => {
        const snapshot = peerRead(n, false);
        return {
          ...snapshot,
          thread: { ...snapshot.thread, pendingBackgroundTasks: pending ? [review] : [] },
          items:
            n === 3 || n === 4
              ? [
                  {
                    itemId: TurnItemId.make(`answer-${n}`),
                    messageId: MessageId.make(`message-${n}`),
                    runId: remoteRun(n),
                    sourceThreadId: worker,
                    visibility: "local" as const,
                    position: n,
                    type: "assistant_message",
                    status: "completed" as const,
                    createdBy: "agent" as const,
                    creationSource: "provider" as const,
                    title: null,
                    text:
                      n === 3 ? "The review found a failing check." : "The check passed on retry.",
                    textTruncated: false,
                    updatedAt: n === 3 ? "2026-11-30T05:47:28Z" : "2026-11-30T05:48:52Z",
                  },
                ]
              : [],
          recentRuns: snapshot.recentRuns.map((run) =>
            run.ordinal === 2
              ? { ...run, nukoReplyOrigin: "watcher" as const, completedAt: "2026-11-30T05:43:34Z" }
              : run,
          ),
        };
      };
      yield* at("05:14:00");
      yield* w.start((service) =>
        Effect.gen(function* () {
          const opened = { ...linkedAt, title: "Audit", machine: "mac", callerRun: null };
          let watch = linkedAt;
          let checked = { ordinal: 0 };
          const poll = (response: OrchestratorMcpThreadReadResult) =>
            watched
              ? followLinkedWorker(
                  { readThread: () => Effect.succeed(response) },
                  {
                    wakeLinkedWorker: (wake) =>
                      Effect.sync(() => {
                        wakes.set(wake.key, wake);
                        if (wake.ends.length > 0) watched = false;
                      }),
                  },
                  linkedScope,
                  bot,
                  watch,
                  0,
                  service,
                  undefined,
                  checked,
                ).pipe(Effect.orDie)
              : Effect.void;
          yield* service.linkedOpened({ ...opened, kind: "assignment" });
          yield* at("05:37:28");
          yield* poll(read(1, false));
          assert.lengthOf([...wakes], 1);
          assert.strictEqual(watched, false);
          yield* at("05:42:38");
          watch = { ...linkedAt, runId: remoteRun(2) };
          yield* service.linkedOpened({ ...opened, runId: watch.runId, kind: "followUp" });
          watched = true;
          checked = { ordinal: 0 };
          yield* at("05:43:34");
          assert.lengthOf([...wakes], 1);
          yield* SlowClock.adjust(LINKED_WORKER_WATCH_INTERVAL);
          yield* poll(read(2, true));
          assert.lengthOf([...wakes], 2);
          assert.strictEqual(
            [...wakes.values()][1]?.notification.summary,
            "Linked worker replied and is still working. It is waiting on a delegated task.",
          );
          assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");
          assert.strictEqual(watched, true);

          yield* at("05:47:28");
          yield* poll(read(3, true));
          yield* at("05:48:52");
          yield* poll(read(4, true));
          assert.lengthOf([...wakes], 2);
          yield* at("06:05:46");
          yield* poll(read(5, false));
          yield* SlowClock.adjust(LINKED_WORKER_WATCH_INTERVAL);
          yield* poll(read(5, false));
          assert.lengthOf([...wakes], 3);
          assert.isTrue([...wakes.keys()][2]!.includes("run:run-remote-5"));
          assert.strictEqual([...wakes.values()][2]?.notification.outcome, "completed");
          assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "ended");
          assert.strictEqual(watched, false);
        }),
      );
    }).pipe(provideSql),
);

it.effect("reports delegates whose results Alex's own turn already gave him", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    const sql = yield* SqlClient.SqlClient;
    let ids: ReadonlyArray<string> = [];
    yield* w.start((service) =>
      Effect.gen(function* () {
        ids = yield* startDelegates(w, service, false);
        // One result reached the Bot by task_status in Alex's turn, the other by its completion
        // notice steered into the same turn.
        w.tasks.set(bot, [
          {
            id: "task-opus",
            childThreadId: delegateA,
            completionDelivery: { state: "acknowledged", observedByRunId: botRun },
          },
          {
            id: "task-neon",
            childThreadId: delegateB,
            completionDelivery: { state: "delivered", observedByRunId: null },
          },
        ]);
        w.notices.set(bot, [{ runId: botRun, delegatedCompletion: { taskIds: ["task-neon"] } }]);
        // The reply reaches Alex 30 seconds after the delegates ended, before any sweep.
        w.replies.set(`${bot}:${botRun}`, [
          { text: "Both research runs are done. Combined answer: ...", at: START + 5.5 * MINUTE },
        ]);
        yield* SlowClock.adjust(MINUTE);
        w.runs.set(`${bot}:${botRun}`, {
          ordinal: 1,
          status: "completed",
          completedAt: DateTime.makeUnsafe(START + 6 * MINUTE),
        });
        w.shells.get(bot)!.activeRunId = null;
        yield* service.onMilestone(settled(bot, botRun));
        assert.deepStrictEqual(openWorkOf(w.shells.get(bot)), []);
        yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs);
        yield* service.sweep;
      }),
    );
    // No "Open work update" turn starts, and nothing reaches Alex's list.
    assert.deepStrictEqual(w.wakes, []);
    assert.deepStrictEqual(openWorkOf(w.shells.get(bot)), []);
    const rows = yield* sql<{ state: string }>`SELECT state FROM nuko_open_work ORDER BY id`;
    assert.deepStrictEqual(
      rows.map((row) => row.state),
      ["reported", "reported"],
    );
    // A later mark with no new send succeeds.
    const laterRun = RunId.make("run-bot-later");
    w.shells.get(bot)!.activeRunId = laterRun;
    yield* w.start((service) =>
      Effect.forEach(ids, (id) =>
        service
          .markReported({ botThreadId: bot, id, callerRun: { id: laterRun, enteredAt: START } })
          .pipe(Effect.map((result) => assert.deepStrictEqual(result, { status: "reported" }))),
      ),
    );
  }).pipe(provideSql),
);

it.effect("lets a Bot mark work Alex already heard about in an earlier turn", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        // A launched worker, not a delegated task, so its result is not tracked to a turn.
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        yield* service.onMilestone(settled(worker, workerRun));
        // Alex's turn completes with a reply after the worker ended.
        w.ownerRuns.add(botRun);
        w.replies.set(`${bot}:${botRun}`, [{ text: "The login test is fixed.", at: START + 1 }]);
        w.runs.set(`${bot}:${botRun}`, {
          ordinal: 1,
          status: "completed",
          completedAt: DateTime.makeUnsafe(START + 1),
        });
        w.shells.get(bot)!.activeRunId = null;
        yield* service.onMilestone(settled(bot, botRun));
        yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
        yield* service.sweep;
        assert.lengthOf(w.wakes, 1);
        const text = w.wakes[0]!.text;
        assert.include(text, "you have messaged him since, but it is not marked reported");
        assert.include(text, "If what you sent him already gave him its outcome");
        assert.notInclude(text, "has not heard");
        const wakeRun = RunId.make("run-bot-wake");
        w.shells.get(bot)!.activeRunId = wakeRun;
        w.runs.set(`${bot}:${wakeRun}`, { ordinal: 2, status: "running" });
        w.starts.set(`${bot}:${wakeRun}`, { text, createdBy: "agent", creationSource: "server" });
        const id = openWorkOf(w.shells.get(bot))[0]!.id;
        assert.deepStrictEqual(
          yield* service.markReported({
            botThreadId: bot,
            id,
            callerRun: { id: wakeRun, enteredAt: START + OPEN_WORK_THRESHOLDS.unreportedWakeMs },
          }),
          { status: "reported" },
        );
        assert.deepStrictEqual(openWorkOf(w.shells.get(bot)), []);
      }),
    );
  }).pipe(provideSql),
);

it.effect("still reminds and refuses when a delegate's result reached only a private turn", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        const ids = yield* startDelegates(w, service);
        w.runs.set(`${bot}:${botRun}`, {
          ordinal: 1,
          status: "completed",
          completedAt: DateTime.makeUnsafe(START + MINUTE),
        });
        // Alex's turn ended before the delegates did. Their completion notice starts a turn of
        // its own, where the Bot reads both results and replies, which Alex never sees.
        const noticeRun = RunId.make("run-bot-notice");
        w.starts.set(`${bot}:${noticeRun}`, {
          text: "Delegated tasks finished.",
          createdBy: "agent",
          creationSource: "server",
        });
        w.tasks.set(bot, [
          {
            id: "task-opus",
            childThreadId: delegateA,
            completionDelivery: { state: "delivered", observedByRunId: null },
          },
          {
            id: "task-neon",
            childThreadId: delegateB,
            completionDelivery: { state: "acknowledged", observedByRunId: noticeRun },
          },
        ]);
        w.notices.set(bot, [
          { runId: noticeRun, delegatedCompletion: { taskIds: ["task-opus", "task-neon"] } },
        ]);
        w.replies.set(`${bot}:${noticeRun}`, [
          { text: "Both research runs are done.", at: START + 6 * MINUTE },
        ]);
        w.runs.set(`${bot}:${noticeRun}`, {
          ordinal: 2,
          status: "completed",
          completedAt: DateTime.makeUnsafe(START + 6 * MINUTE),
        });
        w.shells.get(bot)!.activeRunId = null;
        yield* service.onMilestone(settled(bot, noticeRun));
        assert.lengthOf(openWorkOf(w.shells.get(bot)), 2);
        yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
        yield* service.sweep;
        assert.lengthOf(w.wakes, 2);
        for (const wake of w.wakes) {
          assert.include(wake.text, "Alex asked for it, and he has not heard from you since.");
          assert.include(wake.text, "Tell him the outcome with send_to_user");
        }
        const wakeRun = RunId.make("run-bot-wake");
        w.shells.get(bot)!.activeRunId = wakeRun;
        w.runs.set(`${bot}:${wakeRun}`, { ordinal: 3, status: "running" });
        w.starts.set(`${bot}:${wakeRun}`, {
          text: w.wakes[0]!.text,
          createdBy: "agent",
          creationSource: "server",
        });
        assert.deepStrictEqual(
          yield* service.markReported({
            botThreadId: bot,
            id: ids[0]!,
            callerRun: { id: wakeRun, enteredAt: START + OPEN_WORK_THRESHOLDS.unreportedWakeMs },
          }),
          {
            refused:
              "Alex has not heard from you since it ended. Tell him the outcome with send_to_user first, then mark it.",
          },
        );
        assert.lengthOf(openWorkOf(w.shells.get(bot)), 2);
      }),
    );
  }).pipe(provideSql),
);

it.effect("holds the reminder while Alex's turn that has the result still runs", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* startDelegates(w, service, false);
        // Alex's turn read one result by task_status and still waits on the slower delegate.
        w.tasks.set(bot, [
          {
            id: "task-opus",
            childThreadId: delegateA,
            completionDelivery: { state: "acknowledged", observedByRunId: botRun },
          },
          {
            id: "task-neon",
            childThreadId: delegateB,
            completionDelivery: { state: "acknowledged", observedByRunId: botRun },
          },
        ]);
        w.runs.set(`${bot}:${botRun}`, { ordinal: 1, status: "running" });
        yield* service.sweep;
        yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs + MINUTE);
        yield* service.sweep;
        assert.deepStrictEqual(w.wakes, []);
        // Held past the escalation time (say the turn waits on an approval), the items still
        // reach Alex's list.
        yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs);
        yield* service.sweep;
        assert.deepStrictEqual(w.wakes, []);
        assert.deepStrictEqual(
          openWorkOf(w.shells.get(bot)).map((item) => item.unreported),
          [true, true],
        );
        const replyAt = START + 80 * MINUTE;
        w.replies.set(`${bot}:${botRun}`, [{ text: "Both research runs are done.", at: replyAt }]);
        w.runs.set(`${bot}:${botRun}`, {
          ordinal: 1,
          status: "completed",
          completedAt: DateTime.makeUnsafe(replyAt),
        });
        w.shells.get(bot)!.activeRunId = null;
        yield* service.onMilestone(settled(bot, botRun));
        yield* service.sweep;
        assert.deepStrictEqual(w.wakes, []);
        assert.deepStrictEqual(openWorkOf(w.shells.get(bot)), []);
      }),
    );
  }).pipe(provideSql),
);

it.effect("queues no reminder behind Alex's running turn that has not read the result yet", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* startDelegates(w, service);
        // Alex's turn keeps working; it has not read either result at the 10-minute sweep.
        w.runs.set(`${bot}:${botRun}`, { ordinal: 1, status: "running" });
        yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs + MINUTE);
        yield* service.sweep;
        assert.deepStrictEqual(w.wakes, []);
        // Minutes later the same turn reads both results and replies.
        w.tasks.set(bot, [
          {
            id: "task-opus",
            childThreadId: delegateA,
            completionDelivery: { state: "acknowledged", observedByRunId: botRun },
          },
          {
            id: "task-neon",
            childThreadId: delegateB,
            completionDelivery: { state: "acknowledged", observedByRunId: botRun },
          },
        ]);
        const replyAt = START + 20 * MINUTE;
        w.replies.set(`${bot}:${botRun}`, [{ text: "Both research runs are done.", at: replyAt }]);
        w.runs.set(`${bot}:${botRun}`, {
          ordinal: 1,
          status: "completed",
          completedAt: DateTime.makeUnsafe(replyAt),
        });
        w.shells.get(bot)!.activeRunId = null;
        yield* service.onMilestone(settled(bot, botRun));
        yield* service.sweep;
        assert.deepStrictEqual(w.wakes, []);
        assert.deepStrictEqual(openWorkOf(w.shells.get(bot)), []);
      }),
    );
  }).pipe(provideSql),
);

it.effect("allows markReported in a wake turn that Alex's own message joined as a steer", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        yield* service.onMilestone(settled(worker, workerRun));
        const id = openWorkOf(w.shells.get(bot))[0]!.id;
        const joinedRun = RunId.make("run-bot-joined-by-alex");
        w.shells.get(bot)!.activeRunId = joinedRun;
        w.steeredOwnerRuns.add(joinedRun);
        const marked = yield* service.markReported({
          botThreadId: bot,
          id,
          callerRun: { id: joinedRun, enteredAt: START },
        });
        assert.deepStrictEqual(marked, { status: "pending" });
      }),
    );
  }).pipe(provideSql),
);

it.effect(
  "closes open work with the answer of a run Alex joined, after a peer wrote in it too",
  () =>
    Effect.gen(function* () {
      const w = world();
      yield* TestClock.setTime(START);
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
          yield* service.onMilestone(settled(worker, workerRun));
          const id = openWorkOf(w.shells.get(bot))[0]!.id;
          const mixedRun = RunId.make("run-bot-peer-owned");
          w.shells.get(bot)!.activeRunId = mixedRun;
          w.steeredOwnerRuns.add(mixedRun);
          w.starts.set(`${bot}:${mixedRun}`, {
            text: "Wake",
            createdBy: "agent",
            creationSource: "server",
          });
          w.runUserMessages.set(`${bot}:${mixedRun}`, [
            {
              id: MessageId.make("msg-alex-steer"),
              role: "user",
              text: "How did the login fix go?",
              createdBy: "user",
              creationSource: "web",
              at: START + 1,
            },
            {
              id: MessageId.make("msg-peer"),
              role: "user",
              text: "Peer question",
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: other,
              at: START + 2,
            },
          ]);
          const marked = yield* service.markReported({
            botThreadId: bot,
            id,
            callerRun: { id: mixedRun, enteredAt: START + 10 },
          });
          assert.deepStrictEqual(marked, { status: "pending" });
          w.replies.set(`${bot}:${mixedRun}`, [{ text: "The login fix is out.", at: START + 3 }]);
          w.runs.set(`${bot}:${mixedRun}`, {
            ordinal: 2,
            status: "completed",
            completedAt: DateTime.makeUnsafe(START + 3),
          });
          w.shells.get(bot)!.activeRunId = null;
          yield* service.onMilestone(settled(bot, mixedRun));
          assert.lengthOf(openWorkOf(w.shells.get(bot)), 0);
        }),
      );
    }).pipe(provideSql),
);

it.effect("recognizes a Alex steer across a restart continuation when checking heardSince", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        yield* service.onMilestone(settled(worker, workerRun));
        const id = openWorkOf(w.shells.get(bot))[0]!.id;
        const cutRun = RunId.make("run-bot-cut-steer");
        const resumedRun = RunId.make("run-bot-resumed-steer");
        w.starts.set(`${bot}:${cutRun}`, {
          text: "Wake",
          createdBy: "agent",
          creationSource: "server",
        });
        w.runUserMessages.set(`${bot}:${cutRun}`, [
          {
            id: MessageId.make("msg-alex-before-restart"),
            role: "user",
            text: "Tell me how the login test went.",
            createdBy: "user",
            creationSource: "web",
            at: START + 1,
          },
        ]);
        w.runs.set(`${bot}:${cutRun}`, {
          ordinal: 2,
          status: "interrupted",
          completedAt: DateTime.makeUnsafe(START + 2),
        });
        w.starts.set(`${bot}:${resumedRun}`, {
          text: "Continue where you left off.",
          createdBy: "agent",
          creationSource: "server",
        });
        w.runs.set(`${bot}:${resumedRun}`, {
          ordinal: 3,
          status: "completed",
          restartContinuationOfRunId: cutRun,
          completedAt: DateTime.makeUnsafe(START + 10),
        });
        w.replies.set(`${bot}:${resumedRun}`, [
          { text: "The login test is fixed.", at: START + 10 },
        ]);
        const wakeRun = RunId.make("run-bot-check");
        w.shells.get(bot)!.activeRunId = wakeRun;
        w.wakeRuns.add(wakeRun);
        const marked = yield* service.markReported({
          botThreadId: bot,
          id,
          callerRun: { id: wakeRun, enteredAt: START + 20 },
        });
        assert.deepStrictEqual(marked, { status: "reported" });
      }),
    );
  }).pipe(provideSql),
);

it.effect(
  "resolves cross-Bot PR holds, stale bindings, and unbound worker grants for chief checks",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const w = world();
      const chief = ThreadId.make("thread-chief-merge");
      const at = iso(START);
      yield* w.start((service) =>
        Effect.gen(function* () {
          // 1. Reporting Bot holds an explicit withheld PR binding -> chief sees it even with different URL casing.
          const withheldGrant = JSON.stringify({
            grantedBy: "owner",
            originBotThreadId: bot,
            originRunId: "run-hold",
            grantedAtMs: START,
            mergeWithheld: true,
            allowedBaseBranches: [],
          });
          yield* sql`INSERT INTO nuko_open_work
            (id, bot_thread_id, environment_id, thread_id, run_id, title, by_owner, merge_grant_json, assignment_generation, state, round, started_at, changed_at, last_activity_at)
            VALUES ('ow-hold', ${bot}, '', 'worker-hold', 'run-hold', 'Held PR', 1, ${withheldGrant}, 1, 'running', 1, ${at}, ${at}, ${at})`;
          yield* sql`INSERT INTO nuko_open_work_pull_requests
            (thread_id, pr_key, linked_at, item_id, round, run_id, host_open, project_id, link_identity, origin_event_id, assignment_generation)
            VALUES ('worker-hold', 'github.com:acme/web#777', ${at}, 'ow-hold', 1, 'run-hold', 1, 'proj', ${JSON.stringify(["github.com", "acme/web", 777, "https://github.com/acme/web/pull/777"])}, 'ev-hold', 1)`;

          const holdResult = yield* service.resolveMergeGrant!({
            botThreadId: chief,
            pullRequestUrl: "https://github.com/ACME/Web/pull/777/",
            includeAllBots: true,
          });
          assert.deepStrictEqual(holdResult, {
            source: "pr_binding",
            grant: {
              kind: "withheld",
              grantedAtMs: START,
              holds: [{ originBotThreadId: bot, originRunId: "run-hold", grantedAtMs: START }],
            },
            localThreadIds: [ThreadId.make("worker-hold")],
          });

          // 2. Stale PR binding returns stale_binding (and mismatch when paired with an unrelated worker).
          yield* sql`UPDATE nuko_open_work SET assignment_generation = 2 WHERE id = 'ow-hold'`;
          const staleResult = yield* service.resolveMergeGrant!({
            botThreadId: chief,
            pullRequestUrl: "https://github.com/acme/web/pull/777",
            includeAllBots: true,
          });
          assert.deepStrictEqual(staleResult, {
            source: "stale_binding",
            grant: { kind: "unrequested" },
          });
          const staleMismatch = yield* service.resolveMergeGrant!({
            botThreadId: chief,
            pullRequestUrl: "https://github.com/acme/web/pull/777",
            workerThreadId: ThreadId.make("worker-other"),
            includeAllBots: true,
          });
          assert.deepStrictEqual(staleMismatch, {
            source: "mismatch",
            grant: { kind: "unrequested" },
          });

          // 3. Another Bot's Alex grant (PR-bound or unbound) does not lend Alex-only
          //    exemptions to the chief; it resolves as unrequested.
          const ownerGrant = JSON.stringify({
            grantedBy: "owner",
            originBotThreadId: bot,
            originRunId: "run-alex",
            grantedAtMs: START,
            mergeWithheld: false,
            allowedBaseBranches: ["release/1.0"],
          });
          yield* sql`INSERT INTO nuko_open_work
            (id, bot_thread_id, environment_id, thread_id, run_id, title, by_owner, merge_grant_json, assignment_generation, state, round, started_at, changed_at, last_activity_at)
            VALUES ('ow-alex-other', ${bot}, '', 'worker-alex-other', 'run-alex', 'Other bot Alex work', 1, ${ownerGrant}, 1, 'running', 1, ${at}, ${at}, ${at})`;

          const crossBotWorker = yield* service.resolveMergeGrant!({
            botThreadId: chief,
            workerThreadId: ThreadId.make("worker-alex-other"),
            includeAllBots: true,
          });
          assert.deepStrictEqual(crossBotWorker, {
            source: "worker",
            grant: { kind: "unrequested" },
          });

          yield* sql`INSERT INTO nuko_open_work_pull_requests
            (thread_id, pr_key, linked_at, item_id, round, run_id, host_open, project_id, link_identity, origin_event_id, assignment_generation)
            VALUES ('worker-alex-other', 'github.com:acme/web#778', ${at}, 'ow-alex-other', 1, 'run-alex', 1, 'proj', ${JSON.stringify(["github.com", "acme/web", 778, "https://github.com/acme/web/pull/778"])}, 'ev-alex', 1)`;
          const crossBotBound = yield* service.resolveMergeGrant!({
            botThreadId: chief,
            pullRequestUrl: "https://github.com/acme/web/pull/778",
            includeAllBots: true,
          });
          assert.deepStrictEqual(crossBotBound, {
            source: "pr_binding",
            grant: { kind: "unrequested" },
            localThreadIds: [ThreadId.make("worker-alex-other")],
          });

          // 4. Another Bot's unbound worker with unknown provenance fails closed as not_found.
          yield* sql`INSERT INTO nuko_open_work
            (id, bot_thread_id, environment_id, thread_id, run_id, title, by_owner, merge_grant_json, assignment_generation, state, round, started_at, changed_at, last_activity_at)
            VALUES ('ow-unknown-other', ${bot}, '', 'worker-unknown-other', 'run-unknown', 'Unknown provenance', 2, NULL, 1, 'running', 1, ${at}, ${at}, ${at})`;
          const crossBotUnknown = yield* service.resolveMergeGrant!({
            botThreadId: chief,
            workerThreadId: ThreadId.make("worker-unknown-other"),
            includeAllBots: true,
          });
          assert.deepStrictEqual(crossBotUnknown, {
            source: "not_found",
            grant: null,
          });
        }),
      );
    }).pipe(provideSql),
);

it.effect("marks work a Bot started itself, and only for that Bot", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const w = world();
    const chief = ThreadId.make("thread-chief-bugfix");
    const at = iso(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO nuko_open_work
          (id, bot_thread_id, environment_id, thread_id, run_id, title, by_owner, merge_grant_json, assignment_generation, state, round, started_at, changed_at, last_activity_at)
          VALUES ('ow-crash', ${bot}, '', 'worker-crash', 'run-crash', 'Fix the crash', 0, NULL, 1, 'running', 1, ${at}, ${at}, ${at})`;
        yield* sql`INSERT INTO nuko_open_work_pull_requests
          (thread_id, pr_key, linked_at, item_id, round, run_id, host_open, project_id, link_identity, origin_event_id, assignment_generation)
          VALUES ('worker-crash', 'github.com:acme/app#768', ${at}, 'ow-crash', 1, 'run-crash', 1, 'proj', ${JSON.stringify(["github.com", "acme/app", 768, "https://github.com/acme/app/pull/768"])}, 'ev-crash', 1)`;
        const pullRequestUrl = "https://github.com/acme/app/pull/768";
        const workerThreadId = ThreadId.make("worker-crash");

        const own = { kind: "unrequested" as const, botStarted: true as const };
        assert.deepStrictEqual(
          (yield* service.resolveMergeGrant!({ botThreadId: bot, pullRequestUrl })).grant,
          own,
        );
        assert.deepStrictEqual(
          (yield* service.resolveMergeGrant!({ botThreadId: bot, workerThreadId })).grant,
          own,
        );
        const otherBotsView = { kind: "unrequested" as const };
        assert.deepStrictEqual(
          (yield* service.resolveMergeGrant!({
            botThreadId: chief,
            pullRequestUrl,
            includeAllBots: true,
          })).grant,
          otherBotsView,
        );
        assert.deepStrictEqual(
          (yield* service.resolveMergeGrant!({
            botThreadId: chief,
            workerThreadId,
            includeAllBots: true,
          })).grant,
          otherBotsView,
        );
        const otherBot = ThreadId.make("thread-other-bugfix");
        yield* sql`INSERT INTO nuko_open_work
          (id, bot_thread_id, environment_id, thread_id, run_id, title, by_owner, merge_grant_json, assignment_generation, state, round, started_at, changed_at, last_activity_at)
          VALUES ('ow-other', ${otherBot}, '', 'worker-other', 'run-other', 'Its own fix', 0, NULL, 1, 'running', 1, ${at}, ${at}, ${at})`;
        assert.deepStrictEqual(
          yield* service.resolveMergeGrant!({
            botThreadId: otherBot,
            workerThreadId: ThreadId.make("worker-other"),
            pullRequestUrl,
          }),
          { source: "mismatch", grant: otherBotsView },
        );
      }),
    );
  }).pipe(provideSql),
);
