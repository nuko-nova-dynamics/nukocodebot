import { assert, beforeEach, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type PullRequestCheck,
  RunId,
  ThreadId,
  type ThreadPullRequestWatch,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { BotService } from "../../../bots/BotService.ts";
import { milestone, setupWorker } from "../../../bots/BotService.testkit.ts";
import { provideBots } from "../../../bots/BotTestkit.ts";
import { evaluatePullRequestWatch } from "../../../orchestration-v2/pullRequestWatch.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import {
  bot,
  botRun,
  MINUTE,
  other,
  provideSql,
  sendMessage,
  settled,
  START,
  world,
} from "../../openWork/OpenWorkService.testkit.ts";
import { OPEN_WORK_THRESHOLDS } from "../../openWork/thresholds.ts";
import { swapNukoOwner } from "../../owner.ts";
import { makePullRequestWatchNews } from "../../pullRequestWatchNews.ts";
import { holdPassUntilAllFinished } from "../../pullRequestWatchHold.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import { LATER_NOTICE_WAIT_MS, noticeForLater, nukoLaterNotices } from "../../wakeNews.ts";
import { nukoReportedLast, nukoWorkerRunFields } from "../../workerReportedLast.ts";
import { makeLinkedScope, makeRun, TS } from "../../workerReplies.testkit.ts";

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
const addRun = (id: string, threadId: ThreadId, status: string, payload: object = {}) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES (${id}, ${threadId}, 1, 'claudeAgent', ${status}, ${TS}, ${JSON.stringify(payload)})
    `,
  );
const addItems = (runId: string, items: ReadonlyArray<{ readonly type: string }>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.forEach(
      items,
      (item, ordinal) => sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${`${runId}:${ordinal}`}, ${worker}, ${runId}, ${ordinal}, ${item.type}, 'completed',
          ${TS}, ${JSON.stringify({ status: "completed", ...item })}
        )
      `,
      { discard: true },
    ),
  );
const tells = (message: string) => ({
  type: "dynamic_tool",
  toolName: "mcp__t3-code__t3_bot_message",
  input: { bot: "Guide", message },
  output: { structuredContent: { threadId: leader, status: "starting" } },
});
const says = (text: string) => ({ type: "assistant_message", text });
const runs = (command: string) => ({ type: "command_execution", input: command });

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
  const sorted = yield* news.sort({ threadId: worker, number: 7, url, watch }, report, "main");
  return { kinds: sorted.changes.map(({ kind }) => kind), next: sorted.next };
});

// Regression for #190
it.effect(
  "#190 a pull request the thread's own Bot merged is no news, one someone else merged is",
  () =>
    Effect.gen(function* () {
      const news = makePullRequestWatchNews(yield* SqlClient.SqlClient);
      const alone = ThreadId.make("thread:alone");
      yield* addThread(worker, ledByLinkedBot);
      yield* addThread(alone, {});
      const by = (threadId: ThreadId, login: string) =>
        news.endedItself(
          { threadId, number: 7, url, watch: watching },
          {
            state: "merged",
            viewer: "agent-user",
            mergedBy: { login, name: null, avatarUrl: null },
          },
        );
      assert.isTrue(yield* by(worker, "agent-user"));
      assert.isFalse(yield* by(worker, "someone-else"));
      assert.isFalse(yield* by(alone, "agent-user"));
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
it.effect("#190 a report stands for the end of its turn only when nothing new came after it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const report = "PR is green. Should I merge it?";
    const cases = [
      [[runs("vp test"), tells(report), says("Reported to Guide.")], true],
      [[tells(report), says("Should I merge it?")], true],
      [[tells(report), says("Which branch should I take next?")], false],
      [[tells(report), runs("vp test"), says("All pass.")], false],
      [[says("All pass.")], false],
      [[tells("On it."), says("The menu broke because the cache kept the old one.")], false],
    ] as const;
    for (const [at, [items, stands]] of cases.entries()) {
      yield* addItems(`run-${at}`, items);
      assert.strictEqual(
        yield* nukoReportedLast(sql, RunId.make(`run-${at}`), leader, "Guide"),
        stands,
        `case ${at}`,
      );
    }
    assert.isFalse(
      yield* nukoReportedLast(sql, RunId.make("run-0"), ThreadId.make("bot:someone-else")),
    );
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

// Regression for #190
it.effect("#190 a linked Bot is not told of a reply it already got as a message", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const home = EnvironmentId.make("env:home");
    yield* addThread(worker, ledByLinkedBot);
    for (const [ordinal, closing] of [
      [1, "Should I merge it?"],
      [2, "Which branch should I take next?"],
    ] as const) {
      const starter = `starter-${ordinal}`;
      const runId = `run-${ordinal}`;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, payload_json
        ) VALUES (${runId}, ${worker}, ${ordinal}, 'claudeAgent', 'completed', ${TS},
          ${JSON.stringify({ userMessageId: starter })})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES
          (${starter}, ${worker}, ${runId}, 'user', 0, ${TS}, ${TS}, ${JSON.stringify({
            linkedSender: { environmentId: home, threadId: leader },
            text: "Fix it.",
          })}),
          (${`answer-${ordinal}`}, ${worker}, ${runId}, 'assistant', 0, ${TS}, ${TS},
            ${JSON.stringify({ text: closing })})
      `;
      yield* addItems(runId, [tells("PR is green. Should I merge it?"), says(closing)]);
    }
    const fields = yield* nukoWorkerRunFields(
      makeLinkedScope({ environmentId: home, threadId: leader, title: "Guide" }),
      { threadId: worker, nukoWatchAfter: 0 },
      [makeRun(2), makeRun(1)],
    );
    assert.deepEqual(
      fields.recentRuns?.map((run) => [run.ordinal, run.nukoReplyAsks, run.nukoReportedLast]),
      [
        [2, true, undefined],
        [1, undefined, true],
      ],
    );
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
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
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
it.effect("#190 a notice that waits is told once, and wakes its thread when no turn comes", () => {
  const { orchestration, leader: leading } = setupWorker();
  return Effect.gen(function* () {
    const bots = yield* BotService;
    const sql = yield* SqlClient.SqlClient;
    const texts = () => orchestration.sent.map(({ text }) => text);
    yield* noticeForLater(sql, leading.id, "a", "ONE waits");
    yield* TestClock.adjust(LATER_NOTICE_WAIT_MS - MINUTE);
    yield* bots.flushWakeBatches();
    assert.lengthOf(texts(), 0);
    yield* TestClock.adjust(MINUTE);
    yield* bots.flushWakeBatches();
    yield* bots.flushWakeBatches();
    assert.lengthOf(texts(), 1);
    assert.include(texts()[0], "ONE waits");

    yield* noticeForLater(sql, leading.id, "b", "TWO waits");
    assert.include(yield* nextTurnReads(leading.id), "TWO waits");
    yield* addRun("run:next", leading.id, "completed");
    yield* TestClock.adjust(LATER_NOTICE_WAIT_MS * 2);
    yield* bots.flushWakeBatches();
    assert.lengthOf(texts(), 1);

    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed' WHERE run_id = 'run:next'`;
    yield* bots.flushWakeBatches();
    assert.lengthOf(texts(), 2);
  }).pipe(provideBots(orchestration));
});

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
