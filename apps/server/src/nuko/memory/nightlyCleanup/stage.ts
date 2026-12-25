import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import type { DayReviewResolved } from "../../dayReview/types.ts";
import { nukoOwnerTimeZone } from "../../owner.ts";
import type { BotMemory } from "../BotMemory.ts";
import type { EngineLocation, EngineRead, StoredFact } from "../engines.ts";
import { sameWording } from "../hygiene.ts";
import {
  type CleanupCandidate,
  type CleanupLine,
  type CleanupReason,
  claimText,
  detectCleanup,
  eligibleForCleanup,
  isExactDuplicate,
  keeperOf,
  makeCleanupJudge,
  normalizeWhitespace,
  settledAtFor,
  endDay,
} from "./detect.ts";
import type { SkippedCleanupBot } from "./exclusions.ts";
import {
  acquireCleanupLease,
  type CleanupEntry,
  cleanupEntryId,
  cleanupNightKey,
  ensureCleanupTables,
  findCleanupEntry,
  findCleanupRun,
  finishCleanupRun,
  listPendingEntries,
  listRestoredEntries,
  makeLeaseOwnerId,
  markCleanupEntryRestored,
  markPendingEntryChecked,
  releaseCleanupLease,
  reserveCleanupEntry,
  settleCleanupEntry,
  startCleanupRun,
} from "./store.ts";

/** Removals per night per Bot (and for the shared memory), and for the whole night. */
const CLEANUP_PER_BOT_CAP = 20;
const CLEANUP_GLOBAL_CAP = 60;
/** Lines read per engine and memory; a bigger memory is read newest first and marked partial. */
const CLEANUP_LINES_PER_MEMORY = 1_000;
/**
 * The stage runs in the scheduler's serial pass after the day review's 5 minutes, so the two
 * together stay inside a fixed-time task's 10-minute grace. It is checked between steps, so a step
 * already started (at most a recheck, one change and its read-back) can run past it.
 */
export const CLEANUP_TIME_CAP_MS = 2 * 60_000;
/** Search rounds per removed claim, and the lines one search returns. */
const CLEANUP_MAX_ROUNDS = 5;
const CLEANUP_SEARCH_LIMIT = 50;
/** Day reviews read for what settled: about a week of nights. */
const RESOLVED_REVIEWS = 7;
/** Said in every report: this PR cleans Hindsight only. */
export const GRAPHITI_NOT_CLEANED = "graphiti: not cleaned by the nightly cleanup yet";
/** Said when a log entry's Hindsight service or bank is not where this server keeps it now. */
const BANK_CHANGED = "unavailable: bank changed";

const dayInZone = (ms: number, zone: string) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(ms);

/**
 * The Miami date of an instant, `YYYY-MM-DD`. Persisted cleanup keys (`night`, `night_key`,
 * `cap_night`) are counted on this day, so a retry after a zone change cannot land on a new
 * night's caps. The name is kept for those keys.
 */
export const miamiDay = (ms: number) => dayInZone(ms, "America/New_York");

/** The owner's date of an instant, `YYYY-MM-DD`, for expiry evaluation. */
const ownerDay = (ms: number) => dayInZone(ms, nukoOwnerTimeZone());

/** The Miami date a run started on, which names the night its caps count on. */
export const cleanupNight = (startedAt: string) => miamiDay(Date.parse(startedAt));

export interface CleanupBot {
  readonly id: ThreadId;
  readonly name: string;
}

export interface NightlyCleanupInput {
  readonly sql: SqlClient.SqlClient;
  readonly memory: BotMemory["Service"];
  readonly occurrenceId: string;
  readonly startedAt: string;
  /** Every Bot whose own memory is cleaned, already without the excluded ones. */
  readonly bots: ReadonlyArray<CleanupBot>;
  /** The Bots left out, by name and reason, for the report. */
  readonly skippedBots?: ReadonlyArray<SkippedCleanupBot> | undefined;
  /** The Bot the shared memory is read and cleaned as: the dream routine's owner. */
  readonly sharedAs: CleanupBot | null;
  /** "dry-run" reads only: it removes, writes and creates nothing. */
  readonly mode: "apply" | "dry-run";
  /** Removals this run makes at most, on top of the caps (the dry run's `--apply --limit`). */
  readonly limit?: number | undefined;
  /** Names the night; a manual run passes its own so the nightly run still runs that night. */
  readonly night?: string | undefined;
  readonly perBotCap?: number | undefined;
  readonly globalCap?: number | undefined;
  readonly linesPerMemory?: number | undefined;
  readonly searchLimit?: number | undefined;
  readonly timeCapMs?: number | undefined;
  /** What settled, when the caller has it; otherwise the recent day reviews are read. */
  readonly resolved?: ReadonlyArray<DayReviewResolved> | undefined;
}

export interface CleanupOutcome {
  readonly candidate: CleanupCandidate;
  /** The search round that found it; 0 for the first reading. */
  readonly round: number;
  readonly status: "removed" | "capped" | "failed" | "pending" | "would-remove";
  readonly entryId: string | null;
  readonly error: string | null;
}

export interface CleanupMemoryReport {
  readonly nightKey: string;
  readonly bot: CleanupBot;
  readonly memory: "own" | "shared";
  /**
   * Hindsight lines that name a work subject and passed the exclusions. The only lines counted:
   * nothing about the others is reported.
   */
  readonly eligible: number;
  readonly candidatesByReason: Readonly<Record<CleanupReason, number>>;
  /** Search rounds run for removed claims. */
  readonly rounds: number;
  /** Characters of the eligible lines, for the dry run's token estimate. */
  readonly charsRead: number;
  readonly notChecked: ReadonlyArray<string>;
  readonly outcomes: ReadonlyArray<CleanupOutcome>;
  /** Already cleaned this night: nothing was read again. */
  readonly skipped: boolean;
}

export interface NightlyCleanupReport {
  readonly night: string;
  readonly mode: "apply" | "dry-run";
  readonly memories: ReadonlyArray<CleanupMemoryReport>;
  readonly removed: number;
  readonly capped: number;
  readonly failed: number;
  /** Earlier removals whose answer was lost, settled by looking their stored ids up. */
  readonly reconciled: number;
  readonly timedOut: boolean;
  /** Bots whose memory was not read, by name and reason; never their content. */
  readonly skippedBots: ReadonlyArray<SkippedCleanupBot>;
  /**
   * What this run did not check as a whole: Graphiti, a day-review check that could not run, a
   * lease another run holds, earlier entries whose bank changed.
   */
  readonly notChecked: ReadonlyArray<string>;
}

const parseResolved = (raw: string): ReadonlyArray<DayReviewResolved> => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ReadonlyArray<DayReviewResolved>) : [];
  } catch {
    return [];
  }
};

const errorText = (error: unknown, fallback = "the forget did not finish"): string => {
  // A SQL error says only that a statement failed; the innermost cause says why ("no such
  // table: …"), so the deepest message in the cause chain is the one shown.
  let text: string | undefined;
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth += 1) {
    const { message, cause } = current as { readonly message?: unknown; readonly cause?: unknown };
    if (typeof message === "string" && message !== "") text = message;
    current = cause;
  }
  return (text ?? fallback).slice(0, 300);
};

/**
 * What the latest day reviews saw merge or close. A missing or unreadable `nuko_day_reviews`
 * table is said, so the day-review rule's zero is never silent.
 */
const recentResolved = (sql: SqlClient.SqlClient) =>
  sql<{ readonly resolved_json: string | null }>`
    SELECT resolved_json FROM nuko_day_reviews ORDER BY started_at DESC LIMIT ${RESOLVED_REVIEWS}
  `.pipe(
    Effect.map((rows) => ({
      resolved: rows.flatMap((row) => parseResolved(row.resolved_json ?? "[]")),
      notRun: null as string | null,
    })),
    Effect.catch((error) =>
      Effect.succeed({
        resolved: [] as ReadonlyArray<DayReviewResolved>,
        notRun: `day-review check not run: ${errorText(error, "the day reviews could not be read")}`,
      }),
    ),
  );

const sameLocation = (entry: CleanupEntry, location: EngineLocation | undefined) =>
  location !== undefined &&
  entry.hindsightBank !== null &&
  entry.hindsightBank === location.bank &&
  entry.engineDestination === location.destination;

const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const restoredLine = (entry: CleanupEntry): CleanupLine => ({
  engine: entry.engine,
  memory: entry.memory,
  id: `restored:${entry.id}`,
  text: entry.text,
});

/** One fact as just read by id: valid, invalidated, gone, or not answered (undefined). */
const factIn = (read: Option.Option<EngineRead>, id: string): StoredFact | "gone" | undefined =>
  Option.isSome(read) ? read.value.facts.get(id) : undefined;

/** Pending entries one run reconciles at most, and how long it spends on them. */
const CLEANUP_RECONCILE_ENTRIES = 5;
const CLEANUP_RECONCILE_MS = 20_000;

/**
 * Settles a few other runs' `pending` entries, least recently checked first, by reading each fact
 * by id in its recorded bank: invalidated is `removed`, valid is `failed`. Gone, unanswered or a
 * changed bank stays pending and charged, marked checked. Runs under this run's lease.
 */
const reconcilePendingEntries = Effect.fn("NightlyCleanup.reconcile")(function* (
  sql: SqlClient.SqlClient,
  memory: BotMemory["Service"],
  ownerId: string,
  budget: { readonly entries: number; readonly ms: number } = {
    entries: CLEANUP_RECONCILE_ENTRIES,
    ms: CLEANUP_RECONCILE_MS,
  },
) {
  const pending = yield* listPendingEntries(sql, ownerId, budget.entries + 1);
  const deadline = (yield* Clock.currentTimeMillis) + budget.ms;
  const lease = Effect.map(Clock.currentTimeMillis, (nowMs) => ({ ownerId, nowMs }));
  let settled = 0;
  let checked = 0;
  let bankChanged = 0;
  for (const entry of pending.slice(0, budget.entries)) {
    if ((yield* Clock.currentTimeMillis) >= deadline) break;
    checked += 1;
    const bot = entry.botThreadId as ThreadId;
    const location =
      entry.engine === "hindsight" || entry.engine === "graphiti"
        ? yield* memory
            .locate(bot, entry.memory, entry.engine)
            .pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
    if (!sameLocation(entry, location)) {
      bankChanged += 1;
      yield* markPendingEntryChecked(sql, entry.id, yield* lease);
      continue;
    }
    const read = yield* memory
      .read(bot, entry.memory, entry.engine, [entry.engineRef])
      .pipe(Effect.option);
    const fact = factIn(read, entry.engineRef);
    if (fact === undefined || fact === "gone") {
      yield* markPendingEntryChecked(sql, entry.id, yield* lease);
      continue;
    }
    const changed = yield* settleCleanupEntry(
      sql,
      entry.id,
      fact.state === "invalidated" ? "removed" : "failed",
      fact.state === "invalidated" ? null : "the fact was still valid after an unconfirmed removal",
      yield* lease,
    );
    if (changed) settled += 1;
  }
  const notes: Array<string> = [];
  if (bankChanged > 0) {
    notes.push(
      `${BANK_CHANGED}: ${bankChanged} pending ${bankChanged === 1 ? "entry" : "entries"} left unreconciled`,
    );
  }
  if (pending.length > checked) {
    notes.push("reconcile: more pending entries remain for later runs");
  }
  return { settled, notes };
});

/**
 * One night's cleanup of every Bot's own Hindsight memory and the shared one, with no model call.
 * A removal invalidates one fact by id (reversible) and settles only on reading it back. An
 * applying run holds the lease throughout and keeps it until each removal's outcome is known.
 */
export const runNightlyCleanup = Effect.fn("NightlyCleanup.run")(function* (
  input: NightlyCleanupInput,
) {
  const apply = input.mode === "apply";
  const night = input.night ?? cleanupNight(input.startedAt);
  const capNight = cleanupNight(input.startedAt);
  const perBotCap = input.perBotCap ?? CLEANUP_PER_BOT_CAP;
  const globalCap = input.globalCap ?? CLEANUP_GLOBAL_CAP;
  const linesPerMemory = input.linesPerMemory ?? CLEANUP_LINES_PER_MEMORY;
  const searchLimit = input.searchLimit ?? CLEANUP_SEARCH_LIMIT;
  const skippedBots = input.skippedBots ?? [];
  const runNotes: Array<string> = [];
  let graphitiCleanedAny = false;
  const ownerId = makeLeaseOwnerId(input.occurrenceId);
  const lease = Effect.map(Clock.currentTimeMillis, (nowMs) => ({ ownerId, nowMs }));
  /** Renews the lease; false once another run took it (this one's lapsed). */
  const heartbeat = Effect.gen(function* () {
    if (!apply) return true;
    const held = yield* acquireCleanupLease(input.sql, ownerId, yield* Clock.currentTimeMillis);
    return held.held;
  });
  if (apply) {
    yield* ensureCleanupTables(input.sql);
    const held = yield* acquireCleanupLease(input.sql, ownerId, yield* Clock.currentTimeMillis);
    if (!held.held) {
      return {
        night,
        mode: input.mode,
        memories: [],
        removed: 0,
        capped: 0,
        failed: 0,
        reconciled: 0,
        timedOut: false,
        skippedBots,
        notChecked: [
          ...runNotes,
          `not run: another cleanup run holds the lease until ${isoAt(held.expiresAtMs)}`,
        ],
      } satisfies NightlyCleanupReport;
    }
  }
  /**
   * Removals this run sent whose outcome it does not know. While any remain, the lease is not
   * given up: it lapses on its own, after the request can no longer land.
   */
  let unsettled = 0;
  const deadline = (yield* Clock.currentTimeMillis) + (input.timeCapMs ?? CLEANUP_TIME_CAP_MS);
  const pastDeadline = Effect.map(Clock.currentTimeMillis, (now) => now >= deadline);

  const runHoldingLease = Effect.fn("NightlyCleanup.runHoldingLease")(function* () {
    const reconciliation = apply
      ? yield* reconcilePendingEntries(input.sql, input.memory, ownerId)
      : { settled: 0, notes: [] as ReadonlyArray<string> };
    runNotes.push(...reconciliation.notes);
    const reconciled = reconciliation.settled;
    const review =
      input.resolved === undefined
        ? yield* recentResolved(input.sql)
        : { resolved: input.resolved, notRun: null };
    if (review.notRun !== null) runNotes.push(review.notRun);
    const resolved = review.resolved;
    const memories: Array<CleanupMemoryReport> = [];
    let leaseLost = false;
    let timedOut = false;
    /**
     * Removals this run has charged: confirmed, or sent with no known outcome yet. In a dry run,
     * the ones it would make. For `limit` and the dry run's caps.
     */
    let chargedTotal = 0;

    const targets: Array<{ readonly bot: CleanupBot; readonly memory: "own" | "shared" }> = [
      ...input.bots.map((bot) => ({ bot, memory: "own" as const })),
      ...(input.sharedAs === null ? [] : [{ bot: input.sharedAs, memory: "shared" as const }]),
    ];

    const cleanOne = Effect.fn("NightlyCleanup.cleanOne")(function* (target: {
      readonly bot: CleanupBot;
      readonly memory: "own" | "shared";
    }) {
      const { bot, memory } = target;
      const capOwner = memory === "shared" ? "shared" : bot.id;
      const nightKey = cleanupNightKey(night, capOwner);
      if (apply) {
        const done = yield* findCleanupRun(input.sql, nightKey);
        if (done !== null && done.status === "completed") {
          memories.push({
            nightKey,
            bot,
            memory,
            eligible: done.linesRead,
            candidatesByReason: { "until-passed": 0, "day-review": 0, duplicate: 0 },
            rounds: 0,
            charsRead: 0,
            notChecked: done.notChecked,
            outcomes: [],
            skipped: true,
          });
          return;
        }
        yield* startCleanupRun(input.sql, {
          nightKey,
          night,
          occurrenceId: input.occurrenceId,
          botThreadId: bot.id,
          botName: bot.name,
          memory,
          startedAt: isoAt(yield* Clock.currentTimeMillis),
        });
      }
      const counters = { removed: 0, capped: 0, failed: 0 };
      const notChecked: Array<string> = [];
      const lines: Array<CleanupLine> = [];
      const partialEngines = new Set<"hindsight" | "graphiti">();
      // Where this memory lives now per engine; every entry records it, so reconciling and Undo
      // never write anywhere else.
      const locations = new Map<"hindsight" | "graphiti", EngineLocation>();
      const hindsightLoc = yield* input.memory
        .locate(bot.id, memory, "hindsight")
        .pipe(Effect.orElseSucceed(() => undefined));
      if (hindsightLoc !== undefined) locations.set("hindsight", hindsightLoc);
      else notChecked.push("hindsight: this memory has no bank");
      const graphitiLoc = yield* input.memory
        .locate(bot.id, memory, "graphiti")
        .pipe(Effect.orElseSucceed(() => undefined));
      if (graphitiLoc !== undefined) locations.set("graphiti", graphitiLoc);

      if (locations.size > 0) {
        const listings = yield* input.memory.list(bot.id, memory, linesPerMemory).pipe(
          Effect.map((value) => ({ ok: true as const, value })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, error: errorText(error) })),
        );
        if (!listings.ok) notChecked.push(`not read: ${listings.error}`);
        else
          for (const listing of listings.value) {
            if (listing.engine !== "hindsight" && listing.engine !== "graphiti") continue;
            if (!locations.has(listing.engine)) continue;
            if (listing.unavailable !== undefined) {
              notChecked.push(listing.unavailable);
              partialEngines.add(listing.engine);
              continue;
            }
            if (listing.engine === "graphiti") graphitiCleanedAny = true;
            if (listing.truncated === true) {
              notChecked.push(`${listing.engine}: read the newest ${linesPerMemory} lines only`);
              partialEngines.add(listing.engine);
            }
            for (const line of listing.lines)
              lines.push({ ...line, engine: listing.engine, memory });
          }
      }
      // A pending-PR line with no ingest time from the listing: ask the engine's own ingest-time
      // filter to prove it was ingested before the PR settled. No proof leaves the rule inert.
      for (const [index, line] of lines.entries()) {
        if (line.ingestedAt !== undefined || !eligibleForCleanup(line)) continue;
        const settledAt = settledAtFor(line, resolved);
        if (settledAt === null || (yield* pastDeadline)) continue;
        const proved = yield* input.memory
          .ingestedBefore(bot.id, memory, line.engine, line, settledAt)
          .pipe(Effect.orElseSucceed(() => false));
        if (proved) lines[index] = { ...line, ingestedBeforeMs: settledAt };
      }
      // Unreadable restored entries are unknown, not none: nothing here is removed tonight, so a
      // line the owner restored is never removed again.
      const restoredRead = yield* listRestoredEntries(input.sql, bot.id, memory).pipe(
        Effect.option,
      );
      if (Option.isNone(restoredRead)) {
        notChecked.push("not removed: the restored entries could not be read");
        lines.length = 0;
      }
      const restoredEntries: ReadonlyArray<CleanupEntry> = Option.getOrElse(restoredRead, () => []);
      const restoredLines = restoredEntries.map(restoredLine);
      const restored = (line: CleanupLine) =>
        restoredEntries.some(
          (entry) =>
            entry.engine === line.engine &&
            sameWording(claimText(entry.text), claimText(line.text)),
        );
      const now = yield* Clock.currentTimeMillis;
      const today = ownerDay(now);
      const detected = detectCleanup({ lines, today, resolved, restored, restoredLines });
      const eligibleChars = detected.eligible.reduce((sum, line) => sum + line.text.length, 0);
      const judge = makeCleanupJudge({
        today,
        resolved,
        restored,
        evidence: [...detected.eligible, ...restoredLines],
      });

      const outcomes: Array<CleanupOutcome> = [];
      let chargedHere = 0;
      let rounds = 0;
      let noLongerQualified = 0;
      /** Each stored line is tried once a night, whichever round finds it; a kept copy never is. */
      const handled = new Set<string>();
      const lineKey = (line: CleanupLine) => `${line.engine}\n${line.id}`;
      for (const candidate of detected.candidates) {
        if (candidate.kept !== null) handled.add(lineKey(candidate.kept));
      }

      /**
       * Lines a search for `query` fetched in this memory for `engine`, every one added to the
       * evidence. `ok` is false when the engine's search failed, timed out or was not run.
       */
      const searchEvidence = Effect.fn("NightlyCleanup.searchEvidence")(function* (
        engine: "hindsight" | "graphiti",
        query: string,
        limit: number,
      ) {
        const found = yield* input.memory.search(bot.id, memory, query, limit).pipe(Effect.option);
        const listings = Option.isSome(found)
          ? found.value.filter((listing) => listing.engine === engine)
          : [];
        const batch: Array<CleanupLine> = [];
        for (const listing of listings) {
          for (const listed of listing.lines)
            batch.push({ ...listed, engine: listing.engine, memory });
        }
        judge.addEvidence(batch);
        const ok =
          listings.length > 0 && listings.every((listing) => listing.unavailable === undefined);
        return { batch, ok };
      });

      // A partial listing may leave out a line that contradicts a candidate: search each
      // candidate's claim first, so every removal is weighed against what those searches found.
      // A claim whose search failed or was not reached is left in place.
      const unverified = new Set<string>();
      const verified = new Set<string>();
      const claimVerifyKey = (engine: string, claim: string) => `${engine}\0${claim}`;
      /** On a partial listing, whether this claim's own contradiction search succeeded. */
      const contradictionChecked = Effect.fn("NightlyCleanup.contradictionChecked")(function* (
        engine: "hindsight" | "graphiti",
        claim: string,
      ) {
        const key = claimVerifyKey(engine, claim);
        if (!partialEngines.has(engine) || verified.has(key)) return true;
        if (unverified.has(key)) return false;
        if ((yield* pastDeadline) || !(yield* searchEvidence(engine, claim, searchLimit)).ok) {
          unverified.add(key);
          return false;
        }
        verified.add(key);
        return true;
      });
      if (partialEngines.size > 0) {
        const seenPairs = new Set<string>();
        for (const candidate of detected.candidates) {
          const eng = candidate.line.engine;
          if (eng !== "hindsight" && eng !== "graphiti") continue;
          if (!partialEngines.has(eng)) continue;
          const key = claimVerifyKey(eng, candidate.line.text);
          if (seenPairs.has(key)) continue;
          seenPairs.add(key);
          yield* contradictionChecked(eng, candidate.line.text);
        }
      }

      /** Reads a fact by id as it is now, or null when it is not a valid fact. */
      const freshLine = (read: Option.Option<EngineRead>, line: CleanupLine) => {
        const fact = factIn(read, line.id);
        if (fact === undefined || fact === "gone" || fact.state !== "valid") return null;
        const { state: _state, ...listed } = fact;
        // A fact's ingest time never changes, so the engine's proof for this id still holds.
        const proof =
          listed.ingestedAt === undefined && line.ingestedBeforeMs !== undefined
            ? { ingestedBeforeMs: line.ingestedBeforeMs }
            : {};
        return { ...listed, ...proof, engine: line.engine, memory } satisfies CleanupLine;
      };

      /**
       * Right before a removal: the line, and for a duplicate the kept copy, read by id and judged
       * again against all evidence gathered so far. Both must be valid and the same rule must hold
       * (for a duplicate: whitespace-equal claims, same scope, same known expiry).
       */
      const recheck = Effect.fn("NightlyCleanup.recheck")(function* (candidate: CleanupCandidate) {
        const ids = [candidate.line.id, ...(candidate.kept === null ? [] : [candidate.kept.id])];
        const read = yield* input.memory
          .read(bot.id, memory, candidate.line.engine, ids)
          .pipe(Effect.option);
        if (candidate.kept !== null && freshLine(read, candidate.kept) === null) {
          return "keeper-gone" as const;
        }
        const line = freshLine(read, candidate.line);
        const kept = candidate.kept === null ? null : freshLine(read, candidate.kept);
        return (
          (line === null ? null : judge.recheck(candidate, line, kept)) ?? ("changed" as const)
        );
      });

      /**
       * Invalidates one fact by id and reads it back. "removed" when it reads back invalidated;
       * "unknown" otherwise, which leaves its entry pending and charged and the lease held until a
       * later run reconciles it by id.
       */
      const invalidateAndConfirm = Effect.fn("NightlyCleanup.invalidateAndConfirm")(function* (
        candidate: CleanupCandidate,
      ) {
        const { line } = candidate;
        unsettled += 1;
        yield* input.memory
          .curate(
            bot.id,
            memory,
            line.engine,
            line.id,
            "invalidated",
            `Nightly memory cleanup: ${candidate.reason}`,
          )
          .pipe(Effect.orElseSucceed(() => "unanswered" as const));
        const read = yield* input.memory
          .read(bot.id, memory, line.engine, [line.id])
          .pipe(Effect.option);
        const fact = factIn(read, line.id);
        // A fact that reads back still valid right after an accepted change may only lag, so it
        // stays unknown (pending and charged) until a later run reconciles it by id; logging it
        // failed here could leave a removed fact with no undoable entry.
        const outcome =
          fact !== undefined && fact !== "gone" && fact.state === "invalidated"
            ? ("removed" as const)
            : ("unknown" as const);
        if (outcome !== "unknown") unsettled -= 1;
        return outcome;
      });

      /** Removes one line behind a write-ahead entry, or says why not. */
      const tryRemove = Effect.fn("NightlyCleanup.tryRemove")(function* (
        listed: CleanupCandidate,
        round: number,
      ) {
        handled.add(lineKey(listed.line));
        if (input.limit !== undefined && chargedTotal >= input.limit) return "limit" as const;
        if (yield* pastDeadline) {
          timedOut = true;
          return "time" as const;
        }
        if (!(yield* heartbeat)) {
          leaseLost = true;
          return "lease-lost" as const;
        }
        const rechecked = yield* recheck(listed);
        if (rechecked === "keeper-gone") return "keeper-gone" as const;
        if (rechecked === "changed") {
          noLongerQualified += 1;
          return "changed" as const;
        }
        const candidate = rechecked;
        if (!apply) {
          const capped = chargedHere >= perBotCap || chargedTotal >= globalCap;
          outcomes.push({
            candidate,
            round,
            status: capped ? "capped" : "would-remove",
            entryId: null,
            error: null,
          });
          if (capped) return "capped" as const;
          chargedHere += 1;
          chargedTotal += 1;
          return "would-remove" as const;
        }
        const { line } = candidate;
        const entryId = cleanupEntryId(nightKey, line.engine, line.id);
        const reserved = yield* reserveCleanupEntry(
          input.sql,
          {
            id: entryId,
            nightKey,
            capNight,
            capOwner,
            occurrenceId: input.occurrenceId,
            botThreadId: bot.id,
            botName: bot.name,
            engine: line.engine,
            memory,
            engineRef: line.id,
            text: line.text,
            source: line.source ?? null,
            savedAtMs: line.savedAt ?? null,
            expiresAtMs: line.expiresAtMs ?? null,
            untilDay: endDay(line) ?? null,
            reason: candidate.reason,
            detail:
              round === 0
                ? candidate.detail
                : `${candidate.detail}; found on search round ${round}`,
            keptRef: candidate.kept?.id ?? null,
            keptText: candidate.kept?.text ?? null,
            removedAt: isoAt(yield* Clock.currentTimeMillis),
            ownerId,
            engineDestination:
              (line.engine === "hindsight" || line.engine === "graphiti"
                ? locations.get(line.engine)?.destination
                : undefined) ?? null,
            hindsightBank:
              (line.engine === "hindsight" || line.engine === "graphiti"
                ? locations.get(line.engine)?.bank
                : undefined) ?? null,
          },
          { perOwner: perBotCap, global: globalCap },
          yield* lease,
        );
        if (reserved === "exists") return "exists" as const;
        if (reserved === "lease-lost") {
          leaseLost = true;
          return "lease-lost" as const;
        }
        if (reserved === "capped") {
          outcomes.push({ candidate, round, status: "capped", entryId: null, error: null });
          counters.capped += 1;
          return "capped" as const;
        }
        // Charged from here until its outcome is known.
        chargedHere += 1;
        chargedTotal += 1;
        const outcome = yield* invalidateAndConfirm(candidate);
        if (outcome === "removed") {
          yield* settleCleanupEntry(input.sql, entryId, "removed", null, yield* lease);
          outcomes.push({ candidate, round, status: "removed", entryId, error: null });
          counters.removed += 1;
          return "removed" as const;
        }
        const error = "the removal's outcome is not known yet; a later run reads the fact back";
        outcomes.push({ candidate, round, status: "pending", entryId, error });
        counters.failed += 1;
        return "pending" as const;
      });

      /**
       * What a search for `claim` fetched: every line goes into the contradiction evidence first,
       * then each is judged on its own. For a duplicate the copy to keep is chosen again among every
       * copy found so far (a sourced copy beats an unsourced one, then the newest); a copy that was
       * kept before stays too.
       */
      const searchSameRule = Effect.fn("NightlyCleanup.searchSameRule")(function* (
        claim: CleanupCandidate,
        kept: CleanupLine | null,
        proposed: number,
      ) {
        const eng = claim.line.engine === "graphiti" ? "graphiti" : "hindsight";
        // A dry run removes nothing, so it widens the window by the lines it already proposed for
        // this claim: what a real run's search would show once those were gone.
        const { batch } = yield* searchEvidence(
          eng,
          claim.line.text,
          apply ? searchLimit : searchLimit + proposed,
        );
        const fresh = batch.filter((line) => !handled.has(lineKey(line)));
        if (claim.reason !== "duplicate" || kept === null) {
          return {
            kept,
            next: fresh.flatMap((line) => judge.sameRule(claim, line) ?? []),
          };
        }
        const copies = fresh.filter((line) => isExactDuplicate(line, kept));
        const keeper = copies.reduce(keeperOf, kept);
        handled.add(lineKey(keeper));
        return {
          kept: keeper,
          next: copies.flatMap((line) =>
            line.id === keeper.id ? [] : (judge.duplicateOf(line, keeper) ?? []),
          ),
        };
      });

      const stops = (status: string) =>
        status === "limit" || status === "lease-lost" || status === "time";
      let stopped = false;
      let leftUnverified = 0;
      for (const candidate of detected.candidates) {
        if (stopped) break;
        if (handled.has(lineKey(candidate.line))) continue;
        if (unverified.has(claimVerifyKey(candidate.line.engine, candidate.line.text))) {
          handled.add(lineKey(candidate.line));
          leftUnverified += 1;
          continue;
        }
        const first = yield* tryRemove(candidate, 0);
        if (stops(first)) break;
        if (first === "keeper-gone") {
          notChecked.push(
            "kept copy gone: a duplicate was left because the copy to keep was not found",
          );
          continue;
        }
        if (first !== "removed" && first !== "would-remove") continue;
        // A search shows only its top results: search the same claim again after each round,
        // judging every newly found line on its own, until a round finds none or the limit stops it.
        let exhausted = false;
        let proposed = 1;
        let kept = candidate.kept;
        for (let round = 1; round <= CLEANUP_MAX_ROUNDS; round += 1) {
          if (yield* pastDeadline) {
            timedOut = true;
            stopped = true;
            exhausted = true;
            break;
          }
          rounds += 1;
          const found = yield* searchSameRule(candidate, kept, proposed);
          kept = found.kept;
          if (found.next.length === 0) {
            exhausted = true;
            break;
          }
          for (const next of found.next) {
            const nextEng = next.line.engine === "graphiti" ? "graphiti" : "hindsight";
            // A line found by a later search needs its own successful contradiction check too.
            if (!(yield* contradictionChecked(nextEng, next.line.text))) {
              handled.add(lineKey(next.line));
              leftUnverified += 1;
              continue;
            }
            const status = yield* tryRemove(next, round);
            if (status === "would-remove") proposed += 1;
            if (status === "keeper-gone") {
              notChecked.push(
                "kept copy gone: stopped removing copies of a claim because the copy to keep was not found",
              );
            }
            if (status === "capped" || status === "keeper-gone" || stops(status)) {
              stopped = stops(status);
              exhausted = true;
              break;
            }
          }
          if (exhausted) break;
        }
        if (!exhausted) {
          notChecked.push(
            `round limit: copies of a removed claim may remain after ${CLEANUP_MAX_ROUNDS} search rounds`,
          );
        }
      }
      if (leftUnverified > 0) {
        notChecked.push(
          `left in place: ${leftUnverified} ${leftUnverified === 1 ? "line" : "lines"} whose contradiction search failed or did not run on a partial listing`,
        );
      }
      if (noLongerQualified > 0) {
        notChecked.push(
          `rechecked: ${noLongerQualified} ${noLongerQualified === 1 ? "line" : "lines"} no longer qualified when read again right before removal`,
        );
      }
      if (leaseLost) notChecked.push("stopped: another cleanup run took the lease");
      if (timedOut) notChecked.push("stopped at the time cap");
      if (apply) {
        yield* finishCleanupRun(input.sql, {
          nightKey,
          status: timedOut ? "timed_out" : "completed",
          linesRead: detected.eligible.length,
          removed: counters.removed,
          capped: counters.capped,
          failed: counters.failed,
          notChecked,
          finishedAt: isoAt(yield* Clock.currentTimeMillis),
        });
      }
      const candidatesByReason = { "until-passed": 0, "day-review": 0, duplicate: 0 };
      for (const outcome of outcomes) candidatesByReason[outcome.candidate.reason] += 1;
      memories.push({
        nightKey,
        bot,
        memory,
        eligible: detected.eligible.length,
        candidatesByReason,
        rounds,
        charsRead: eligibleChars,
        notChecked,
        outcomes,
        skipped: false,
      });
    });

    // The time cap is checked between steps, never by interrupting one: a request already sent
    // finishes or times out on its own before the run moves on or gives the lease up.
    for (const target of targets) {
      if (leaseLost) break;
      if (yield* pastDeadline) {
        timedOut = true;
        break;
      }
      yield* cleanOne(target);
    }
    if (!graphitiCleanedAny && targets.length > 0 && memories.some((m) => !m.skipped)) {
      runNotes.push(GRAPHITI_NOT_CLEANED);
    }
    const all = memories.flatMap((report) => report.outcomes);
    return {
      night,
      mode: input.mode,
      memories,
      removed: all.filter((outcome) => outcome.status === "removed").length,
      capped: all.filter((outcome) => outcome.status === "capped").length,
      failed: all.filter((outcome) => outcome.status === "failed" || outcome.status === "pending")
        .length,
      reconciled,
      timedOut,
      skippedBots,
      notChecked: runNotes,
    } satisfies NightlyCleanupReport;
  });
  return yield* runHoldingLease().pipe(
    Effect.ensuring(
      apply
        ? Effect.suspend(() =>
            unsettled === 0 ? releaseCleanupLease(input.sql, ownerId) : Effect.void,
          ).pipe(Effect.ignore)
        : Effect.void,
    ),
  );
});

export type UndoCleanupResult =
  | { readonly kind: "restored"; readonly entry: CleanupEntry }
  | { readonly kind: "already_restored"; readonly entry: CleanupEntry }
  | { readonly kind: "not_removed"; readonly entry: CleanupEntry }
  | { readonly kind: "not_found" }
  | { readonly kind: "busy"; readonly message: string }
  | { readonly kind: "unavailable"; readonly entry: CleanupEntry; readonly message: string };

/**
 * Undoes one removal by setting the same fact valid by id in its recorded bank, holding the apply
 * lease through the change, read-back and log update (`busy` while a live run holds it). Restored
 * only when it reads back valid with its original text; otherwise `unavailable`, entry unchanged.
 */
export const undoCleanupRemoval = Effect.fn("NightlyCleanup.undo")(function* (input: {
  readonly sql: SqlClient.SqlClient;
  readonly memory: BotMemory["Service"];
  readonly entryId: string;
}) {
  yield* ensureCleanupTables(input.sql);
  const ownerId = makeLeaseOwnerId(`undo:${input.entryId}`);
  const held = yield* acquireCleanupLease(input.sql, ownerId, yield* Clock.currentTimeMillis);
  if (!held.held) {
    return {
      kind: "busy",
      message: "busy: a memory cleanup run is in progress; try again in a few minutes",
    } satisfies UndoCleanupResult;
  }
  let unsettled = false;
  const undoHoldingLease = Effect.gen(function* () {
    const entry = yield* findCleanupEntry(input.sql, input.entryId);
    if (entry === null) return { kind: "not_found" } satisfies UndoCleanupResult;
    if (entry.status === "restored") {
      return { kind: "already_restored", entry } satisfies UndoCleanupResult;
    }
    if (entry.status !== "removed") {
      return { kind: "not_removed", entry } satisfies UndoCleanupResult;
    }
    const bot = entry.botThreadId as ThreadId;
    const location =
      entry.engine === "hindsight" || entry.engine === "graphiti"
        ? yield* input.memory
            .locate(bot, entry.memory, entry.engine)
            .pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
    if (!sameLocation(entry, location)) {
      return { kind: "unavailable", entry, message: BANK_CHANGED } satisfies UndoCleanupResult;
    }
    unsettled = true;
    const answer = yield* input.memory
      .curate(bot, entry.memory, entry.engine, entry.engineRef, "valid", "Nightly cleanup undone")
      .pipe(Effect.orElseSucceed(() => "unanswered" as const));
    const read = yield* input.memory
      .read(bot, entry.memory, entry.engine, [entry.engineRef])
      .pipe(Effect.option);
    const fact = factIn(read, entry.engineRef);
    // Known either way once read back, or once the engine answered and nothing is in flight.
    if (fact !== undefined || answer !== "unanswered") unsettled = false;
    if (fact === "gone") {
      return {
        kind: "unavailable",
        entry,
        message: "unavailable: the fact is gone",
      } satisfies UndoCleanupResult;
    }
    if (
      fact === undefined ||
      fact.state !== "valid" ||
      normalizeWhitespace(fact.text) !== normalizeWhitespace(entry.text)
    ) {
      return {
        kind: "unavailable",
        entry,
        message: "unavailable: the fact could not be confirmed valid with its original text",
      } satisfies UndoCleanupResult;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const changed = yield* markCleanupEntryRestored(input.sql, entry.id, isoAt(nowMs), {
      ownerId,
      nowMs,
    });
    const after = (yield* findCleanupEntry(input.sql, entry.id)) ?? entry;
    if (!changed && after.status !== "restored") {
      return {
        kind: "unavailable",
        entry: after,
        message: "unavailable: the log could not be updated; the fact reads back valid",
      } satisfies UndoCleanupResult;
    }
    return {
      kind: changed ? "restored" : "already_restored",
      entry: after,
    } satisfies UndoCleanupResult;
  });
  // A change whose outcome is unknown keeps the lease until it lapses, as an applying run does.
  return yield* undoHoldingLease.pipe(
    Effect.ensuring(
      Effect.suspend(() =>
        unsettled ? Effect.void : releaseCleanupLease(input.sql, ownerId),
      ).pipe(Effect.ignore),
    ),
  );
});
