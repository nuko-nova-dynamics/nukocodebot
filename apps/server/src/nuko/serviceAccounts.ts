import { BOT_FILE_MAX_CHARS, type BotNote, type BotNoteSummary } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { parseNote, serializeNote } from "../bots/botNotes.ts";
import * as ServerConfig from "../config.ts";
import { holdsSecret } from "./memory/secrets.ts";

export const SERVICE_ACCOUNTS_NOTE_SLUG = "service-accounts";
const SERVICE_ACCOUNTS_DEFAULT_TITLE = "Service Accounts and Browsers";
const SERVICE_ACCOUNTS_DEFAULT_SUMMARY =
  "Shared map of service -> account -> machine -> browser/profile; check before browser or desktop work and update on corrections.";

/**
 * Shared service-to-account-to-browser map read by every Bot before browser or desktop work.
 * Seeded only with mappings verified from the Dec 7, 2026 JWC Bot incident thread.
 */
export const NUKO_DEFAULT_SERVICE_ACCOUNTS_BODY = `# Service Accounts and Browsers

Check this shared list before any browser or desktop work, and update it with \`t3_bot_note_write\` (\`slug: "${SERVICE_ACCOUNTS_NOTE_SLUG}"\`) when Julio corrects a mapping. Keep one row per service/account with columns: Service | Account | Machine | Browser / Profile | Notes. Never store secrets or credentials here.

| Service | Account | Machine | Browser / Profile | Notes |
| --- | --- | --- | --- | --- |
| Clerk | Miami Web AI (MWA) | OLED | Ardia | JWC app (Jesus Worship Center); ops@ Chrome is not signed in to dashboard.clerk.com (Julio, Dec 7, 2026). |
| Google, YouTube, Gmail | ops@miamiweb.ai | OLED | ops@ Chrome profile | Match by extensionInstanceId and its ops@ Gmail tab; never select by a bare browser ID. |
`;

const NUKO_DEFAULT_SERVICE_ACCOUNTS_NOTE: BotNote = {
  slug: SERVICE_ACCOUNTS_NOTE_SLUG,
  title: SERVICE_ACCOUNTS_DEFAULT_TITLE,
  summary: SERVICE_ACCOUNTS_DEFAULT_SUMMARY,
  body: NUKO_DEFAULT_SERVICE_ACCOUNTS_BODY,
  updatedAt: DateTime.formatIso(DateTime.makeUnsafe(0)),
};

export interface ServiceAccountMapping {
  readonly service: string;
  readonly services: ReadonlyArray<string>;
  readonly account: string;
  readonly machine: string;
  readonly browser: string;
  readonly notes: string;
}

const stripInlineCode = (cell: string): string =>
  cell.replace(/`/gu, "").replace(/\s+/gu, " ").trim();

const splitListTerms = (value: string): ReadonlyArray<string> =>
  value
    .split(/(?:,|\/|\band\b|&)/iu)
    .map((part) => part.trim())
    .filter((part) => part !== "");

const isSeparatorRow = (cells: ReadonlyArray<string>): boolean =>
  cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/u.test(cell.trim()));

/** Parses the structured Markdown table in the shared `service-accounts` note. */
export function parseServiceAccountMappings(body: string): ReadonlyArray<ServiceAccountMapping> {
  const rows: ServiceAccountMapping[] = [];
  for (const rawLine of body.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line.startsWith("|") || !line.endsWith("|")) continue;
    const cells = line
      .slice(1, -1)
      .split("|")
      .map((cell) => stripInlineCode(cell));
    if (cells.length < 4 || isSeparatorRow(cells)) continue;
    const first = (cells[0] ?? "").toLowerCase();
    const second = (cells[1] ?? "").toLowerCase();
    if (first === "service" && second === "account") continue;
    const service = cells[0] ?? "";
    const account = cells[1] ?? "";
    const machine = cells[2] ?? "";
    const browser = cells[3] ?? "";
    const notes = cells.slice(4).join(" | ").trim();
    if (service === "" || browser === "") continue;
    rows.push({
      service,
      services: splitListTerms(service),
      account,
      machine,
      browser,
      notes,
    });
  }
  return rows;
}

let cachedMappings: ReadonlyArray<ServiceAccountMapping> = parseServiceAccountMappings(
  NUKO_DEFAULT_SERVICE_ACCOUNTS_BODY,
);

/** Latest parsed shared service-account mappings (falls back to the verified seed). */
export function cachedServiceAccountMappings(): ReadonlyArray<ServiceAccountMapping> {
  return cachedMappings;
}

export function resetServiceAccountMappingsCacheForTest(): void {
  cachedMappings = parseServiceAccountMappings(NUKO_DEFAULT_SERVICE_ACCOUNTS_BODY);
}

const nukoServiceAccountsPath = (path: Path.Path, baseDir: string) =>
  path.join(path.resolve(baseDir, "bots"), "_shared", "notes", `${SERVICE_ACCOUNTS_NOTE_SLUG}.md`);

const writeLock = Semaphore.makeUnsafe(1);

/** Reads the shared `service-accounts` note, falling back to the verified seeded default. */
export const nukoReadServiceAccountsNote = Effect.fn("Nuko.readServiceAccountsNote")(function* () {
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  if (Option.isNone(config) || Option.isNone(fileSystem) || Option.isNone(path)) {
    return NUKO_DEFAULT_SERVICE_ACCOUNTS_NOTE;
  }
  const target = nukoServiceAccountsPath(path.value, config.value.baseDir);
  const raw = yield* fileSystem.value.readFileString(target).pipe(Effect.orElseSucceed(() => null));
  if (raw === null) return NUKO_DEFAULT_SERVICE_ACCOUNTS_NOTE;
  const parsed = parseNote(SERVICE_ACCOUNTS_NOTE_SLUG, raw);
  const updatedAt = yield* fileSystem.value.stat(target).pipe(
    Effect.map((info) =>
      DateTime.formatIso(DateTime.makeUnsafe(Option.getOrElse(info.mtime, () => 0))),
    ),
    Effect.orElseSucceed(() => NUKO_DEFAULT_SERVICE_ACCOUNTS_NOTE.updatedAt),
  );
  cachedMappings = parseServiceAccountMappings(parsed.body);
  return {
    slug: SERVICE_ACCOUNTS_NOTE_SLUG,
    title: parsed.title,
    summary: parsed.summary || SERVICE_ACCOUNTS_DEFAULT_SUMMARY,
    body: parsed.body,
    updatedAt,
    ...(parsed.until === undefined ? {} : { until: parsed.until }),
  } satisfies BotNote;
});

/** Writes the shared `service-accounts` note for all Bots after rejecting secrets and oversized text. */
export const nukoWriteServiceAccountsNote = Effect.fn("Nuko.writeServiceAccountsNote")(
  function* (note: {
    readonly title: string;
    readonly summary: string;
    readonly body: string;
    readonly until?: string | null | undefined;
  }) {
    const serialized = serializeNote({
      title: note.title,
      summary: note.summary,
      body: note.body,
      until: note.until === null ? undefined : note.until,
    });
    if (serialized.length > BOT_FILE_MAX_CHARS) {
      return yield* Effect.fail("The shared service-accounts note is too large.");
    }
    if (holdsSecret(serialized)) {
      return yield* Effect.fail(
        "The shared service-accounts note cannot hold secrets or credentials.",
      );
    }
    const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
    const path = yield* Effect.serviceOption(Path.Path);
    if (Option.isNone(config) || Option.isNone(fileSystem) || Option.isNone(path)) {
      cachedMappings = parseServiceAccountMappings(note.body);
      return;
    }
    const target = nukoServiceAccountsPath(path.value, config.value.baseDir);
    yield* writeLock.withPermits(1)(
      fileSystem.value.makeDirectory(path.value.dirname(target), { recursive: true }).pipe(
        Effect.andThen(fileSystem.value.writeFileString(target, serialized)),
        Effect.mapError(() => "Could not save the shared service-accounts note."),
      ),
    );
    cachedMappings = parseServiceAccountMappings(note.body);
  },
);

/** Searches the shared `service-accounts` note using the same substring semantics as Bot notes. */
export const nukoSearchServiceAccountsNote = Effect.fn("Nuko.searchServiceAccountsNote")(function* (
  query: string,
) {
  const needle = query.trim().toLowerCase();
  if (needle === "") return null;
  const note = yield* nukoReadServiceAccountsNote();
  const lines = [note.title, note.summary, ...note.body.split(/\r?\n/u)];
  const hit = lines.find((line) => line.toLowerCase().includes(needle));
  if (hit === undefined) return null;
  const summary: BotNoteSummary & { readonly excerpt: string } = {
    slug: note.slug,
    title: note.title,
    summary: note.summary,
    updatedAt: note.updatedAt,
    ...(note.until === undefined ? {} : { until: note.until }),
    excerpt: hit.trim().slice(0, 200),
  };
  return summary;
});
