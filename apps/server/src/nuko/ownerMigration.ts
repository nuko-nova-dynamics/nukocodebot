import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as SqlClient from "effect/sql/SqlClient";

// Threads from before this date mean the install predates the owner setting.
const NUKO_OWNER_SETTING_ADDED_AT = "2026-12-10T00:00:00.000Z";

/**
 * Whether this install has threads from before the owner setting; undefined if unknown. A
 * provider-history import keeps its original creation date, so imported threads (`v1_import`
 * provenance in the payload) never count: a fresh install that imports old threads is not legacy.
 */
export const nukoInstalledBeforeOwner = Effect.fn("NukoOwner.installedBeforeOwner")(
  function* (sql: SqlClient.SqlClient) {
    const current = yield* sql<{ readonly found: number }>`
      SELECT 1 AS found FROM orchestration_v2_projection_threads
      WHERE created_at < ${NUKO_OWNER_SETTING_ADDED_AT}
        AND COALESCE(json_extract(payload_json, '$.historyOrigin'), '') <> 'v1_import'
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

/**
 * Writes `contents` to `target` unless a file is already there. The whole text goes to an
 * owner-only temp file in the same folder first and is hard-linked into place, which fails when
 * the target exists, so a file written meanwhile is never replaced and no reader sees a partial
 * one. An interrupted write leaves only the temp folder.
 */
export const nukoWriteNewFile = Effect.fn("Nuko.writeNewFile")(function* (
  target: string,
  contents: string,
  tempPrefix: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (yield* fs.exists(target)) return;
  const directory = path.dirname(target);
  yield* fs.makeDirectory(directory, { recursive: true });
  const tempDir = yield* fs.makeTempDirectory({ directory, prefix: tempPrefix });
  const temp = path.join(tempDir, "file.tmp");
  yield* Effect.gen(function* () {
    yield* fs.writeFileString(temp, contents, { flag: "wx", mode: 0o600 });
    yield* fs.chmod(temp, 0o600);
    yield* fs.link(temp, target).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        () => Effect.void,
      ),
    );
  }).pipe(Effect.ensuring(fs.remove(tempDir, { recursive: true }).pipe(Effect.ignore)));
});
