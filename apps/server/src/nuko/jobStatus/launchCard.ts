import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { ownerWords } from "../owner.ts";
import {
  ensureOrderWorkers,
  filedWorker,
  fileLaunched,
  fileOlderWorkers,
  fileWorker,
  mayBeANewOrder,
  newOrder,
  orderForLaunch,
  orderMeant,
  orderOfTurn,
  type Worker,
} from "./cardOrders.ts";
import { ensureOrderNames, namedOrder, usableOrderName } from "./orderName.ts";
import { nukoStatusCardSwitch } from "./switch.ts";

interface LaunchInput {
  readonly ownWork?: boolean | undefined;
  readonly orderName?: string | undefined;
}

const nameIt = () =>
  `This worker is running, but their status card leaves it out: it has no order of ${ownerWords().name}'s yet. If it is part of one, call t3_bot_order_name now with this worker's threadId and the order's name: what they asked for, in plain words, at most 45 characters. Use the same name for every worker of one order.`;

const stillUnder = (name: string) =>
  `This worker still counts as "${name}" on the status card. If what ${ownerWords().name} just wrote is a different order, call t3_bot_order_name with this worker's threadId and that order's name.`;

const NOTHING: { readonly filedUnder?: string; readonly orderUnnamed?: string } = {};

const botTurn = Effect.gen(function* () {
  const invocation = Option.getOrUndefined(
    yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
  );
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const threads = Option.getOrUndefined(
    yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService),
  );
  const run = invocation?.nukoCallerRun;
  if (sql === undefined || threads === undefined || invocation?.thread?.bot !== true || run == null)
    return undefined;
  if (!(yield* yield* nukoStatusCardSwitch)) return undefined;
  yield* ensureOrderWorkers(sql);
  yield* ensureOrderNames(sql);
  return { sql, threads, botThreadId: invocation.thread.threadId, runId: run.id };
});

const CARD_WAIT_MS = 1_000;

const quietly = <A, E, R>(effect: Effect.Effect<A, E, R>, otherwise: A) =>
  effect.pipe(
    Effect.timeout(CARD_WAIT_MS),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not file work for the status card.", { cause }).pipe(
        Effect.as(otherwise),
      ),
    ),
  );

export const nukoCardAfterLaunch = Effect.fn("Nuko.cardAfterLaunch")(function* (
  input: LaunchInput,
  worker: { readonly environmentId: string; readonly threadId: ThreadId } | null,
) {
  return yield* quietly(
    Effect.gen(function* () {
      const turn = yield* botTurn;
      if (turn === undefined) return NOTHING;
      const { sql, threads, botThreadId, runId } = turn;
      if (input.ownWork === true) {
        if (worker !== null) yield* fileLaunched(sql, input, { botThreadId, ...worker });
        return NOTHING;
      }
      const orderName = usableOrderName(input.orderName);
      const traced = yield* orderForLaunch(sql, threads, botThreadId, runId, orderName);
      const place = worker === null ? undefined : { botThreadId, ...worker };
      const filed = place && (yield* filedWorker(sql, place));
      if (place !== undefined && (filed === undefined || orderName !== undefined))
        yield* fileWorker(sql, place, traced);
      const order = filed === undefined || orderName !== undefined ? traced.order : filed.order_id;
      const name = order === null ? undefined : yield* namedOrder(sql, botThreadId, order);
      return name === undefined ? { orderUnnamed: nameIt() } : { filedUnder: name };
    }),
    NOTHING,
  );
});

export const nukoCardOnAnswer =
  (input: LaunchInput, environmentId: string) =>
  <A extends object, E, R>(launch: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const answer = yield* launch;
      const threadId = "threadId" in answer ? answer.threadId : undefined;
      if (typeof threadId !== "string") return answer;
      const worker = { environmentId, threadId: ThreadId.make(threadId) };
      return { ...answer, ...(yield* nukoCardAfterLaunch(input, worker)) };
    });

export const nukoCardOnSend =
  (threadId: ThreadId, environmentId: string) =>
  <A extends object, E, R>(send: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const noting = yield* Effect.forkChild(
        quietly(
          Effect.gen(function* () {
            const turn = yield* botTurn;
            if (turn === undefined) return undefined;
            const { sql, threads, botThreadId, runId } = turn;
            const worker: Worker = { botThreadId, environmentId, threadId };
            const filed = yield* filedWorker(sql, worker);
            if (filed === undefined || filed.own_work === 1) return undefined;
            if (filed.order_id === null) return nameIt();
            if (!(yield* mayBeANewOrder(sql, threads, worker, runId))) return undefined;
            const name = yield* namedOrder(sql, botThreadId, filed.order_id);
            return name === undefined ? nameIt() : stillUnder(name);
          }),
          undefined,
        ),
      );
      const sent = yield* send;
      const note = yield* Fiber.join(noting);
      return note === undefined ? sent : { ...sent, orderUnnamed: note };
    });

export const nameOrderOfWorker = Effect.fn("Nuko.nameOrderOfWorker")(function* (
  asked: string,
  threadId: string,
) {
  const turn = yield* botTurn;
  const name = usableOrderName(asked);
  if (turn === undefined || name === undefined) return false;
  const { sql, threads, botThreadId, runId } = turn;
  yield* fileOlderWorkers(sql, threads, botThreadId);
  const [place] = yield* sql<{
    readonly environment_id: string;
    readonly order_id: string | null;
    readonly given_run: string | null;
  }>`
    SELECT environment_id, order_id, given_run FROM nuko_order_workers
    WHERE bot_thread_id = ${botThreadId} AND thread_id = ${threadId}
  `;
  if (place === undefined) return false;
  const asking = yield* orderOfTurn(sql, threads, botThreadId, runId);
  const { given } = asking;
  const known = yield* orderMeant(sql, botThreadId, name, asking);
  const run = place.order_id === null ? (place.given_run ?? given) : (given ?? place.given_run);
  const order = known ?? (run === null ? null : yield* newOrder(sql, botThreadId, run, name));
  if (order === null) return false;
  const environmentId = place.environment_id;
  yield* fileWorker(
    sql,
    { botThreadId, environmentId, threadId: ThreadId.make(threadId) },
    { order, asked: asking.asked },
  );
  return true;
});
