import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { MemoryConfig } from "./config.ts";
import { invalidateTurnRecallCache } from "./engines.ts";
import { type MemoryUnavailable, retain } from "./hindsight.ts";
import { MemoryServiceUnreachable } from "./http.ts";
import { makeOutboxes } from "./outbox.ts";

const QueuedSave = Schema.Struct({
  id: Schema.String,
  bot: ThreadId,
  document: Schema.String,
  content: Schema.String,
  until: Schema.optional(Schema.String),
  at: Schema.String,
});
type QueuedSave = typeof QueuedSave.Type;

const NO_BOT_WAITS_FOR_IT_MS = 300_000;

const isUnreachable = Schema.is(MemoryServiceUnreachable);
const cannotEverTakeIt = ({ cause }: MemoryUnavailable) =>
  isUnreachable(cause) && cause.refused === true;

const makeSaveQueue = (config: MemoryConfig) =>
  makeOutboxes({
    engine: "Hindsight",
    destination: config.url.href,
    limit: 200,
    batchSize: 1,
    isItem: Schema.is(QueuedSave),
    send: (bank: string, [save]: ReadonlyArray<QueuedSave>) =>
      save === undefined
        ? Effect.void
        : retain(
            config,
            bank,
            save.content,
            save.document,
            save.until,
            save.at,
            NO_BOT_WAITS_FOR_IT_MS,
          ).pipe(
            Effect.andThen(
              Effect.sync(() =>
                invalidateTurnRecallCache(save.bot, bank === config.shared ? "shared" : "own"),
              ),
            ),
            Effect.catchIf(cannotEverTakeIt, () =>
              Effect.logWarning("Hindsight refused a queued memory save, so it was dropped."),
            ),
          ),
  });

const queues = new WeakMap<MemoryConfig, ReturnType<typeof makeSaveQueue>>();
export const hindsightSaveQueue = (config: MemoryConfig) => {
  const queue = queues.get(config) ?? makeSaveQueue(config);
  queues.set(config, queue);
  return queue;
};

export const retainOrQueue = Effect.fn("Hindsight.retainOrQueue")(function* (
  config: MemoryConfig,
  bank: string,
  save: Pick<QueuedSave, "bot" | "document" | "content"> & {
    readonly saveId: string | undefined;
    readonly until: string | undefined;
    readonly occurredAt: string | undefined;
  },
) {
  const { bot, document, content, saveId, until, occurredAt } = save;
  const queueIt = Effect.fnUntraced(function* (unavailable: MemoryUnavailable) {
    if (cannotEverTakeIt(unavailable)) return yield* unavailable;
    const now = yield* DateTime.now;
    const idTheQueueHasNotSeen =
      saveId === undefined ? `${document}@${DateTime.toEpochMillis(now)}` : document;
    const queued = yield* hindsightSaveQueue(config).stage(bank, [
      {
        id: idTheQueueHasNotSeen,
        bot,
        document,
        content,
        ...(until === undefined ? {} : { until }),
        at: occurredAt ?? DateTime.formatIso(now),
      },
    ]);
    if (!queued) return yield* unavailable;
  });
  yield* retain(config, bank, content, document, until, occurredAt).pipe(Effect.catch(queueIt));
});
