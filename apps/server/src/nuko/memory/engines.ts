import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  factWords,
  sameFact,
  type Staleness,
  type StalenessFact,
  stripRecallMetaSuffix,
} from "./hygiene.ts";
import {
  type MemoryScope,
  parseScopedMemory,
  scopesEqualForRetire,
  stripMemoryEnvelope,
} from "./scope.ts";
import { holdsSecret } from "./secrets.ts";
import {
  isCompletedStateClaim,
  resolveSupersededMemory,
  type SupersededResolution,
} from "./stateTransition.ts";

export type EngineName = "hindsight" | "honcho" | "graphiti";

export interface MemoryMatch {
  readonly engine: EngineName;
  /** own: one bot's memory; shared: what every bot reads; archive: a bot's read-only bank. */
  readonly memory: "own" | "shared" | "archive";
  /** The Bot whose memory or chat it came from, when the engine knows. */
  readonly bot?: ThreadId | undefined;
  readonly text: string;
  /** Structured scope (service, account, machine, purpose) parsed from this memory, when present. */
  readonly scope?: MemoryScope | undefined;
  /** Who stated or confirmed this memory, when present. */
  readonly source?: string | undefined;
  readonly said?: string | undefined;
  /** False when this memory's scope does not apply to the current query. */
  readonly applicable?: boolean | undefined;
  /** Set when the line no longer describes now; turns leave it out, a search ranks it last. */
  readonly stale?: Staleness | undefined;
  /** Earliest time this fact may enter an automatic turn prompt, in epoch ms. */
  readonly validFrom?: number | undefined;
  /** When this fact was reported or learned, in epoch ms. */
  readonly reportedAt?: number | undefined;
  /** When this line stops being true, in epoch ms (`null` = explicitly permanent). */
  readonly expiresAt?: number | null | undefined;
}

/** Data internal to provider recall, not part of the public search match. */
export interface EngineMemoryMatch extends MemoryMatch {
  /** Explicit-search only: preserves both end and age evidence until all engines finish. */
  readonly stalenessWitness?: StalenessFact | undefined;
  /** Internal: epoch ms when this fact ended (for cross-engine stale suppression). */
  readonly endedAt?: number | undefined;
  /** Internal: epoch ms when this fact was observed/valid (lets newer re-saves beat older ends). */
  readonly observedAt?: number | undefined;
}

export interface EngineRecall {
  /** Each group keeps the engine's own ranking. */
  readonly groups: ReadonlyArray<ReadonlyArray<EngineMemoryMatch>>;
  /** What could not be read, such as `hindsight: team` or `honcho`. */
  readonly unavailable: ReadonlyArray<string>;
  /** Nothing in this engine answered. */
  readonly down: boolean;
}

// Monotonic invalidation counters bumped on memory mutations so cached wake recalls stay fresh.
let sharedMemoryGeneration = 0;
const botMemoryGeneration = new Map<ThreadId, number>();

export function invalidateTurnRecallCache(
  botThreadId: ThreadId,
  scope: "own" | "shared" | "both",
): void {
  if (scope === "shared" || scope === "both") sharedMemoryGeneration += 1;
  if (scope === "own" || scope === "both") {
    botMemoryGeneration.set(botThreadId, (botMemoryGeneration.get(botThreadId) ?? 0) + 1);
  }
}

export function turnRecallGeneration(threadId: ThreadId): string {
  return `${sharedMemoryGeneration}:${botMemoryGeneration.get(threadId) ?? 0}`;
}

export interface RecallScope {
  readonly caller: ThreadId;
  /** Bots whose own memory to search. */
  readonly own: ReadonlyArray<ThreadId>;
  readonly shared: boolean;
  readonly archives: boolean;
}

export interface RecallBudget {
  /** One deadline for the whole search; what has not answered by then is left out. */
  readonly timeoutMs: number;
  /** Requests in flight at once. */
  readonly concurrency: number;
  /** Hindsight's recall token budget per bank. */
  readonly maxTokens: number;
  /** Honcho's number of conclusions, and Graphiti's number of facts per group. */
  readonly limit: number;
  /** Explicit recall needs the original staleness evidence for its final in-process rank. */
  readonly includeStalenessWitness?: boolean | undefined;
}

export interface ChatLine {
  readonly id: string;
  readonly author: "owner" | "bot";
  readonly text: string;
  /** When it was written, as an ISO timestamp. */
  readonly at?: string | undefined;
}

/**
 * One memory engine. Neither method fails: an engine that is down reports it, and the other
 * engines and the turn go on without it.
 */
export interface MemoryEngine {
  readonly name: EngineName;
  /** Read before a turn only when the owner typed the message: what this engine holds is about the owner. */
  readonly ownerTurnsOnly?: boolean | undefined;
  readonly recall: (
    scope: RecallScope,
    query: string,
    budget: RecallBudget,
  ) => Effect.Effect<EngineRecall>;
  /** A Bot's exchange with the owner, for engines that learn from conversations. */
  readonly observe?:
    | ((bot: ThreadId, lines: ReadonlyArray<ChatLine>) => Effect.Effect<void>)
    | undefined;
  /** What a Bot saved with its memory tools, in its own memory or the shared one. */
  readonly save?:
    | ((
        bot: ThreadId,
        memory: "own" | "shared",
        text: string,
        botName?: string,
        saveId?: string,
        until?: string,
        options?: {
          readonly occurredAt?: string | undefined;
          readonly durable?: boolean | undefined;
        },
      ) => Effect.Effect<void | boolean>)
    | undefined;
  /** Removes what one save added, found again from what was saved. Never fails. */
  readonly forget?: ((save: SavedMemory) => Effect.Effect<ForgetResult>) | undefined;
  readonly unlearn?:
    | ((bot: ThreadId, messageIds: ReadonlyArray<string>) => Effect.Effect<ForgetResult>)
    | undefined;
  /**
   * Marks what this engine holds that says nearly the same as `text`, in one Bot's own memory or
   * the shared one, as no longer true. The engine keeps it, so it can be restored. Never fails.
   */
  readonly retire?:
    | ((
        bot: ThreadId,
        memory: "own" | "shared",
        text: string,
        reason: string,
        options?: RetireOptions,
      ) => Effect.Effect<RetireResult>)
    | undefined;
  /**
   * nuko: Every current line this engine holds in one Bot's own memory or the shared one, newest
   * first, up to `limit`, for the nightly cleanup. Read-only. Never fails: what it could not read
   * is `unavailable`.
   */
  readonly list?:
    | ((bot: ThreadId, memory: "own" | "shared", limit: number) => Effect.Effect<EngineListing>)
    | undefined;
  /**
   * nuko: The stored lines this engine's search returns for `query` in one memory, with their ids,
   * at most `limit`. The nightly cleanup searches again for each claim it removed, since a search
   * shows only its top results and more copies can sit behind them. Read-only; never fails.
   */
  readonly search?:
    | ((
        bot: ThreadId,
        memory: "own" | "shared",
        query: string,
        limit: number,
      ) => Effect.Effect<EngineListing>)
    | undefined;
  /**
   * nuko: These stored facts in one memory, each read by id: its state, text and expiry, `gone`
   * when the engine holds no such fact, or left out when it did not answer. Read-only; never fails.
   */
  readonly read?:
    | ((
        bot: ThreadId,
        memory: "own" | "shared",
        ids: ReadonlyArray<string>,
      ) => Effect.Effect<EngineRead>)
    | undefined;
  /**
   * nuko: Sets one stored fact's curation state by id: `invalidated` retires it (kept for audit,
   * reversible), `valid` brings it back. Says whether the engine accepted it, held no such fact,
   * or gave no answer (the change may still land). Never fails.
   */
  readonly curate?:
    | ((
        bot: ThreadId,
        memory: "own" | "shared",
        id: string,
        state: CurationState,
        reason: string,
      ) => Effect.Effect<CurateAnswer>)
    | undefined;
  /**
   * nuko: Whether the engine's own ingest-time filter proves it ingested this fact before
   * `beforeMs`. False on any error, or when the engine does not honour the filter. Read-only.
   */
  readonly ingestedBefore?:
    | ((
        bot: ThreadId,
        memory: "own" | "shared",
        fact: Pick<ListedLine, "id" | "documentId">,
        beforeMs: number,
      ) => Effect.Effect<boolean>)
    | undefined;
  /**
   * nuko: Where this engine keeps one Bot's own memory or the shared one: its service and bank.
   * The nightly cleanup logs it with each removal, and reconciles or restores only while it is
   * unchanged. Undefined when the memory has no bank.
   */
  readonly locate?:
    | ((bot: ThreadId, memory: "own" | "shared") => EngineLocation | undefined)
    | undefined;
}

/** nuko: The service and bank one memory lives in. */
export interface EngineLocation {
  /** The engine's service address, without credentials. */
  readonly destination: string;
  readonly bank: string;
}

/** nuko: A stored fact's curation state. */
export type CurationState = "valid" | "invalidated";

/** nuko: An engine's answer to a curation change. Only a read-back says what happened. */
export type CurateAnswer = "accepted" | "gone" | "unanswered";

/** nuko: One stored fact read by id, valid or invalidated. */
export interface StoredFact extends ListedLine {
  readonly state: CurationState;
}

/** nuko: Facts read by id: each id answered maps to its fact or `gone`; one not answered is absent. */
export interface EngineRead {
  readonly facts: ReadonlyMap<string, StoredFact | "gone">;
  readonly unavailable?: string | undefined;
}

/** nuko: One stored line, as the nightly cleanup reads it. */
export interface ListedLine {
  /** The engine's own id for it: Hindsight's memory id. */
  readonly id: string;
  /** The line with its `[Scope: …]` header recovered, as recall shows it. */
  readonly text: string;
  readonly source?: string | undefined;
  /** When it was said or learned, in epoch ms. */
  readonly savedAt?: number | undefined;
  /** When the engine ingested it (Hindsight's `created_at`), in epoch ms; unset when not returned. */
  readonly ingestedAt?: number | undefined;
  /**
   * The engine proved, by its own ingest-time filter, that it ingested the line before this
   * instant (epoch ms). Set only by the nightly cleanup when `ingestedAt` is not returned.
   */
  readonly ingestedBeforeMs?: number | undefined;
  /** The engine's source document id (Hindsight's `document_id`), when it returns one. */
  readonly documentId?: string | undefined;
  /** Authoritative expiry from the engine or the expiry store, in epoch ms. */
  readonly expiresAtMs?: number | undefined;
  /**
   * The engine and the expiry store both hold no expiry for it, and the store was read: it never
   * ends. Unset with no `expiresAtMs`, its expiry is unknown.
   */
  readonly permanent?: true | undefined;
}

export interface EngineListing {
  readonly lines: ReadonlyArray<ListedLine>;
  /** Why some or all of it could not be read. */
  readonly unavailable?: string | undefined;
  /** More lines exist past `limit`. */
  readonly truncated?: boolean | undefined;
}

export interface RetireOptions {
  /**
   * Set when `text` is a quote a Bot took from recall without its `[Scope: …]` header. The engine
   * passes it what its own retire search found that says the same, under any scope (or
   * "unavailable" when the search failed), before it retires anything, and retires what it answers.
   */
  readonly resolveQuote?: ((found: QuoteCandidates) => Effect.Effect<QuoteResolution>) | undefined;
}

export type QuoteCandidates =
  | ReadonlyArray<{ readonly scope: MemoryScope | undefined; readonly sameWords: boolean }>
  | "unavailable";

export type QuoteResolution =
  | { readonly kind: "quote"; readonly text: string }
  | { readonly kind: "stop"; readonly failure: string };

export interface RetireResult {
  /** The lines this engine stopped recalling. */
  readonly retired: ReadonlyArray<string>;
  /** Why some or all of it could not be done. */
  readonly failure?: string | undefined;
}

/** One save by a Bot's memory tools, as Undo finds it again. */
export interface SavedMemory {
  readonly saveId: string;
  readonly bot: ThreadId;
  readonly memory: "own" | "shared";
  readonly text: string;
  /** The Hindsight bank it was retained in; absent when Hindsight did not keep it. */
  readonly hindsightBank?: string | undefined;
  readonly hindsightDocument?: string | undefined;
}

export type ForgetResult = { readonly removed: true } | { readonly removed: false; reason: string };

const NOTHING: EngineRecall = { groups: [], unavailable: [], down: false };

/**
 * Every text Nuko sends to an engine passes here: a query or line that holds a secret (a token, or
 * a command or path the credential check flags) never leaves Nuko.
 */
export function guardSecrets(engine: MemoryEngine): MemoryEngine {
  const { observe, save, retire } = engine;
  return {
    ...engine,
    recall: (scope, query, budget) =>
      holdsSecret(query) ? Effect.succeed(NOTHING) : engine.recall(scope, query, budget),
    observe:
      observe &&
      ((bot, lines) => {
        const clean = lines.filter(({ text }) => !holdsSecret(text));
        return clean.length === 0 ? Effect.void : observe(bot, clean);
      }),
    save:
      save &&
      ((bot, memory, text, botName, saveId, until, options) =>
        holdsSecret(text)
          ? Effect.succeed(false)
          : save(bot, memory, text, botName, saveId, until, options)),
    retire:
      retire &&
      ((bot, memory, text, reason, options) =>
        holdsSecret(text) || holdsSecret(reason)
          ? Effect.succeed({ retired: [] })
          : retire(bot, memory, text, reason, options)),
  };
}

export interface RecallResult {
  readonly matches: ReadonlyArray<MemoryMatch>;
  readonly unavailable: ReadonlyArray<string>;
  readonly truncated?: true;
}

/**
 * Give each group a turn before taking its next hit, and keep one line of those that say nearly
 * the same thing: the best-ranked one. Engines and banks often hold one fact in several wordings.
 */
export function interleave<T extends { readonly text: string }>(
  groups: ReadonlyArray<ReadonlyArray<T>>,
  /** Lines already chosen, which come first and count as seen. */
  before: ReadonlyArray<T> = [],
  /** A candidate that cannot be used must not suppress the next wording. */
  accept?: (item: T) => boolean,
): T[] {
  const merged = [...before];
  const seen = merged.map(({ text }) => factWords(text, "casefulPaths"));
  for (let rank = 0; groups.some((group) => rank < group.length); rank++) {
    for (const group of groups) {
      const item = group[rank];
      if (item === undefined) continue;
      const words = factWords(item.text, "casefulPaths");
      if (merged.some(({ text }) => text === item.text)) continue;
      if (seen.some((other) => sameFact(other, words, "recall"))) continue;
      if (accept?.(item) === false) continue;
      merged.push(item);
      seen.push(words);
    }
  }
  return merged;
}

/**
 * Returns a predicate identifying un-ended matches suppressed by another engine's `ended` record
 * for the same fact, scope, and memory bank (while letting genuinely newer re-saves through).
 */
export function buildEndedSuppressor(
  groups: ReadonlyArray<ReadonlyArray<EngineMemoryMatch>>,
): (match: EngineMemoryMatch) => boolean {
  const endedRecords = groups.flatMap((group) =>
    group
      .filter(({ stale }) => stale === "ended")
      .map((match) => ({
        memory: match.memory,
        bot: match.bot,
        words: factWords(stripMemoryEnvelope(stripRecallMetaSuffix(match.text)), "casefulPaths"),
        scope: match.scope ?? parseScopedMemory(match.text).scope,
        endedAt: match.endedAt,
      })),
  );
  return (match: EngineMemoryMatch): boolean => {
    if (endedRecords.length === 0) return false;
    const matchWords = factWords(
      stripMemoryEnvelope(stripRecallMetaSuffix(match.text)),
      "casefulPaths",
    );
    const matchScope = match.scope ?? parseScopedMemory(match.text).scope;
    return endedRecords.some((ended) => {
      if (ended.memory !== match.memory) return false;
      if (ended.memory !== "shared" && ended.bot !== match.bot) return false;
      if (!scopesEqualForRetire(ended.scope, matchScope)) return false;
      if (!sameFact(ended.words, matchWords, "recall")) return false;
      if (
        ended.endedAt !== undefined &&
        match.observedAt !== undefined &&
        match.observedAt > ended.endedAt
      ) {
        return false;
      }
      return true;
    });
  };
}

const UTC_DAY_MS = 86_400_000;

export const matchTimestampMs = (
  match: Pick<EngineMemoryMatch, "observedAt" | "reportedAt" | "validFrom">,
): number | undefined => {
  const observed =
    match.observedAt !== undefined && Number.isFinite(match.observedAt)
      ? match.observedAt
      : undefined;
  const reported =
    match.reportedAt !== undefined && Number.isFinite(match.reportedAt)
      ? match.reportedAt
      : undefined;
  if (observed !== undefined) {
    // Graphiti sometimes rounds same-day valid_at to UTC midnight; use created_at (reportedAt)
    // for intra-day ordering in that case, while preserving exact event timestamps otherwise.
    if (
      reported !== undefined &&
      observed % UTC_DAY_MS === 0 &&
      Math.floor(reported / UTC_DAY_MS) === Math.floor(observed / UTC_DAY_MS)
    ) {
      return reported;
    }
    return observed;
  }
  if (reported !== undefined) return reported;
  return match.validFrom !== undefined && Number.isFinite(match.validFrom)
    ? match.validFrom
    : undefined;
};

const memoryCanSupersede = (
  newer: Pick<EngineMemoryMatch, "memory" | "bot">,
  older: Pick<EngineMemoryMatch, "memory" | "bot">,
): boolean => {
  if (newer.memory === "shared") return true;
  if (newer.memory === "own") {
    return (older.memory === "own" || older.memory === "archive") && newer.bot === older.bot;
  }
  return false;
};

/**
 * Classifies how newer completed matches supersede an older match (`"superseded"`, `"trimmed"` for
 * mixed notes, or `"none"`), ignoring future-valid matches (`validFrom > nowMs`).
 */
export function buildSupersededResolver(
  groups: ReadonlyArray<ReadonlyArray<EngineMemoryMatch>>,
  isAlreadySuppressed?: (match: EngineMemoryMatch) => boolean,
  nowMs?: number,
): (match: EngineMemoryMatch) => SupersededResolution {
  const activeCompletions = groups.flatMap((group) =>
    group.flatMap((match) => {
      if (match.stale !== undefined || isAlreadySuppressed?.(match) === true) return [];
      if (nowMs !== undefined && match.validFrom !== undefined && match.validFrom > nowMs) {
        return [];
      }
      const ts = matchTimestampMs(match);
      if (ts === undefined || !isCompletedStateClaim(match.text)) return [];
      return [
        {
          memory: match.memory,
          bot: match.bot,
          text: match.text,
          scope: match.scope ?? parseScopedMemory(match.text).scope,
          ts,
        },
      ];
    }),
  );
  if (activeCompletions.length === 0) return () => ({ kind: "none" });
  return (match: EngineMemoryMatch): SupersededResolution => {
    const olderTs = matchTimestampMs(match);
    if (olderTs === undefined) return { kind: "none" };
    const olderScope = match.scope ?? parseScopedMemory(match.text).scope;
    const newerMatches = activeCompletions.filter(
      (newer) => newer.ts > olderTs && memoryCanSupersede(newer, match),
    );
    if (newerMatches.length === 0) return { kind: "none" };
    return resolveSupersededMemory(
      match.text,
      newerMatches.map((newer) => newer.text),
      {
        olderScope,
        newerScopes: newerMatches.map((newer) => newer.scope),
      },
    );
  };
}

/** Lines that still describe now come first; `current` leaves the others out. */
export function mergeRecalls(
  recalls: ReadonlyArray<EngineRecall>,
  keep: "all" | "current" = "all",
  accept?: (match: MemoryMatch) => boolean,
  nowMs?: number,
): RecallResult {
  const groups = recalls.flatMap(({ groups }) => groups);
  const suppressedByEnded = buildEndedSuppressor(groups);
  const resolveSuperseded = buildSupersededResolver(groups, suppressedByEnded, nowMs);
  const current = interleave(
    groups.map((group) =>
      group.flatMap((match) => {
        if (match.stale || suppressedByEnded(match)) return [];
        const resolution = resolveSuperseded(match);
        if (resolution.kind === "superseded") return [];
        if (resolution.kind === "trimmed") return [{ ...match, text: resolution.text }];
        return [match];
      }),
    ),
    [],
    accept,
  );
  return {
    matches:
      keep === "current"
        ? current
        : interleave(
            groups.map((group) =>
              group.flatMap((match) => {
                if (match.stale) return [match];
                if (resolveSuperseded(match).kind === "superseded") {
                  return [{ ...match, stale: "ended" as const }];
                }
                return [];
              }),
            ),
            current,
            accept,
          ),
    unavailable: recalls.flatMap(({ unavailable }) => unavailable),
  };
}

/** Creates a reader for the remaining budget, independent of wall-clock corrections. */
export const recallTimeRemaining = (timeoutMs: number) =>
  Clock.monotonicTimeNanos.pipe(
    Effect.map((startedAt) =>
      Clock.monotonicTimeNanos.pipe(
        Effect.map((now) => timeoutMs - Duration.toMillis(Duration.nanos(now - startedAt))),
      ),
    ),
  );

/**
 * Runs `run` for each item, at most `concurrency` at a time, all under one deadline. An item that
 * fails or is still running at the deadline is None.
 */
export const withinDeadline = Effect.fn("NukoMemory.withinDeadline")(function* <A, B, E>(
  items: Iterable<A>,
  run: (item: A, timeoutMs: number) => Effect.Effect<B, E>,
  budget: Pick<RecallBudget, "timeoutMs" | "concurrency">,
) {
  const remaining = yield* recallTimeRemaining(budget.timeoutMs);
  return yield* Effect.forEach(
    items,
    (item) =>
      Effect.gen(function* () {
        const left = yield* remaining;
        if (left <= 0) return Option.none<B>();
        return yield* run(item, left).pipe(Effect.timeout(left), Effect.option);
      }),
    { concurrency: budget.concurrency },
  );
});
