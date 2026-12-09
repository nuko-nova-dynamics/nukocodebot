import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { ensureUsageTables, readSpend } from "./usage.ts";
import { boxSpendWatcherEnabled } from "./watcher.ts";

/** Julio is in Miami: the brief's "yesterday" is a Miami day. */
const BRIEF_TIME_ZONE = "America/New_York";

/** The morning brief's box line: yesterday's worker boxes, their running hours and dollars. */
export interface BoxSpendFacts {
  readonly boxes: number;
  readonly boxHours: number;
  readonly usd: number;
}

/** Yesterday in Miami, as `[from, to)` epoch milliseconds. */
export const miamiYesterday = (nowMs: number) => {
  const today = DateTime.startOf(
    DateTime.makeZonedUnsafe(nowMs, { timeZone: BRIEF_TIME_ZONE }),
    "day",
  );
  return {
    fromMs: DateTime.toEpochMillis(DateTime.subtract(today, { days: 1 })),
    toMs: DateTime.toEpochMillis(today),
  };
};

/**
 * Yesterday's box spend from the recorded looks: every worker box in the org where the spend
 * watcher runs, else this server's own boxes. Null when no box existed yesterday.
 */
export const readYesterdayBoxSpend = Effect.fn("Nuko.boxReadYesterdaySpend")(function* (
  sql: SqlClient.SqlClient,
  nowMs: number,
  orgWide = boxSpendWatcherEnabled(process.env),
) {
  yield* ensureUsageTables(sql);
  const spend = yield* readSpend(sql, { ...miamiYesterday(nowMs), nowMs }, orgWide);
  if (spend.boxes === 0) return null;
  return {
    boxes: spend.boxes,
    boxHours: spend.runningHours,
    usd: spend.usd,
  } satisfies BoxSpendFacts;
});

/** How the box line starts, so the brief's sender can find it in the run's facts. */
export const BOX_SPEND_PREFIX = "Boxes yesterday: ";

/** "Boxes yesterday: 5 boxes, 7.2 box-hours, $0.26.", or null when there is nothing to say. */
export const boxSpendLine = (facts: BoxSpendFacts | null | undefined) => {
  if (facts === null || facts === undefined || facts.boxes === 0) return null;
  const hours = facts.boxHours.toFixed(1);
  const usd = facts.usd.toFixed(2);
  if (hours === "0.0" && usd === "0.00") return null;
  return `${BOX_SPEND_PREFIX}${facts.boxes} ${facts.boxes === 1 ? "box" : "boxes"}, ${hours} box-hours, $${usd}.`;
};
