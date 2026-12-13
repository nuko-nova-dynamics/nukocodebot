import type { ServerSettings } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as SqlClient from "effect/sql/SqlClient";

import { serializeNote } from "../bots/botNotes.ts";
import {
  nukoServiceAccountsPath,
  SERVICE_ACCOUNTS_DEFAULT_SUMMARY,
  SERVICE_ACCOUNTS_DEFAULT_TITLE,
  SERVICE_ACCOUNTS_NOTE_SLUG,
} from "./serviceAccounts.ts";

// Until nukoOwner existed, Nuko was Julio's alone, so an install with threads from before then
// is his: it gets Julio once, on its first settings load. Any thread counts, not only Bots, since
// workers on Julio's other machines see Bot tools too. A fresh install has none and stays unset,
// without a settings write. nukoOwnerMigrated keeps a later reset from bringing Julio back.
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

export const nukoMigrateOwner = (
  settings: ServerSettings,
  installedBefore: boolean | undefined,
): ServerSettings => {
  if (settings.nukoOwnerMigrated) {
    // An install the earlier migration already gave Julio has no zone saved. Backfill his
    // Miami zone once, without touching the saved identity.
    const owner = settings.nukoOwner;
    return owner.name === "Julio" &&
      owner.pronouns === "he" &&
      (owner.timeZone === undefined || owner.timeZone === "")
      ? { ...settings, nukoOwner: { ...owner, timeZone: "America/New_York" } }
      : settings;
  }
  return installedBefore !== true || settings.nukoOwner.name !== ""
    ? settings
    : {
        ...settings,
        nukoOwner: { name: "Julio", pronouns: "he", timeZone: "America/New_York" },
        nukoOwnerMigrated: true,
      };
};

// An install from before nukoOwner gets Julio's built-in machine names (nukoLegacyMachinesMigrated)
// and service accounts note (nukoLegacyInfraMigrated) once each, even after the owner migration.
// A failed note write keeps the names saved and retries the note on a later start.

/** The machine names memory scope knew before nukoKnownMachines existed. */
export const NUKO_LEGACY_KNOWN_MACHINES: ReadonlyArray<string> = [
  "oled",
  "buypower",
  "vostro",
  "hermes-home",
  "hopper",
  "old mac",
];

/** The built-in `service-accounts` note body from before nukoOwner, verified Dec 7, 2026. */
export const NUKO_LEGACY_SERVICE_ACCOUNTS_BODY = `# Service Accounts and Browsers

Check this shared list before any browser or desktop work, and update it with \`t3_bot_note_write\` (\`slug: "${SERVICE_ACCOUNTS_NOTE_SLUG}"\`) when Julio corrects a mapping. Keep one row per service/account with columns: Service | Account | Machine | Browser / Profile | Notes. Never store secrets or credentials here.

| Service | Account | Machine | Browser / Profile | Notes |
| --- | --- | --- | --- | --- |
| Clerk | Miami Web AI (MWA) | OLED | Ardia | JWC app (Jesus Worship Center); ops@ Chrome is not signed in to dashboard.clerk.com (Julio, Dec 7, 2026). |
| Google, YouTube, Gmail | ops@miamiweb.ai | OLED | ops@ Chrome profile | Match by extensionInstanceId and its ops@ Gmail tab; never select by a bare browser ID. |
`;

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

/** Writes the legacy note when this install has no `service-accounts` note yet. */
export const nukoWriteLegacyServiceAccountsNote = Effect.fn(
  "NukoOwner.writeLegacyServiceAccountsNote",
)(function* (baseDir: string) {
  const path = yield* Path.Path;
  yield* nukoWriteNewFile(
    nukoServiceAccountsPath(path, baseDir),
    serializeNote({
      title: SERVICE_ACCOUNTS_DEFAULT_TITLE,
      summary: SERVICE_ACCOUNTS_DEFAULT_SUMMARY,
      body: NUKO_LEGACY_SERVICE_ACCOUNTS_BODY,
    }),
    `.${SERVICE_ACCOUNTS_NOTE_SLUG}-`,
  );
});

/** Julio's machine names, unless the install already lists its own, and the flag set. */
export const nukoMigrateLegacyMachines = (settings: ServerSettings): ServerSettings => ({
  ...settings,
  nukoKnownMachines:
    settings.nukoKnownMachines.length === 0
      ? NUKO_LEGACY_KNOWN_MACHINES
      : settings.nukoKnownMachines,
  nukoLegacyMachinesMigrated: true,
});

/** Settings once the legacy note is in place. */
export const nukoMarkLegacyNoteMigrated = (settings: ServerSettings): ServerSettings => ({
  ...settings,
  nukoLegacyInfraMigrated: true,
});
