import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, beforeEach, it } from "@effect/vitest";
import { MessageId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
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
import { markOwnWork, orderOfTurn } from "./cardOrders.ts";
import { nameOrderOfTurn, nukoCardAfterLaunch } from "./launchCard.ts";
import { namedOrder } from "./orderName.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

const laterRun = RunId.make("run-bot-2");
const step2 = ThreadId.make("thread-step-2");
const step2Run = RunId.make("run-step-2");

const orderOf = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, threadId: ThreadId) {
  const [row] = yield* sql<{ readonly order: string | null; readonly next: string | null }>`
    SELECT order_id AS "order", next_order_id AS next FROM nuko_card_orders
    WHERE bot_thread_id = ${bot} AND thread_id = ${threadId}
  `;
  return row;
});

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
      yield* SlowClock.adjust(MINUTE);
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

it.effect(
  "a worker started on news of an order's worker belongs to that order, with no approval",
  () =>
    ordered((sql, w, service) =>
      Effect.gen(function* () {
        assert.strictEqual((yield* orderOf(sql, worker))?.order, botRun);
        yield* firstWorkerIsOver(w, service);
        yield* sql`DELETE FROM nuko_open_work WHERE thread_id = ${worker}`;
        nextTurn(w, "news");
        yield* launchStep2(w, service);

        assert.strictEqual((yield* orderOf(sql, step2))?.order, botRun);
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
      yield* markOwnWork(sql, { ownWork: true }, step);
      yield* launchStep2(w, service);
      assert.isNull((yield* orderOf(sql, step2))!.order);
      yield* service.onDomainEvent(sendMessage(bot, step2, step2Run, "message-steer"));
      assert.isNull((yield* orderOf(sql, step2))!.order);
    }),
  ).pipe(provideSql),
);

it.effect("news the owner writes into, or that a restart interrupts, keeps its order", () =>
  ordered((sql, w, service) =>
    Effect.gen(function* () {
      nextTurn(w, "news");
      w.runUserMessages.get(`${bot}:${laterRun}`)!.push({
        id: MessageId.make("message-owner"),
        role: "user",
        text: "How is it going?",
        createdBy: "user",
        creationSource: "web",
        at: START + MINUTE,
      });
      const restarted = RunId.make("run-bot-3");
      w.runs.set(`${bot}:${laterRun}`, { ordinal: 2, status: "interrupted" });
      w.runs.set(`${bot}:${restarted}`, {
        ordinal: 3,
        status: "running",
        restartContinuationOfRunId: laterRun,
      });
      w.continuations.set(laterRun, restarted);
      w.shells.get(bot)!.activeRunId = restarted;
      yield* launchStep2(w, service);
      assert.strictEqual((yield* orderOf(sql, step2))?.order, botRun);
    }),
  ).pipe(provideSql),
);

it.effect("a later turn that messages a worker in its first run leaves its order", () =>
  ordered((sql, w, service) =>
    Effect.gen(function* () {
      nextTurn(w, "owner");
      yield* service.onDomainEvent(sendMessage(bot, worker, workerRun, "message-steer"));
      assert.strictEqual((yield* orderOf(sql, worker))?.order, botRun);
    }),
  ).pipe(provideSql),
);

it.effect("a scheduled turn has no order, also when the owner writes into it", () =>
  ordered((sql) =>
    Effect.gen(function* () {
      const said = { createdBy: "user", creationSource: "web" };
      const messages = [
        { ...said, id: "message-routine", scheduledTaskId: "task-routine" },
        { ...said, id: "message-owner" },
      ];
      const records = {
        getThreadRecords: () =>
          Effect.succeed({ runs: [{ userMessageId: "message-routine" }], messages }),
      } as unknown as Parameters<typeof orderOfTurn<never>>[1];
      assert.isNull(yield* orderOfTurn(sql, records, bot, laterRun));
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
      const news = {
        id: "message-end",
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: { taskIds: [NodeId.make("task-1")] },
      };
      const records = {
        getThreadRecords: () =>
          Effect.succeed({ runs: [{ userMessageId: news.id }], messages: [news] }),
      } as unknown as Parameters<typeof orderOfTurn<never>>[1];
      assert.deepStrictEqual(yield* orderOfTurn(sql, records, bot, laterRun), {
        order: botRun,
        byOwner: false,
      });
    }),
  ).pipe(provideSql),
);

it.effect.each([
  ["settled", { order: laterRun, next: null }],
  ["open", { order: botRun, next: laterRun }],
] as const)("a later message to a worker whose order is %s", ([state, expected]) =>
  ordered((sql, w, service) =>
    Effect.gen(function* () {
      if (state === "settled") yield* firstWorkerIsOver(w, service);
      else w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "interrupted" });
      nextTurn(w, "owner");
      const nextRun = RunId.make("run-worker-2");
      w.runs.set(`${worker}:${nextRun}`, { ordinal: 2, status: "running" });
      w.shells.get(worker)!.activeRunId = nextRun;
      yield* service.onDomainEvent(sendMessage(bot, worker, nextRun, "message-next"));
      assert.deepStrictEqual({ ...(yield* orderOf(sql, worker))! }, expected);
    }),
  ).pipe(provideSql),
);

it.effect("a launch tells its order and asks for a name, and a wrong order can be corrected", () =>
  ordered((sql, w, service) =>
    Effect.gen(function* () {
      yield* firstWorkerIsOver(w, service);
      nextTurn(w, "news");
      yield* launchStep2(w, service);
      const typed = { createdBy: "user", creationSource: "web" };
      const ordering = { ...typed, id: "message-order", text: "Fix the login test" };
      const news: Array<object> = [
        {
          id: "message-news",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: worker,
          createdAt: DateTime.makeUnsafe(START),
        },
      ];
      const inTurn = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...linkedScope,
            thread: { threadId: bot, bot: true },
            nukoCallerRun: { id: laterRun, enteredAt: START + MINUTE },
          } as unknown as McpInvocationContext.McpInvocationScope),
          Effect.provideService(ThreadManagementService.ThreadManagementService, {
            getThreadRecords: (_: ThreadId, __: unknown, of: { messageRunIds: Array<RunId> }) =>
              Effect.succeed({
                runs: [{ userMessageId: "message-news" }],
                messages: of.messageRunIds[0] === botRun ? [ordering] : news,
              }),
          } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
        );
      const launched = inTurn(nukoCardAfterLaunch({}, { environmentId: "", threadId: step2 }));

      const first = yield* launched;
      assert.strictEqual(first.filedUnder, "Fix the login test");
      assert.isDefined(first.orderUnnamed);
      assert.isTrue(yield* inTurn(nameOrderOfTurn("Login keeps failing")));
      assert.strictEqual(yield* namedOrder(sql, bot, botRun), "Login keeps failing");
      assert.deepStrictEqual(yield* launched, { filedUnder: "Login keeps failing" });

      const linked = ThreadId.make("thread-linked");
      yield* inTurn(nukoCardAfterLaunch({}, { environmentId: "remote", threadId: linked }));
      assert.strictEqual((yield* orderOf(sql, linked))?.order, botRun);

      assert.isFalse(yield* inTurn(nameOrderOfTurn("Add a dark mode", step2)));
      news.push({ ...typed, id: "message-owner", text: "Add a dark mode too" });
      assert.isTrue(yield* inTurn(nameOrderOfTurn("Add a dark mode", step2)));
      assert.strictEqual((yield* orderOf(sql, step2))?.order, laterRun);
      assert.deepStrictEqual(yield* launched, { filedUnder: "Add a dark mode" });
      assert.strictEqual((yield* orderOf(sql, worker))?.order, botRun);
    }),
  ).pipe(provideSql),
);
