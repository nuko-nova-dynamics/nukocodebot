import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParkedFiber } from "../../serverActivation.ts";
import { nukoClip } from "../botChat/clip.ts";
import { holdsSecret, maskSecretsIn } from "../memory/secrets.ts";
import { NukoRestartPause } from "../restartPause.ts";
import { deliverNukoBotWake } from "../wakeDelivery.ts";
import {
  cancelCheckBack,
  CHECK_BACK_LATE_THRESHOLD_MS,
  CHECK_BACK_MAX_DELAY_MS,
  CHECK_BACK_MIN_DELAY_MS,
  type CheckBackRecord,
  claimCheckBack,
  ensureCheckBacksTable,
  finishCheckBack,
  insertCheckBackIfUnderCap,
  listBotCheckBacks,
  listDueOrStartingCheckBacks,
  MAX_SCHEDULED_CHECK_BACKS_PER_BOT,
} from "./store.ts";

const CHECK_BACK_POLL_INTERVAL = "30 seconds";
const EXPLICIT_OFFSET = /(?:Z|[+-]\d{2}:\d{2})$/iu;

export class CheckBackError extends Schema.TaggedError<CheckBackError>()("NukoCheckBackError", {
  message: Schema.String,
}) {}

export interface ScheduleCheckBackInput {
  readonly botThreadId: ThreadId;
  readonly note: string;
  readonly delayMinutes?: number | undefined;
  readonly runAt?: string | undefined;
  readonly setBy: "julio" | "bot";
}

export class CheckBackService extends Context.Service<
  CheckBackService,
  {
    readonly list: (
      botThreadId: ThreadId,
      includeSettled?: boolean,
    ) => Effect.Effect<ReadonlyArray<CheckBackRecord>, CheckBackError>;
    readonly schedule: (input: ScheduleCheckBackInput) => Effect.Effect<
      {
        readonly checkBacks: ReadonlyArray<CheckBackRecord>;
        readonly checkBackId: string;
      },
      CheckBackError
    >;
    readonly cancel: (
      botThreadId: ThreadId,
      checkBackId: string,
    ) => Effect.Effect<
      {
        readonly checkBacks: ReadonlyArray<CheckBackRecord>;
        readonly checkBackId: string;
      },
      CheckBackError
    >;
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

  const fail = (message: string) => new CheckBackError({ message });
  const storageFail = () => fail("Check-backs could not be read or saved.");

  const list: CheckBackService["Service"]["list"] = Effect.fn("CheckBackService.list")(function* (
    botThreadId: ThreadId,
    includeSettled = false,
  ) {
    return yield* listBotCheckBacks(sql, botThreadId, includeSettled).pipe(
      Effect.mapError(storageFail),
    );
  });

  const cancel: CheckBackService["Service"]["cancel"] = Effect.fn("CheckBackService.cancel")(
    function* (botThreadId: ThreadId, checkBackId: string) {
      if (checkBackId.trim() === "") return yield* fail("cancel requires checkBackId.");
      const cancelled = yield* cancelCheckBack(sql, botThreadId, checkBackId).pipe(
        Effect.mapError(storageFail),
      );
      if (!cancelled) return yield* fail(`No scheduled check-back ${checkBackId} found.`);
      const checkBacks = yield* list(botThreadId);
      return { checkBacks, checkBackId };
    },
    (effect) => lock.withPermits(1)(effect),
  );

  const schedule: CheckBackService["Service"]["schedule"] = Effect.fn("CheckBackService.schedule")(
    function* (input) {
      if (holdsSecret(input.note)) {
        return yield* fail("Check-back notes must not contain secrets or credentials.");
      }
      if (
        (input.delayMinutes === undefined && input.runAt === undefined) ||
        (input.delayMinutes !== undefined && input.runAt !== undefined)
      ) {
        return yield* fail("schedule requires exactly one of delayMinutes or runAt.");
      }
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const nowIso = DateTime.formatIso(now);

      let targetMs: number;
      if (input.delayMinutes !== undefined) {
        targetMs = nowMs + input.delayMinutes * 60_000;
      } else {
        if (!EXPLICIT_OFFSET.test(input.runAt!)) {
          return yield* fail("runAt must include an explicit timezone offset (e.g. Z or -05:00).");
        }
        targetMs = Date.parse(input.runAt!);
        if (Number.isNaN(targetMs)) {
          return yield* fail("runAt must be a valid ISO-8601 timestamp.");
        }
      }
      const deltaMs = targetMs - nowMs;
      if (deltaMs < CHECK_BACK_MIN_DELAY_MS || deltaMs > CHECK_BACK_MAX_DELAY_MS) {
        return yield* fail("Check-back time must be between 1 minute and 90 days from now.");
      }

      const uuid = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
        Effect.provide(SecureRandom.layerWebCrypto),
      );
      const checkBackId = `cb_${uuid.slice(0, 8)}`;
      const wakeId = `nuko:checkback:${checkBackId}`;
      const runAt = DateTime.formatIso(DateTime.makeUnsafe(targetMs));

      const inserted = yield* insertCheckBackIfUnderCap(sql, {
        checkBackId,
        botThreadId: input.botThreadId,
        runAt,
        note: nukoClip(input.note, 500),
        setBy: input.setBy,
        createdAt: nowIso,
        wakeId,
      }).pipe(Effect.mapError(storageFail));
      if (!inserted) {
        return yield* fail(
          `At most ${MAX_SCHEDULED_CHECK_BACKS_PER_BOT} scheduled check-backs per Bot. Cancel one first.`,
        );
      }

      const checkBacks = yield* list(input.botThreadId);
      return { checkBacks, checkBackId };
    },
  );

  return CheckBackService.of({ list, schedule, cancel, pollDue });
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
