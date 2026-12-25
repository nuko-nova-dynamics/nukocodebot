import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { holdsSecretValue } from "../memory/secrets.ts";
import { ensureCardOrders, markOwnWork, orderOfTurn } from "./cardOrders.ts";
import { ensureOrderNames, nameOrder, namedOrder } from "./orderName.ts";

const UNNAMED =
  "This order has no name on the owner's status card yet. Call t3_bot_order_name once with what they asked for, in their words.";

const NOTHING: { readonly orderUnnamed?: string } = {};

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
  return { sql, threads, botThreadId: invocation.thread.threadId, runId: run.id };
});

export const nukoCardAfterLaunch = Effect.fn("Nuko.cardAfterLaunch")(
  function* (
    input: { readonly ownWork?: boolean | undefined },
    worker: { readonly environmentId: string; readonly threadId: ThreadId } | null,
  ) {
    const turn = yield* botTurn;
    if (turn === undefined) return NOTHING;
    const { sql, threads, botThreadId, runId } = turn;
    if (worker !== null) yield* markOwnWork(sql, input, { botThreadId, ...worker });
    if (input.ownWork === true) return NOTHING;
    yield* ensureCardOrders(sql);
    const from = yield* orderOfTurn(sql, threads, botThreadId, runId);
    if (from === null) return NOTHING;
    yield* ensureOrderNames(sql);
    const name = yield* namedOrder(sql, botThreadId, from.order);
    return name === undefined ? { orderUnnamed: UNNAMED } : NOTHING;
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not note a launch for the status card.", { cause }).pipe(
      Effect.as(NOTHING),
    ),
  ),
);

export const nukoCardOnAnswer =
  (input: Parameters<typeof nukoCardAfterLaunch>[0], environmentId: string) =>
  <A extends object, E, R>(launch: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const answer = yield* launch;
      const threadId = "threadId" in answer ? answer.threadId : undefined;
      if (typeof threadId !== "string") return answer;
      const worker = { environmentId, threadId: ThreadId.make(threadId) };
      return { ...answer, ...(yield* nukoCardAfterLaunch(input, worker)) };
    });

export const nameOrderOfTurn = Effect.fn("Nuko.nameOrderOfTurn")(function* (name: string) {
  const turn = yield* botTurn;
  if (turn === undefined || holdsSecretValue(name)) return false;
  const { sql, threads, botThreadId, runId } = turn;
  yield* ensureCardOrders(sql);
  const from = yield* orderOfTurn(sql, threads, botThreadId, runId);
  if (from === null) return false;
  yield* ensureOrderNames(sql);
  yield* nameOrder(sql, botThreadId, from.order, name);
  return (yield* namedOrder(sql, botThreadId, from.order)) !== undefined;
});
