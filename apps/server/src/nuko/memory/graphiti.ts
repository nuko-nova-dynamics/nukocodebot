import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { GraphitiConfig } from "./config.ts";
import {
  type ChatLine,
  type CurateAnswer,
  type CurationState,
  type EngineListing,
  type EngineLocation,
  type EngineMemoryMatch,
  type EngineRead,
  type EngineRecall,
  type ForgetResult,
  invalidateTurnRecallCache,
  type ListedLine,
  type MemoryEngine,
  type MemoryMatch,
  type RecallBudget,
  type RecallScope,
  type RetireOptions,
  type RetireResult,
  type SavedMemory,
  type StoredFact,
  withinDeadline,
} from "./engines.ts";
import {
  addMemoryEpisodeRef,
  forgetMemoryContentHash,
  forgetMemoryContentHashByEpisode,
  forgetMemoryContentHashesByEpisodes,
  forgetMemoryContentHashesMatching,
  getMemoryContentHash,
  memoryContentHash,
  planForgetEpisodeRef,
  recordMemoryContentHash,
  removeMemoryEpisodeRef,
} from "./contentHashes.ts";
import {
  expiryForEpisodes,
  expiryForRecalledMemory,
  rebindMemoryExpiryEpisode,
} from "./expiries.ts";
import { sendJson } from "./http.ts";
import {
  clipMemoryText,
  factWords,
  formatWithUntil,
  sameFact,
  staleness,
  stalenessDeadlineMs,
  type StalenessFact,
  stripQuoteContext,
} from "./hygiene.ts";
import { ownerWords } from "../owner.ts";
import { makeOutboxes } from "./outbox.ts";
import {
  consensusScope,
  type MemoryScope,
  mergeRecoveredScope,
  normalizeMemoryScope,
  parseScopedMemory,
  scopesEqualForRetire,
  stripMemoryEnvelope,
} from "./scope.ts";

const ScopeRecord = Schema.Struct({
  service: Schema.optional(Schema.String),
  account: Schema.optional(Schema.String),
  machine: Schema.optional(Schema.String),
  purpose: Schema.optional(Schema.String),
});

const Facts = Schema.Struct({
  facts: Schema.Array(
    Schema.Struct({
      /** The fact's id; a service older than Bot forgetting does not send it. */
      uuid: Schema.optional(Schema.String),
      fact: Schema.String,
      valid_at: Schema.NullOr(Schema.String),
      invalid_at: Schema.NullOr(Schema.String),
      expired_at: Schema.optional(Schema.NullOr(Schema.String)),
      created_at: Schema.String,
      authors: Schema.optional(Schema.Array(Schema.String)),
      /** Supporting episode ids (`nuko:` prefix stripped); absent on older Graphiti servers. */
      episodes: Schema.optional(Schema.Array(Schema.String)),
      /** Scopes persisted on supporting episodes; absent on older Graphiti servers. */
      scopes: Schema.optional(Schema.Array(ScopeRecord)),
      /** Source labels persisted on supporting episodes; absent on older Graphiti servers. */
      sources: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
});
const isFacts = Schema.is(Facts);
const Added = Schema.Struct({ added: Schema.Boolean });
const isAdded = Schema.is(Added);
// The service answers deleted: true also for an episode it never held.
const isDeleted = Schema.is(Schema.Struct({ deleted: Schema.Literal(true) }));
const isEnded = Schema.is(Schema.Struct({ ended: Schema.Boolean }));

// Graphiti reads each episode with several model calls, and may queue it behind others first.
const WRITE_TIMEOUT_MS = 300_000;
const OUTBOX_LIMIT = 50;
// What a Bot wrote matters less than what the owner said, and each character costs model time.
const BOT_LINE_LIMIT = 4_000;
const LINE_LIMIT = 12_000;

/** One graph for what every Bot shares, and one for each Bot's own memory. */
export const SHARED_GROUP = "nuko-shared";
const botGroup = (bot: ThreadId) =>
  ("nuko-bot-" + bot.replace(/[^A-Za-z0-9_-]/gu, "-")).slice(0, 100);
const saveGroup = (bot: ThreadId, memory: "own" | "shared") =>
  memory === "own" ? botGroup(bot) : SHARED_GROUP;
export const graphitiSaveEpisodeId = (bot: ThreadId, saveId: string) => `saved-${bot}-${saveId}`;
const savedEpisodeId = graphitiSaveEpisodeId;
export const SHARED_SAYS = "shared this with every bot: ";
// The name may hold quotes of its own, so the prefix ends at the first closing quote before it.
const SHARED_PREFIX = /^(?:A Nuko bot|The Nuko bot “.*?”) shared this with every bot: /su;

const Episode = Schema.Struct({
  id: Schema.String,
  body: Schema.String,
  source: Schema.Literals(["message", "text"]),
  description: Schema.String,
  /** The Bot that wrote or saved it; recall names it for shared facts. */
  author: ThreadId,
  scope: Schema.optional(ScopeRecord),
  source_label: Schema.optional(Schema.String),
  at: Schema.String,
  /** Local deduplication digest; stripped before posting to Graphiti. */
  content_hash: Schema.optional(Schema.String),
});
type Episode = typeof Episode.Type;

/** The day, and the UTC time when Graphiti knows more than the day. */
const when = (iso: string) => {
  const time = iso.slice(11, 16);
  return time === "" || time === "00:00" ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${time} UTC`;
};

/** A fact with the dates Graphiti holds for it, so a Bot can say what changed and when. */
function datedFact(
  fact: {
    readonly fact: string;
    readonly valid_at: string | null;
    readonly invalid_at: string | null;
    readonly created_at: string;
  },
  now: number,
) {
  const { valid_at: from, invalid_at: until } = fact;
  if (from !== null && until !== null) {
    return `${fact.fact} (true from ${when(from)} until ${when(until)})`;
  }
  if (until !== null) {
    // A recorded future end is not a claim about whether the fact is true at settlement.
    if (Date.parse(until) > now) {
      return `${fact.fact} (learned ${when(fact.created_at)}, recorded end ${when(until)})`;
    }
    return `${fact.fact} (no longer true since ${when(until)})`;
  }
  if (from !== null) return `${fact.fact} (true since ${when(from)})`;
  return `${fact.fact} (learned ${when(fact.created_at)})`;
}

const clip = (text: string, limit: number) =>
  text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;

const factEndedMs = (fact: {
  readonly invalid_at: string | null;
  readonly expired_at?: string | null | undefined;
}): number | undefined => {
  const endedIso = fact.invalid_at ?? fact.expired_at ?? null;
  if (endedIso === null) return undefined;
  const parsed = Date.parse(endedIso);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const isFactEndedAt = (
  fact: {
    readonly invalid_at: string | null;
    readonly expired_at?: string | null | undefined;
  },
  now: number,
): boolean => {
  const endedMs = factEndedMs(fact);
  return endedMs !== undefined && endedMs <= now;
};

/** The scope a stored fact or saved line holds: its episodes' shared scope, then its own header. */
function storedFactScope(
  candidate: string,
  candidateScopes?: ReadonlyArray<MemoryScope>,
  candidateEpisodes?: ReadonlyArray<string>,
) {
  const episodeScope =
    candidateScopes !== undefined &&
    candidateScopes.length > 0 &&
    (candidateEpisodes === undefined || candidateScopes.length === candidateEpisodes.length)
      ? consensusScope(candidateScopes)
      : undefined;
  return normalizeMemoryScope({ ...episodeScope, ...parseScopedMemory(candidate).scope });
}

/** Whether `candidate` says what `text` says, scope aside. */
function makeWordsMatcher(text: string) {
  const target = factWords(text, "casefulPaths");
  const targetBodyWords = factWords(stripMemoryEnvelope(text), "casefulPaths");
  return (candidate: string) =>
    sameFact(target, factWords(candidate, "casefulPaths")) ||
    sameFact(targetBodyWords, factWords(stripMemoryEnvelope(candidate), "casefulPaths"));
}

const authorOf = (fact: (typeof Facts.Type)["facts"][number]) => {
  const author = fact.authors?.[0];
  return author === undefined ? undefined : ThreadId.make(author);
};

/** What recall weighs to tell whether a fact still describes now. */
function factStaleness(
  fact: (typeof Facts.Type)["facts"][number],
  memory: MemoryMatch["memory"],
  bot: ThreadId | undefined,
) {
  let storedExpiry: number | null | undefined;
  if (fact.episodes !== undefined) {
    const resolved = expiryForEpisodes({ memory, bot, episodeIds: fact.episodes });
    storedExpiry =
      resolved.kind === "expires"
        ? resolved.expiresAtMs
        : resolved.kind === "permanent"
          ? null
          : undefined;
  } else {
    storedExpiry = expiryForRecalledMemory({ memory, bot, text: fact.fact });
  }
  // Prefer Graphiti's valid-time end (`invalid_at`); only fall back to transaction-time
  // `expired_at` when `invalid_at` is absent so future-dated facts are not ended early.
  const endedIso = fact.invalid_at ?? fact.expired_at ?? null;
  const stalenessInput = {
    // A status ages from when it was reported, not from when the work began.
    text: fact.fact,
    said: fact.created_at,
    ended: endedIso,
    ...(storedExpiry === undefined ? {} : { expiresAtMs: storedExpiry }),
  };
  return { storedExpiry, endedIso, stalenessInput };
}

function makeFactMatcher(text: string) {
  const targetScope = parseScopedMemory(text).scope;
  const sameWords = makeWordsMatcher(text);
  return (
    candidate: string,
    candidateScopes?: ReadonlyArray<MemoryScope>,
    candidateEpisodes?: ReadonlyArray<string>,
  ) =>
    // Never cross scope boundaries: unscoped only matches unscoped; scoped only matches the same scope.
    scopesEqualForRetire(
      targetScope,
      storedFactScope(candidate, candidateScopes, candidateEpisodes),
    ) && sameWords(candidate);
}

export function graphitiEngine(config: GraphitiConfig): MemoryEngine {
  const call = (path: string, body: object, timeoutMs: number) =>
    sendJson({ url: new URL(path, config.url), key: config.key, body, timeoutMs });

  const recall = Effect.fn("Graphiti.recall")(function* (
    scope: RecallScope,
    query: string,
    budget: RecallBudget,
  ) {
    const groups = new Map<string, Pick<MemoryMatch, "memory" | "bot">>();
    for (const bot of scope.own) groups.set(botGroup(bot), { memory: "own", bot });
    if (scope.shared) groups.set(SHARED_GROUP, { memory: "shared" });
    if (groups.size === 0) return { groups: [], unavailable: [], down: false };
    const results = yield* withinDeadline(
      [...groups.keys()],
      (group, timeoutMs) =>
        call("v1/search", { group, query, limit: budget.limit }, timeoutMs).pipe(
          Effect.filterOrFail(isFacts, () => "unexpected response"),
        ),
      budget,
    );
    const now = yield* Clock.currentTimeMillis;
    const matches: EngineMemoryMatch[][] = [];
    const unavailable: string[] = [];
    for (const [index, [group, label]] of [...groups].entries()) {
      const result = results[index];
      if (result === undefined || result._tag === "None") {
        unavailable.push(`graphiti: ${group}`);
        continue;
      }
      matches.push(
        result.value.facts.map((fact) => {
          const bot = label.bot ?? fact.authors?.[0];
          const botId = bot === undefined ? undefined : ThreadId.make(bot);
          const { storedExpiry, endedIso, stalenessInput } = factStaleness(
            fact,
            label.memory,
            botId,
          );
          const stale = staleness(stalenessInput, now);
          const expiresAt = stalenessDeadlineMs(stalenessInput);
          const validFrom = Date.parse(fact.valid_at ?? "");
          const createdMs = Date.parse(fact.created_at ?? "");
          const observedAt = Number.isFinite(validFrom)
            ? validFrom
            : Number.isFinite(createdMs)
              ? createdMs
              : undefined;
          const reportedAt = Number.isFinite(createdMs) ? createdMs : undefined;
          const endedAt =
            stale === "ended"
              ? endedIso !== null && Number.isFinite(Date.parse(endedIso))
                ? Date.parse(endedIso)
                : expiresAt
              : undefined;
          const episodeScope: MemoryScope | undefined =
            fact.scopes !== undefined &&
            fact.scopes.length > 0 &&
            (fact.episodes === undefined || fact.scopes.length === fact.episodes.length)
              ? consensusScope(fact.scopes.map((s) => normalizeMemoryScope(s)))
              : undefined;
          const episodeSource =
            fact.sources !== undefined && fact.sources.length === 1 ? fact.sources[0] : undefined;
          const merged = mergeRecoveredScope(fact.fact, {
            scope: episodeScope,
            source: episodeSource,
          });
          return {
            engine: "graphiti" as const,
            memory: label.memory,
            ...(botId === undefined ? {} : { bot: botId }),
            text: datedFact({ ...fact, invalid_at: endedIso, fact: merged.text }, now),
            ...(merged.scope === undefined ? {} : { scope: merged.scope }),
            ...(merged.source === undefined ? {} : { source: merged.source }),
            ...(stale === undefined ? {} : { stale }),
            ...(endedAt === undefined ? {} : { endedAt }),
            ...(observedAt === undefined ? {} : { observedAt }),
            ...(Number.isFinite(validFrom) ? { validFrom } : {}),
            ...(reportedAt === undefined ? {} : { reportedAt }),
            ...(stale === undefined && expiresAt !== undefined && expiresAt > now
              ? { expiresAt }
              : stale === undefined && storedExpiry === null
                ? { expiresAt: null }
                : {}),
            ...(budget.includeStalenessWitness && expiresAt !== undefined
              ? { stalenessWitness: stalenessInput }
              : {}),
          };
        }),
      );
    }
    return {
      groups: matches,
      unavailable,
      down: unavailable.length === groups.size,
    } satisfies EngineRecall;
  });

  const destination = config.url.href;

  /** Graphiti skips an episode id it already holds, so a resend is harmless. */
  const send = makeOutboxes({
    engine: "Graphiti",
    destination,
    limit: OUTBOX_LIMIT,
    batchSize: 1,
    isItem: Schema.is(Episode),
    send: (group: string, [episode]: ReadonlyArray<Episode>) => {
      if (episode === undefined) return Effect.void;
      const { content_hash: contentHash, ...wireEpisode } = episode;
      return call("v1/episodes", { group, ...wireEpisode }, WRITE_TIMEOUT_MS).pipe(
        Effect.filterOrFail(isAdded, () => "unexpected response"),
        Effect.tap(() =>
          Effect.gen(function* () {
            if (contentHash !== undefined) {
              const ackMs = yield* Clock.currentTimeMillis;
              yield* recordMemoryContentHash(
                destination,
                group,
                contentHash,
                episode.id,
                episode.body,
                ackMs,
              );
            }
            invalidateTurnRecallCache(episode.author, group === SHARED_GROUP ? "shared" : "own");
          }),
        ),
        Effect.asVoid,
      );
    },
  });

  const observe = Effect.fn("Graphiti.observe")(function* (
    bot: ThreadId,
    lines: ReadonlyArray<ChatLine>,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* send(
      botGroup(bot),
      lines.flatMap(({ id, author, text, at }) =>
        text.trim() === ""
          ? []
          : [
              {
                id,
                body:
                  author === "owner"
                    ? `${ownerWords().Name}: ${clipMemoryText(text, LINE_LIMIT)}`
                    : `Bot: ${clipMemoryText(text, BOT_LINE_LIMIT)}`,
                source: "message" as const,
                description: `${ownerWords().Possessive} chat with a Nuko bot (preserve service, account, machine, purpose scope and speaker)`,
                author: bot,
                at: at ?? now,
              },
            ],
      ),
    );
  });

  // A save is new every time; only an outbox retry of the same save reuses its id.
  let saves = 0;
  const save = Effect.fn("Graphiti.save")(function* (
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
  ) {
    const name = botName === undefined ? "A Nuko bot" : `The Nuko bot “${botName}”`;
    saves += 1;
    const raw = memory === "own" ? text : `${name} ${SHARED_SAYS}${text}`;
    const suffix = until === undefined ? "" : ` (until ${until.trim()})`;
    let body: string;
    if (suffix !== "") {
      const base = raw.toLowerCase().endsWith(suffix.toLowerCase())
        ? raw.slice(0, -suffix.length).trimEnd()
        : raw.trimEnd();
      body =
        formatWithUntil(clipMemoryText(base, LINE_LIMIT - suffix.length), until) ??
        clipMemoryText(raw, LINE_LIMIT);
    } else {
      body = clipMemoryText(raw, LINE_LIMIT);
    }
    const parsedScope = parseScopedMemory(text);
    const group = saveGroup(bot, memory);
    const nowMs = yield* Clock.currentTimeMillis;
    const episodeId = savedEpisodeId(bot, saveId ?? `${nowMs}-${saves}`);
    const contentHash = memoryContentHash(body, parsedScope.scope, parsedScope.source, until);
    const existing = yield* getMemoryContentHash(destination, group, contentHash);
    if (existing !== undefined) {
      // Revalidate against Graphiti before suppressing: a contradictory episode may have
      // invalidated the earlier fact on the Graphiti server without calling Nuko's forget/retire.
      const revalidated = yield* call(
        "v1/search",
        { group, query: clip(text, 4_000), limit: 10 },
        5_000,
      ).pipe(
        Effect.filterOrFail(isFacts, () => "unexpected response"),
        Effect.option,
      );
      if (revalidated._tag === "Some") {
        const checkNow = yield* Clock.currentTimeMillis;
        const facts = revalidated.value.facts;
        const normalizedExistingId = existing.episodeId.replace(/^nuko:/u, "");
        const hasEpisodeMetadata = facts.some((fact) => fact.episodes !== undefined);
        let stillActive = false;
        if (hasEpisodeMetadata) {
          const supporting = facts.filter(
            (fact) =>
              fact.episodes?.some((ep) => ep.replace(/^nuko:/u, "") === normalizedExistingId) ===
              true,
          );
          stillActive =
            supporting.length > 0 && supporting.every((fact) => !isFactEndedAt(fact, checkNow));
        } else {
          const matchesTarget = makeFactMatcher(text);
          const matching = facts.filter((fact) =>
            matchesTarget(fact.fact, fact.scopes, fact.episodes),
          );
          stillActive =
            matching.some((fact) => !isFactEndedAt(fact, checkNow)) &&
            !matching.some((fact) => {
              const endedMs = factEndedMs(fact);
              return endedMs !== undefined && endedMs <= checkNow && endedMs >= existing.savedAt;
            });
        }
        if (stillActive) {
          yield* addMemoryEpisodeRef(destination, group, episodeId, existing.episodeId);
          // Rebind the deduped save's expiry row to the retained Graphiti episode so undoing the
          // original save preserves authoritative expiry lookup for surviving saves.
          yield* rebindMemoryExpiryEpisode(episodeId, existing.episodeId);
          return true;
        }
        // Historical fact was invalidated, expired, or removed; drop stale hash and re-assert.
        yield* forgetMemoryContentHash(destination, group, contentHash);
      }
    }
    const atIso =
      options?.occurredAt !== undefined && Number.isFinite(Date.parse(options.occurredAt))
        ? options.occurredAt
        : DateTime.formatIso(yield* DateTime.now);
    const episode: Episode = {
      id: episodeId,
      body,
      source: "text",
      description: memory === "own" ? "A Nuko bot's note" : `Shared by ${name}`,
      author: bot,
      ...(parsedScope.scope === undefined ? {} : { scope: parsedScope.scope }),
      ...(parsedScope.source === undefined ? {} : { source_label: parsedScope.source }),
      at: atIso,
      content_hash: contentHash,
    };
    if (options?.durable === true) {
      return yield* send.stage(group, [episode]);
    }
    yield* send(group, [episode], "lost");
    return true;
  });

  /**
   * Takes a save back from the outbox, or has Nuko's Graphiti service remove its episode with the
   * facts and entities only it supported. A fact it ended keeps its end date.
   */
  const forget = Effect.fn("Graphiti.forget")(function* (saved: SavedMemory) {
    const group = saveGroup(saved.bot, saved.memory);
    const id = savedEpisodeId(saved.bot, saved.saveId);
    const refPlan = yield* planForgetEpisodeRef(destination, group, id);
    if (refPlan.kind === "shared") {
      // Another independent save still owns this supporting Graphiti episode; release only this ref.
      yield* removeMemoryEpisodeRef(destination, group, id);
      return { removed: true } as ForgetResult;
    }
    if (refPlan.kind === "already_released") {
      return { removed: true } as ForgetResult;
    }
    const targetEpisodeId = refPlan.kind === "last" ? refPlan.graphitiEpisodeId : id;
    if (refPlan.kind === "untracked") {
      // Only a save never sent is gone by taking it back; any other needs Graphiti's own answer.
      const queued = yield* send.cancel(group, id);
      if (queued === "queued") {
        yield* forgetMemoryContentHashByEpisode(destination, group, id);
        return { removed: true } as ForgetResult;
      }
      if (queued === "kept") {
        return {
          removed: false,
          reason: "Nuko could not take it out of its queue of writes. Try Undo again.",
        } as ForgetResult;
      }
      if (queued === "sending") {
        return {
          removed: false,
          reason: "Graphiti is still reading it. Try Undo again in a few minutes.",
        } as ForgetResult;
      }
    }
    const deleted = yield* call(
      "v1/episodes/delete",
      { group, id: targetEpisodeId },
      WRITE_TIMEOUT_MS,
    ).pipe(
      Effect.map((body): ForgetResult =>
        isDeleted(body)
          ? { removed: true }
          : { removed: false, reason: "Graphiti did not confirm the delete." },
      ),
      Effect.orElseSucceed((): ForgetResult => ({
        removed: false,
        reason:
          "Graphiti did not answer, or its service is older than Undo (update scripts/nuko/graphiti).",
      })),
    );
    if (deleted.removed) {
      if (refPlan.kind === "last") {
        yield* removeMemoryEpisodeRef(destination, group, id);
      }
      yield* forgetMemoryContentHashByEpisode(destination, group, targetEpisodeId);
    }
    return deleted;
  });

  const unlearn = Effect.fn("Graphiti.unlearn")(function* (
    bot: ThreadId,
    messageIds: ReadonlyArray<string>,
  ) {
    const group = botGroup(bot);
    const results = yield* Effect.forEach(
      messageIds,
      Effect.fnUntraced(function* (id) {
        const waiting = yield* send.cancel(group, id);
        if (waiting === "queued") return true;
        return yield* call("v1/episodes/delete", { group, id }, WRITE_TIMEOUT_MS).pipe(
          Effect.map((body) => waiting !== "sending" && waiting !== "kept" && isDeleted(body)),
          Effect.orElseSucceed(() => false),
        );
      }),
      { concurrency: 4 },
    );
    return results.every(Boolean)
      ? ({ removed: true } as ForgetResult)
      : ({ removed: false, reason: "it did not confirm every delete" } as ForgetResult);
  });

  /** Ends the facts that say nearly what `text` says, as of now; Graphiti keeps them, dated. */
  const retire = Effect.fn("Graphiti.retire")(function* (
    bot: ThreadId,
    memory: "own" | "shared",
    text: string,
    reason: string,
    options?: RetireOptions,
  ) {
    const group = saveGroup(bot, memory);
    const savedText = (body: string) =>
      memory === "shared" ? body.replace(SHARED_PREFIX, "") : body;
    // Taken before the search, so a save that leaves the queue meanwhile is still accounted for.
    const pending = send
      .pending(group)
      .filter(({ source }) => source === "text")
      .map((episode) => ({ episode, saved: savedText(episode.body) }));
    const search = (quote: string) =>
      call(
        "v1/search",
        { group, query: clip(stripMemoryEnvelope(quote) || quote, 4_000), limit: 10 },
        10_000,
      ).pipe(
        Effect.filterOrFail(isFacts, () => "unexpected response"),
        Effect.option,
      );
    // A Bot may quote Hindsight's copy of the line, with its `| When: …` context.
    let target = stripQuoteContext(text);
    let searched: Option.Option<typeof Facts.Type> | undefined;
    if (options?.resolveQuote !== undefined) {
      searched = yield* search(target);
      const checkedAt = yield* Clock.currentTimeMillis;
      const quoted = makeWordsMatcher(target);
      const isCurrent = (candidate: StalenessFact) => staleness(candidate, checkedAt) !== "ended";
      const resolved = yield* options.resolveQuote(
        searched._tag === "None"
          ? "unavailable"
          : [
              // A line already ended or expired is not what the Bot asks to forget.
              ...pending
                .filter(({ saved }) => isCurrent({ text: saved }))
                .map(({ saved }) => ({
                  scope: storedFactScope(saved),
                  sameWords: quoted(saved),
                })),
              ...searched.value.facts
                .filter((fact) =>
                  isCurrent(
                    factStaleness(fact, memory, memory === "own" ? bot : authorOf(fact))
                      .stalenessInput,
                  ),
                )
                .map((fact) => ({
                  scope: storedFactScope(fact.fact, fact.scopes, fact.episodes),
                  sameWords: quoted(fact.fact),
                })),
            ],
      );
      if (resolved.kind === "stop") {
        return { retired: [], failure: resolved.failure } satisfies RetireResult;
      }
      target = stripQuoteContext(resolved.text);
    }
    const matchesTarget = makeFactMatcher(target);
    const retired: string[] = [];
    let failure: string | undefined;
    // A save Graphiti has not received yet would bring the line back after this.
    for (const { episode, saved } of pending) {
      if (!matchesTarget(saved)) continue;
      // Only a save never sent is surely gone; Graphiti may hold one it was sent.
      const cancelled = yield* send.cancel(group, episode.id);
      if (cancelled === "queued") {
        yield* forgetMemoryContentHashByEpisode(destination, group, episode.id);
        retired.push(saved);
      } else if (cancelled === "kept") {
        failure = "Nuko could not take a queued save that repeats it out of its queue.";
      } else {
        failure =
          "Graphiti may still be reading a save that repeats it. Forget it again in a few minutes.";
      }
    }
    const found = searched ?? (yield* search(target));
    if (found._tag === "None") {
      return { retired, failure: failure ?? "Graphiti did not answer." } satisfies RetireResult;
    }
    // A fact due to end later is still true now.
    const now = yield* Clock.currentTimeMillis;
    const isSavedMatch = (savedBody: string) =>
      matchesTarget(memory === "shared" ? savedBody.replace(SHARED_PREFIX, "") : savedBody);
    // Also clean hashes for matching facts already ended (e.g. a retry after a lost end response).
    const alreadyEndedMatches = found.value.facts.filter(
      (fact) =>
        fact.invalid_at !== null &&
        Date.parse(fact.invalid_at) <= now &&
        matchesTarget(fact.fact, fact.scopes, fact.episodes),
    );
    for (const fact of alreadyEndedMatches) {
      if (fact.episodes !== undefined && fact.episodes.length > 0) {
        yield* forgetMemoryContentHashesByEpisodes(destination, group, fact.episodes);
      }
    }
    if (alreadyEndedMatches.length > 0) {
      yield* forgetMemoryContentHashesMatching(destination, group, isSavedMatch);
    }
    const matches = found.value.facts.filter(
      (fact) =>
        !(fact.invalid_at !== null && Date.parse(fact.invalid_at) <= now) &&
        matchesTarget(fact.fact, fact.scopes, fact.episodes),
    );
    let endedAny = false;
    for (const fact of matches) {
      if (fact.uuid === undefined) {
        failure = "Graphiti's service is older than forgetting (update scripts/nuko/graphiti).";
        continue;
      }
      const ended = yield* call(
        "v1/facts/end",
        { group, uuid: fact.uuid, reason: clip(reason, 500) },
        10_000,
      ).pipe(
        Effect.map((body) => isEnded(body) && body.ended),
        Effect.orElseSucceed(() => false),
      );
      if (ended) {
        endedAny = true;
        retired.push(fact.fact);
        if (fact.episodes !== undefined && fact.episodes.length > 0) {
          yield* forgetMemoryContentHashesByEpisodes(destination, group, fact.episodes);
        }
      } else {
        // An older Graphiti service waits for a new message it is reading, which takes minutes.
        failure ??=
          "Graphiti did not confirm it ended every match; it may be busy reading new messages. Recall it again in a few minutes, and forget it again if it is still current.";
      }
    }
    if (endedAny) {
      yield* forgetMemoryContentHashesMatching(destination, group, isSavedMatch);
    }
    return { retired, ...(failure === undefined ? {} : { failure }) } satisfies RetireResult;
  });

  const isListFacts = Schema.is(
    Schema.Struct({
      facts: Facts.fields.facts,
      truncated: Schema.optional(Schema.Boolean),
    }),
  );
  const isRestored = Schema.is(Schema.Struct({ restored: Schema.Boolean }));

  const toListedLine = (
    fact: (typeof Facts.Type)["facts"][number],
    memory: "own" | "shared",
    bot: ThreadId,
  ): ListedLine | null => {
    if (fact.uuid === undefined) return null;
    const authorId = memory === "own" ? bot : authorOf(fact);
    const { storedExpiry } = factStaleness(fact, memory, authorId);
    const createdMs = Date.parse(fact.created_at);
    const episodeScope =
      fact.scopes !== undefined &&
      fact.scopes.length > 0 &&
      (fact.episodes === undefined || fact.scopes.length === fact.episodes.length)
        ? consensusScope(fact.scopes.map((s) => normalizeMemoryScope(s)))
        : undefined;
    const episodeSource =
      fact.sources !== undefined && fact.sources.length === 1 ? fact.sources[0] : undefined;
    const merged = mergeRecoveredScope(fact.fact, {
      scope: episodeScope,
      source: episodeSource,
    });
    return {
      id: fact.uuid,
      text: merged.text,
      ...(merged.source === undefined ? {} : { source: merged.source }),
      ...(Number.isFinite(createdMs) ? { savedAt: createdMs, ingestedAt: createdMs } : {}),
      ...(typeof storedExpiry === "number"
        ? { expiresAtMs: storedExpiry }
        : storedExpiry === null
          ? { permanent: true as const }
          : {}),
    };
  };

  const locate = (bot: ThreadId, memory: "own" | "shared"): EngineLocation => ({
    destination,
    bank: saveGroup(bot, memory),
  });

  const list = Effect.fn("Graphiti.list")(function* (
    bot: ThreadId,
    memory: "own" | "shared",
    limit: number,
  ): Effect.fn.Return<EngineListing> {
    const group = saveGroup(bot, memory);
    const response = yield* call("v1/facts/list", { group, limit }, 15_000).pipe(
      Effect.filterOrFail(isListFacts, () => "unexpected response"),
      Effect.option,
    );
    if (response._tag === "None") {
      return {
        lines: [],
        unavailable: "graphiti: server unavailable or lacks /v1/facts/list",
      };
    }
    const lines = response.value.facts
      .map((fact) => toListedLine(fact, memory, bot))
      .filter((entry): entry is ListedLine => entry !== null);
    return {
      lines,
      ...(response.value.truncated === true ? { truncated: true } : {}),
    };
  });

  const search = Effect.fn("Graphiti.search")(function* (
    bot: ThreadId,
    memory: "own" | "shared",
    query: string,
    limit: number,
  ): Effect.fn.Return<EngineListing> {
    const group = saveGroup(bot, memory);
    const response = yield* call(
      "v1/search",
      { group, query: clip(query, 4_000), limit: Math.max(1, Math.min(50, limit)) },
      10_000,
    ).pipe(
      Effect.filterOrFail(isFacts, () => "unexpected response"),
      Effect.option,
    );
    if (response._tag === "None") {
      return { lines: [], unavailable: "graphiti: search did not answer" };
    }
    const now = yield* Clock.currentTimeMillis;
    const lines = response.value.facts
      .filter((fact) => !isFactEndedAt(fact, now))
      .map((fact) => toListedLine(fact, memory, bot))
      .filter((entry): entry is ListedLine => entry !== null);
    return { lines };
  });

  const read = Effect.fn("Graphiti.read")(function* (
    bot: ThreadId,
    memory: "own" | "shared",
    ids: ReadonlyArray<string>,
  ): Effect.fn.Return<EngineRead> {
    if (ids.length === 0) return { facts: new Map() };
    const group = saveGroup(bot, memory);
    const response = yield* call("v1/facts/read", { group, uuids: [...ids] }, 10_000).pipe(
      Effect.filterOrFail(isFacts, () => "unexpected response"),
      Effect.option,
    );
    if (response._tag === "None") {
      return { facts: new Map(), unavailable: "graphiti: read did not answer" };
    }
    const now = yield* Clock.currentTimeMillis;
    const byId = new Map<string, StoredFact | "gone">();
    for (const id of ids) byId.set(id, "gone");
    for (const fact of response.value.facts) {
      const listed = toListedLine(fact, memory, bot);
      if (listed === null) continue;
      const state: CurationState = isFactEndedAt(fact, now) ? "invalidated" : "valid";
      byId.set(listed.id, { ...listed, state });
    }
    return { facts: byId };
  });

  const curate = Effect.fn("Graphiti.curate")(function* (
    bot: ThreadId,
    memory: "own" | "shared",
    id: string,
    state: CurationState,
    reason: string,
  ): Effect.fn.Return<CurateAnswer> {
    const group = saveGroup(bot, memory);
    if (state === "invalidated") {
      return yield* call(
        "v1/facts/end",
        { group, uuid: id, reason: clip(reason, 500) },
        10_000,
      ).pipe(
        Effect.map((body): CurateAnswer => {
          if (!isEnded(body)) return "unanswered";
          if (body.ended) {
            invalidateTurnRecallCache(bot, memory);
            return "accepted";
          }
          return "gone";
        }),
        Effect.orElseSucceed((): CurateAnswer => "unanswered"),
      );
    }
    return yield* call(
      "v1/facts/restore",
      { group, uuid: id, reason: clip(reason, 500) },
      10_000,
    ).pipe(
      Effect.map((body): CurateAnswer => {
        if (!isRestored(body)) return "unanswered";
        if (body.restored) {
          invalidateTurnRecallCache(bot, memory);
          return "accepted";
        }
        return "gone";
      }),
      Effect.orElseSucceed((): CurateAnswer => "unanswered"),
    );
  });

  return {
    name: "graphiti",
    recall,
    observe,
    save,
    forget,
    unlearn,
    retire,
    list,
    search,
    read,
    curate,
    locate,
  };
}
