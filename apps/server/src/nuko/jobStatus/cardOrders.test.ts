import { assert, beforeEach, it } from "@effect/vitest";
import { MessageId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { NukoOrderName } from "@t3tools/contracts/nuko/jobStatus";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import type { OpenWork } from "../openWork/OpenWorkService.ts";
import {
  bot,
  botRun,
  linkedScope,
  MINUTE,
  openWorkOf,
  provideSql,
  sendMessage,
  settled,
  START,
  worker,
  workerRun,
  world,
} from "../openWork/OpenWorkService.testkit.ts";
import { swapNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import { askingsOf, fileLaunched, fileWorker, orderOfTurn, recordWork } from "./cardOrders.ts";
import { nameOrderOfWorker, nukoCardAfterLaunch, nukoCardOnSend } from "./launchCard.ts";
import { nameOrder } from "./orderName.ts";

const NAME = "Login keeps failing";
const isOrderName = Schema.is(NukoOrderName);

beforeEach(() => swapNukoOwner(TEST_OWNER));

const laterRun = RunId.make("run-bot-2");
const step2 = ThreadId.make("thread-step-2");
const step2Run = RunId.make("run-step-2");

const orderOf = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, threadId: ThreadId) {
  const [row] = yield* sql<{ readonly order: string | null }>`
    SELECT order_id AS "order" FROM nuko_order_workers
    WHERE bot_thread_id = ${bot} AND thread_id = ${threadId}
  `;
  return row?.order;
});

const turnOf = (opener: object, ...joined: ReadonlyArray<object>) => {
  const messages = [{ id: "message-opener", ...opener }, ...joined];
  return {
    getThreadRecords: () =>
      Effect.succeed({ runs: [{ userMessageId: "message-opener" }], messages }),
  };
};

const typed = {
  createdBy: "user",
  creationSource: "web",
  createdAt: DateTime.makeUnsafe(START),
};
const newsOf = (senderThreadId: ThreadId) => ({
  createdBy: "agent",
  creationSource: "mcp",
  senderThreadId,
  createdAt: DateTime.makeUnsafe(START),
});

const inTurn =
  (sql: SqlClient.SqlClient, run: RunId, records: ReturnType<typeof turnOf>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...linkedScope,
        thread: { threadId: bot, bot: true },
        nukoCallerRun: { id: run, enteredAt: START + MINUTE },
      } as unknown as McpInvocationContext.McpInvocationScope),
      Effect.provideService(
        ThreadManagementService.ThreadManagementService,
        records as unknown as ThreadManagementService.ThreadManagementService["Service"],
      ),
    );

type World = ReturnType<typeof world>;

const ordered = Effect.fnUntraced(function* <E>(
  use: (sql: SqlClient.SqlClient, w: World, service: OpenWork["Service"]) => Effect.Effect<void, E>,
) {
  const sql = yield* SqlClient.SqlClient;
  const w = world();
  yield* TestClock.setTime(START);
  yield* w.start((service) =>
    Effect.gen(function* () {
      yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
      const place = { botThreadId: bot, environmentId: "", threadId: worker };
      yield* nameOrder(sql, bot, botRun, NAME);
      yield* fileWorker(sql, place, { order: botRun });
      yield* TestClock.adjust(MINUTE);
      yield* use(sql, w, service);
    }),
  );
});

const firstWorkerIsOver = Effect.fnUntraced(function* (w: World, service: OpenWork["Service"]) {
  w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
  w.shells.get(worker)!.activeRunId = null;
  yield* service.onMilestone(settled(worker, workerRun));
  const [item] = openWorkOf(w.shells.get(bot));
  yield* service.close({ botThreadId: bot, id: item!.id, reason: "Next step", by: "bot" });
});

const nextTurn = (w: World, startedBy: "owner" | "news") => {
  w.runs.set(`${bot}:${botRun}`, { ordinal: 1, status: "completed" });
  w.runs.set(`${bot}:${laterRun}`, { ordinal: 2, status: "running" });
  if (startedBy === "owner")
    w.starts.set(`${bot}:${laterRun}`, {
      text: "Now add a dark mode",
      createdBy: "user",
      creationSource: "web",
    });
  else
    w.runUserMessages.set(`${bot}:${laterRun}`, [
      {
        id: MessageId.make("message-news"),
        role: "user",
        text: "The first step is finished.",
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: worker,
        at: START + MINUTE,
      },
    ]);
  w.shells.get(bot)!.activeRunId = laterRun;
};

const launchStep2 = (w: World, service: OpenWork["Service"]) => {
  w.shells.set(step2, {
    ...w.shells.get(worker)!,
    id: step2,
    title: "Step 2",
    activeRunId: step2Run,
  });
  w.runs.set(`${step2}:${step2Run}`, { ordinal: 1, status: "running" });
  return service.onDomainEvent(sendMessage(bot, step2, step2Run, "message-step-2"));
};

it.effect("a worker started on news of an order's worker belongs to that order, unapproved", () =>
  ordered((sql, w, service) =>
    Effect.gen(function* () {
      assert.strictEqual(yield* orderOf(sql, worker), botRun);
      yield* firstWorkerIsOver(w, service);
      yield* sql`DELETE FROM nuko_open_work WHERE thread_id = ${worker}`;
      nextTurn(w, "news");
      yield* launchStep2(w, service);

      assert.strictEqual(yield* orderOf(sql, step2), botRun);
      const [row] = yield* sql<{ readonly byOwner: number; readonly grant: string | null }>`
        SELECT by_owner AS "byOwner", merge_grant_json AS "grant" FROM nuko_open_work
        WHERE thread_id = ${step2}
      `;
      assert.deepStrictEqual({ ...row! }, { byOwner: 0, grant: null });
    }),
  ).pipe(provideSql),
);

it.effect("work the Bot calls its own belongs to no order", () =>
  ordered((sql, w, service) =>
    Effect.gen(function* () {
      nextTurn(w, "news");
      const step = { botThreadId: bot, environmentId: "", threadId: step2 };
      yield* fileLaunched(sql, { ownWork: true }, step);
      yield* launchStep2(w, service);
      yield* service.onDomainEvent(sendMessage(bot, step2, step2Run, "message-steer"));
      assert.isNull(yield* orderOf(sql, step2));
    }),
  ).pipe(provideSql),
);

it.effect.each(["running", "settled"] as const)(
  "the owner's next message, passed to a %s worker, leaves it under its order",
  (state) =>
    ordered((sql, w, service) =>
      Effect.gen(function* () {
        if (state === "settled") yield* firstWorkerIsOver(w, service);
        else w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "interrupted" });
        nextTurn(w, "owner");
        const send = Effect.succeed({ status: "running" }).pipe(nukoCardOnSend(worker, ""));
        const sent = yield* inTurn(sql, laterRun, turnOf(typed))(send);
        assert.strictEqual("orderUnnamed" in sent, state === "settled");
        const nextRun = RunId.make("run-worker-2");
        w.runs.set(`${worker}:${nextRun}`, { ordinal: 2, status: "running" });
        w.shells.get(worker)!.activeRunId = nextRun;
        yield* service.onDomainEvent(sendMessage(bot, worker, nextRun, "message-next"));
        assert.strictEqual(yield* orderOf(sql, worker), botRun);
      }),
    ).pipe(provideSql),
);

it.effect("a scheduled turn has no order, also when the owner writes into it", () =>
  ordered((sql) =>
    Effect.gen(function* () {
      const records = turnOf(
        { ...typed, scheduledTaskId: "task-routine" },
        { ...typed, id: "message-owner" },
      ) as unknown as Parameters<typeof orderOfTurn<never>>[1];
      assert.deepStrictEqual(yield* orderOfTurn(sql, records, bot, laterRun), {
        behind: null,
        given: null,
        asked: [],
      });
    }),
  ).pipe(provideSql),
);

it.effect("the end of a delegate on a linked machine leads back to its order", () =>
  ordered((sql, w, service) =>
    Effect.gen(function* () {
      const task = { state: "delivered", observedByRunId: null };
      w.tasks.set(bot, [{ id: "task-1", childThreadId: worker, completionDelivery: task }]);
      yield* service.onDomainEvent(sendMessage(bot, worker, workerRun, "message-steer"));
      yield* sql`
        UPDATE orchestration_v2_projection_subagents SET child_thread_id = NULL,
          payload_json = json_set(payload_json, '$.remoteChild', json_object('threadId', ${worker}))
      `;
      const records = turnOf({
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: { taskIds: [NodeId.make("task-1")] },
      }) as unknown as Parameters<typeof orderOfTurn<never>>[1];
      assert.strictEqual((yield* orderOfTurn(sql, records, bot, laterRun)).behind, botRun);
    }),
  ).pipe(provideSql),
);

it.effect("work without a name starts at once, and only that worker gets the name later", () =>
  ordered((sql) =>
    Effect.gen(function* () {
      const typing = inTurn(sql, laterRun, turnOf(typed));
      const launch = (id: ThreadId) =>
        typing(nukoCardAfterLaunch({}, { environmentId: "remote", threadId: id }));
      const other = ThreadId.make("thread-other");
      const orderName = "Use sk-abcdefghijklmnopqrstuvwx1234";
      const place = { environmentId: "remote", threadId: ThreadId.make("thread-secret") };
      const secret = yield* typing(nukoCardAfterLaunch({ orderName }, place));
      assert.isDefined(secret.orderUnnamed);
      assert.include((yield* launch(step2)).orderUnnamed, "t3_bot_order_name");
      yield* launch(other);
      assert.isNull(yield* orderOf(sql, step2));

      const later = inTurn(sql, RunId.make("run-bot-3"), turnOf(newsOf(worker)));
      assert.isTrue(yield* later(nameOrderOfWorker("Add a dark mode", step2)));
      assert.strictEqual(yield* orderOf(sql, step2), laterRun);
      assert.isNull(yield* orderOf(sql, other));
      const naming = RunId.make("run-bot-4");
      const inAnotherTurn = inTurn(sql, naming, turnOf(typed));
      assert.isTrue(yield* inAnotherTurn(nameOrderOfWorker("Find a phone", other)));
      const askings = yield* askingsOf(sql, bot, [other]);
      assert.include(
        askings.map(({ run_id }) => run_id),
        naming,
      );
      assert.notStrictEqual(yield* orderOf(sql, other), laterRun);
    }),
  ).pipe(provideSql),
);

it.effect("two orders in one message stay two, and a later worker joins one by name", () =>
  ordered((sql) =>
    Effect.gen(function* () {
      const asks = inTurn(sql, laterRun, turnOf(typed));
      const launch = (orderName: string, id: string) => {
        const place = { environmentId: "", threadId: ThreadId.make(id) };
        return asks(nukoCardAfterLaunch({ orderName }, place));
      };
      yield* launch("Find a phone", "thread-phone");
      yield* launch("Faster checks", "thread-checks");
      const phone = yield* orderOf(sql, ThreadId.make("thread-phone"));
      const checks = yield* orderOf(sql, ThreadId.make("thread-checks"));
      assert.notStrictEqual(phone, checks);

      const later = inTurn(sql, RunId.make("run-bot-3"), turnOf(newsOf(worker)));
      const place = { environmentId: "", threadId: step2 };
      yield* later(nukoCardAfterLaunch({ orderName: "find a phone" }, place));
      assert.strictEqual(yield* orderOf(sql, step2), phone);
    }),
  ).pipe(provideSql),
);

it.effect("a new order with the name of one long over is a new order", () =>
  ordered((sql, w, service) =>
    Effect.gen(function* () {
      yield* firstWorkerIsOver(w, service);
      const asks = inTurn(sql, laterRun, turnOf(typed));
      const launch = (id: ThreadId) =>
        asks(nukoCardAfterLaunch({ orderName: NAME }, { environmentId: "", threadId: id }));
      yield* launch(step2);
      assert.strictEqual(yield* orderOf(sql, step2), botRun);
      yield* TestClock.adjust(31 * MINUTE);
      const fresh = ThreadId.make("thread-fresh");
      yield* launch(fresh);
      assert.strictEqual(yield* orderOf(sql, fresh), laterRun);

      const onNews = inTurn(sql, RunId.make("run-bot-3"), turnOf(newsOf(worker)));
      const late = ThreadId.make("thread-late");
      const place = { environmentId: "", threadId: late };
      yield* onNews(nukoCardAfterLaunch({ orderName: NAME }, place));
      assert.strictEqual(yield* orderOf(sql, late), botRun);
    }),
  ).pipe(provideSql),
);

it.effect("a next step keeps every owner turn its worker goes back to", () =>
  ordered((sql) =>
    Effect.gen(function* () {
      const place = { botThreadId: bot, environmentId: "", threadId: worker };
      const records = turnOf(typed) as unknown as Parameters<typeof recordWork<never>>[1];
      yield* recordWork(sql, records, place, botRun, false);
      yield* recordWork(sql, records, place, laterRun, false);
      const onNews = inTurn(sql, RunId.make("run-bot-3"), turnOf(newsOf(worker)));
      yield* onNews(nukoCardAfterLaunch({}, { environmentId: "", threadId: step2 }));
      const askings = yield* askingsOf(sql, bot, [step2]);
      assert.sameMembers(
        askings.map(({ run_id }) => run_id),
        [botRun, laterRun],
      );
    }),
  ).pipe(provideSql),
);

it.effect("a name the card cannot use never stops a launch", () =>
  ordered((sql) =>
    Effect.gen(function* () {
      const asks = inTurn(sql, laterRun, turnOf(typed));
      for (const orderName of ["  ", "Too long ".repeat(20)]) {
        assert.isTrue(isOrderName(orderName));
        const place = { environmentId: "", threadId: step2 };
        assert.isDefined((yield* asks(nukoCardAfterLaunch({ orderName }, place))).orderUnnamed);
      }
    }),
  ).pipe(provideSql),
);

it.effect("a name the owner's words do not back puts nothing on the card", () =>
  ordered((sql) =>
    Effect.gen(function* () {
      const news = turnOf(newsOf(ThreadId.make("thread-unknown")));
      const onNews = inTurn(sql, laterRun, news);
      const place = { environmentId: "", threadId: step2 };
      const answer = yield* onNews(nukoCardAfterLaunch({ orderName: "New idea" }, place));
      assert.isDefined(answer.orderUnnamed);
      assert.isNull(yield* orderOf(sql, step2));
      assert.isFalse(yield* onNews(nameOrderOfWorker("New idea", step2)));
      assert.isTrue(yield* onNews(nameOrderOfWorker(NAME, step2)));
      assert.strictEqual(yield* orderOf(sql, step2), botRun);
    }),
  ).pipe(provideSql),
);

it.effect("work from before stays off the card until the Bot names it", () =>
  ordered((sql, _, service) =>
    Effect.gen(function* () {
      yield* sql`DELETE FROM nuko_order_workers`;
      yield* sql`DELETE FROM nuko_order_names`;
      yield* sql`UPDATE nuko_open_work SET merge_grant_json = '{"originRunId":"run-of-a-yes"}'`;
      yield* service.sweep;
      const news = turnOf(newsOf(step2));
      const asked = turnOf(typed);
      const onNews = inTurn(sql, laterRun, {
        getThreadRecords: (_?: unknown, __?: unknown, of?: { runIds: ReadonlyArray<string> }) =>
          (of?.runIds.includes(botRun) ? asked : news).getThreadRecords(),
      });
      assert.isTrue(yield* onNews(nameOrderOfWorker(NAME, worker)));
      assert.strictEqual(yield* orderOf(sql, worker), botRun);
    }),
  ).pipe(provideSql),
);
