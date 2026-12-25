import * as SlowClock from "../../../../testkit/slowClock.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, beforeEach, it } from "@effect/vitest";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestCheck } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestWatch } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { BotService } from "../../../bots/BotService.ts";
import { milestone, setupWorker } from "../../../bots/BotService.testkit.ts";
import { botLayer, provideBots } from "../../../bots/BotTestkit.ts";
import * as ServerConfig from "../../../config.ts";
import { evaluatePullRequestWatch } from "../../../orchestration-v2/pullRequestWatch.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import {
  bot,
  botRun,
  endsTurn,
  MINUTE,
  other,
  provideSql,
  sendMessage,
  settled,
  START,
  world,
} from "../../openWork/OpenWorkService.testkit.ts";
import { OPEN_WORK_THRESHOLDS } from "../../openWork/thresholds.ts";
import { ensureBotWakeBatch, makeBotWakeBatch } from "../../botWakeBatch.ts";
import { swapNukoOwner } from "../../owner.ts";
import { makePullRequestWatchNews } from "../../pullRequestWatchNews.ts";
import { holdPassUntilAllFinished } from "../../pullRequestWatchHold.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import { makeUnwatchedWorkers } from "../../unwatchedWorkers.ts";
import {
  LATER_NOTICE_WAIT_MS,
  makeNukoQuietNotices,
  noticeForLater,
  nukoLaterNotices,
} from "../../wakeNews.ts";
import { TS } from "../../workerReplies.testkit.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

const worker = ThreadId.make("thread:worker");
const leader = ThreadId.make("bot:leader");
const HEAD = "a".repeat(40);
const PUSHED = "b".repeat(40);
const url = "https://github.com/acme/app/pull/7";

const addThread = (id: ThreadId, payload: object) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        ${id}, 'project', 'Thread', 'claudeAgent', 'full-access', 'default', ${TS}, ${TS},
        ${JSON.stringify(payload)}
      )
    `,
  );
const addRun = (id: string, threadId: ThreadId, status: string, ordinal = 1, minute = 0) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => {
    const at = (offset: number) =>
      status === "queued"
        ? null
        : DateTime.formatIso(DateTime.makeUnsafe(Date.parse(TS) + (minute + offset) * MINUTE));
    return sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
      ) VALUES (${id}, ${threadId}, ${ordinal}, 'claudeAgent', ${status}, ${TS}, ${at(1)},
        ${JSON.stringify({ startedAt: at(0) })})
      ON CONFLICT (run_id) DO UPDATE SET status = excluded.status,
        completed_at = excluded.completed_at, payload_json = excluded.payload_json
    `;
  });
const addMerge = (threadId: ThreadId, id: string, repository: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
      ) VALUES (
        ${id}, ${threadId}, 'run:merge', 1, 'dynamic_tool', 'completed', ${TS},
        ${JSON.stringify({
          type: "dynamic_tool",
          toolName: "mcp__t3-code__pull_request_merge",
          input: {},
          output: { structuredContent: { repository, number: 7, state: "merged" } },
        })}
      )
    `,
  );
const watched = (watch: ThreadPullRequestWatch) => ({
  threadId: worker,
  repository: "acme/app",
  number: 7,
  url,
  watch,
});

const nextTurnReads = (threadId: ThreadId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    nukoLaterNotices(
      sql,
      { id: RunId.make("run:next"), threadId, userMessageId: MessageId.make("message:next") },
      new Set(),
    ),
  );

const ledByLinkedBot = { linkOrigin: { nukoBotThreadId: leader } };
const watching: ThreadPullRequestWatch = {
  startedAt: TS,
  headSha: HEAD,
  failedChecks: [],
  passed: true,
  passedChecks: ["lint"],
  remarksThrough: TS,
  remarkIds: [],
  conflicting: false,
  checksPending: false,
  wakes: 0,
};
const check = (name: string, status: PullRequestCheck["status"]): PullRequestCheck => ({
  name,
  status,
  description: null,
  url: null,
  required: true,
});
const read = Effect.fn("test.readPullRequest")(function* (
  detail: {
    readonly headSha?: string;
    readonly conflicting?: boolean;
    readonly checks?: ReadonlyArray<PullRequestCheck>;
  },
  watch = watching,
) {
  const news = makePullRequestWatchNews(yield* SqlClient.SqlClient);
  const checks = detail.checks ?? [check("lint", "success")];
  const now = Date.parse(TS) + MINUTE;
  const report = holdPassUntilAllFinished(
    watch,
    evaluatePullRequestWatch(
      watch,
      {
        capabilities: { checksAlwaysReport: true } as never,
        headSha: detail.headSha ?? HEAD,
        checks,
        mergeability: detail.conflicting === true ? "conflicting" : "mergeable",
        viewer: "agent-user",
        author: { login: "agent-user", name: null, avatarUrl: null },
      },
      null,
      now,
    ),
    checks,
    null,
    now,
  );
  const sorted = yield* news.sort(watched(watch), report, "main");
  return { kinds: sorted.changes.map(({ kind }) => kind), next: sorted.next };
});

// Regression for #190
it.effect("#190 a merge by the thread or its Bot wakes nobody, one by someone else does", () =>
  Effect.gen(function* () {
    const news = makePullRequestWatchNews(yield* SqlClient.SqlClient);
    yield* addThread(leader, { botConfig: { enabled: true } });
    yield* addThread(worker, { groupedUnderThreadId: leader });
    const ended = (login: string) =>
      news.endsQuietly(watched(watching), {
        state: "merged",
        viewer: "agent-user",
        mergedBy: { login, name: null, avatarUrl: null },
      });
    assert.isFalse(yield* ended("someone-else"));
    assert.strictEqual(yield* nextTurnReads(worker), "");

    yield* addMerge(leader, "merge-elsewhere", "acme/other");
    assert.isTrue(yield* ended("agent-user"));
    assert.include(yield* nextTurnReads(worker), "#7");

    yield* addMerge(leader, "merge", "acme/app");
    assert.isTrue(yield* ended("someone-else"));
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

// Regression for #190
it.effect(
  "#190 a worker awake on its pull request's news does not wake its Bot, a gone one does",
  () => {
    const { orchestration, worker: thread, record } = setupWorker();
    return Effect.gen(function* () {
      const bots = yield* BotService;
      const wakeMessage = MessageId.make("message:pr-watch:1");
      const event = {
        ...milestone(`pr.watch_wake:${wakeMessage}`, { threadId: thread.id }),
        type: "pr.watch_wake" as const,
        threadId: thread.id,
        pullRequests: [{ host: "github.com", repository: "acme/app", number: 7 }],
        outcome: "failed" as const,
        summary: "#7: checks failed",
        watchEnded: false,
      };
      const { runId } = yield* record(1, "owner", "", false);
      const entry = orchestration.workerRuns.get(runId)!;
      entry.run = { ...entry.run, status: "running", userMessageId: wakeMessage };
      yield* bots.handleMilestone(event as never);
      assert.lengthOf(orchestration.sent, 0);

      entry.run = { ...entry.run, status: "failed" };
      yield* bots.handleMilestone(event as never);
      assert.lengthOf(orchestration.sent, 1);
    }).pipe(provideBots(orchestration));
  },
);

const remoteWorker = { environmentId: EnvironmentId.make("env:remote"), threadId: worker };
const linkedEnd = (
  leaderId: ThreadId,
  run: string,
  outcome: "completed" | "failed",
  urgent = false,
) =>
  Effect.flatMap(BotService, (bots) =>
    bots.wakeLinkedWorker({
      botThreadId: leaderId,
      target: remoteWorker,
      key: run,
      text: `turn ${outcome}`,
      notification: { source: { kind: "system" }, outcome, summary: `turn ${outcome}` },
      ends: [],
      urgent,
      worker: {
        ...remoteWorker,
        phase: "end",
        ended: { runId: RunId.make(run), startedAt: TS, completedAt: TS },
      },
    }),
  );

// Regression for #190
it.effect("#190 a watch the Bot took off comes back for the answer to its message only", () => {
  const { orchestration, leader: leading } = setupWorker();
  return Effect.gen(function* () {
    const bots = yield* BotService;
    const add = (asked?: "asked") =>
      bots.addWatch(leading.id, { ...remoteWorker, reason: "launched" }, asked);
    yield* add("asked");
    yield* bots.removeWatch(leading.id, remoteWorker);
    yield* add("asked");
    yield* linkedEnd(leading.id, "answer", "completed");
    assert.lengthOf(orchestration.sent, 1);

    yield* linkedEnd(leading.id, "pull-request-news", "completed");
    assert.lengthOf(orchestration.sent, 1);

    yield* linkedEnd(leading.id, "question", "completed", true);
    yield* linkedEnd(leading.id, "failure", "failed");
    assert.lengthOf(orchestration.sent, 3);

    yield* bots.addWatch(leading.id, { ...remoteWorker, reason: "manual" });
    yield* linkedEnd(leading.id, "watched-again", "completed");
    assert.lengthOf(orchestration.sent, 4);
  }).pipe(provideBots(orchestration));
});

// Regression for #190
it.effect("#190 an answer the Bot asked for wakes it, also when a follow-up turn gives it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureBotWakeBatch(sql);
    const unwatched = makeUnwatchedWorkers(sql);
    const batches = makeBotWakeBatch(sql);
    const here = { environmentId: EnvironmentId.make("env:here"), threadId: worker };
    const asks = (run: string) => sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
      ) VALUES (${`ask:${run}`}, ${worker}, ${run}, 'user', 0, ${TS}, ${TS},
        ${JSON.stringify({ senderThreadId: leader })})
    `;
    const isIgnored = (run: string) => unwatched.ignores(leader, here, RunId.make(run));
    const told = (run: string) =>
      batches.told(
        leader,
        {
          key: `run:${run}:${leader}`,
          text: "",
          notification: { source: { kind: "system" }, outcome: "completed", summary: run },
        },
        1,
        here,
      );
    yield* unwatched.unwatch(leader, here);
    yield* addRun("asked", worker, "completed", 1, 0);
    yield* addRun("follow-up", worker, "completed", 2, 2);
    yield* asks("asked");
    assert.isFalse(yield* isIgnored("follow-up"));
    yield* told("follow-up");

    yield* addRun("asked-again", worker, "queued", 3);
    yield* asks("asked-again");
    yield* addRun("went-ahead", worker, "completed", 4, 4);
    assert.isTrue(yield* isIgnored("went-ahead"));
    yield* told("went-ahead");
    yield* addRun("asked-again", worker, "completed", 3, 6);
    assert.isFalse(yield* isIgnored("asked-again"));
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

// Regression for #190
it.effect.each([
  ["nobody asked for", "agent", 0],
  ["the owner asked for", "user", 1],
] as const)("#190 two Bots that finished talking about something %s", ([, startedBy, wakes]) =>
  Effect.gen(function* () {
    const w = world();
    const run = RunId.make("run-other-1");
    yield* TestClock.setTime(START);
    w.starts.set(`${bot}:${botRun}`, {
      text: "Look at it",
      createdBy: startedBy,
      creationSource: startedBy === "user" ? "web" : "server",
    });
    if (startedBy === "user") w.ownerRuns.add(botRun);
    w.runs.set(`${other}:${run}`, { ordinal: 1, status: "running" });
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, other, run));
        w.runs.set(`${other}:${run}`, { ordinal: 1, status: "completed" });
        yield* service.onMilestone(settled(other, run));
        endsTurn(w);
        yield* SlowClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
        yield* service.sweep;
      }),
    );
    assert.lengthOf(w.wakes, wakes);
    const waiting = yield* nextTurnReads(bot);
    if (wakes === 0) assert.include(waiting, "Open work update");
    else assert.strictEqual(waiting, "");
  }).pipe(provideSql),
);

// Regression for #190
it.effect("#190 a conflict only main's move caused waits, one after a push wakes", () =>
  Effect.gen(function* () {
    yield* addThread(worker, ledByLinkedBot);
    const moved = yield* read({ conflicting: true });
    assert.deepEqual(moved.kinds, []);
    assert.isTrue(moved.next.conflicting);
    assert.include(yield* nextTurnReads(worker), "#7");

    const pushed = yield* read({ conflicting: true, headSha: PUSHED });
    assert.include(pushed.kinds, "conflicting");
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

// Regression for #190
it.effect("#190 a thread without a Bot hears of a conflict at once", () =>
  Effect.gen(function* () {
    yield* addThread(worker, {});
    assert.deepEqual((yield* read({ conflicting: true })).kinds, ["conflicting"]);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

// Regression for #190
it.effect(
  "#190 checks that passed on an older commit, or while a required one runs, wake nobody",
  () =>
    Effect.gen(function* () {
      yield* addThread(worker, ledByLinkedBot);
      const fresh = { ...watching, passed: false, passedChecks: [], checksPending: true };
      const partly = yield* read(
        { checks: [check("lint", "success"), check("tests", "pending")] },
        fresh,
      );
      assert.deepEqual(partly.kinds, []);

      const held = { ...fresh, nukoHeldPass: { since: TS, count: 2, required: true } };
      const pushed = yield* read(
        { headSha: PUSHED, checks: [check("lint", "pending"), check("tests", "pending")] },
        held,
      );
      assert.deepEqual(pushed.kinds, []);

      const all = yield* read(
        { headSha: PUSHED, checks: [check("lint", "success"), check("tests", "success")] },
        pushed.next,
      );
      assert.deepEqual(all.kinds, ["checks-passed"]);
      const failed = yield* read(
        { checks: [check("lint", "failure"), check("tests", "pending")] },
        fresh,
      );
      assert.deepEqual(failed.kinds, ["checks-failed"]);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);

// Regression for #190
it.effect("#190 a notice that waits is read once, and starts a turn when none comes", () => {
  const { orchestration, leader: leading } = setupWorker();
  return Effect.gen(function* () {
    const bots = yield* BotService;
    const sql = yield* SqlClient.SqlClient;
    const wakesAfter = (wait: number) =>
      SlowClock.adjust(wait).pipe(
        Effect.andThen(bots.flushWakeBatches()),
        Effect.andThen(bots.flushWakeBatches()),
        Effect.map(() => orchestration.sent.length),
      );
    yield* noticeForLater(sql, leading.id, "a", "ONE waits");
    assert.strictEqual(yield* wakesAfter(LATER_NOTICE_WAIT_MS - MINUTE), 0);
    assert.strictEqual(yield* wakesAfter(MINUTE), 1);
    assert.include(yield* nextTurnReads(leading.id), "ONE waits");
    yield* addRun("run:next", leading.id, "running");
    assert.strictEqual(yield* wakesAfter(LATER_NOTICE_WAIT_MS * 100), 1);

    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed' WHERE run_id = 'run:next'`;
    assert.strictEqual(yield* wakesAfter(LATER_NOTICE_WAIT_MS), 2);
    assert.strictEqual(yield* wakesAfter(MINUTE), 2);
  }).pipe(provideBots(orchestration));
});

// Regression for #359
it.effect("#359 an answer that waits is read before twenty older notices, and once", () => {
  const { orchestration, leader: leading } = setupWorker();
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const quiet = makeNukoQuietNotices(sql);
    const saveAnswer = quiet.add(leading.id, "nuko-bot-reply:run:a:bot", "Merge #7 first.");
    for (let index = 0; index < 20; index += 1)
      yield* noticeForLater(sql, leading.id, `older-${index}`, `Older ${index}`);
    yield* SlowClock.adjust(MINUTE);
    yield* saveAnswer;
    const read = yield* nextTurnReads(leading.id);
    assert.include(read, "Merge #7 first.");
    assert.isBelow(read.indexOf("Merge #7 first."), read.indexOf("Older 0"));
    yield* addRun("run:next", leading.id, "completed");
    yield* saveAnswer;
    const left = yield* nukoLaterNotices(
      sql,
      {
        id: RunId.make("run:after"),
        threadId: leading.id,
        userMessageId: MessageId.make("message:after"),
      },
      new Set(),
    );
    assert.include(left, "Older");
    assert.notInclude(left, "Merge #7 first.");
  }).pipe(provideBots(orchestration));
});

// Regression for #359
it.effect(
  "#359 a waiting answer survives a restart, also one that cuts the turn reading it",
  () => {
    const { orchestration, leader: leading } = setupWorker();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = `${yield* fs.makeTempDirectoryScoped()}/state.sqlite`;
      const serverRuns = <A, E>(
        effect: Effect.Effect<A, E, BotService | SqlClient.SqlClient | Scope.Scope>,
      ) =>
        effect.pipe(
          Effect.scoped,
          Effect.provide(
            Layer.fresh(
              botLayer(orchestration).pipe(
                Layer.provideMerge(
                  ServerConfig.layerTest(process.cwd(), { prefix: "nuko-quiet-" }),
                ),
                Layer.provideMerge(Sqlite.layerFromPath(file)),
                Layer.provideMerge(NodeCrypto.layer),
                Layer.provideMerge(NodeServices.layer),
              ),
            ),
          ),
        );
      const wakesSoFar = Effect.flatMap(BotService, (bots) =>
        Effect.as(bots.flushWakeBatches(), orchestration.sent),
      ).pipe(Effect.map((sent) => sent.length));

      yield* serverRuns(
        Effect.gen(function* () {
          const quiet = makeNukoQuietNotices(yield* SqlClient.SqlClient);
          yield* quiet.add(leading.id, "nuko-bot-reply:run:a:bot", "Merge #7 first.");
          yield* SlowClock.adjust(LATER_NOTICE_WAIT_MS - MINUTE);
          assert.strictEqual(yield* wakesSoFar, 0);
        }),
      );
      yield* serverRuns(
        Effect.gen(function* () {
          assert.strictEqual(yield* wakesSoFar, 0);
          yield* SlowClock.adjust(MINUTE);
          assert.strictEqual(yield* wakesSoFar, 1);
          assert.include(yield* nextTurnReads(leading.id), "Merge #7 first.");
          yield* addRun("run:next", leading.id, "running");
        }),
      );
      yield* serverRuns(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'interrupted' WHERE run_id = 'run:next'`;
          const resumed = {
            id: RunId.make("run:resumed"),
            threadId: leading.id,
            userMessageId: MessageId.make("message:resumed"),
          };
          assert.include(yield* nukoLaterNotices(sql, resumed, new Set()), "Merge #7 first.");
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
  },
);

// Regression for #190
it.effect("#190 a result, a question, a failure and a stop always wake the Bot at once", () => {
  const { orchestration, worker: thread, leader: leading, record } = setupWorker();
  thread.pendingBackgroundTasks = [];
  return Effect.gen(function* () {
    const bots = yield* BotService;
    yield* bots.handleMilestone(yield* record(1, leading.id, "Done: the menu works."));
    assert.lengthOf(orchestration.sent, 1);
    for (const kind of ["approval", "user_input"] as const)
      yield* bots.handleMilestone(
        milestone(`asks-${kind}`, { threadId: thread.id, type: "thread.needs_input", kind }),
      );
    assert.lengthOf(orchestration.sent, 3);
    yield* bots.handleMilestone(yield* record(2, "owner", "", true, "failed"));
    yield* bots.handleMilestone(yield* record(3, "owner", "", true, "interrupted"));
    assert.lengthOf(orchestration.sent, 5);
  }).pipe(provideBots(orchestration));
});
