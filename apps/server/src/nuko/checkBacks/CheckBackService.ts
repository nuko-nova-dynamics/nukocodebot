import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParkedFiber } from "../../serverActivation.ts";
import { nukoClip } from "../botChat/clip.ts";
import { maskSecretsIn } from "../memory/secrets.ts";
import { NukoRestartPause } from "../restartPause.ts";
import { deliverNukoBotWake } from "../wakeDelivery.ts";
import {
  CHECK_BACK_LATE_THRESHOLD_MS,
  type CheckBackRecord,
  claimCheckBack,
  ensureCheckBacksTable,
  finishCheckBack,
  listDueOrStartingCheckBacks,
} from "./store.ts";

const CHECK_BACK_POLL_INTERVAL = "30 seconds";

export class CheckBackService extends Context.Service<
  CheckBackService,
  {
    readonly pollDue: () => Effect.Effect<void>;
  }
>()("t3/nuko/checkBacks/CheckBackService") {}

const formatCheckBackWakeText = (row: CheckBackRecord, nowMs: number): string => {
  const scheduledMs = Date.parse(row.runAt);
  const lateMs = Number.isNaN(scheduledMs) ? 0 : nowMs - scheduledMs;
  const lateLine =
    lateMs > CHECK_BACK_LATE_THRESHOLD_MS
      ? `Late wake: this check-back was scheduled for ${row.runAt} (about ${Math.round(lateMs / 60_000)} minutes ago, likely while the server was offline or paused).`
      : null;
  const safeNote = maskSecretsIn(nukoClip(row.note, 500)).text;
  return [
    `Scheduled check-back (${row.checkBackId}, set by ${row.setBy} at ${row.createdAt}).`,
    ...(lateLine === null ? [] : [lateLine]),
    `Note: ${safeNote}`,
  ].join("\n");
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const restartPaused = yield* NukoRestartPause;
  yield* ensureCheckBacksTable(sql);
  const lock = yield* Semaphore.make(1);

  const deliverOne = Effect.fn("CheckBackService.deliverOne")(function* (
    row: CheckBackRecord,
    nowIso: string,
    nowMs: number,
  ) {
    const text = formatCheckBackWakeText(row, nowMs);
    const outcome = yield* deliverNukoBotWake({
      projections,
      threads,
      botThreadId: row.botThreadId,
      wakeId: row.wakeId,
      text,
      summary: `Check-back: ${row.note}`,
      outcome: "completed",
      checkExistingFirst: true,
    });
    if (outcome === "sent" || outcome === "dropped") {
      yield* finishCheckBack(sql, row.checkBackId, outcome, nowIso).pipe(Effect.ignore);
    }
  });

  const pollDue = Effect.fn("CheckBackService.pollDue")(
    function* () {
      if (yield* restartPaused) return;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const nowMs = DateTime.toEpochMillis(now);
      const rows = yield* listDueOrStartingCheckBacks(sql, nowIso);
      for (const row of rows) {
        if (row.state === "scheduled") {
          const claimed = yield* claimCheckBack(sql, row.checkBackId, nowIso);
          if (!claimed) continue;
        }
        yield* deliverOne(row, nowIso, nowMs);
      }
    },
    (effect) =>
      lock
        .withPermits(1)(effect)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Nuko check-backs could not poll", { cause }),
          ),
        ),
  );

  return CheckBackService.of({ pollDue });
});

export const layer = Layer.effect(CheckBackService, make);

export const daemon = Layer.effectDiscard(
  CheckBackService.pipe(
    Effect.flatMap((service) =>
      forkParkedFiber(
        service.pollDue().pipe(Effect.repeat(Schedule.spaced(CHECK_BACK_POLL_INTERVAL))),
      ),
    ),
  ),
);
