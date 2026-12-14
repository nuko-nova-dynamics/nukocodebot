import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { InstaboxClientShape } from "./instabox.ts";
import { boxSpec } from "./limits.ts";
import type { BoxRow } from "./store.ts";
import { liveUsageBoxIds, recordGone, recordObservation } from "./usage.ts";

/**
 * The spend watcher: on only where `NUKO_BOX_SPEND_WATCHER` is `1` or `true`, one machine per org.
 * It lists every worker box in the org, whoever started it (Nuko on any device, the fleet script, the
 * Executor app), so the brief and the daily stop there see the whole org.
 */
export const boxSpendWatcherEnabled = (env: Readonly<Record<string, string | undefined>>) =>
  env.NUKO_BOX_SPEND_WATCHER === "1" || env.NUKO_BOX_SPEND_WATCHER?.toLowerCase() === "true";

/** What one look found. */
export interface ObserveResult {
  readonly seen: number;
  readonly gone: number;
}

/**
 * One look at every worker box in the org: one `instabox ls --meta role=nuko-worker`. A box
 * recorded before and missing from the listing is gone. A failed listing records nothing.
 */
export const observeOrg = Effect.fn("Nuko.boxObserveOrg")(function* (
  sql: SqlClient.SqlClient,
  instabox: Pick<InstaboxClientShape, "list">,
) {
  const boxes = yield* instabox.list({ role: "nuko-worker" });
  const atMs = yield* Clock.currentTimeMillis;
  const listed = new Set(boxes.map((box) => box.id));
  for (const box of boxes) yield* recordObservation(sql, box, atMs);
  let gone = 0;
  for (const boxId of yield* liveUsageBoxIds(sql))
    if (!listed.has(boxId)) {
      // This server's own box stops costing when its ledger saw it deleted.
      const deleted = yield* sql<{ readonly ended_at: string }>`
        SELECT ended_at FROM nuko_boxes WHERE box_id = ${boxId} AND ended_at IS NOT NULL
      `;
      const deletedMs = deleted[0] === undefined ? Number.NaN : Date.parse(deleted[0].ended_at);
      yield* recordGone(sql, boxId, atMs, Number.isFinite(deletedMs) ? deletedMs : undefined);
      gone++;
    }
  return { seen: boxes.length, gone } satisfies ObserveResult;
});

/**
 * One look at this server's own boxes: `instabox get` for each ledger box that still exists. A box
 * the ledger already deleted stops costing when it was deleted, without asking instabox.
 */
export const observeLedger = Effect.fn("Nuko.boxObserveLedger")(function* (
  sql: SqlClient.SqlClient,
  instabox: Pick<InstaboxClientShape, "get">,
) {
  const rows = yield* sql<
    Pick<BoxRow, "box_id" | "box_name" | "size" | "created_at" | "ended_at"> & {
      readonly seen: string | null;
    }
  >`
    SELECT b.box_id, b.box_name, b.size, b.created_at, b.ended_at, u.box_id AS seen
    FROM nuko_boxes b
    LEFT JOIN nuko_box_usage u ON u.box_id = b.box_id
    WHERE b.box_id IS NOT NULL
      AND ((u.box_id IS NULL AND b.ended_at IS NULL) OR (u.box_id IS NOT NULL AND u.gone_ms IS NULL))
  `;
  let seen = 0;
  let gone = 0;
  for (const row of rows) {
    const boxId = row.box_id;
    if (boxId === null) continue;
    if (row.ended_at !== null) {
      const endedMs = Date.parse(row.ended_at);
      const atMs = yield* Clock.currentTimeMillis;
      yield* recordGone(sql, boxId, atMs, Number.isFinite(endedMs) ? endedMs : undefined);
      gone++;
      continue;
    }
    // One box that cannot be read now is read at the next look.
    const box = yield* instabox.get(boxId).pipe(Effect.option);
    if (box._tag === "None") continue;
    const atMs = yield* Clock.currentTimeMillis;
    if (box.value === null && row.seen !== null) {
      yield* recordGone(sql, boxId, atMs);
      gone++;
    } else if (box.value === null) {
      // Gone before any look: recorded from the ledger, so it is not asked about again.
      yield* recordObservation(
        sql,
        {
          id: boxId,
          name: row.box_name,
          state: "deleted",
          vcpus: row.size,
          memMib: boxSpec(row.size).memMib,
          metadata: {},
          createdAt: row.created_at,
        },
        atMs,
        { synthetic: true },
      );
      gone++;
    } else {
      yield* recordObservation(sql, box.value, atMs);
      seen++;
    }
  }
  return { seen, gone } satisfies ObserveResult;
});
