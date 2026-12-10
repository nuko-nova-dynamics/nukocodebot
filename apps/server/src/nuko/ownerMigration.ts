import type { ServerSettings } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

// Until nukoOwner existed, Nuko was Julio's alone, so an install with threads from before then
// is his: it gets Julio once, on its first settings load. Any thread counts, not only Bots, since
// workers on Julio's other machines see Bot tools too. A fresh install has none and stays unset,
// without a settings write. nukoOwnerMigrated keeps a later reset from bringing Julio back.
const NUKO_OWNER_SETTING_ADDED_AT = "2026-12-10T00:00:00.000Z";

/** Whether this install has threads from before the owner setting; undefined if unknown. */
export const nukoInstalledBeforeOwner = Effect.fn("NukoOwner.installedBeforeOwner")(
  function* (sql: SqlClient.SqlClient) {
    const current = yield* sql<{ readonly found: number }>`
      SELECT 1 AS found FROM orchestration_v2_projection_threads
      WHERE created_at < ${NUKO_OWNER_SETTING_ADDED_AT}
      LIMIT 1
    `;
    if (current.length > 0) return true;
    // A V1 install upgrading straight to this version still has its threads in projection_threads:
    // the legacy shell import copies them over only after settings load.
    const legacyTable = yield* sql<{ readonly found: number }>`
      SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'projection_threads'
    `;
    if (legacyTable.length === 0) return false;
    const legacy = yield* sql<{ readonly found: number }>`
      SELECT 1 AS found FROM projection_threads
      WHERE created_at < ${NUKO_OWNER_SETTING_ADDED_AT}
      LIMIT 1
    `;
    return legacy.length > 0;
  },
  NodeSqliteClient.readOnly,
  Effect.catchCause((cause) =>
    Effect.logWarning("could not check for threads from before the Nuko owner setting", {
      cause,
    }).pipe(Effect.as<boolean | undefined>(undefined)),
  ),
);

export const nukoMigrateOwner = (
  settings: ServerSettings,
  installedBefore: boolean | undefined,
): ServerSettings =>
  settings.nukoOwnerMigrated || installedBefore !== true || settings.nukoOwner.name !== ""
    ? settings
    : { ...settings, nukoOwner: { name: "Julio", pronouns: "he" }, nukoOwnerMigrated: true };
