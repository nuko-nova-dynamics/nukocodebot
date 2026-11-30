import {
  globalIdleCompaction,
  ProviderInstanceId,
  resolveIdleCompaction,
  type RunId,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import type * as IdleCompactionService from "../orchestration-v2/IdleCompactionService.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";

const defaultClaude = ProviderInstanceId.make("claudeAgent");

function compactsBeforeExpiry(settings: ServerSettings, instanceId: ProviderInstanceId) {
  const instance = Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]
    : undefined;
  return (
    (instance === undefined ? instanceId === defaultClaude : instance.driver === "claudeAgent") &&
    resolveIdleCompaction(settings, instanceId) === "beforeCacheExpires"
  );
}

function turnedOn(previous: ServerSettings | undefined, next: ServerSettings) {
  return (
    (globalIdleCompaction(next) === "beforeCacheExpires" &&
      (previous === undefined || globalIdleCompaction(previous) !== "beforeCacheExpires")) ||
    [defaultClaude, ...Object.keys(next.providerInstances)].some((key) => {
      const id = ProviderInstanceId.make(key);
      return (
        compactsBeforeExpiry(next, id) &&
        (previous === undefined || !compactsBeforeExpiry(previous, id))
      );
    })
  );
}

export const startNukoIdleCompaction = Effect.fn("NukoIdleCompaction.start")(function* (
  service: Effect.Success<typeof IdleCompactionService.make>,
) {
  const arm = yield* service.start();
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettingsService;

  const sweep = Effect.fn("NukoIdleCompaction.sweep")(
    function* (current: ServerSettings) {
      yield* sql`
        CREATE INDEX IF NOT EXISTS nuko_idle_compaction_completed_at
        ON orchestration_v2_projection_runs (completed_at)
        WHERE status = 'completed'
      `;
      const now = yield* DateTime.now;
      const cutoff = DateTime.formatIso(DateTime.subtract(now, { hours: 1 }));
      const candidates = yield* sql<{
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly instanceId: ProviderInstanceId;
      }>`
        SELECT run.thread_id AS "threadId", run.run_id AS "runId",
               run.provider_instance_id AS "instanceId"
        FROM orchestration_v2_projection_runs AS run INDEXED BY nuko_idle_compaction_completed_at
        JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = run.thread_id
        JOIN orchestration_v2_projection_provider_threads AS provider
          ON provider.provider_thread_id = thread.active_provider_thread_id
         AND provider.provider_thread_id = run.provider_thread_id
        WHERE run.status = 'completed' AND run.completed_at >= ${cutoff}
          AND provider.driver = 'claudeAgent'
          AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
          AND json_extract(thread.payload_json, '$.settledAt') IS NULL
          AND json_extract(thread.payload_json, '$.settledOverride') IS NOT 'settled'
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs AS newer
            WHERE newer.thread_id = run.thread_id AND newer.ordinal > run.ordinal
              AND (newer.status <> 'cancelled'
                OR json_extract(newer.payload_json, '$.startedAt') IS NOT NULL)
          )
      `;
      yield* Effect.forEach(
        candidates,
        ({ threadId, runId, instanceId }) =>
          compactsBeforeExpiry(current, instanceId) ? arm(threadId, runId) : Effect.void,
        { discard: true },
      );
    },
    Effect.catch((cause) => Effect.logWarning("idle compaction recovery sweep failed", { cause })),
  );

  yield* forkParked(
    Effect.gen(function* () {
      const changes = yield* settings.subscribeChanges;
      let previous: ServerSettings | undefined;
      const initial = Stream.fromEffect(settings.getSettings).pipe(
        Stream.catch((cause) =>
          Stream.fromEffect(
            Effect.logWarning("idle compaction settings read failed", { cause }),
          ).pipe(Stream.drain),
        ),
      );
      yield* Stream.runForEach(Stream.concat(initial, changes), (current) => {
        const shouldSweep = turnedOn(previous, current);
        previous = current;
        return shouldSweep ? sweep(current) : Effect.void;
      });
    }),
  );
});
