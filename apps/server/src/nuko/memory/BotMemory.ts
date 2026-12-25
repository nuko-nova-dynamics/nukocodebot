import { nukoBotRoster } from "../botRoster.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { BankDenied, banksForBot, invalidBanks, isChiefBot } from "./banks.ts";
import type { MemorySettings } from "./config.ts";
import { activeConstitutionStore } from "../constitution/store.ts";
import {
  type EngineName,
  guardSecrets,
  invalidateTurnRecallCache,
  type MemoryEngine,
  mergeRecalls,
  type RecallResult,
  type QuoteCandidates,
  type QuoteResolution,
  type RecallScope,
  type ListedLine,
  type EngineLocation,
  type EngineRead,
  type CurationState,
  type CurateAnswer,
} from "./engines.ts";
import {
  clearForgetTombstonesForClaim,
  getAttachedMemoryControlSql,
  isClaimHiddenFromRecall,
  isClaimSuppressedByControlRules,
  isGeneralText,
  listActiveControlRules,
  mentionsForgottenClaims,
  recordForgetTombstone,
} from "./controlRules.ts";
import { recordMemoryExpiry } from "./expiries.ts";
import { recordRecentRecall } from "./corrections.ts";
import { graphitiEngine, graphitiSaveEpisodeId } from "./graphiti.ts";
import { isoDayEndMs, recalledWords, staleness, stripQuoteContext } from "./hygiene.ts";
import {
  hindsightDocumentId,
  hindsightEngine,
  hindsightSaveDocumentId,
  MemoryUnavailable,
  retain,
  retireInBank,
} from "./hindsight.ts";
import { retainOrQueue } from "./hindsightSaves.ts";
import { classifyMemoryModality, mirrorStructuredFactToKnowledge } from "./modalityRouter.ts";
import {
  type MemoryOriginClass,
  type MemorySessionKind,
  recordMemoryProvenance,
} from "./provenance.ts";
import {
  evaluateMemoryScope,
  type MemoryScope,
  parseScopedMemory,
  resolveForgetQuote,
} from "./scope.ts";
import { rankByQuestion } from "./recallRanking.ts";
import { restoreRetiredObservations } from "./retiredObservations.ts";
import { holdsSecret } from "./secrets.ts";
import { honchoEngine } from "./honcho.ts";

type MemoryError = BankDenied | MemoryUnavailable;

export interface SaveReceipt {
  readonly hindsightBank: string | undefined;
  /** Every engine the save went to, so Undo can account for each even if settings change. */
  readonly destinations: ReadonlyArray<EngineName>;
  /** The local knowledge row this save backs, so Undo withdraws the save from it by id. */
  readonly knowledgeId?: string | undefined;
}

export interface ForgetReceipt {
  /** What each engine stopped recalling, and from which memory. */
  readonly forgotten: ReadonlyArray<{
    readonly engine: EngineName;
    readonly memory: "own" | "shared";
    readonly text: string;
  }>;
  /** What could not be done, such as an engine that did not answer. */
  readonly unavailable: ReadonlyArray<string>;
  readonly copyNotices?: ReadonlyArray<string> | undefined;
}

const REPLACED = "Replaced by a newer save in the same words.";
const SCOPES_DIFFER =
  "Memory holds this line under more than one scope; quote it with its [Scope: …] prefix, as recall shows it.";
const SCOPE_UNCHECKED =
  "Memory could not check every copy of this line, so it forgot nothing; quote it with its [Scope: …] prefix, as recall shows it, or try again.";

const COPIES_LEFT =
  "Forgotten, but copies kept for evaluation or recall statistics could not be deleted; forget the same line again to retry.";
const COPIES_KEPT =
  "Forgotten, but other copies that mention it, kept for evaluation or recall statistics, were not deleted because the text is too general; quote the whole line to delete its copies.";

export interface ForgetOptions {
  readonly ownOnly?: boolean | undefined;
  /**
   * `text` is a line a Bot quoted from recall, which may leave out its `[Scope: …]` header: with
   * no unscoped match, it names the current lines under one scope (see `resolveForgetQuote`).
   */
  readonly quoteMayOmitScope?: boolean | undefined;
}

/**
 * Whether a quoted recall line says it is no longer true: Graphiti's end ("no longer true since",
 * or a "true from … until …" range that has closed), or a passed `until`.
 */
const quotesEndedLine = (quote: string, now: number) => {
  const text = stripQuoteContext(quote);
  if (/\(no longer true since [^)]*\)\s*$/u.test(text)) return true;
  const until = /\(true from [^)]* until (\d{4}-\d{2}-\d{2})(?: (\d{2}:\d{2}) UTC)?\)\s*$/u.exec(
    text,
  );
  if (until !== null && Date.parse(`${until[1]}T${until[2] ?? "00:00"}:00Z`) <= now) return true;
  return staleness({ text: text.replace(GRAPHITI_DATES, "") }, now) === "ended";
};
const GRAPHITI_DATES = /\s*\((?:true from|true since|learned) [^)]*\)\s*$/u;

/**
 * One decision, shared by every engine and memory a forget retires in, on which scope a quote
 * without its header names. Each reports what its own retire search found before it retires
 * anything; the last report decides. A lookup that failed leaves the scope unknown.
 */
const quoteDecision = Effect.fn("BotMemory.quoteDecision")(function* (
  quote: string,
  participants: number,
) {
  const decided = yield* Deferred.make<QuoteResolution>();
  const found: Array<{ readonly scope: MemoryScope | undefined; readonly sameWords: boolean }> = [];
  let unchecked = false;
  let reported = 0;
  return () => {
    let done = false;
    const report = Effect.fn("BotMemory.reportQuoteCandidates")(function* (
      candidates: QuoteCandidates,
    ) {
      if (!done) {
        done = true;
        if (candidates === "unavailable") unchecked = true;
        else found.push(...candidates);
        reported += 1;
        if (reported === participants) {
          const resolved = resolveForgetQuote(quote, found);
          const decision: QuoteResolution = unchecked
            ? { kind: "stop", failure: SCOPE_UNCHECKED }
            : resolved.kind === "ambiguous"
              ? { kind: "stop", failure: SCOPES_DIFFER }
              : resolved;
          yield* Deferred.succeed(decided, decision);
        }
      }
      return yield* Deferred.await(decided);
    });
    // A retire that ends without reporting, such as one whose search failed, counts as unchecked.
    return { report, settle: Effect.suspend(() => (done ? Effect.void : report("unavailable"))) };
  };
});

/** The chief's search can span every Bot: one deadline, a few requests at a time. */
const EXPLICIT_BUDGET = {
  timeoutMs: 10_000,
  concurrency: 6,
  maxTokens: 600,
  limit: 10,
  includeStalenessWitness: true,
};

export interface BotMemoryRecallOptions {
  /** An opted-in routine never inherits the chief's cross-Bot search. */
  readonly restrictToOwner?: boolean;
  readonly limit?: number | undefined;
  readonly maxChars?: number | undefined;
  readonly includeStale?: boolean | undefined;
  /** Internal: bypass forget/withhold suppression when reconciling/retiring surviving engine copies. */
  readonly includeControlSuppressed?: boolean | undefined;
}

const DEFAULT_RECALL_LIMIT = 25;
const MAX_RECALL_LIMIT = 50;
const DEFAULT_RECALL_MAX_CHARS = 12_000;
const MAX_RECALL_MAX_CHARS = 24_000;

export interface BotMemorySaveOptions {
  /** Original ISO timestamp when the event occurred (used by background sync to preserve ordering). */
  readonly occurredAt?: string | undefined;
  /** When true, await durable staging/enqueue into every saver before returning. */
  readonly durable?: boolean | undefined;
  /** Structural write-time provenance (auto-tainted when turn touched external untrusted content). */
  readonly provenance?:
    | {
        readonly originClass?: MemoryOriginClass | undefined;
        readonly sessionKind?: MemorySessionKind | undefined;
        readonly sourceRunId?: string | null | undefined;
      }
    | undefined;
}

/** nuko: What one engine holds in one memory, for the nightly cleanup. */
export interface MemoryListing {
  readonly engine: EngineName;
  readonly lines: ReadonlyArray<ListedLine>;
  readonly unavailable?: string | undefined;
  readonly truncated?: boolean | undefined;
}

export class BotMemory extends Context.Service<
  BotMemory,
  {
    readonly recall: (
      caller: ThreadId,
      query: string,
      otherBot?: ThreadId,
      options?: BotMemoryRecallOptions,
    ) => Effect.Effect<RecallResult, BankDenied>;
    /**
     * `saveId` names this save so Undo can find it again in every engine. Returns the Hindsight
     * bank it went to, which Undo deletes from even if the bank settings change later.
     */
    readonly remember: (
      caller: ThreadId,
      text: string,
      saveId?: string,
      until?: string,
      options?: BotMemorySaveOptions,
    ) => Effect.Effect<SaveReceipt, MemoryError>;
    readonly activeBotInPlaceOf: (bot: ThreadId) => Effect.Effect<ThreadId | undefined>;
    readonly share: (
      caller: ThreadId,
      text: string,
      saveId?: string,
      until?: string,
      options?: BotMemorySaveOptions,
    ) => Effect.Effect<SaveReceipt, MemoryError>;
    /**
     * Stops recalling what says nearly the same as `text` in the caller's own and the shared
     * memory. Engines keep it, marked no longer true, so it can be restored.
     */
    readonly forget: (
      caller: ThreadId,
      text: string,
      reason: string,
      options?: ForgetOptions,
    ) => Effect.Effect<ForgetReceipt, BankDenied>;
    /**
     * nuko: Every current line each listing engine holds in `bot`'s own memory or the shared
     * one, up to `limit` per engine. Read-only; for the nightly cleanup.
     */
    readonly list: (
      bot: ThreadId,
      memory: "own" | "shared",
      limit: number,
    ) => Effect.Effect<ReadonlyArray<MemoryListing>, BankDenied>;
    /**
     * nuko: The stored lines each searching engine returns for `query` in `bot`'s own memory or
     * the shared one, with their ids. Read-only; for the nightly cleanup's repeat rounds.
     */
    readonly search: (
      bot: ThreadId,
      memory: "own" | "shared",
      query: string,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<MemoryListing>, BankDenied>;
    /**
     * nuko: These stored facts read one by one by id from `engine` in `bot`'s own memory or the
     * shared one: each with its state, text and expiry, `gone`, or left out when not answered.
     * Read-only; for the nightly cleanup's checks before and after each change.
     */
    readonly read: (
      bot: ThreadId,
      memory: "own" | "shared",
      engine: EngineName,
      ids: ReadonlyArray<string>,
    ) => Effect.Effect<EngineRead, BankDenied>;
    /**
     * nuko: Sets one stored fact's curation state by id (`invalidated` retires it, `valid` brings
     * it back), in `bot`'s own memory or the shared one. The engine's answer only: the caller
     * reads the fact back to know what happened.
     */
    readonly curate: (
      bot: ThreadId,
      memory: "own" | "shared",
      engine: EngineName,
      id: string,
      state: CurationState,
      reason: string,
    ) => Effect.Effect<CurateAnswer, BankDenied>;
    /**
     * nuko: Where `engine` keeps `bot`'s own memory or the shared one, or undefined when it has no
     * bank or cannot say. For the nightly cleanup's log.
     */
    readonly locate: (
      bot: ThreadId,
      memory: "own" | "shared",
      engine: EngineName,
    ) => Effect.Effect<EngineLocation | undefined, BankDenied>;
    /**
     * nuko: Whether `engine`'s own ingest-time filter proves it ingested `fact` before `beforeMs`.
     * False when the engine cannot prove it. Read-only; for the nightly cleanup's day-review rule.
     */
    readonly ingestedBefore: (
      bot: ThreadId,
      memory: "own" | "shared",
      engine: EngineName,
      fact: Pick<ListedLine, "id" | "documentId">,
      beforeMs: number,
    ) => Effect.Effect<boolean, BankDenied>;
  }
>()("t3/nuko/memory/BotMemory") {}

// One engine per configuration, so the bot tools and the turn share an engine's outboxes.
const engineCache = new WeakMap<object, MemoryEngine>();
function cached<C extends object>(config: C | undefined, make: (config: C) => MemoryEngine) {
  if (config === undefined) return [];
  let engine = engineCache.get(config);
  if (engine === undefined) {
    engine = guardSecrets(make(config));
    engineCache.set(config, engine);
  }
  return [engine];
}

export function memoryEngines(settings: MemorySettings): MemoryEngine[] {
  return [
    ...cached(settings.hindsight, hindsightEngine),
    ...cached(settings.honcho, honchoEngine),
    ...cached(settings.graphiti, graphitiEngine),
  ];
}

export function make(
  settings: MemorySettings,
  findBotConfig: (
    threadId: ThreadId,
    includeArchived?: boolean,
  ) => Effect.Effect<ThreadBotConfig | undefined>,
  options: {
    /** Live Bots, for the chief's search of every Bot's memory. */
    readonly listBots?: () => Effect.Effect<ReadonlyArray<ThreadId>>;
    readonly isChief?: (config: ThreadBotConfig) => boolean;
    /** A Bot's name, kept with what it shares so other Bots know where it came from. */
    readonly botName?: (threadId: ThreadId) => Effect.Effect<string | undefined>;
    /** How a save to engines that learn in the background runs; it never holds up the tool. */
    readonly background?: (write: Effect.Effect<void>) => Effect.Effect<unknown>;
    /** The memory eval passes timed engines here. */
    readonly engines?: ReadonlyArray<MemoryEngine>;
  } = {},
): BotMemory["Service"] {
  const { hindsight } = settings;
  const engines = options.engines ?? memoryEngines(settings);
  const isChief = options.isChief ?? isChiefBot;
  const listBots = options.listBots ?? (() => Effect.succeed([]));
  const background = options.background ?? ((write) => Effect.forkDetach(write));
  const botName = options.botName ?? (() => Effect.undefined);
  const savers = engines.flatMap(({ save }) => (save === undefined ? [] : [save]));
  const retirers = engines.flatMap(({ name, retire }) =>
    retire === undefined ? [] : [{ name, retire }],
  );
  const listers = engines.flatMap(({ name, list }) => (list === undefined ? [] : [{ name, list }]));
  const searchers = engines.flatMap(({ name, search }) =>
    search === undefined ? [] : [{ name, search }],
  );
  const saverNames = engines.flatMap(({ name, save }) => (save === undefined ? [] : [name]));

  const authorize = Effect.fn("BotMemory.authorize")(function* (caller: ThreadId) {
    const bot = yield* findBotConfig(caller);
    if (bot === undefined) {
      return yield* new BankDenied({ message: "Only an active bot can use bot memory." });
    }
    if (hindsight !== undefined && banksForBot(hindsight, caller) === undefined) {
      return yield* invalidBanks;
    }
    return bot;
  });

  const hindsightBanks = Effect.fn("BotMemory.hindsightBanks")(function* (caller: ThreadId) {
    if (hindsight === undefined) {
      return yield* new BankDenied({ message: "Hindsight memory is not configured." });
    }
    const banks = banksForBot(hindsight, caller);
    if (banks === undefined) return yield* invalidBanks;
    return { config: hindsight, ...banks };
  });

  /** The Hindsight bank a save to `memory` goes to, with its config. */
  const hindsightBankFor = Effect.fn("BotMemory.hindsightBankFor")(function* (
    caller: ThreadId,
    memory: "own" | "shared",
  ) {
    const banks = yield* hindsightBanks(caller);
    const bank = memory === "own" ? banks.own : banks.shared;
    if (bank === undefined) {
      return yield* new BankDenied({
        message:
          memory === "own"
            ? "This bot has no memory bank assigned."
            : "No shared memory bank is configured.",
      });
    }
    return { config: banks.config, bank };
  });

  const scopeFor = Effect.fn("BotMemory.scope")(function* (
    caller: ThreadId,
    bot: ThreadBotConfig,
    otherBot: ThreadId | undefined,
  ) {
    if (otherBot === undefined || otherBot === caller) {
      if (!isChief(bot)) return { caller, own: [caller], shared: true, archives: true };
      // The chief's full memory: every Bot's own memory, the shared memory, and every engine.
      const live = yield* listBots();
      const mapped = [...(hindsight?.bots.keys() ?? [])].map((id) => ThreadId.make(id));
      const own = [...new Set([caller, ...live, ...mapped])];
      return { caller, own, shared: true, archives: true };
    }
    const denied = new BankDenied({ message: "You cannot search that bot's memory bank." });
    if (!isChief(bot)) return yield* denied;
    if (!hindsight?.bots.has(otherBot) && !(yield* findBotConfig(otherBot, true))) {
      return yield* denied;
    }
    // Each engine decides what it holds for that Bot.
    return { caller, own: [otherBot], shared: false, archives: false };
  });

  const recall = Effect.fn("BotMemory.recall")(function* (
    caller: ThreadId,
    query: string,
    otherBot?: ThreadId,
    options?: BotMemoryRecallOptions,
  ) {
    const bot = yield* authorize(caller);
    if (holdsSecret(query)) {
      return yield* new BankDenied({
        message: "Memory is not searched with text that looks like a credential.",
      });
    }
    const scope: RecallScope = options?.restrictToOwner
      ? { caller, own: [caller], shared: true, archives: true }
      : yield* scopeFor(caller, bot, otherBot);
    const recalls = yield* Effect.forEach(
      engines,
      (engine) => engine.recall(scope, query, EXPLICIT_BUDGET),
      { concurrency: "unbounded" },
    );
    // An earlier engine can finish just before its fact ages out. Rank at the shared finish.
    const settledAt = yield* Clock.currentTimeMillis;
    const rulesByBot = new Map(
      [...new Set([caller, ...scope.own])].map((id) => [
        id,
        options?.includeControlSuppressed === true
          ? []
          : listActiveControlRules(id, { modes: ["forget", "withhold"], nowMs: settledAt }),
      ]),
    );
    const everyRule = [...rulesByBot.values()].flat();
    const isVisible = (match: RecallResult["matches"][number]) => {
      if (activeConstitutionStore().isRetiredRuleCopy(recalledWords(match.text))) return false;
      const rules =
        match.memory === "own" && match.bot !== undefined
          ? [caller, match.bot].flatMap((id) => rulesByBot.get(id) ?? [])
          : everyRule;
      const inferred = evaluateMemoryScope(match.text, query);
      const scope = inferred.status === "unscoped" ? match.scope : inferred.scope;
      return !isClaimHiddenFromRecall(rules, match.text, scope, settledAt);
    };
    const lines = recalls.flatMap((recall) =>
      recall.groups.flatMap((group) =>
        group.map(({ stalenessWitness, ...found }, engineRank) => {
          const match = { ...found, engineRank };
          if (stalenessWitness === undefined || match.stale === "ended") return match;
          // A wall-clock adjustment must not promote already-observed stale evidence.
          const stale = staleness(stalenessWitness, settledAt) ?? match.stale;
          return stale === match.stale
            ? match
            : {
                ...match,
                stale,
                ...(stale === "ended" && match.endedAt === undefined && match.expiresAt != null
                  ? { endedAt: match.expiresAt }
                  : {}),
              };
        }),
      ),
    );
    const merged = mergeRecalls(
      [
        {
          groups: [rankByQuestion(lines, query)],
          unavailable: recalls.flatMap(({ unavailable }) => unavailable),
          down: recalls.every(({ down }) => down),
        },
      ],
      "all",
      isVisible,
      settledAt,
    );
    const shown = merged.matches as ReadonlyArray<(typeof lines)[number]>;
    const annotated = rankByQuestion(shown, query).map(
      ({
        engineRank: _engineRank,
        validFrom: _validFrom,
        reportedAt,
        expiresAt: _expiresAt,
        endedAt: _endedAt,
        observedAt: _observedAt,
        ...match
      }: (typeof lines)[number] & {
        readonly endedAt?: number | undefined;
        readonly observedAt?: number | undefined;
      }) => {
        const parsed = parseScopedMemory(match.text);
        const evalResult = evaluateMemoryScope(match.text, query);
        const matchScope = evalResult.status === "unscoped" ? parsed.scope : evalResult.scope;
        const matchSource =
          evalResult.status === "unscoped" ? parsed.source : (evalResult.source ?? parsed.source);
        return {
          ...match,
          ...(reportedAt === undefined
            ? {}
            : { said: DateTime.formatIsoDateUtc(DateTime.makeUnsafe(reportedAt)) }),
          ...(matchScope === undefined ? {} : { scope: matchScope }),
          ...(matchSource === undefined ? {} : { source: matchSource }),
          ...(evalResult.status === "out_of_scope" ? { applicable: false } : {}),
        };
      },
    );
    // Keep applicable current lines ahead of out-of-scope current lines, and stale lines last.
    const orderedAll = [
      ...annotated.filter((m) => m.stale === undefined && m.applicable !== false),
      ...annotated.filter((m) => m.stale === undefined && m.applicable === false),
      ...(options?.includeStale === false ? [] : annotated.filter((m) => m.stale !== undefined)),
    ];
    const limit = Math.max(1, Math.min(MAX_RECALL_LIMIT, options?.limit ?? DEFAULT_RECALL_LIMIT));
    const maxChars = Math.max(
      500,
      Math.min(MAX_RECALL_MAX_CHARS, options?.maxChars ?? DEFAULT_RECALL_MAX_CHARS),
    );
    const bounded: Array<(typeof orderedAll)[number]> = [];
    const unclippedKept: Array<(typeof orderedAll)[number]> = [];
    let chars = 0;
    let truncated = false;
    for (const match of orderedAll) {
      if (bounded.length >= limit) {
        truncated = true;
        break;
      }
      const nextChars = chars + match.text.length;
      if (nextChars > maxChars) {
        if (bounded.length === 0) {
          const clippedText =
            match.text.length <= maxChars
              ? match.text
              : `${match.text.slice(0, Math.max(1, maxChars - 1)).toWellFormed()}…`;
          bounded.push({ ...match, text: clippedText });
          unclippedKept.push(match);
          chars = clippedText.length;
        }
        truncated = true;
        break;
      }
      bounded.push(match);
      unclippedKept.push(match);
      chars = nextChars;
    }
    if (otherBot === undefined || otherBot === caller) {
      // Preserve unclipped text for owner-correction reconciliation even when display output clipped.
      recordRecentRecall(
        caller,
        unclippedKept.filter((m) => m.stale === undefined && m.applicable !== false),
      );
    }
    return {
      matches: bounded,
      unavailable: merged.unavailable,
      ...(truncated ? { truncated: true as const } : {}),
    };
  });

  /**
   * Every check runs before any engine gets the text. Hindsight then saves before the tool
   * answers, or queues the save while it is down; the other engines learn it in the background.
   */
  let episodeSaveSeq = 0;
  const save = Effect.fn("BotMemory.save")(function* (
    caller: ThreadId,
    memory: "own" | "shared",
    text: string,
    saveId?: string,
    until?: string,
    options?: BotMemorySaveOptions,
  ) {
    yield* authorize(caller);
    if (holdsSecret(text)) {
      return yield* new BankDenied({
        message: "Memory does not keep text that looks like a credential.",
      });
    }
    const modality = classifyMemoryModality(text, {
      until,
      originClass: options?.provenance?.originClass,
    });
    const nowForExpiry = yield* Clock.currentTimeMillis;
    const expiresAtMs =
      until !== undefined
        ? isoDayEndMs(until)
        : modality.autoExpiryMs !== undefined && !saveId?.startsWith("tsync-")
          ? nowForExpiry + modality.autoExpiryMs
          : undefined;
    if (until !== undefined && expiresAtMs === undefined) {
      return yield* new BankDenied({
        message: "`until` must be a valid YYYY-MM-DD date.",
      });
    }
    const hindsightBank =
      hindsight === undefined && savers.length > 0
        ? undefined
        : yield* hindsightBankFor(caller, memory);
    episodeSaveSeq += 1;
    const saverSaveId =
      saveId ??
      (savers.length > 0 && expiresAtMs !== undefined
        ? `exp-${yield* Clock.currentTimeMillis}-${episodeSaveSeq}`
        : undefined);
    const episodeId =
      saverSaveId === undefined ? undefined : graphitiSaveEpisodeId(caller, saverSaveId);
    const hindsightDocument =
      hindsightBank === undefined
        ? undefined
        : saveId === undefined
          ? yield* hindsightDocumentId(hindsightBank.bank, text)
          : hindsightSaveDocumentId(saveId);
    const writeExpiry = (nextExpiresAtMs: number | undefined) =>
      recordMemoryExpiry({
        bot: caller,
        memory,
        text,
        expiresAtMs: nextExpiresAtMs,
        documentId: hindsightDocument,
        episodeId,
        saveId,
      });
    // Persist new/updated expiry metadata before publishing to any engine so a SQLite failure
    // cannot leave an unexpiring engine copy or fail before the Undo receipt is created.
    if (expiresAtMs !== undefined) {
      yield* writeExpiry(expiresAtMs).pipe(
        Effect.mapError((cause) => new MemoryUnavailable({ cause })),
      );
    }
    const parsedSaveScope = parseScopedMemory(text).scope;
    const automatedSave =
      saveId?.startsWith("tsync-") === true ||
      options?.provenance?.sessionKind === "dream" ||
      options?.provenance?.sessionKind === "routine";
    // Automated saves (threadStateSync, dream and other server wakes) must never resurrect an
    // actively forgotten claim.
    if (
      automatedSave &&
      isClaimSuppressedByControlRules(
        listActiveControlRules(caller, { modes: ["forget"] }),
        text,
        parsedSaveScope,
      )
    ) {
      return {
        hindsightBank: hindsightBank?.bank,
        destinations: [],
      } satisfies SaveReceipt;
    }
    if (hindsightBank !== undefined) {
      const callerRetriesItself = saveId?.startsWith("tsync-") === true;
      yield* (
        callerRetriesItself
          ? retain(
              hindsightBank.config,
              hindsightBank.bank,
              text,
              hindsightDocument,
              until,
              options?.occurredAt,
            )
          : retainOrQueue(hindsightBank.config, hindsightBank.bank, {
              bot: caller,
              document: hindsightDocument!,
              content: text,
              saveId,
              until,
              occurredAt: options?.occurredAt,
            })
      ).pipe(
        Effect.tapError(() =>
          expiresAtMs === undefined ? Effect.void : writeExpiry(undefined).pipe(Effect.ignore),
        ),
      );
      // Saved again, so a summary of it that a Bot forgot comes back.
      yield* restoreRetiredObservations(hindsightBank.bank, text, parsedSaveScope).pipe(
        Effect.ignoreCause({ log: true }),
      );
    }
    // Explicit re-save clears matching forget tombstones so intentional re-remembering works.
    if (!automatedSave) {
      yield* clearForgetTombstonesForClaim(caller, text, parsedSaveScope).pipe(
        Effect.ignoreCause({ log: true }),
      );
    }
    yield* recordMemoryProvenance({
      botThreadId: caller,
      memory,
      text,
      saveId: saverSaveId ?? saveId,
      documentId: hindsightDocument,
      episodeId,
      originClass: options?.provenance?.originClass,
      sessionKind:
        options?.provenance?.sessionKind ??
        (saveId?.startsWith("tsync-") ? "routine" : "interactive"),
      sourceRunId: options?.provenance?.sourceRunId,
    }).pipe(Effect.ignoreCause({ log: true }));
    // Zero-LLM write-time modality router: auto-mirror durable facts into Tier-0 nuko_rsi_knowledge.
    const attachedSql = getAttachedMemoryControlSql();
    let knowledgeId: string | undefined;
    if (attachedSql !== undefined && modality.mirrorToKnowledge) {
      const untilIso =
        expiresAtMs === undefined ? null : DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs));
      const mirrored = yield* mirrorStructuredFactToKnowledge(attachedSql, {
        botThreadId: caller,
        memory,
        text,
        evidenceRef: saverSaveId ?? saveId ?? hindsightDocument ?? `bot-memory:${memory}`,
        untilIso,
        originClass: options?.provenance?.originClass,
        sessionKind:
          options?.provenance?.sessionKind ??
          (saveId?.startsWith("tsync-") ? "routine" : "interactive"),
        sourceRunId: options?.provenance?.sourceRunId,
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Mirroring a memory save into knowledge failed.", { cause }).pipe(
            Effect.as(null),
          ),
        ),
      );
      if (mirrored !== null && mirrored.action !== "minority_retained") {
        knowledgeId = mirrored.entry.id;
      }
    }
    if (
      expiresAtMs === undefined &&
      (saveId !== undefined || hindsightDocument !== undefined || episodeId !== undefined)
    ) {
      yield* writeExpiry(undefined).pipe(Effect.ignoreCause({ log: true }));
    }
    if (savers.length > 0) {
      const name = yield* botName(caller);
      if (options?.durable === true) {
        const results = yield* Effect.forEach(
          savers,
          (saveTo) => saveTo(caller, memory, text, name, saverSaveId, until, options),
          { concurrency: "unbounded" },
        );
        if (results.some((ok) => ok === false)) {
          return yield* new MemoryUnavailable();
        }
      } else {
        yield* background(
          Effect.forEach(
            savers,
            (saveTo) => saveTo(caller, memory, text, name, saverSaveId, until, options),
            {
              concurrency: "unbounded",
              discard: true,
            },
          ),
        );
      }
    }
    invalidateTurnRecallCache(caller, memory);
    if (hindsightBank === undefined) {
      return {
        hindsightBank: undefined,
        destinations: saverNames,
        ...(knowledgeId === undefined ? {} : { knowledgeId }),
      } satisfies SaveReceipt;
    }
    // Hindsight merges facts only within a save, so an older save in the same words is retired.
    // Not when the owner can Undo this save: Undo must leave the earlier one standing.
    if (saveId === undefined && hindsightDocument !== undefined) {
      yield* background(
        retireInBank(hindsightBank.config, hindsightBank.bank, text, REPLACED, {
          document: hindsightDocument,
        }).pipe(
          Effect.tap(({ retired }) =>
            retired.length > 0
              ? Effect.sync(() => invalidateTurnRecallCache(caller, memory))
              : Effect.void,
          ),
          Effect.ignore,
        ),
      );
    }
    return {
      hindsightBank: hindsightBank.bank,
      destinations: ["hindsight", ...saverNames],
      ...(knowledgeId === undefined ? {} : { knowledgeId }),
    } satisfies SaveReceipt;
  });

  const remember = (
    caller: ThreadId,
    text: string,
    saveId?: string,
    until?: string,
    options?: BotMemorySaveOptions,
  ) => save(caller, "own", text, saveId, until, options);
  const activeBotInPlaceOf = Effect.fn("BotMemory.activeBotInPlaceOf")(function* (bot: ThreadId) {
    if ((yield* findBotConfig(bot)) !== undefined) return bot;
    const active = yield* listBots();
    for (const id of active) {
      const config = yield* findBotConfig(id);
      if (config !== undefined && isChief(config)) return id;
    }
    return active[0];
  });
  const share = (
    caller: ThreadId,
    text: string,
    saveId?: string,
    until?: string,
    options?: BotMemorySaveOptions,
  ) => save(caller, "shared", text, saveId, until, options);

  const forget = Effect.fn("BotMemory.forget")(function* (
    caller: ThreadId,
    text: string,
    reason: string,
    options?: ForgetOptions,
  ) {
    yield* authorize(caller);
    if (holdsSecret(text) || holdsSecret(reason)) {
      return yield* new BankDenied({
        message: "Memory is not searched with text that looks like a credential.",
      });
    }
    const scopes = options?.ownOnly === true ? (["own"] as const) : (["own", "shared"] as const);
    // A quote without its scope header: the engines' own searches decide which scope it names,
    // among current lines. A quote of a line already ended names no current one.
    const participant =
      options?.quoteMayOmitScope === true &&
      parseScopedMemory(text).scope === undefined &&
      !quotesEndedLine(text, yield* Clock.currentTimeMillis)
        ? yield* quoteDecision(text, retirers.length * scopes.length)
        : undefined;
    const results = yield* Effect.forEach(
      retirers.flatMap(({ name, retire }) =>
        scopes.map((memory) => {
          const decision = participant?.();
          return retire(
            caller,
            memory,
            text,
            reason,
            decision === undefined ? undefined : { resolveQuote: decision.report },
          ).pipe(
            Effect.ensuring(decision?.settle ?? Effect.void),
            Effect.map((result) => ({ name, memory, result })),
          );
        }),
      ),
      (run) => run,
      { concurrency: "unbounded" },
    );
    const forgotten = results.flatMap(({ name, memory, result }) =>
      result.retired.map((line) => ({ engine: name, memory, text: line })),
    );
    const unavailable = [
      ...new Set(
        results.flatMap(({ result }) => (result.failure === undefined ? [] : [result.failure])),
      ),
    ];
    const blockedByScopeAmbiguity =
      unavailable.includes(SCOPES_DIFFER) || unavailable.includes(SCOPE_UNCHECKED);
    let copiesLeft = false;
    let copiesKept = false;
    const generalText = isGeneralText(text);
    if (!blockedByScopeAmbiguity) {
      const explicitScope = parseScopedMemory(text).scope;
      const forgottenScopes = forgotten
        .map((item) => parseScopedMemory(item.text).scope)
        .filter((scope): scope is MemoryScope => scope !== undefined);
      const resolvedScope =
        explicitScope ?? (forgottenScopes.length === 1 ? forgottenScopes[0] : undefined);
      // Persist unified forget tombstone (and cascade retraction into nuko_rsi_knowledge) so
      // history search, dreaming, compaction, and Tier-0 recall never resurrect forgotten facts.
      const kept: Array<Parameters<typeof mentionsForgottenClaims>[1][number]> = [];
      const record = (claim: string, scope: MemoryScope | undefined) =>
        recordForgetTombstone({
          botThreadId: caller,
          claim,
          scope,
          reason,
          ownOnly: options?.ownOnly,
          exactCopiesOnly: generalText,
        }).pipe(
          Effect.tap(({ rule, copiesDeleted }) =>
            Effect.sync(() => {
              copiesLeft ||= !copiesDeleted;
              if (generalText || isGeneralText(claim)) kept.push({ rule, claim });
            }),
          ),
          Effect.ignoreCause({ log: true }),
        );
      yield* record(text, resolvedScope);
      for (const item of forgotten) {
        if (item.text !== text) {
          yield* record(item.text, parseScopedMemory(item.text).scope ?? resolvedScope);
        }
      }
      if (kept.length > 0 && !copiesLeft) {
        copiesKept = yield* mentionsForgottenClaims(caller, kept);
      }
    }
    if (forgotten.length > 0 || !blockedByScopeAmbiguity) {
      invalidateTurnRecallCache(caller, options?.ownOnly === true ? "own" : "both");
    }
    const copyNotices = [
      ...(copiesLeft ? [COPIES_LEFT] : []),
      ...(copiesKept ? [COPIES_KEPT] : []),
    ];
    return {
      forgotten,
      unavailable,
      ...(copyNotices.length === 0 ? {} : { copyNotices }),
    } satisfies ForgetReceipt;
  });

  const list = Effect.fn("BotMemory.list")(function* (
    bot: ThreadId,
    memory: "own" | "shared",
    limit: number,
  ) {
    yield* authorize(bot);
    return yield* Effect.forEach(
      listers,
      ({ name, list: listIn }) =>
        listIn(bot, memory, limit).pipe(
          Effect.map((listing): MemoryListing => ({
            engine: name,
            lines: listing.lines,
            ...(listing.unavailable === undefined ? {} : { unavailable: listing.unavailable }),
            ...(listing.truncated === true ? { truncated: true } : {}),
          })),
        ),
      { concurrency: "unbounded" },
    );
  });

  const search = Effect.fn("BotMemory.search")(function* (
    bot: ThreadId,
    memory: "own" | "shared",
    query: string,
    limit: number,
  ) {
    yield* authorize(bot);
    if (holdsSecret(query)) return [] as ReadonlyArray<MemoryListing>;
    return yield* Effect.forEach(
      searchers,
      ({ name, search: searchIn }) =>
        searchIn(bot, memory, query, limit).pipe(
          Effect.map((listing): MemoryListing => ({
            engine: name,
            lines: listing.lines,
            ...(listing.unavailable === undefined ? {} : { unavailable: listing.unavailable }),
          })),
        ),
      { concurrency: "unbounded" },
    );
  });

  const read = Effect.fn("BotMemory.read")(function* (
    bot: ThreadId,
    memory: "own" | "shared",
    engine: EngineName,
    ids: ReadonlyArray<string>,
  ) {
    yield* authorize(bot);
    const found = engines.find(({ name }) => name === engine)?.read;
    if (found === undefined) {
      return { facts: new Map(), unavailable: `${engine}: cannot read facts by id` } as EngineRead;
    }
    return yield* found(bot, memory, ids);
  });

  const curate = Effect.fn("BotMemory.curate")(function* (
    bot: ThreadId,
    memory: "own" | "shared",
    engine: EngineName,
    id: string,
    state: CurationState,
    reason: string,
  ) {
    yield* authorize(bot);
    const found = engines.find(({ name }) => name === engine)?.curate;
    if (found === undefined) return "unanswered" as CurateAnswer;
    const answer = yield* found(bot, memory, id, state, reason);
    invalidateTurnRecallCache(bot, memory);
    return answer;
  });

  const locate = Effect.fn("BotMemory.locate")(function* (
    bot: ThreadId,
    memory: "own" | "shared",
    engine: EngineName,
  ) {
    yield* authorize(bot);
    return engines.find(({ name }) => name === engine)?.locate?.(bot, memory);
  });

  const ingestedBefore = Effect.fn("BotMemory.ingestedBefore")(function* (
    bot: ThreadId,
    memory: "own" | "shared",
    engine: EngineName,
    fact: Pick<ListedLine, "id" | "documentId">,
    beforeMs: number,
  ) {
    yield* authorize(bot);
    const found = engines.find(({ name }) => name === engine)?.ingestedBefore;
    return found === undefined ? false : yield* found(bot, memory, fact, beforeMs);
  });

  return BotMemory.of({
    recall,
    remember,
    activeBotInPlaceOf,
    share,
    forget,
    list,
    search,
    read,
    curate,
    locate,
    ingestedBefore,
  });
}

/** nuko: Bot memory over the projection's Bots, as the tools' layer builds it. */
export function makeFromProjection(
  settings: MemorySettings,
  projection: ProjectionStore.ProjectionStoreV2["Service"],
): BotMemory["Service"] {
  return makeWithProjection(settings, projection);
}

export function layer(settings: MemorySettings) {
  return Layer.effect(
    BotMemory,
    Effect.gen(function* () {
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      return makeWithProjection(settings, projection);
    }),
  );
}

function makeWithProjection(
  settings: MemorySettings,
  projection: ProjectionStore.ProjectionStoreV2["Service"],
): BotMemory["Service"] {
  return make(
    settings,
    Effect.fn("BotMemory.findBotConfig")(function* (threadId: ThreadId, includeArchived = false) {
      const thread = yield* projection.findThread(threadId).pipe(Effect.orElseSucceed(() => null));
      return nukoIsBot(thread) &&
        thread.deletedAt === null &&
        (includeArchived || thread.archivedAt === null)
        ? (thread.botConfig ?? undefined)
        : undefined;
    }),
    {
      listBots: () =>
        nukoBotRoster(projection).pipe(
          Effect.map((bots) => bots.map(({ id }) => id)),
          Effect.orElseSucceed(() => []),
        ),
      botName: (threadId) =>
        projection.findThread(threadId).pipe(
          Effect.map((thread) => thread?.title),
          Effect.orElseSucceed(() => undefined),
        ),
    },
  );
}
