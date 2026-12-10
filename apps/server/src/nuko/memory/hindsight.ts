import type { ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";

import { banksForBot } from "./banks.ts";
import type { MemoryConfig } from "./config.ts";
import {
  type EngineMemoryMatch,
  type ForgetResult,
  type MemoryEngine,
  type MemoryMatch,
  type SavedMemory,
  interleave,
  type RecallBudget,
  type RecallScope,
  recallTimeRemaining,
  type RetireOptions,
  type RetireResult,
  withinDeadline,
} from "./engines.ts";
import { MEMORY_HTTP_503, sendJson } from "./http.ts";
import { expiryForRecalledMemory } from "./expiries.ts";
import {
  expiryFromText,
  isoDayEndMs,
  nearDuplicate,
  sameWording,
  staleness,
  stalenessDeadlineMs,
  stripQuoteContext,
  stripRecallMetaSuffix,
  supportsObservationSummary,
} from "./hygiene.ts";
import {
  consensusScope,
  type MemoryScopeMetadata,
  mergeRecoveredScope,
  normalizeMemoryScope,
  parseScopedMemory,
  scopeFromEngineMetadata,
  scopesEqualForRetire,
  scopeToEngineMetadata,
  sourceScopeCoveredByTarget,
  stripMemoryEnvelope,
} from "./scope.ts";
import { isRetiredObservation, retireObservation } from "./retiredObservations.ts";
import { holdsSecret } from "./secrets.ts";

export class MemoryUnavailable extends Schema.TaggedError<MemoryUnavailable>()(
  "MemoryUnavailable",
  {},
) {
  override get message() {
    return "Hindsight is unavailable.";
  }
}

const OptionalText = Schema.optional(Schema.NullOr(Schema.String));
const MetadataRecord = Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)));
const SourceFact = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  document_id: OptionalText,
  metadata: MetadataRecord,
});
type SourceFact = typeof SourceFact.Type;
const RecallResponse = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      text: Schema.String,
      /** world, experience or observation. */
      type: OptionalText,
      document_id: OptionalText,
      /** When it was said, which is how old a status line is. */
      mentioned_at: OptionalText,
      metadata: MetadataRecord,
      source_fact_ids: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    }),
  ),
  source_facts: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, SourceFact))),
  source_facts_truncated: Schema.optional(Schema.NullOr(Schema.Boolean)),
});
type Recalled = (typeof RecallResponse.Type)["results"][number];
const RetainResponse = Schema.Struct({
  success: Schema.Literal(true),
  bank_id: Schema.String,
  items_count: Schema.Literal(1),
  async: Schema.Literal(false),
});

const isRecallResponse = Schema.is(RecallResponse);
const isRetainResponse = Schema.is(RetainResponse);
const isObservationDetail = Schema.is(
  Schema.Struct({
    source_memories: Schema.optional(
      Schema.Array(
        Schema.Struct({
          id: Schema.String,
          text: Schema.String,
          metadata: MetadataRecord,
        }),
      ),
    ),
  }),
);

const post = (
  config: MemoryConfig,
  bank: string,
  recall: boolean,
  body: object,
  timeoutMs: number,
  report503?: true,
) =>
  sendJson({
    url: new URL(
      `v1/default/banks/${encodeURIComponent(bank)}/memories${recall ? "/recall" : ""}`,
      config.url,
    ),
    key: config.key,
    body,
    timeoutMs,
    ...(report503 === undefined ? {} : { report503 }),
    // A bank exists only after its first save; recalling from one that was never written is empty.
    ...(recall ? { emptyOn404: { results: [] } } : {}),
  }).pipe(Effect.mapError(() => new MemoryUnavailable()));

interface BankRecall {
  readonly bank: string;
  readonly matches: readonly Recalled[] | undefined;
  readonly sourceFacts: Readonly<Record<string, SourceFact>> | undefined;
  readonly partial?: true;
}

const resolveMatchScope = (
  match: Recalled,
  sourceFacts: Readonly<Record<string, SourceFact>> | undefined,
): MemoryScopeMetadata => {
  const direct = scopeFromEngineMetadata(match.metadata);
  if (direct.scope !== undefined && direct.source !== undefined) return direct;
  const sourceIds = match.source_fact_ids;
  if (sourceIds == null || sourceIds.length === 0 || sourceFacts == null) return direct;
  const scopes: Array<MemoryScopeMetadata["scope"]> = [];
  const sources = new Set<string>();
  for (const id of sourceIds) {
    const src = sourceFacts[id];
    if (src === undefined) return direct;
    const fromMeta = scopeFromEngineMetadata(src.metadata);
    const fromText = parseScopedMemory(src.text);
    scopes.push(normalizeMemoryScope({ ...fromMeta.scope, ...fromText.scope }));
    const srcLabel = fromText.source ?? fromMeta.source;
    if (srcLabel !== undefined) sources.add(srcLabel);
  }
  const agreedScope = direct.scope ?? consensusScope(scopes);
  const agreedSource = direct.source ?? (sources.size === 1 ? [...sources][0] : undefined);
  return {
    ...(agreedScope === undefined ? {} : { scope: agreedScope }),
    ...(agreedSource === undefined ? {} : { source: agreedSource }),
  };
};

/** The scope a recalled line is held under: its own header over what its facts carry. */
const storedScope = (
  match: Recalled,
  sourceFacts: Readonly<Record<string, SourceFact>> | null | undefined,
) =>
  normalizeMemoryScope({
    ...resolveMatchScope(match, sourceFacts ?? undefined).scope,
    ...parseScopedMemory(stripRecallMetaSuffix(match.text)).scope,
  });

/**
 * Leaves out the summaries a Bot forgot in this bank. Recall returns a summary in place of the
 * facts it was drawn from, so those facts, which say other true things, take its place.
 */
const withoutRetired = <R extends typeof RecallResponse.Type>(bank: string, response: R): R => {
  const shown = new Set(response.results.map(({ id }) => id));
  const results: Recalled[] = [];
  for (const match of response.results) {
    if (
      match.type !== "observation" ||
      !isRetiredObservation(bank, match.text, storedScope(match, response.source_facts))
    ) {
      results.push(match);
      continue;
    }
    for (const id of match.source_fact_ids ?? []) {
      const fact = response.source_facts?.[id];
      if (fact === undefined || shown.has(id)) continue;
      shown.add(id);
      results.push({ ...fact });
    }
  }
  return { ...response, results };
};

const metadataOccurredAtMs = (
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): number | undefined => {
  if (typeof metadata?.nuko_occurred_at !== "string") return undefined;
  const parsed = Date.parse(metadata.nuko_occurred_at);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const metadataUntil = (
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): number | undefined =>
  typeof metadata?.nuko_until === "string" ? isoDayEndMs(metadata.nuko_until) : undefined;

const resolveMatchExpiry = (
  match: Recalled,
  sourceFacts: Readonly<Record<string, SourceFact>> | undefined,
  scope: { readonly memory: "own" | "shared" | "archive"; readonly bot?: ThreadId | undefined },
): number | null | undefined => {
  const directMeta = metadataUntil(match.metadata);
  if (directMeta !== undefined) return directMeta;
  if (match.document_id != null) {
    const byDoc = expiryForRecalledMemory({
      memory: scope.memory,
      bot: scope.bot,
      text: match.text,
      documentId: match.document_id,
    });
    if (byDoc !== undefined) return byDoc;
  }
  const sourceIds = match.source_fact_ids;
  if (sourceIds != null && sourceIds.length > 0 && sourceFacts != null) {
    let latest: number | undefined;
    let allResolved = true;
    let allExpired = true;
    for (const sourceId of sourceIds) {
      const source = sourceFacts[sourceId];
      if (source === undefined) {
        allResolved = false;
        break;
      }
      const sourceExpiry =
        metadataUntil(source.metadata) ??
        expiryForRecalledMemory({
          memory: scope.memory,
          bot: scope.bot,
          text: source.text,
          documentId: source.document_id,
        }) ??
        expiryFromText(source.text);
      if (sourceExpiry === undefined) {
        allExpired = false;
      } else if (latest === undefined || sourceExpiry > latest) {
        latest = sourceExpiry;
      }
    }
    // Resolved provenance overrides any obsolete inline `(until ...)` suffix kept on an observation.
    if (allResolved) return allExpired ? latest : null;
  }
  const directText = expiryFromText(match.text);
  if (directText !== undefined) return directText;
  return match.document_id == null
    ? expiryForRecalledMemory({
        memory: scope.memory,
        bot: scope.bot,
        text: match.text,
      })
    : undefined;
};

/**
 * An observation stands in for the facts it was drawn from, so one fact does not come back twice
 * in two wordings. Requesting `source_facts` lets us carry source expiries onto paraphrased
 * observations; servers older than either option ignore it.
 */
const recallBody = (query: string, maxTokens: number) => ({
  query,
  budget: "low",
  max_tokens: maxTokens,
  prefer_observations: true,
  include: { source_facts: { max_tokens: 4_096 } },
});

const hasUnresolvedObservationSources = (response: typeof RecallResponse.Type): boolean => {
  if (response.source_facts_truncated === true) {
    return response.results.some((match) => match.type === "observation");
  }
  const sourceFacts = response.source_facts ?? {};
  return response.results.some(
    (match) =>
      match.type === "observation" &&
      (match.source_fact_ids == null ||
        match.source_fact_ids.length === 0 ||
        match.source_fact_ids.some((id) => sourceFacts[id] === undefined)),
  );
};

/** Recalls under one deadline; only an explicit raw-retry 503 may leave a partial result. */
const recallEachBank = Effect.fn("Hindsight.recallEachBank")(function* (
  config: MemoryConfig,
  banks: readonly string[],
  query: string,
  maxTokens: number,
  budget: Pick<RecallBudget, "timeoutMs" | "concurrency">,
) {
  const unique = [...new Set(banks)];
  // The standby reply reads banks without the engine guard; it still never sends a secret.
  if (holdsSecret(query)) {
    return unique.map((bank): BankRecall => ({ bank, matches: [], sourceFacts: undefined }));
  }
  const results = yield* withinDeadline(
    unique,
    (bank, timeoutMs) =>
      Effect.gen(function* () {
        const timeLeft = yield* recallTimeRemaining(timeoutMs);
        const response = yield* post(
          config,
          bank,
          true,
          recallBody(query, maxTokens),
          timeoutMs,
        ).pipe(Effect.filterOrFail(isRecallResponse, () => new MemoryUnavailable()));
        // Facts take a forgotten summary's place only when recall returned all of them.
        if (!hasUnresolvedObservationSources(response)) {
          return { ...withoutRetired(bank, response), partial: false };
        }
        // Source-fact provenance was truncated or missing: fall back to raw facts only so expired
        // observations cannot surface as current without their source expiries.
        const remaining = yield* timeLeft;
        if (remaining <= 0) return yield* new MemoryUnavailable();
        const fallback = yield* post(
          config,
          bank,
          true,
          {
            query,
            budget: "low",
            max_tokens: maxTokens,
            types: ["world", "experience"],
            prefer_observations: false,
          },
          remaining,
          true,
        ).pipe(
          Effect.filterOrFail(
            (value): value is typeof MEMORY_HTTP_503 | typeof RecallResponse.Type =>
              value === MEMORY_HTTP_503 || isRecallResponse(value),
            () => new MemoryUnavailable(),
          ),
        );
        if (fallback === MEMORY_HTTP_503) {
          const results = response.results.filter(
            (match) =>
              (match.type === "world" || match.type === "experience") &&
              (match.source_fact_ids == null || match.source_fact_ids.length === 0),
          );
          if (results.length === 0) return yield* new MemoryUnavailable();
          return { results, source_facts: undefined, partial: true };
        }
        return {
          ...fallback,
          results: fallback.results.filter((match) => match.type !== "observation"),
          partial: false,
        };
      }),
    budget,
  );
  return unique.map((bank, index): BankRecall => {
    const response = Option.getOrUndefined(results[index] ?? Option.none());
    return {
      bank,
      matches: response?.results,
      sourceFacts: response?.source_facts ?? undefined,
      ...(response?.partial === true ? { partial: true } : {}),
    };
  });
});

export interface RecallResult {
  readonly matches: readonly { readonly bank: string; readonly text: string }[];
  readonly unavailableBanks: readonly string[];
}

/** One list across banks, for callers that need no labels beyond the bank. */
export const recallBanks = Effect.fn("Hindsight.recallBanks")(function* (
  config: MemoryConfig,
  banks: readonly string[],
  query: string,
  maxTokens: number,
  timeoutMs: number,
  options?: {
    readonly bot?: ThreadId | undefined;
    readonly sharedBank?: string | undefined;
    readonly archiveBanks?: ReadonlySet<string> | undefined;
  },
) {
  const results = yield* recallEachBank(config, banks, query, maxTokens, {
    timeoutMs,
    concurrency: Math.max(1, banks.length),
  });
  const now = yield* Clock.currentTimeMillis;
  return {
    matches: interleave(
      results.map(({ bank, matches, sourceFacts }) => {
        const memory: "own" | "shared" | "archive" = options?.archiveBanks?.has(bank)
          ? "archive"
          : bank === (options?.sharedBank ?? config.shared)
            ? "shared"
            : "own";
        return (matches ?? [])
          .filter((match) => {
            const expiresAtMs = resolveMatchExpiry(match, sourceFacts, {
              memory,
              bot: options?.bot,
            });
            return (
              staleness(
                {
                  text: match.text,
                  said: match.mentioned_at,
                  ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
                },
                now,
              ) === undefined
            );
          })
          .map(({ text }) => ({ bank, text }));
      }),
    ),
    unavailableBanks: results.flatMap(({ bank, matches, partial }) =>
      matches === undefined || partial ? [bank] : [],
    ),
  } satisfies RecallResult;
});

const isListResponse = Schema.is(Schema.Struct({ items: Schema.Array(Schema.Unknown) }));

/**
 * The banks that do not answer a one-memory listing in time. Unlike a recall it runs no search, so
 * a check does not hold Hindsight's single reranker while a turn waits on it.
 */
export const unreadableBanks = Effect.fn("Hindsight.unreadableBanks")(function* (
  config: MemoryConfig,
  banks: readonly string[],
  timeoutMs: number,
) {
  const unique = [...new Set(banks)];
  const results = yield* withinDeadline(
    unique,
    (bank, left) =>
      sendJson({
        url: new URL(
          `v1/default/banks/${encodeURIComponent(bank)}/memories/list?limit=1`,
          config.url,
        ),
        key: config.key,
        body: {},
        method: "GET",
        timeoutMs: left,
        emptyOn404: { items: [] },
      }).pipe(Effect.filterOrFail(isListResponse, () => new MemoryUnavailable())),
    { timeoutMs, concurrency: Math.max(1, unique.length) },
  );
  return unique.filter((_, index) => Option.isNone(results[index] ?? Option.none()));
});

interface LabeledBank {
  readonly bank: string;
  readonly memory: MemoryMatch["memory"];
  readonly bot?: ThreadId | undefined;
}

const memoryUrl = (config: MemoryConfig, bank: string, id: string) =>
  new URL(
    `v1/default/banks/${encodeURIComponent(bank)}/memories/${encodeURIComponent(id)}`,
    config.url,
  );

/**
 * An observation is derived: Hindsight retires it through the facts it was drawn from. Sources
 * that repeat or directly support the summarized claim go; unrelated facts stay untouched.
 */
const sourcesRepeating = (
  config: MemoryConfig,
  bank: string,
  match: Recalled,
  text: string,
  sourceMetaById: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
  sourceFactsState: {
    readonly truncated: boolean;
    readonly hasSourceFactsMap: boolean;
    readonly knownSourceIds: ReadonlySet<string>;
  },
) => {
  const targetScope = parseScopedMemory(text).scope;
  return sendJson({
    url: memoryUrl(config, bank, match.id),
    key: config.key,
    body: {},
    method: "GET",
    timeoutMs: 10_000,
  }).pipe(
    Effect.filterOrFail(isObservationDetail, () => new MemoryUnavailable()),
    Effect.map(({ source_memories }) =>
      (source_memories ?? []).filter((source) => {
        // Hindsight's GET /memories/{id} omits metadata on nested source_memories; recover it
        // from recall's `source_facts` / raw results when absent on the detail item.
        const meta = source.metadata ?? sourceMetaById.get(source.id);
        const textScope = parseScopedMemory(source.text).scope;
        // If recall truncated/omitted this source from source_facts and we have no metadata or
        // text scope for it, fail safe instead of treating an unknown-scope fact as unscoped.
        const metadataUnavailable =
          meta == null &&
          textScope === undefined &&
          (sourceFactsState.truncated ||
            (sourceFactsState.hasSourceFactsMap &&
              !sourceFactsState.knownSourceIds.has(source.id)));
        if (metadataUnavailable) return false;
        const metaScope = scopeFromEngineMetadata(meta);
        const merged = mergeRecoveredScope(source.text, metaScope);
        if (!sourceScopeCoveredByTarget(merged.scope, targetScope)) return false;
        return supportsObservationSummary(merged.text, text);
      }),
    ),
  );
};

const invalidate = (config: MemoryConfig, bank: string, id: string, reason: string) =>
  sendJson({
    url: memoryUrl(config, bank, id),
    key: config.key,
    body: { state: "invalidated", reason },
    method: "PATCH",
    timeoutMs: 10_000,
    // Already gone, or already invalidated by an earlier match.
    emptyOn404: {},
  });

/**
 * Invalidates facts that repeat `text`; Hindsight keeps them, restorable, and redraws observations.
 * A summary that matches is retired in Nuko, since Hindsight cannot retire an observation, and its
 * facts are invalidated only where they repeat it. A `replacing` save retires only older facts
 * with the same wording as it, never observations.
 */
export const retireInBank = Effect.fn("Hindsight.retireInBank")(function* (
  config: MemoryConfig,
  bank: string,
  text: string,
  reason: string,
  replacing?: { readonly document: string },
  options?: RetireOptions & {
    /** Whose memory the bank is, which recall's expiry rules read. */
    readonly owner?: { readonly memory: "own" | "shared"; readonly bot: ThreadId };
  },
) {
  const queryText = stripQuoteContext(text);
  // A forget searches by what the line says: its scope header and dates are not in the facts.
  const searched =
    replacing === undefined ? stripMemoryEnvelope(queryText) || queryText : queryText;
  // Raw facts, so one an observation stands in for can be found too.
  const recalled = yield* post(
    config,
    bank,
    true,
    { ...recallBody(searched, 1_000), prefer_observations: false },
    10_000,
  ).pipe(
    Effect.filterOrFail(isRecallResponse, () => new MemoryUnavailable()),
    Effect.map((response) => withoutRetired(bank, response)),
  );
  const retired: string[] = [];
  const failures = new Set<string>();
  const retireIds = (shown: string, ids: readonly string[]) =>
    Effect.forEach(ids, (id) => invalidate(config, bank, id, reason)).pipe(
      Effect.match({
        onFailure: () => void failures.add("Hindsight did not retire every match."),
        onSuccess: () => void retired.push(shown),
      }),
    );

  if (replacing !== undefined) {
    const fresh = recalled.results.filter(({ document_id }) => document_id === replacing.document);
    // Older than every new fact, so two saves of one text close together cannot retire each other.
    if (fresh.length === 0) return { retired, failures: [] };
    const newest = Math.min(...fresh.map(({ mentioned_at }) => Date.parse(mentioned_at ?? "")));
    const targetScope = parseScopedMemory(queryText).scope;
    const references = [text, ...fresh.map((match) => match.text)];
    for (const match of recalled.results) {
      if (fresh.includes(match) || match.type === "observation") continue;
      if (!(Date.parse(match.mentioned_at ?? "") < newest)) continue;
      if (!scopesEqualForRetire(targetScope, storedScope(match, recalled.source_facts))) continue;
      if (!references.some((reference) => sameWording(match.text, reference))) continue;
      yield* retireIds(match.text, [match.id]);
    }
    return { retired, failures: [...failures] };
  }

  // Every observation's facts are read before any is invalidated, which redraws observations.
  const storedScopeOf = (match: Recalled) => storedScope(match, recalled.source_facts);
  const saysQuote = (match: Recalled, quote: string) => {
    const cleanMatch = stripRecallMetaSuffix(match.text);
    if (nearDuplicate(cleanMatch, quote)) return true;
    return nearDuplicate(stripMemoryEnvelope(cleanMatch), stripMemoryEnvelope(quote));
  };
  let targetText = queryText;
  if (options?.resolveQuote !== undefined) {
    const now = yield* Clock.currentTimeMillis;
    const owner = options.owner ?? { memory: "shared" as const, bot: undefined };
    // A fact whose time has run out is not what the Bot asks to forget.
    const isCurrent = (match: Recalled) => {
      const expiresAtMs = resolveMatchExpiry(match, recalled.source_facts ?? undefined, owner);
      return (
        staleness(
          {
            text: match.text,
            said: match.mentioned_at,
            ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
          },
          now,
        ) !== "ended"
      );
    };
    const resolved = yield* options.resolveQuote(
      recalled.results.filter(isCurrent).map((match) => ({
        scope: storedScopeOf(match),
        sameWords: saysQuote(match, queryText),
      })),
    );
    if (resolved.kind === "stop") return { retired, failures: [resolved.failure] };
    targetText = stripQuoteContext(resolved.text);
  }
  const targetParsed = parseScopedMemory(targetText);
  const matchesRecalled = (match: Recalled): boolean =>
    // Never cross scope boundaries: unscoped only matches unscoped; scoped only matches the same scope.
    scopesEqualForRetire(targetParsed.scope, storedScopeOf(match)) && saysQuote(match, targetText);
  const sourceMetaById = new Map<string, Readonly<Record<string, unknown>>>();
  const knownSourceIds = new Set<string>();
  for (const item of recalled.results) {
    knownSourceIds.add(item.id);
    if (item.metadata != null) sourceMetaById.set(item.id, item.metadata);
  }
  for (const [id, fact] of Object.entries(recalled.source_facts ?? {})) {
    knownSourceIds.add(id);
    if (fact.metadata != null) sourceMetaById.set(id, fact.metadata);
  }
  const sourceFactsState = {
    truncated: recalled.source_facts_truncated === true,
    hasSourceFactsMap: recalled.source_facts != null,
    knownSourceIds,
  };
  const targets: {
    readonly shown: string;
    readonly ids: readonly string[];
    readonly observation?: Recalled;
  }[] = [];
  for (const match of recalled.results) {
    if (!matchesRecalled(match)) continue;
    if (match.type !== "observation") {
      targets.push({ shown: match.text, ids: [match.id] });
      continue;
    }
    const sources = yield* sourcesRepeating(
      config,
      bank,
      match,
      targetText,
      sourceMetaById,
      sourceFactsState,
    ).pipe(Effect.option);
    if (sources._tag === "None") failures.add("Hindsight did not retire every match.");
    // Facts that say other things stay; the summary alone is retired.
    else
      targets.push({
        shown: match.text,
        ids: sources.value.map(({ id }) => id),
        observation: match,
      });
  }
  // Each fact once, on its own; a line counts as retired only when all its facts were.
  const confirmed = new Set<string>();
  for (const id of new Set(targets.flatMap(({ ids }) => ids))) {
    const ok = yield* invalidate(config, bank, id, reason).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (ok) confirmed.add(id);
  }
  const retiredAt = yield* Clock.currentTimeMillis;
  for (const { shown, ids, observation } of targets) {
    const done =
      ids.every((id) => confirmed.has(id)) &&
      (observation === undefined ||
        (yield* retireObservation({
          bank,
          observationId: observation.id,
          text: observation.text,
          scope: storedScopeOf(observation),
          reason,
          at: retiredAt,
        }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )));
    if (done) retired.push(shown);
    else failures.add("Hindsight did not retire every match.");
  }
  return { retired, failures: [...failures] };
});

export function hindsightEngine(config: MemoryConfig): MemoryEngine {
  const recall = Effect.fn("Hindsight.recall")(function* (
    scope: RecallScope,
    query: string,
    budget: RecallBudget,
  ) {
    // A broken bank map reads nothing, not even the shared bank.
    if (banksForBot(config, scope.caller) === undefined) {
      return { groups: [], unavailable: [], down: false };
    }
    const labeled = new Map<string, LabeledBank>();
    const add = (entry: LabeledBank) => {
      if (!labeled.has(entry.bank)) labeled.set(entry.bank, entry);
    };
    for (const bot of scope.own) {
      const own = banksForBot(config, bot)?.own;
      if (own !== undefined) add({ bank: own, memory: "own", bot });
    }
    if (scope.shared && config.shared !== undefined) add({ bank: config.shared, memory: "shared" });
    if (scope.archives) {
      for (const bank of banksForBot(config, scope.caller)?.archives ?? []) {
        add({ bank, memory: "archive", bot: scope.caller });
      }
    }
    if (labeled.size === 0) return { groups: [], unavailable: [], down: false };
    const results = yield* recallEachBank(
      config,
      [...labeled.keys()],
      query,
      budget.maxTokens,
      budget,
    );
    const now = yield* Clock.currentTimeMillis;
    const groups: EngineMemoryMatch[][] = [];
    const unavailable: string[] = [];
    for (const { bank, matches, sourceFacts, partial } of results) {
      const label = labeled.get(bank);
      if (label === undefined) continue;
      if (matches === undefined) {
        unavailable.push(`hindsight: ${bank}`);
        continue;
      }
      if (partial) unavailable.push(`hindsight: ${bank} (partial raw)`);
      groups.push(
        matches.map((match) => {
          const resolvedExpiry = resolveMatchExpiry(match, sourceFacts, {
            memory: label.memory,
            bot: label.bot,
          });
          const metaScope = resolveMatchScope(match, sourceFacts);
          const merged = mergeRecoveredScope(match.text, metaScope);
          const stalenessInput = {
            text: match.text,
            said: match.mentioned_at,
            ...(resolvedExpiry === undefined ? {} : { expiresAtMs: resolvedExpiry }),
          };
          const stale = staleness(stalenessInput, now);
          const expiresAt = stalenessDeadlineMs(stalenessInput);
          const mentionedMs =
            match.mentioned_at == null ? Number.NaN : Date.parse(match.mentioned_at);
          const occurredMs = metadataOccurredAtMs(match.metadata);
          const observedMs = occurredMs ?? (Number.isFinite(mentionedMs) ? mentionedMs : undefined);
          const reportedMs = Number.isFinite(mentionedMs) ? mentionedMs : occurredMs;
          return {
            engine: "hindsight" as const,
            memory: label.memory,
            ...(label.bot === undefined ? {} : { bot: label.bot }),
            text: merged.text,
            ...(merged.scope === undefined ? {} : { scope: merged.scope }),
            ...(merged.source === undefined ? {} : { source: merged.source }),
            ...(stale === undefined ? {} : { stale }),
            ...(stale === "ended" && expiresAt !== undefined ? { endedAt: expiresAt } : {}),
            ...(observedMs !== undefined ? { observedAt: observedMs } : {}),
            ...(reportedMs !== undefined ? { reportedAt: reportedMs } : {}),
            ...(stale === undefined && expiresAt !== undefined && expiresAt > now
              ? { expiresAt }
              : stale === undefined && resolvedExpiry === null
                ? { expiresAt: null }
                : {}),
            ...(budget.includeStalenessWitness && expiresAt !== undefined
              ? { stalenessWitness: stalenessInput }
              : {}),
          };
        }),
      );
    }
    return { groups, unavailable, down: groups.length === 0 };
  });

  /**
   * Deletes the document this one save was retained as, with every memory Hindsight drew from it.
   * An undoable save has a document of its own, so the same text saved elsewhere stays.
   */
  const forget = Effect.fn("Hindsight.forget")(function* (save: SavedMemory) {
    // No bank recorded: Hindsight was not configured when it was saved, so it holds nothing.
    const bank = save.hindsightBank;
    if (bank === undefined) return { removed: true } as ForgetResult;
    const documentId = hindsightSaveDocumentId(save.saveId);
    return yield* sendJson({
      url: new URL(
        `v1/default/banks/${encodeURIComponent(bank)}/documents/${encodeURIComponent(documentId)}`,
        config.url,
      ),
      key: config.key,
      body: {},
      method: "DELETE",
      timeoutMs: 15_000,
      // Nothing to delete is as good as deleted.
      emptyOn404: { success: true },
    }).pipe(
      Effect.map((body): ForgetResult =>
        isDeleted(body)
          ? { removed: true }
          : { removed: false, reason: "Hindsight did not confirm the delete." },
      ),
      Effect.orElseSucceed((): ForgetResult => ({
        removed: false,
        reason: "Hindsight did not answer.",
      })),
    );
  });
  const retire = Effect.fn("Hindsight.retire")(function* (
    bot: ThreadId,
    memory: "own" | "shared",
    text: string,
    reason: string,
    options?: RetireOptions,
  ) {
    const bank = memory === "own" ? banksForBot(config, bot)?.own : config.shared;
    if (bank === undefined) {
      // No bank holds it, so this memory has nothing to weigh in the quote's scope.
      if (options?.resolveQuote !== undefined) yield* options.resolveQuote([]);
      return { retired: [] } satisfies RetireResult;
    }
    return yield* retireInBank(config, bank, text, reason, undefined, {
      ...options,
      owner: { memory, bot },
    }).pipe(
      Effect.map(({ retired, failures }): RetireResult =>
        failures.length === 0 ? { retired } : { retired, failure: failures.join(" ") },
      ),
      Effect.orElseSucceed((): RetireResult => ({
        retired: [],
        failure: "Hindsight did not answer.",
      })),
    );
  });

  return { name: "hindsight", recall, forget, retire };
}

const isDeleted = Schema.is(Schema.Struct({ success: Schema.Literal(true) }));

function documentKeyBytes(bank: string, content: string) {
  return new TextEncoder().encode(JSON.stringify([bank, content]));
}

export const hindsightDocumentId = (bank: string, content: string) =>
  Digest.Digest.use((digest) =>
    digest.digestHex(Digest.sha256, documentKeyBytes(bank, content)),
  ).pipe(Effect.provide(Digest.layerWebCrypto));

/** The Hindsight document of one undoable save. */
export const hindsightSaveDocumentId = (saveId: string) => `nuko-save-${saveId}`;

/**
 * Retains `content` as a document. Without `documentId` the id comes from the bank and the text,
 * so a resend of the same text is one document.
 */
export const retain = Effect.fn("Hindsight.retain")(function* (
  config: MemoryConfig,
  bank: string,
  content: string,
  saveDocumentId?: string,
  until?: string,
  occurredAt?: string,
) {
  const documentId = saveDocumentId ?? (yield* hindsightDocumentId(bank, content));
  const parsedScope = parseScopedMemory(content);
  const validOccurredAt =
    occurredAt !== undefined && Number.isFinite(Date.parse(occurredAt)) ? occurredAt : undefined;
  const metadata = {
    ...scopeToEngineMetadata(parsedScope.scope, parsedScope.source),
    ...(until === undefined ? {} : { nuko_until: until }),
    ...(validOccurredAt === undefined ? {} : { nuko_occurred_at: validOccurredAt }),
  };
  const response = yield* post(
    config,
    bank,
    false,
    {
      items: [
        {
          content,
          document_id: documentId,
          ...(validOccurredAt === undefined ? {} : { timestamp: validOccurredAt }),
          ...(Object.keys(metadata).length === 0 ? {} : { metadata }),
        },
      ],
    },
    30_000,
  );
  if (!isRetainResponse(response) || response.bank_id !== bank) {
    return yield* new MemoryUnavailable();
  }
  return documentId;
});
