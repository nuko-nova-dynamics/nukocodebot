// oxlint-disable effecttsgo/node-builtin-import -- Synchronous SHA-256 hashing for content-addressed mail extraction cache.
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as SqlClient from "effect/sql/SqlClient";

import { maskSecretsIn } from "../memory/secrets.ts";
import { ownerWords } from "../owner.ts";
import { recordOrEmpty } from "../records.ts";
import type { BehestAccess } from "../watchers/sources.ts";

class BehestReadError extends Schema.TaggedError<BehestReadError>()("BehestReadError", {
  message: Schema.String,
  status: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {}

const threadGone = (error: BehestReadError) => error.status === 404;

const LOOKBACK_DAYS = 14;
const PAGE = 25;
/** At most this many pages of sent threads a brief; the brief says when it stopped short. */
const MAX_PAGES = 4;
const MESSAGE_MAX_CHARS = 600;
/** The newest messages of a thread; a long thread's older ones add little to a promise. */
const THREAD_MAX_MESSAGES = 12;
/** All mail text a brief reads, so long threads never crowd the model's context. */
const MAIL_MAX_CHARS = 40_000;
const MAX_EVENTS = 50;
/** Behest's mail search can take minutes; a brief waits this long at most, the last minute for reading threads. */
const DEADLINE_SECONDS = 240;
const SEARCH_SECONDS = 180;
const REQUEST_SECONDS = 20;
/** Names on one message; a long reply-all list adds little to who a promise was made to. */
const RECIPIENTS_MAX_CHARS = 300;

export interface SentMailMessage {
  readonly from: string;
  /** Names and addresses it went to. */
  readonly to: string;
  readonly sentByOwner: boolean;
  readonly at: string;
  readonly text: string;
}

/** One sent-mail thread as the brief reads it: who wrote to whom, what, and when. Bodies are clipped. */
export interface SentMailThread {
  readonly id: string;
  readonly subject: string;
  readonly messages: ReadonlyArray<SentMailMessage>;
}

export interface SentMail {
  readonly threads: ReadonlyArray<SentMailThread>;
  readonly events: ReadonlyArray<{ readonly title: string; readonly start: string }>;
  /** Why mail could not be read at all, for the brief's gap line. */
  readonly gap: string | null;
  /** What was read only in part, each for its own gap line. */
  readonly notes?: ReadonlyArray<string>;
}

/** Bump when the brief's mail promise-extraction rules change to auto-invalidate cached entries. */
export const BRIEF_MAIL_EXTRACTION_PROMPT_VERSION = "v1";
export const MAIL_CACHE_RETENTION_DAYS = 14;
const MAIL_CACHE_MAX_LOAD = 500;

export interface PendingBriefMailThreadRef {
  readonly threadId: string;
  readonly contentHash: string;
  readonly subject: string;
}

export interface BriefMailThreadExtraction {
  readonly threadId: string;
  readonly contentHash: string;
  readonly promptVersion: string;
  readonly subject: string;
  readonly promises: ReadonlyArray<string>;
  readonly unansweredAsks: ReadonlyArray<string>;
  readonly isSpamOrNoise: boolean;
  /**
   * Sorted digests of calendar events present when an empty/noise extraction was recorded.
   * If any listed event is later missing (e.g. canceled), the empty entry misses cache so any
   * promise it may have covered is re-evaluated.
   */
  readonly calendarEventKeys?: ReadonlyArray<string> | undefined;
  readonly updatedAt: string;
}

/** Deterministic, secret-free digest for a calendar event `(start, title)`. */
const briefCalendarEventKey = (event: { readonly title: string; readonly start: string }): string =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify({ start: event.start, title: event.title }))
    .digest("hex")
    .slice(0, 32);

/** Sorted, deduplicated calendar event digests for cache invalidation on cancellation. */
export const briefCalendarEventKeys = (
  events: ReadonlyArray<{ readonly title: string; readonly start: string }> | undefined,
): ReadonlyArray<string> => {
  if (events === undefined || events.length === 0) return [];
  return [...new Set(events.map(briefCalendarEventKey))].sort();
};

/** Composite lookup key matching SQLite's PRIMARY KEY (thread_id, content_hash). */
export const briefMailExtractionCacheKey = (threadId: string, contentHash: string): string =>
  `${threadId}\0${contentHash}`;

/**
 * Deterministic SHA-256 hash of a sent-mail thread's subject and messages. Any new message,
 * reply, edit, or subject change alters the hash and forces fresh extraction.
 */
export const hashSentMailThread = (thread: SentMailThread): string =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify({
        id: thread.id,
        subject: thread.subject,
        messages: thread.messages.map((message) => ({
          from: message.from,
          to: message.to,
          sentByOwner: message.sentByOwner,
          at: message.at,
          text: message.text,
        })),
      }),
    )
    .digest("hex");

/** Additive SQLite cache tables for content-addressed morning brief mail extractions and pending inputs. */
export const ensureBriefMailExtractionsTable = Effect.fn("Nuko.ensureBriefMailExtractionsTable")(
  function* (sql: SqlClient.SqlClient) {
    yield* sql`
      CREATE TABLE IF NOT EXISTS nuko_brief_mail_extractions (
        thread_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        prompt_version TEXT NOT NULL,
        subject TEXT NOT NULL,
        extracted_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (thread_id, content_hash)
      )
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS nuko_brief_mail_pending (
        occurrence_id TEXT PRIMARY KEY,
        threads_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `;
  },
);

/** Persists pending uncached mail thread refs and calendar event keys in SQLite keyed by occurrence. */
const serializePendingBriefMailPayload = (
  threads: ReadonlyArray<PendingBriefMailThreadRef>,
  calendarEventKeys?: ReadonlyArray<string>,
): string => {
  const sanitized = threads.map((item) => ({
    threadId: item.threadId,
    contentHash: item.contentHash,
    subject: maskSecretsIn(item.subject).text,
  }));
  const sortedCalendarKeys =
    calendarEventKeys === undefined || calendarEventKeys.length === 0
      ? []
      : [...new Set(calendarEventKeys)].sort();
  return JSON.stringify({
    threads: sanitized,
    calendarEventKeys: sortedCalendarKeys,
  });
};

const serializeBriefMailExtraction = (entry: BriefMailThreadExtraction): string => {
  const safePromises = entry.promises.map((line) => maskSecretsIn(line).text);
  const safeUnansweredAsks = entry.unansweredAsks.map((line) => maskSecretsIn(line).text);
  return JSON.stringify({
    promises: safePromises,
    unansweredAsks: safeUnansweredAsks,
    isSpamOrNoise: entry.isSpamOrNoise,
    ...(entry.calendarEventKeys === undefined
      ? {}
      : { calendarEventKeys: [...new Set(entry.calendarEventKeys)].sort() }),
  });
};

export const savePendingBriefMailThreads = Effect.fn("Nuko.savePendingBriefMailThreads")(function* (
  sql: SqlClient.SqlClient,
  occurrenceId: string,
  threads: ReadonlyArray<PendingBriefMailThreadRef>,
  createdAt?: string,
  calendarEventKeys?: ReadonlyArray<string>,
) {
  yield* ensureBriefMailExtractionsTable(sql);
  if (threads.length === 0) {
    yield* sql`DELETE FROM nuko_brief_mail_pending WHERE occurrence_id = ${occurrenceId}`;
    return;
  }
  const now = yield* DateTime.now;
  const stamp = createdAt ?? DateTime.formatIso(now);
  const cutoffIso = DateTime.formatIso(DateTime.subtract(now, { days: MAIL_CACHE_RETENTION_DAYS }));
  const payload = serializePendingBriefMailPayload(threads, calendarEventKeys);
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
          INSERT INTO nuko_brief_mail_pending (occurrence_id, threads_json, created_at)
          VALUES (${occurrenceId}, ${payload}, ${stamp})
          ON CONFLICT (occurrence_id) DO UPDATE SET
            threads_json = excluded.threads_json,
            created_at = excluded.created_at
        `;
      yield* sql`
          DELETE FROM nuko_brief_mail_pending
          WHERE created_at < ${cutoffIso}
        `;
    }),
  );
});

const parsePendingBriefMailPayload = (
  raw: string,
): {
  readonly threads: ReadonlyArray<PendingBriefMailThreadRef>;
  readonly calendarEventKeys: ReadonlyArray<string>;
} => {
  try {
    const parsed = JSON.parse(raw) as unknown;
    let rawThreads: ReadonlyArray<unknown>;
    let calendarEventKeys: ReadonlyArray<string> = [];
    if (Array.isArray(parsed)) {
      rawThreads = parsed;
    } else if (parsed !== null && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      if (!Array.isArray(obj.threads)) return { threads: [], calendarEventKeys: [] };
      rawThreads = obj.threads;
      if (Array.isArray(obj.calendarEventKeys)) {
        calendarEventKeys = obj.calendarEventKeys.filter(
          (item): item is string => typeof item === "string" && item !== "",
        );
      }
    } else {
      return { threads: [], calendarEventKeys: [] };
    }
    const valid: Array<PendingBriefMailThreadRef> = [];
    for (const item of rawThreads) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      if (
        typeof obj.threadId === "string" &&
        typeof obj.contentHash === "string" &&
        typeof obj.subject === "string"
      ) {
        valid.push({
          threadId: obj.threadId,
          contentHash: obj.contentHash,
          subject: obj.subject,
        });
      }
    }
    return { threads: valid, calendarEventKeys };
  } catch {
    return { threads: [], calendarEventKeys: [] };
  }
};

/**
 * Loads persisted pending mail thread refs and calendar event keys for an occurrence, filtering
 * out rows older than `MAIL_CACHE_RETENTION_DAYS` on read.
 */
export const loadPendingBriefMailInput = Effect.fn("Nuko.loadPendingBriefMailInput")(function* (
  sql: SqlClient.SqlClient,
  occurrenceId: string,
) {
  yield* ensureBriefMailExtractionsTable(sql);
  const now = yield* DateTime.now;
  const cutoff = DateTime.subtract(now, { days: MAIL_CACHE_RETENTION_DAYS });
  const cutoffIso = DateTime.formatIso(cutoff);
  const cutoffMs = DateTime.toEpochMillis(cutoff);
  const rows = yield* sql<{ readonly threads_json: string; readonly created_at: string }>`
      SELECT threads_json, created_at
      FROM nuko_brief_mail_pending
      WHERE occurrence_id = ${occurrenceId}
        AND created_at >= ${cutoffIso}
    `;
  const row = rows[0];
  if (row === undefined) {
    return {
      threads: [] as ReadonlyArray<PendingBriefMailThreadRef>,
      calendarEventKeys: [] as ReadonlyArray<string>,
    };
  }
  const createdMs = Date.parse(row.created_at);
  if (!Number.isFinite(createdMs) || createdMs < cutoffMs) {
    return {
      threads: [] as ReadonlyArray<PendingBriefMailThreadRef>,
      calendarEventKeys: [] as ReadonlyArray<string>,
    };
  }
  return parsePendingBriefMailPayload(row.threads_json);
});

/** Loads persisted pending mail thread refs for an occurrence; returns empty on missing, expired, or corrupt rows. */
export const loadPendingBriefMailThreads = Effect.fn("Nuko.loadPendingBriefMailThreads")(function* (
  sql: SqlClient.SqlClient,
  occurrenceId: string,
) {
  const loaded = yield* loadPendingBriefMailInput(sql, occurrenceId);
  return loaded.threads;
});

/** Removes a pending mail extraction input row after settlement or failure. */
export const deletePendingBriefMailThreads = Effect.fn("Nuko.deletePendingBriefMailThreads")(
  function* (sql: SqlClient.SqlClient, occurrenceId: string) {
    yield* ensureBriefMailExtractionsTable(sql);
    yield* sql`DELETE FROM nuko_brief_mail_pending WHERE occurrence_id = ${occurrenceId}`;
  },
);

const parseCachedExtractionPayload = (
  raw: string,
): {
  readonly promises: ReadonlyArray<string>;
  readonly unansweredAsks: ReadonlyArray<string>;
  readonly isSpamOrNoise: boolean;
  readonly calendarEventKeys?: ReadonlyArray<string> | undefined;
} | null => {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (
      !Array.isArray(obj.promises) ||
      !Array.isArray(obj.unansweredAsks) ||
      typeof obj.isSpamOrNoise !== "boolean"
    ) {
      return null;
    }
    const promises = obj.promises.filter((item): item is string => typeof item === "string");
    const unansweredAsks = obj.unansweredAsks.filter(
      (item): item is string => typeof item === "string",
    );
    if (
      promises.length !== obj.promises.length ||
      unansweredAsks.length !== obj.unansweredAsks.length
    ) {
      return null;
    }
    let calendarEventKeys: ReadonlyArray<string> | undefined;
    if (obj.calendarEventKeys !== undefined) {
      if (!Array.isArray(obj.calendarEventKeys)) return null;
      const keys = obj.calendarEventKeys.filter((item): item is string => typeof item === "string");
      if (keys.length !== obj.calendarEventKeys.length) return null;
      calendarEventKeys = keys;
    }
    return {
      promises,
      unansweredAsks,
      isSpamOrNoise: obj.isSpamOrNoise,
      ...(calendarEventKeys === undefined ? {} : { calendarEventKeys }),
    };
  } catch {
    return null;
  }
};

/**
 * Loads unexpired cached mail extractions for the active prompt version keyed by
 * `(threadId, contentHash)`. Expired and corrupt JSON rows are ignored fail-open on read so the
 * brief re-extracts them cleanly.
 */
export const loadBriefMailExtractionCache = Effect.fn("Nuko.loadBriefMailExtractionCache")(
  function* (sql: SqlClient.SqlClient, promptVersion = BRIEF_MAIL_EXTRACTION_PROMPT_VERSION) {
    yield* ensureBriefMailExtractionsTable(sql);
    const now = yield* DateTime.now;
    const cutoff = DateTime.subtract(now, { days: MAIL_CACHE_RETENTION_DAYS });
    const cutoffIso = DateTime.formatIso(cutoff);
    const cutoffMs = DateTime.toEpochMillis(cutoff);
    const rows = yield* sql<{
      readonly thread_id: string;
      readonly content_hash: string;
      readonly prompt_version: string;
      readonly subject: string;
      readonly extracted_json: string;
      readonly updated_at: string;
    }>`
      SELECT thread_id, content_hash, prompt_version, subject, extracted_json, updated_at
      FROM nuko_brief_mail_extractions
      WHERE prompt_version = ${promptVersion}
        AND updated_at >= ${cutoffIso}
      ORDER BY updated_at DESC
      LIMIT ${MAIL_CACHE_MAX_LOAD}
    `;
    const cache = new Map<string, BriefMailThreadExtraction>();
    for (const row of rows) {
      const updatedMs = Date.parse(row.updated_at);
      if (!Number.isFinite(updatedMs) || updatedMs < cutoffMs) continue;
      const payload = parseCachedExtractionPayload(row.extracted_json);
      if (payload === null) continue;
      const entry: BriefMailThreadExtraction = {
        threadId: row.thread_id,
        contentHash: row.content_hash,
        promptVersion: row.prompt_version,
        subject: row.subject,
        promises: payload.promises,
        unansweredAsks: payload.unansweredAsks,
        isSpamOrNoise: payload.isSpamOrNoise,
        ...(payload.calendarEventKeys === undefined
          ? {}
          : { calendarEventKeys: payload.calendarEventKeys }),
        updatedAt: row.updated_at,
      };
      cache.set(briefMailExtractionCacheKey(row.thread_id, row.content_hash), entry);
    }
    return cache as ReadonlyMap<string, BriefMailThreadExtraction>;
  },
);

/** Stores content-addressed mail thread extractions and prunes superseded or expired rows. */
export const upsertBriefMailExtractions = Effect.fn("Nuko.upsertBriefMailExtractions")(function* (
  sql: SqlClient.SqlClient,
  entries: ReadonlyArray<BriefMailThreadExtraction>,
) {
  if (entries.length === 0) return;
  yield* ensureBriefMailExtractionsTable(sql);
  const now = yield* DateTime.now;
  const cutoffIso = DateTime.formatIso(DateTime.subtract(now, { days: MAIL_CACHE_RETENTION_DAYS }));
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const entry of entries) {
        const safeSubject = maskSecretsIn(entry.subject).text;
        const extractedJson = serializeBriefMailExtraction(entry);
        yield* sql`
          DELETE FROM nuko_brief_mail_extractions
          WHERE thread_id = ${entry.threadId} AND content_hash <> ${entry.contentHash}
        `;
        yield* sql`
          INSERT INTO nuko_brief_mail_extractions (
            thread_id, content_hash, prompt_version, subject, extracted_json, updated_at
          ) VALUES (
            ${entry.threadId}, ${entry.contentHash}, ${entry.promptVersion},
            ${safeSubject}, ${extractedJson}, ${entry.updatedAt}
          )
          ON CONFLICT (thread_id, content_hash) DO UPDATE SET
            prompt_version = excluded.prompt_version,
            subject = excluded.subject,
            extracted_json = excluded.extracted_json,
            updated_at = excluded.updated_at
        `;
      }
      yield* sql`
        DELETE FROM nuko_brief_mail_extractions
        WHERE updated_at < ${cutoffIso}
      `;
    }),
  );
});

/**
 * Splits sent-mail threads into exact `(threadId, contentHash)` cache hits and uncached threads.
 * Empty/noise entries recorded while calendar events were present only hit cache while every
 * calendar event from extraction time is still present (so canceling an event forces re-evaluation).
 */
export const partitionSentMailByCache = (
  threads: ReadonlyArray<SentMailThread>,
  cache: ReadonlyMap<string, BriefMailThreadExtraction> | undefined,
  promptVersion = BRIEF_MAIL_EXTRACTION_PROMPT_VERSION,
  calendarEvents?: ReadonlyArray<{ readonly title: string; readonly start: string }>,
): {
  readonly cached: ReadonlyArray<{
    readonly thread: SentMailThread;
    readonly extraction: BriefMailThreadExtraction;
  }>;
  readonly uncached: ReadonlyArray<{
    readonly thread: SentMailThread;
    readonly contentHash: string;
  }>;
} => {
  const cached: Array<{
    readonly thread: SentMailThread;
    readonly extraction: BriefMailThreadExtraction;
  }> = [];
  const uncached: Array<{
    readonly thread: SentMailThread;
    readonly contentHash: string;
  }> = [];
  const currentCalendarKeySet =
    calendarEvents === undefined ? null : new Set(briefCalendarEventKeys(calendarEvents));
  for (const thread of threads) {
    const contentHash = hashSentMailThread(thread);
    const hit = cache?.get(briefMailExtractionCacheKey(thread.id, contentHash));
    const isEmptyEntry =
      hit !== undefined &&
      (hit.isSpamOrNoise || (hit.promises.length === 0 && hit.unansweredAsks.length === 0));
    const calendarStillCovers =
      !isEmptyEntry ||
      hit.calendarEventKeys === undefined ||
      hit.calendarEventKeys.length === 0 ||
      (currentCalendarKeySet !== null &&
        hit.calendarEventKeys.every((key) => currentCalendarKeySet.has(key)));
    if (hit !== undefined && hit.promptVersion === promptVersion && calendarStillCovers) {
      cached.push({ thread, extraction: hit });
    } else {
      uncached.push({ thread, contentHash });
    }
  }
  return { cached, uncached };
};

const record = recordOrEmpty;
const text = (value: unknown) => (typeof value === "string" ? value : "");
const clip = (value: string, max: number) => {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
};
const iso = (ms: unknown) =>
  typeof ms === "number" && Number.isFinite(ms) ? DateTime.formatIso(DateTime.makeUnsafe(ms)) : "";
const addresses = (value: unknown) =>
  (Array.isArray(value) ? value : [])
    .map(record)
    .map((address) =>
      text(address.name) === ""
        ? text(address.address)
        : `${text(address.name)} <${text(address.address)}>`,
    )
    .filter((address) => address !== "")
    .join(", ");

/**
 * Only read actions go out from here: the brief run itself gets no Behest tool, so nothing it
 * reads can make it send, reply or draft.
 */
type ReadAction =
  | {
      readonly type: "search";
      readonly in: "SENT";
      readonly query: "";
      readonly limit: number;
      readonly cursor?: string;
    }
  | { readonly type: "read-thread"; readonly threadId: string }
  | {
      readonly type: "list-events";
      readonly mailboxId: string;
      readonly from: string;
      readonly to: string;
      readonly limit: number;
    };

const request = Effect.fn("Nuko.behestRequest")(
  function* (
    access: BehestAccess,
    built: HttpClientRequest.HttpClientRequest,
    _seconds: number = REQUEST_SECONDS,
  ) {
    const http = HttpClient.withScope(yield* HttpClient.HttpClient);
    const response = yield* http
      .execute(
        built.pipe(
          HttpClientRequest.setHeader("Authorization", access.authorization),
          HttpClientRequest.acceptJson,
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.mapError(
          (cause) => new BehestReadError({ message: "Behest could not be reached.", cause }),
        ),
      );
    if (response.status < 200 || response.status >= 300) {
      return yield* new BehestReadError({
        message: `Behest answered ${response.status}.`,
        status: response.status,
      });
    }
    return record(
      yield* response.json.pipe(
        Effect.mapError(
          (cause) => new BehestReadError({ message: "Behest's answer could not be read.", cause }),
        ),
      ),
    );
  },
  Effect.scoped,
  (read, _access, _built, seconds = REQUEST_SECONDS) =>
    Effect.timeoutOrElse(read, {
      duration: `${seconds} seconds`,
      orElse: () =>
        Effect.fail(
          new BehestReadError({ message: `Behest did not answer within ${seconds} seconds.` }),
        ),
    }),
);

/** One read action; anything but `executed` (held, refused, throttled) is a failure, not empty data. */
const act = (access: BehestAccess, taskId: string, action: ReadAction, seconds?: number) =>
  request(
    access,
    HttpClientRequest.post(`${access.apiBase}/v1/actions`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ action, taskId }),
    ),
    seconds,
  ).pipe(
    Effect.flatMap((answer) =>
      text(answer.status) === "executed"
        ? Effect.succeed(record(answer.result))
        : Effect.fail(
            new BehestReadError({
              message: `Behest ${text(answer.status) || "did not run"} the ${action.type}.`,
            }),
          ),
    ),
  );

export interface BehestMailbox {
  readonly id: string;
  readonly address: string;
  readonly readable: boolean;
  readonly status: string;
  readonly signInRefused: boolean;
  readonly lastSyncAt: number | null;
  readonly connectedAt: number | null;
}

const millis = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

export const readBehestMailboxes = (access: BehestAccess) =>
  request(access, HttpClientRequest.get(`${access.apiBase}/v1/mailboxes`)).pipe(
    Effect.flatMap((answer) =>
      Array.isArray(answer.mailboxes)
        ? Effect.succeed(answer.mailboxes.map(record))
        : Effect.fail(new BehestReadError({ message: "Behest did not list its mailboxes." })),
    ),
    Effect.map((all) =>
      all.flatMap((mailbox): ReadonlyArray<BehestMailbox> =>
        text(mailbox.id) === ""
          ? []
          : [
              {
                id: text(mailbox.id),
                address: text(mailbox.address),
                // A mailbox whose read policy asks would queue an approval on every read.
                readable:
                  mailbox.policy === undefined ||
                  record(record(mailbox.policy).levels).read === "allow",
                status: text(mailbox.status),
                signInRefused: /sign-in/iu.test(text(mailbox.lastError)),
                lastSyncAt: millis(mailbox.lastSyncAt),
                connectedAt: millis(mailbox.connectedAt),
              },
            ],
      ),
    ),
  );

/**
 * the owner's sent mail of the last two weeks and his calendars over it, read through Behest's API.
 * Every read shares one deadline: what finished by then is kept, and the rest is a gap note.
 */
export const readSentMail = Effect.fn("Nuko.readSentMail")(function* (access: BehestAccess | null) {
  if (access === null) {
    return {
      threads: [],
      events: [],
      gap: "the Behest server set up here has no usable agent token.",
    } satisfies SentMail as SentMail;
  }
  const now = yield* DateTime.now;
  const deadline = DateTime.toEpochMillis(now) + DEADLINE_SECONDS * 1_000;
  /** None once the deadline passes; the reads it cut short are dropped, the finished ones kept. */
  const inTime = <A, E, R>(effect: Effect.Effect<A, E, R>, until = deadline) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((at) =>
        at >= until
          ? Effect.succeed(Option.none<A>())
          : effect.pipe(Effect.timeoutOption(`${until - at} millis`)),
      ),
    );
  let late = false;
  // Its own task, so Behest never counts these reads against the agent's other work.
  const taskId = `nuko-brief-${DateTime.formatIso(now)}`;
  const since = DateTime.toEpochMillis(DateTime.subtract(now, { days: LOOKBACK_DAYS }));
  const notes: string[] = [];
  let gap: string | null = null;

  const mailNotes: string[] = [];
  const calendarNotes: string[] = [];
  const events: Array<{ readonly title: string; readonly start: string }> = [];
  // Mail and calendars are read side by side, so slow mail never leaves the calendar unread.
  const mailPhase = Effect.gen(function* () {
    const views: Array<Record<string, unknown>> = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const read = yield* inTime(
        act(
          access,
          taskId,
          {
            type: "search",
            in: "SENT",
            query: "",
            limit: PAGE,
            ...(cursor === undefined ? {} : { cursor }),
          },
          SEARCH_SECONDS,
        ).pipe(Effect.result),
        DateTime.toEpochMillis(now) + SEARCH_SECONDS * 1_000,
      );
      if (Option.isNone(read)) {
        if (page === 0) gap = `Behest did not answer within ${SEARCH_SECONDS} seconds`;
        else mailNotes.push(`Only the newest ${views.length} sent threads were read.`);
        break;
      }
      const found = read.value;
      if (found._tag === "Failure") {
        if (page === 0) gap = `Behest could not be read (${found.failure.message})`;
        else mailNotes.push(`Sent mail was read only in part (${found.failure.message})`);
        break;
      }
      // Behest leaves out mailboxes whose read policy asks the owner first; say so once.
      const asking = found.success.mailboxesNeedingApproval;
      if (page === 0 && typeof asking === "number" && asking > 0) {
        mailNotes.push(
          `Sent mail in ${asking} mailbox(es) was skipped: reading it needs ${ownerWords().possessive} approval.`,
        );
      }
      const batch = (Array.isArray(found.success.threads) ? found.success.threads : []).map(record);
      const recent = batch.filter(
        (view) => typeof view.lastMessageAt === "number" && view.lastMessageAt >= since,
      );
      views.push(...recent);
      const next = text(found.success.nextCursor);
      // Newest first: a page that reaches past the window ends the scan.
      if (next === "" || recent.length < batch.length) break;
      if (page === MAX_PAGES - 1) {
        mailNotes.push(`Only the newest ${views.length} sent threads were read.`);
      }
      cursor = next;
    }

    let answered = 0;
    let unread = 0;
    const read = new Map<string, SentMailThread>();
    const finished = yield* inTime(
      Effect.forEach(
        views,
        (view) =>
          act(access, taskId, { type: "read-thread", threadId: text(view.id) }).pipe(
            Effect.map((answer) => {
              answered++;
              // A recent reply can wake an old thread: only messages from the last 14 days count,
              // and a thread with none of the owner's in them holds no promise or ask to list.
              const recent = (Array.isArray(answer.messages) ? answer.messages : [])
                .map(record)
                .filter((message) => typeof message.date === "number" && message.date >= since);
              if (!recent.some((message) => message.isSent === true && message.isDraft !== true)) {
                return;
              }
              read.set(text(view.id), {
                id: text(view.id),
                subject: clip(text(view.subject), 200),
                messages: recent.flatMap((message) =>
                  message.isDraft === true
                    ? []
                    : [
                        {
                          from: text(record(message.from).address),
                          to: clip(
                            [addresses(message.to), addresses(message.cc), addresses(message.bcc)]
                              .filter((list) => list !== "")
                              .join(", "),
                            RECIPIENTS_MAX_CHARS,
                          ),
                          sentByOwner: message.isSent === true,
                          at: iso(message.date),
                          text: clip(
                            text(record(message.body).content) || text(message.snippet),
                            MESSAGE_MAX_CHARS,
                          ),
                        },
                      ],
                ),
              });
            }),
            Effect.catch((error) =>
              Effect.sync(() => void (threadGone(error) ? answered++ : unread++)),
            ),
          ),
        { concurrency: 4, discard: true },
      ),
    );
    if (Option.isNone(finished)) late = true;
    if (unread > 0) mailNotes.push(`${unread} sent thread(s) could not be read.`);
    const notReached = views.length - answered - unread;
    if (notReached > 0) mailNotes.push(`${notReached} sent thread(s) were not read in time.`);
    // Newest thread first, each with its newest messages, until the budget is spent. The budget
    // counts everything the brief shows for a message, recipients included.
    let budget = MAIL_MAX_CHARS;
    let trimmed = 0;
    let left = 0;
    const kept: SentMailThread[] = [];
    for (const view of views) {
      const thread = read.get(text(view.id));
      if (thread === undefined) continue;
      const messages = thread.messages.slice(-THREAD_MAX_MESSAGES);
      const size =
        thread.subject.length +
        messages.reduce(
          (sum, message) =>
            sum + message.text.length + message.to.length + message.from.length + message.at.length,
          0,
        );
      if (left > 0 || size > budget) {
        left++;
        continue;
      }
      budget -= size;
      if (messages.length < thread.messages.length) trimmed++;
      kept.push({ ...thread, messages });
    }
    if (left > 0)
      mailNotes.push(`${left} older sent thread(s) were left out to keep the brief short.`);
    if (trimmed > 0)
      mailNotes.push(
        `${trimmed} long thread(s) were read from their newest ${THREAD_MAX_MESSAGES} messages.`,
      );
    return kept;
  });
  const calendarPhase = Effect.gen(function* () {
    // Calendars are read even when mail could not be: a meeting can still settle a promise.
    const mailboxes = yield* inTime(
      readBehestMailboxes(access).pipe(
        Effect.map((all) => {
          const readable = all.filter((mailbox) => mailbox.readable);
          if (readable.length < all.length) {
            calendarNotes.push(
              `${all.length - readable.length} calendar(s) were skipped: reading them needs ${ownerWords().possessive} approval.`,
            );
          }
          return readable.map((mailbox) => mailbox.id);
        }),
        Effect.catch((error) =>
          Effect.sync(() => {
            calendarNotes.push(`Calendars could not be listed (${error.message})`);
            return [] as string[];
          }),
        ),
      ),
    );
    let calendarsRead = 0;
    let overfullCalendars = 0;
    const unreadCalendars = new Map<string, number>();
    if (Option.isNone(mailboxes)) {
      late = true;
      calendarNotes.push("Calendars were not read in time.");
    } else {
      const done = yield* inTime(
        Effect.forEach(
          mailboxes.value,
          (mailboxId) =>
            act(access, taskId, {
              type: "list-events",
              mailboxId,
              from: DateTime.formatIso(DateTime.makeUnsafe(since)),
              to: DateTime.formatIso(now),
              limit: MAX_EVENTS,
            }).pipe(
              Effect.map((result) => {
                calendarsRead++;
                if (result.more === true) overfullCalendars++;
                for (const event of (Array.isArray(result.events) ? result.events : []).map(
                  record,
                )) {
                  events.push({
                    title: clip(text(record(event.details).content), 200),
                    start: text(event.start),
                  });
                }
              }),
              Effect.catch((error) =>
                Effect.sync(() => {
                  calendarsRead++;
                  unreadCalendars.set(error.message, (unreadCalendars.get(error.message) ?? 0) + 1);
                }),
              ),
            ),
          { concurrency: 2, discard: true },
        ),
      );
      if (overfullCalendars > 0) {
        calendarNotes.push(
          overfullCalendars === 1
            ? `A calendar has more than ${MAX_EVENTS} events in these two weeks; only ${MAX_EVENTS} were read.`
            : `${overfullCalendars} calendars have more than ${MAX_EVENTS} events in these two weeks; only ${MAX_EVENTS} of each were read.`,
        );
      }
      for (const [reason, count] of unreadCalendars) {
        calendarNotes.push(
          `${count === 1 ? "A calendar" : `${count} calendars`} could not be read (${reason})`,
        );
      }
      if (Option.isNone(done)) {
        late = true;
        calendarNotes.push(
          `${mailboxes.value.length - calendarsRead} calendar(s) were not read in time.`,
        );
      }
    }
  });
  const [kept] = yield* Effect.all([mailPhase, calendarPhase], { concurrency: 2 });
  notes.push(...mailNotes, ...calendarNotes);
  if (late && gap === null) notes.push(`Behest did not finish within ${DEADLINE_SECONDS} seconds.`);
  return {
    threads: kept,
    events,
    gap,
    ...(notes.length === 0 ? {} : { notes }),
  } satisfies SentMail as SentMail;
});

const PAIR_MAX_CHARS = 1_500;
// Line breaks and sign-offs are part of how the owner writes, so they stay.
const keepLines = (value: string) =>
  value.length <= PAIR_MAX_CHARS ? value.trim() : `${value.slice(0, PAIR_MAX_CHARS - 1).trim()}…`;

/** A Bot's draft and the message the owner sent in its thread after it. */
export interface DraftReply {
  readonly bot: string;
  readonly thread: string;
  readonly draftAt: string;
  readonly draft: string;
  readonly sent: string;
}

export interface DraftReplies {
  readonly pairs: ReadonlyArray<DraftReply>;
  /** Drafts left out: never sent, sent unchanged, not tied to one message, or their thread gone. */
  readonly skipped: {
    readonly unsent: number;
    readonly unchanged: number;
    readonly ambiguous: number;
    readonly gone: number;
  };
  readonly gap: string | null;
}

// Casing and line breaks are part of his style; only trailing spaces and CRLF are noise.
const same = (a: string, b: string) => {
  const plain = (value: string) =>
    value
      .replaceAll("\r\n", "\n")
      .replace(/[ \t]+$/gm, "")
      .trim();
  return plain(a) === plain(b);
};

/**
 * Behest sends a reply with the message it answers quoted under it, as Outlook does. Only the words above the quote are his (Behest's `packages/core/src/quote.ts`).
 */
const QUOTE_STARTS = [
  /(^|\n)[ \t]*_{10,}[ \t]*\r?\n[ \t]*(?:From|De|Von|Da|Van|Från):/,
  /(^|\n)[ \t]*-{3,}[ \t]*Original Message[ \t]*-{3,}/i,
  // The same quote in a body Behest read from HTML: its rule becomes `---`.
  /(^|\n)[ \t]*-{3,}[ \t]*\r?\n(?:[ \t]*\r?\n)*[ \t]*(?:From|De|Von|Da|Van|Från):/,
];
const ownWords = (value: string) => {
  const starts = QUOTE_STARTS.flatMap((re) => {
    const match = re.exec(value);
    return match === null ? [] : [match.index + match[1]!.length];
  });
  return starts.length === 0 ? value : value.slice(0, Math.min(...starts));
};

/**
 * Pairs each draft with the message the owner sent in its thread after it, read here so the voice
 * check run needs no mail tool. A sent message answers the latest draft before it, and each message
 * and each draft pairs at most once; a draft whose message also follows a later draft is ambiguous.
 */
export const readDraftReplies = Effect.fn("Nuko.readDraftReplies")(function* (
  access: BehestAccess | null,
  drafts: ReadonlyArray<{
    readonly bot: string;
    readonly at: string;
    readonly thread: string;
    readonly text: string;
  }>,
) {
  const none = { unsent: 0, unchanged: 0, ambiguous: 0, gone: 0 };
  if (access === null) {
    return {
      pairs: [],
      skipped: none,
      gap: "no Behest server is set up on this server.",
    } satisfies DraftReplies;
  }
  const taskId = `nuko-voice-${DateTime.formatIso(yield* DateTime.now)}`;
  const threads = [...new Set(drafts.map((draft) => draft.thread))];
  let unread = 0;
  const gone = new Set<string>();
  const sentByThread = new Map<
    string,
    ReadonlyArray<{ readonly at: number; readonly text: string }>
  >();
  yield* Effect.forEach(
    threads,
    (thread) =>
      act(access, taskId, { type: "read-thread", threadId: thread }).pipe(
        Effect.map((read) => {
          sentByThread.set(
            thread,
            (Array.isArray(read.messages) ? read.messages : [])
              .map(record)
              .filter((message) => message.isSent === true && message.isDraft !== true)
              .flatMap((message) =>
                typeof message.date === "number" && Number.isFinite(message.date)
                  ? [
                      {
                        at: message.date,
                        text: ownWords(text(record(message.body).content) || text(message.snippet)),
                      },
                    ]
                  : [],
              )
              .sort((a, b) => a.at - b.at),
          );
        }),
        Effect.catch((error) =>
          Effect.sync(() => void (threadGone(error) ? gone.add(thread) : unread++)),
        ),
      ),
    { concurrency: 4 },
  );
  if (unread === threads.length && threads.length > 0) {
    return { pairs: [], skipped: none, gap: "Behest could not be read." } satisfies DraftReplies;
  }
  const skipped = { ...none };
  const pairs: DraftReply[] = [];
  for (const thread of threads) {
    const sent = sentByThread.get(thread);
    const inThread = drafts
      .filter((draft) => draft.thread === thread)
      .map((draft) => ({ draft, at: Date.parse(draft.at) }))
      .sort((a, b) => a.at - b.at);
    if (gone.has(thread)) {
      skipped.gone += inThread.length;
      continue;
    }
    if (sent === undefined) continue;
    // Each sent message answers the latest draft before it; a draft answered twice is ambiguous.
    const replyOf = new Map<number, number>();
    const twice = new Set<number>();
    sent.forEach((message, sentIndex) => {
      let latest = -1;
      inThread.forEach((entry, index) => {
        if (entry.at <= message.at) latest = index;
      });
      if (latest === -1) return;
      if (replyOf.has(latest)) twice.add(latest);
      else replyOf.set(latest, sentIndex);
    });
    inThread.forEach((entry, index) => {
      const at = replyOf.get(index);
      if (at === undefined) {
        skipped.unsent++;
        return;
      }
      if (twice.has(index)) {
        skipped.ambiguous++;
        return;
      }
      const reply = sent[at]!.text;
      if (same(reply, entry.draft.text)) {
        skipped.unchanged++;
        return;
      }
      pairs.push({
        bot: entry.draft.bot,
        thread,
        draftAt: entry.draft.at,
        draft: keepLines(entry.draft.text),
        sent: keepLines(reply),
      });
    });
  }
  return {
    pairs,
    skipped,
    gap: unread > 0 ? `${unread} thread(s) could not be read.` : null,
  } satisfies DraftReplies;
});
