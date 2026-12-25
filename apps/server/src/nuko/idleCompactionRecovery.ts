import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  globalIdleCompaction,
  resolveIdleCompaction,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import type * as IdleCompactionService from "../orchestration-v2/IdleCompactionService.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ensureCompactionStateTable } from "./botCompaction.ts";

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
      yield* ensureCompactionStateTable(sql);
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const cutoff = DateTime.formatIso(DateTime.subtract(now, { hours: 1 }));
      yield* sql`
        DELETE FROM nuko_compaction_state
        WHERE last_known_end_ms IS NOT NULL AND last_known_end_ms <= ${nowMs}
      `;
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
      // Also recover Bot threads whose pre-compaction flush failed, was interrupted, or completed
      // without a cache expiry while their pre-flush prompt cache window is still warm.
      const postFlushCandidates = yield* sql<{
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly instanceId: ProviderInstanceId;
      }>`
        SELECT run.thread_id AS "threadId", run.run_id AS "runId",
               run.provider_instance_id AS "instanceId"
        FROM nuko_compaction_state AS state
        JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = state.thread_id
        JOIN orchestration_v2_projection_runs AS run ON run.thread_id = state.thread_id
        JOIN orchestration_v2_projection_provider_threads AS provider
          ON provider.provider_thread_id = thread.active_provider_thread_id
         AND provider.provider_thread_id = run.provider_thread_id
        WHERE (state.flushed_for_spell = 1 OR state.pending_flush_message_id IS NOT NULL)
          AND state.last_known_end_ms > ${nowMs}
          AND run.status IN ('completed', 'failed', 'cancelled', 'interrupted')
          AND (run.status <> 'cancelled'
            OR json_extract(run.payload_json, '$.startedAt') IS NOT NULL)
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
      const byThread = new Map<
        ThreadId,
        {
          readonly threadId: ThreadId;
          readonly runId: RunId;
          readonly instanceId: ProviderInstanceId;
        }
      >();
      for (const candidate of [...candidates, ...postFlushCandidates]) {
        byThread.set(candidate.threadId, candidate);
      }
      yield* Effect.forEach(
        byThread.values(),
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
