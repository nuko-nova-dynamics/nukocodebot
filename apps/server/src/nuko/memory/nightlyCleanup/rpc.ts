import {
  NukoRsiError,
  type NukoRsiMemoryCleanupLog,
  type NukoRsiUndoMemoryCleanupResult,
} from "@t3tools/contracts/nuko/rsi";
import { botOfRecentCleanupKey } from "@t3tools/shared/nuko/memoryCleanup";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as BotMemory from "../BotMemory.ts";
import { configuredSettings } from "../config.ts";
import { undoCleanupRemoval } from "./stage.ts";
import { ensureCleanupTables, listCleanupEntries, listRecentCleanupEntries } from "./store.ts";

const failure = (message: string) => new NukoRsiError({ message });

/** nuko: The owner's RPCs for the nightly memory cleanup: read a night's log, undo one entry. */
export const memoryCleanupRpc = Effect.gen(function* () {
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const projection = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);

  const entriesOf = (db: SqlClient.SqlClient, nightKey: string) => {
    const bot = botOfRecentCleanupKey(nightKey);
    return bot === null ? listCleanupEntries(db, nightKey) : listRecentCleanupEntries(db, bot);
  };

  const log = (nightKey: string): Effect.Effect<NukoRsiMemoryCleanupLog, NukoRsiError> =>
    Option.isNone(sql)
      ? Effect.fail(failure("This server keeps no memory cleanup log."))
      : ensureCleanupTables(sql.value).pipe(
          Effect.andThen(entriesOf(sql.value, nightKey)),
          Effect.map((entries) => ({
            nightKey,
            entries: entries.map((entry) => ({
              id: entry.id,
              botThreadId: entry.botThreadId,
              botName: entry.botName,
              engine: entry.engine,
              memory: entry.memory,
              text: entry.text,
              reason: entry.reason,
              detail: entry.detail,
              keptText: entry.keptText,
              status: entry.status,
              error: entry.error,
              removedAt: entry.removedAt,
              restoredAt: entry.restoredAt,
            })),
          })),
          Effect.mapError(() => failure("The memory cleanup log could not be read.")),
        );

  const undo = (entryId: string): Effect.Effect<NukoRsiUndoMemoryCleanupResult, NukoRsiError> =>
    Option.isNone(sql) || Option.isNone(projection)
      ? Effect.fail(failure("This server cannot undo a memory cleanup."))
      : undoCleanupRemoval({
          sql: sql.value,
          memory: BotMemory.makeFromProjection(configuredSettings, projection.value),
          entryId,
        }).pipe(
          Effect.map((result) => ({
            result: result.kind,
            entryId,
            ...(result.kind === "unavailable" || result.kind === "busy"
              ? { message: result.message }
              : {}),
          })),
          Effect.mapError(() => failure("The memory cleanup entry could not be restored.")),
        );

  return { log, undo };
});
