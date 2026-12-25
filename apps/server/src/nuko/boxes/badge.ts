import {
  NUKO_BOX_WS_METHODS,
  type NukoBoxBadgeState,
  NukoBoxError,
  type NukoBoxForEnvironmentInput,
  type NukoBoxSummary,
} from "@t3tools/contracts/nuko/boxes";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { boxCostUsd, diskHourlyUsd, runningHourlyUsd } from "./cost.ts";
import { boxSpec } from "./limits.ts";
import type { BoxRow } from "./store.ts";
import { ensureUsageTables, isRunningState, readBoxUsage, windowUsage } from "./usage.ts";

/** The badge's state from the ledger row and instabox's last answer about the box. */
export const badgeState = (
  ledgerState: string,
  endedAt: string | null,
  lastState: string | null,
  goneMs: number | null,
): NukoBoxBadgeState => {
  if (ledgerState === "creating") return "starting";
  // A failed box still being removed, or one a later change is deleting.
  if (ledgerState === "deleting" || (ledgerState === "failed" && endedAt === null))
    return "deleting";
  if (ledgerState !== "ready" || goneMs !== null) return "deleted";
  if (lastState === null || isRunningState(lastState)) return "running";
  if (lastState === "deleting") return "deleting";
  if (lastState === "deleted") return "deleted";
  return "asleep";
};

/**
 * What the badge on a box thread shows, for the box this server owns behind `environmentId`, or
 * null when it owns none there. Cost is running time plus disk since the box was made.
 */
export const boxSummaryFor = Effect.fn("Nuko.boxSummaryFor")(function* (
  sql: SqlClient.SqlClient,
  environmentId: string,
) {
  yield* ensureUsageTables(sql);
  const row = (yield* sql<BoxRow>`
    SELECT * FROM nuko_boxes WHERE environment_id = ${environmentId}
    ORDER BY created_at DESC LIMIT 1
  `)[0];
  if (row === undefined) return null;
  // A box the ledger saw deleted costs nothing after that, whatever the last look says.
  const endedMs = row.ended_at === null ? Number.NaN : Date.parse(row.ended_at);
  const nowMs = Math.min(
    yield* Clock.currentTimeMillis,
    Number.isFinite(endedMs) ? endedMs : Infinity,
  );
  const recorded = row.box_id === null ? null : yield* readBoxUsage(sql, row.box_id);
  const spec = boxSpec(row.size);
  const shape =
    recorded === null
      ? { vcpus: spec.vcpus, memMib: spec.memMib }
      : {
          vcpus: recorded.usage.vcpus,
          memMib: recorded.usage.mem_mib,
          diskGib: recorded.usage.disk_gib,
        };
  const state = badgeState(
    String(row.state),
    row.ended_at,
    recorded?.usage.last_state ?? null,
    recorded?.usage.gone_ms ?? null,
  );
  let costUsd: number;
  if (recorded !== null) {
    costUsd = windowUsage(recorded.usage, recorded.runs, { fromMs: 0, toMs: nowMs, nowMs }).costUsd;
  } else {
    // Not looked at yet: priced as running since it was made, as the daily stop does.
    const created = Date.parse(row.created_at);
    const spanMs = Number.isFinite(created) ? Math.max(0, nowMs - created) : 0;
    costUsd = boxCostUsd(shape, { runningMs: spanMs, existingMs: spanMs });
  }
  const hourlyUsd =
    state === "deleted"
      ? 0
      : state === "asleep"
        ? diskHourlyUsd(shape)
        : runningHourlyUsd(shape) + diskHourlyUsd(shape);
  return {
    box: row.box_name,
    vcpus: shape.vcpus,
    memMib: shape.memMib,
    state,
    costUsd,
    hourlyUsd,
    observedAt: recorded?.usage.last_seen_ms ?? null,
  } satisfies NukoBoxSummary;
});

/** The WebSocket handler for box badges. */
export const nukoBoxRpcHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    [NUKO_BOX_WS_METHODS.forEnvironment]: (input: NukoBoxForEnvironmentInput) =>
      boxSummaryFor(sql, input.environmentId).pipe(
        Effect.mapError((error) => new NukoBoxError({ message: error.message })),
      ),
  };
});
