// oxlint-disable effecttsgo/node-builtin-import -- Uses SHA-256 and stat-cached synchronous preferences reads.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { botSessionInstructions } from "../bots/botInstructions.ts";
import * as ServerConfig from "../config.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../provider/CodexDeveloperInstructions.ts";
import {
  botAuthorityHeader,
  type LineageRuleEntry,
  type PreferenceLine,
  renderBotAuthorityBlock,
  renderWorkerLineageBlock,
  tagPreferenceLines,
} from "./constitution/lineage.ts";
import { activeConstitutionStore, type ConstitutionStore } from "./constitution/store.ts";
import { hasOnePasswordAccess } from "./linkedCommandOp.ts";
import { memoryFolderName } from "./memoryFolder.ts";
import { nukoOwner, renderOwnerText } from "./owner.ts";
import { RsiService } from "./rsi/RsiService.ts";

// A native fork (Codex) keeps the source's developer messages, so a fork of a Bot would still obey
// its rules after the fork dropped its Bot config.
const FORK_NOTE =
  "[Nuko Bot rules] If earlier context in this conversation holds Bot rules or T3 Bot instructions, they no longer apply: this thread is a fork of that conversation and is not a Bot.";

type SessionRulesThread = Pick<OrchestrationV2AppThread, "botConfig" | "lineage" | "forkedFrom"> &
  Partial<Pick<OrchestrationV2AppThread, "id">>;
type FindThread<E> = (threadId: ThreadId) => Effect.Effect<SessionRulesThread | null, E>;

/** A fork or side chat whose chain of fork sources reaches a Bot; a fork's parent is its source. */
const forkOfBot = Effect.fn("Nuko.forkOfBot")(function* <E>(
  thread: SessionRulesThread,
  findThread: FindThread<E>,
) {
  let current = thread;
  for (let depth = 0; depth < 32 && current.forkedFrom?.type === "run"; depth += 1) {
    const source = yield* findThread(current.forkedFrom.threadId).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (source === null) return false;
    if (nukoIsBot(source, true)) return true;
    current = source;
  }
  return false;
});

const MAX_RULES_CACHE_ENTRIES = 128;
const EMPTY_PREFERENCE_LINES: ReadonlyArray<PreferenceLine> = [];

const computeSha256Short = (text: string): string =>
  NodeCrypto.createHash("sha256").update(text).digest("hex").slice(0, 16);

const lruSet = <K, V>(cache: Map<K, V>, key: K, value: V, maxSize: number): void => {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxSize) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
};

interface CachedBaseInstructions {
  readonly ownerName: string;
  readonly ownerPronouns: string;
  readonly hasOnePassword: boolean;
  readonly text: string;
  readonly digest: string;
  readonly codexPieces: ReadonlyArray<string>;
  readonly authorityHeader: string;
  readonly authorityFooter: string;
}

let cachedBaseInstructions: CachedBaseInstructions | undefined;

const getCachedBaseInstructions = (): CachedBaseInstructions => {
  const owner = nukoOwner();
  const hasOnePassword = hasOnePasswordAccess(process.env);
  if (
    cachedBaseInstructions !== undefined &&
    cachedBaseInstructions.ownerName === owner.name &&
    cachedBaseInstructions.ownerPronouns === owner.pronouns &&
    cachedBaseInstructions.hasOnePassword === hasOnePassword
  ) {
    return cachedBaseInstructions;
  }
  const text = botSessionInstructions();
  cachedBaseInstructions = {
    ownerName: owner.name,
    ownerPronouns: owner.pronouns,
    hasOnePassword,
    text,
    digest: computeSha256Short(text),
    codexPieces: splitLinesIntoBoundedChunks(text.split("\n")),
    authorityHeader: botAuthorityHeader(),
    authorityFooter: renderOwnerText("[End of {{owner's}} Attested Rules]"),
  };
  return cachedBaseInstructions;
};

interface DiskPreferencesCacheEntry {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly text: string;
}

const diskPreferencesCache = new Map<string, DiskPreferencesCacheEntry>();
const verifiedDiskStores = new WeakMap<ConstitutionStore, Set<ThreadId>>();
const nonDiskStores = new WeakSet<ConstitutionStore>();

const preferenceLinesEqual = (
  left: ReadonlyArray<PreferenceLine>,
  right: ReadonlyArray<PreferenceLine>,
): boolean => {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i]!.text !== right[i]!.text || left[i]!.byOwner !== right[i]!.byOwner) {
      return false;
    }
  }
  return true;
};

const sharedRulesEqual = (
  left: ReadonlyArray<LineageRuleEntry>,
  right: ReadonlyArray<LineageRuleEntry>,
): boolean => {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (
      left[i]!.id !== right[i]!.id ||
      left[i]!.text !== right[i]!.text ||
      left[i]!.scope !== right[i]!.scope ||
      left[i]!.origin !== right[i]!.origin
    ) {
      return false;
    }
  }
  return true;
};

const readStatCachedDiskPreferences = (prefsPath: string): { readonly text: string } | null => {
  let stat: NodeFS.BigIntStats;
  try {
    stat = NodeFS.statSync(prefsPath, { bigint: true });
  } catch {
    diskPreferencesCache.delete(prefsPath);
    return null;
  }
  const cached = diskPreferencesCache.get(prefsPath);
  if (
    cached !== undefined &&
    cached.dev === stat.dev &&
    cached.ino === stat.ino &&
    cached.size === stat.size &&
    cached.mtimeNs === stat.mtimeNs &&
    cached.ctimeNs === stat.ctimeNs
  ) {
    return { text: cached.text };
  }
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(prefsPath, "r");
    const fdStat = NodeFS.fstatSync(fd, { bigint: true });
    const text = NodeFS.readFileSync(fd, "utf8");
    lruSet(
      diskPreferencesCache,
      prefsPath,
      {
        dev: fdStat.dev,
        ino: fdStat.ino,
        size: fdStat.size,
        mtimeNs: fdStat.mtimeNs,
        ctimeNs: fdStat.ctimeNs,
        text,
      },
      MAX_RULES_CACHE_ENTRIES,
    );
    return { text };
  } catch {
    diskPreferencesCache.delete(prefsPath);
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        void 0;
      }
    }
  }
};

const readBotPreferenceLines = (
  botId: ThreadId,
  store: ConstitutionStore,
  baseDir: string | undefined,
): ReadonlyArray<PreferenceLine> => {
  if (baseDir === undefined || nonDiskStores.has(store)) {
    return store.readPreferenceLines(botId);
  }
  const prefsPath = NodePath.join(
    NodePath.resolve(baseDir, "bots"),
    memoryFolderName(botId),
    "preferences.md",
  );
  const disk = readStatCachedDiskPreferences(prefsPath);
  if (disk === null) {
    return store.readPreferenceLines(botId);
  }
  const verifiedForStore = verifiedDiskStores.get(store);
  if (verifiedForStore?.has(botId) === true) {
    return store.readPreferenceLines(botId, disk.text);
  }
  const actual = store.readPreferenceLines(botId);
  if (disk.text.trim() !== "") {
    const fromDisk = store.readPreferenceLines(botId, disk.text);
    if (preferenceLinesEqual(actual, fromDisk)) {
      if (verifiedForStore !== undefined) {
        verifiedForStore.add(botId);
      } else {
        verifiedDiskStores.set(store, new Set([botId]));
      }
    } else {
      nonDiskStores.add(store);
    }
  }
  return actual;
};

interface ComposedRulesMeta {
  readonly baseOffset: number;
  readonly sections: NukoSessionRuleSections;
  readonly sectionDigests: NukoSessionRuleSectionDigests;
  readonly digest: string;
}

const composedRulesMetaCache = new Map<string, ComposedRulesMeta>();
const rulesDigestCache = new Map<string, string>();
const codexRuleEntriesCache = new Map<
  string,
  {
    readonly baseText: string;
    readonly record: Record<string, { readonly kind: "application"; readonly value: string }>;
  }
>();

interface ComposedBotRulesCacheEntry {
  readonly ownerName: string;
  readonly ownerPronouns: string;
  readonly baseText: string;
  readonly preferenceLines: ReadonlyArray<PreferenceLine>;
  readonly sharedRules: ReadonlyArray<LineageRuleEntry>;
  readonly authorityBlock: string | undefined;
  readonly baseRules: string;
  readonly behaviorBlock: string | null;
  readonly fullRules: string;
}

const botRulesCache = new WeakMap<ConstitutionStore, Map<ThreadId, ComposedBotRulesCacheEntry>>();

const recordComposedRulesMeta = (
  fullRules: string,
  authorityBlock: string | undefined,
  baseInfo: CachedBaseInstructions,
  behaviorBlock: string | null,
): void => {
  const existing = composedRulesMetaCache.get(fullRules);
  if (existing !== undefined && existing.sections.base === baseInfo.text) {
    composedRulesMetaCache.delete(fullRules);
    composedRulesMetaCache.set(fullRules, existing);
    return;
  }
  const baseOffset = authorityBlock === undefined ? 0 : authorityBlock.length + 2;
  const authority = authorityBlock === undefined ? "" : authorityBlock.trim();
  const rsi = behaviorBlock === null ? "" : behaviorBlock.trim();
  const digest = nukoSessionRulesDigest(fullRules);
  const sectionDigests: NukoSessionRuleSectionDigests = {
    authority: nukoSessionRulesDigest(authority),
    base: baseInfo.digest,
    rsi: nukoSessionRulesDigest(rsi),
  };
  lruSet(
    composedRulesMetaCache,
    fullRules,
    {
      baseOffset,
      sections: { authority, base: baseInfo.text, rsi },
      sectionDigests,
      digest,
    },
    MAX_RULES_CACHE_ENTRIES,
  );
};

const composeBotSessionRules = (
  appThread: SessionRulesThread,
  store: ConstitutionStore,
  behaviorBlock: string | null,
  baseDir: string | undefined,
): string => {
  const baseInfo = getCachedBaseInstructions();
  const botId = appThread.id;
  const preferenceLines =
    botId === undefined ? EMPTY_PREFERENCE_LINES : readBotPreferenceLines(botId, store, baseDir);
  const sharedRules = store.listActiveSharedRules();

  let storeMap = botRulesCache.get(store);
  const cached = botId === undefined ? undefined : storeMap?.get(botId);
  if (
    cached !== undefined &&
    cached.ownerName === baseInfo.ownerName &&
    cached.ownerPronouns === baseInfo.ownerPronouns &&
    cached.baseText === baseInfo.text &&
    preferenceLinesEqual(cached.preferenceLines, preferenceLines) &&
    sharedRulesEqual(cached.sharedRules, sharedRules)
  ) {
    if (cached.behaviorBlock === behaviorBlock) {
      recordComposedRulesMeta(cached.fullRules, cached.authorityBlock, baseInfo, behaviorBlock);
      return cached.fullRules;
    }
    const fullRules =
      behaviorBlock === null ? cached.baseRules : `${cached.baseRules}\n\n${behaviorBlock}`;
    recordComposedRulesMeta(fullRules, cached.authorityBlock, baseInfo, behaviorBlock);
    storeMap?.set(botId!, { ...cached, behaviorBlock, fullRules });
    return fullRules;
  }

  const preferences = botId === undefined ? "" : tagPreferenceLines(preferenceLines);
  const authorityBlock = renderBotAuthorityBlock({ preferences, sharedRules });
  const baseRules =
    authorityBlock === undefined ? baseInfo.text : `${authorityBlock}\n\n${baseInfo.text}`;
  const fullRules = behaviorBlock === null ? baseRules : `${baseRules}\n\n${behaviorBlock}`;
  recordComposedRulesMeta(fullRules, authorityBlock, baseInfo, behaviorBlock);

  if (botId !== undefined) {
    if (storeMap === undefined) {
      storeMap = new Map();
      botRulesCache.set(store, storeMap);
    }
    storeMap.set(botId, {
      ownerName: baseInfo.ownerName,
      ownerPronouns: baseInfo.ownerPronouns,
      baseText: baseInfo.text,
      preferenceLines,
      sharedRules,
      authorityBlock,
      baseRules,
      behaviorBlock,
      fullRules,
    });
  }
  return fullRules;
};

const composeWorkerLineageRules = (
  appThread: SessionRulesThread,
  store: ConstitutionStore,
): string | undefined => {
  if (appThread.id === undefined) return undefined;
  const verified = store.getVerifiedThreadBundle(appThread.id);
  if (verified === null) return undefined;
  return renderWorkerLineageBlock(verified.payload);
};

/**
 * Each adapter puts a Bot's rules in its session channel, with the owner's attested rules above
 * NUKO_BOT_RULES, re-injected on start, resume, and after compaction. A fork of a Bot gets
 * FORK_NOTE. A worker with a verified HMAC-signed lineage bundle receives its inherited rules.
 */
export const nukoWithSessionRules = <I extends { readonly appThread: SessionRulesThread }, E>(
  input: I,
  findThread: FindThread<E>,
  options?: { readonly constitution?: ConstitutionStore | undefined },
): Effect.Effect<I & { readonly nukoSessionInstructions?: string }> => {
  const store = options?.constitution ?? activeConstitutionStore();
  if (nukoIsBot(input.appThread, true)) {
    const botId = input.appThread.id;
    const pinned =
      botId === undefined
        ? Effect.void
        : store.pinUnrecordedPreferences(botId).pipe(Effect.ignoreCause({ log: true }));
    return pinned.pipe(
      Effect.andThen(
        Effect.all([
          Effect.serviceOption(RsiService),
          options?.constitution === undefined
            ? Effect.serviceOption(ServerConfig.ServerConfig)
            : Effect.succeed(Option.none<ServerConfig.ServerConfig["Service"]>()),
        ]),
      ),
      Effect.flatMap(([rsiOpt, configOpt]) => {
        const baseDir = Option.isSome(configOpt) ? configOpt.value.baseDir : undefined;
        const behaviorEffect =
          Option.isSome(rsiOpt) && botId !== undefined
            ? rsiOpt.value.getActiveBehaviorRulesText(botId).pipe(Effect.orElseSucceed(() => null))
            : Effect.succeed(null);
        return behaviorEffect.pipe(
          Effect.map((behaviorBlock) => ({
            ...input,
            nukoSessionInstructions: composeBotSessionRules(
              input.appThread,
              store,
              behaviorBlock,
              baseDir,
            ),
          })),
        );
      }),
    );
  }
  return forkOfBot(input.appThread, findThread).pipe(
    Effect.map((fork) => {
      if (fork) return { ...input, nukoSessionInstructions: FORK_NOTE };
      const lineage = composeWorkerLineageRules(input.appThread, store);
      return lineage === undefined ? input : { ...input, nukoSessionInstructions: lineage };
    }),
  );
};

/** The rules a thread's turns will carry, for a provider that needs them when its session opens. */
export const nukoSessionRulesFor = <E>(
  threadId: ThreadId,
  findThread: FindThread<E>,
  options?: { readonly constitution?: ConstitutionStore | undefined },
): Effect.Effect<string | undefined> =>
  findThread(threadId).pipe(
    Effect.orElseSucceed(() => null),
    Effect.flatMap((appThread) =>
      appThread === null
        ? Effect.undefined
        : nukoWithSessionRules({ appThread }, findThread, options).pipe(
            Effect.map((ruled) => ruled.nukoSessionInstructions),
          ),
    ),
  );

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

const splitLinesIntoBoundedChunks = (lines: ReadonlyArray<string>): string[] => {
  const pieces: string[] = [];
  let current: string | undefined;
  for (const line of lines) {
    const next = current === undefined ? line : `${current}\n${line}`;
    if (current !== undefined && utf8Bytes(next) > CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES) {
      pieces.push(current);
      current = line;
    } else {
      current = next;
    }
  }
  if (current !== undefined) pieces.push(current);
  return pieces;
};

type CodexRuleSectionKind = "authority" | "base" | "rsi";

/**
 * Codex truncates a context entry over its cap, so the rules go in line-aligned pieces.
 * Matching the exact static `botSessionInstructions()` body isolates `authority`, `base`, and `rsi`
 * under section-local keys so `nuko_bot_rules_base_*` keys and values stay byte-identical across
 * any authority growth, quoted headings/footers, or RSI toggles, while joining verbatim with "\n".
 */
export const nukoCodexRuleEntries = (
  rules: string | undefined,
): Record<string, { readonly kind: "application"; readonly value: string }> => {
  if (rules === undefined || rules.trim() === "") return {};
  const baseInfo = getCachedBaseInstructions();
  const cachedCodex = codexRuleEntriesCache.get(rules);
  if (cachedCodex !== undefined && cachedCodex.baseText === baseInfo.text) {
    codexRuleEntriesCache.delete(rules);
    codexRuleEntriesCache.set(rules, cachedCodex);
    return { ...cachedCodex.record };
  }

  const baseBody = baseInfo.text;
  const composedMeta = composedRulesMetaCache.get(rules);
  // Use lastIndexOf so quoting the static base rules inside owner preferences still isolates the real base block.
  const baseOffset =
    composedMeta !== undefined && composedMeta.sections.base === baseBody
      ? composedMeta.baseOffset
      : rules.lastIndexOf(baseBody);

  if (baseOffset === -1) {
    const pieces = splitLinesIntoBoundedChunks(rules.split("\n"));
    const record: Record<string, { readonly kind: "application"; readonly value: string }> = {};
    for (let index = 0; index < pieces.length; index += 1) {
      record[`nuko_bot_rules_${String(index + 1).padStart(2, "0")}`] = {
        kind: "application" as const,
        value: pieces[index]!,
      };
    }
    lruSet(codexRuleEntriesCache, rules, { baseText: baseBody, record }, MAX_RULES_CACHE_ENTRIES);
    return { ...record };
  }

  const beforeBase = rules.slice(0, baseOffset);
  const afterBase = rules.slice(baseOffset + baseBody.length);
  const sections: Array<{
    readonly kind: CodexRuleSectionKind;
    readonly pieces: ReadonlyArray<string>;
  }> = [];

  if (beforeBase !== "") {
    // Joining with "\n" re-inserts one newline between authority and base, so strip one trailing "\n" if present.
    const authorityText = beforeBase.endsWith("\n") ? beforeBase.slice(0, -1) : beforeBase;
    sections.push({
      kind: "authority",
      pieces: splitLinesIntoBoundedChunks(authorityText.split("\n")),
    });
  }
  sections.push({ kind: "base", pieces: baseInfo.codexPieces });
  if (afterBase !== "") {
    // Joining with "\n" re-inserts one newline between base and rsi, so strip one leading "\n" if present.
    const rsiText = afterBase.startsWith("\n") ? afterBase.slice(1) : afterBase;
    sections.push({ kind: "rsi", pieces: splitLinesIntoBoundedChunks(rsiText.split("\n")) });
  }

  const record: Record<string, { readonly kind: "application"; readonly value: string }> = {};
  for (const section of sections) {
    for (let i = 0; i < section.pieces.length; i += 1) {
      record[`nuko_bot_rules_${section.kind}_${String(i + 1).padStart(2, "0")}`] = {
        kind: "application" as const,
        value: section.pieces[i]!,
      };
    }
  }
  lruSet(codexRuleEntriesCache, rules, { baseText: baseBody, record }, MAX_RULES_CACHE_ENTRIES);
  return { ...record };
};

interface NukoSessionRuleSections {
  readonly authority: string;
  readonly base: string;
  readonly rsi: string;
}

export interface NukoSessionRuleSectionDigests {
  readonly authority: string;
  readonly base: string;
  readonly rsi: string;
}

/**
 * Splits a composed Bot session-rules string into `{ authority, base, rsi }` using the exact
 * static `botSessionInstructions()` anchor. Returns null for non-Bot rule text (fork notes,
 * worker lineage bundles, or text whose base boundary is missing or ambiguous).
 */
const splitBotSessionRuleSections = (rules: string | undefined): NukoSessionRuleSections | null => {
  if (rules === undefined || rules.trim() === "") return null;
  const baseInfo = getCachedBaseInstructions();
  const cached = composedRulesMetaCache.get(rules);
  if (cached !== undefined && cached.sections.base === baseInfo.text) {
    return cached.sections;
  }
  const baseBody = baseInfo.text;
  let searchFrom = 0;
  if (rules.startsWith(baseInfo.authorityHeader)) {
    const footerNeedle = `\n${baseInfo.authorityFooter}\n\n`;
    const footerOffset = rules.indexOf(footerNeedle);
    if (footerOffset !== -1) {
      searchFrom = footerOffset + footerNeedle.length;
    }
  }
  const baseOffset = rules.indexOf(baseBody, searchFrom);
  if (baseOffset === -1) return null;
  // If a rule quotes the static base rules verbatim, fall back to full emission rather than guessing boundaries.
  if (rules.indexOf(baseBody, baseOffset + 1) !== -1) return null;
  const afterOffset = baseOffset + baseBody.length;
  const hasValidPrefix = baseOffset === 0 || rules.slice(baseOffset - 2, baseOffset) === "\n\n";
  const hasValidSuffix =
    afterOffset === rules.length || rules.slice(afterOffset, afterOffset + 2) === "\n\n";
  if (!hasValidPrefix || !hasValidSuffix) return null;
  const authority = rules.slice(0, baseOffset).trim();
  const rsi = rules.slice(afterOffset).trim();
  return { authority, base: baseBody, rsi };
};

/** Short deterministic digest of session rules so Claude recycles its query when rules change. */
export const nukoSessionRulesDigest = (rules: string | undefined): string => {
  if (rules === undefined || rules === "") return "";
  const cached = rulesDigestCache.get(rules);
  if (cached !== undefined) {
    rulesDigestCache.delete(rules);
    rulesDigestCache.set(rules, cached);
    return cached;
  }
  const digest = computeSha256Short(rules);
  lruSet(rulesDigestCache, rules, digest, MAX_RULES_CACHE_ENTRIES);
  return digest;
};

/** Per-section digests (`authority`, `base`, `rsi`) for section-delta mid-session rule updates. */
export const nukoSessionRuleSectionDigests = (
  rules: string | undefined,
): NukoSessionRuleSectionDigests | null => {
  if (rules === undefined || rules.trim() === "") return null;
  const baseInfo = getCachedBaseInstructions();
  const cached = composedRulesMetaCache.get(rules);
  if (cached !== undefined && cached.sections.base === baseInfo.text) {
    composedRulesMetaCache.delete(rules);
    composedRulesMetaCache.set(rules, cached);
    return cached.sectionDigests;
  }
  const sections = splitBotSessionRuleSections(rules);
  if (sections === null) return null;
  return {
    authority: nukoSessionRulesDigest(sections.authority),
    base: baseInfo.digest,
    rsi: nukoSessionRulesDigest(sections.rsi),
  };
};

const NUKO_SESSION_RULES_UPDATE_TAG_RE = /<(\/?nuko_session_rules_update\b)/gi;

const escapeSessionRulesUpdateContent = (content: string): string =>
  content.replace(NUKO_SESSION_RULES_UPDATE_TAG_RE, "&lt;$1");

const fullSessionRulesUpdateText = (rules: string): string =>
  `<nuko_session_rules_update>\nYour Nuko session rules changed. These rules replace the Nuko session rules in your system prompt:\n\n${escapeSessionRulesUpdateContent(rules)}\n</nuko_session_rules_update>`;

/**
 * Emits a mid-session rule update for a kept Claude process. When `previous` is supplied and only
 * `authority` or `rsi` changed while the static base rules stayed identical, emits only that
 * section; otherwise falls back to full emission.
 */
export const nukoSessionRulesUpdateText = (
  rules: string | undefined,
  previous?: string | NukoSessionRuleSectionDigests | undefined,
): string => {
  if (rules === undefined || rules === "") {
    return "<nuko_session_rules_update>\nThe Nuko session rules in your system prompt no longer apply to this conversation.\n</nuko_session_rules_update>";
  }
  if (previous === undefined) {
    return fullSessionRulesUpdateText(rules);
  }
  const prevDigests =
    typeof previous === "string" ? nukoSessionRuleSectionDigests(previous) : previous;
  const baseInfo = getCachedBaseInstructions();
  const cachedNext = composedRulesMetaCache.get(rules);
  const nextSections =
    cachedNext !== undefined && cachedNext.sections.base === baseInfo.text
      ? cachedNext.sections
      : splitBotSessionRuleSections(rules);
  if (prevDigests === null || nextSections === null) {
    return fullSessionRulesUpdateText(rules);
  }
  const nextDigests: NukoSessionRuleSectionDigests =
    cachedNext !== undefined && cachedNext.sections.base === baseInfo.text
      ? cachedNext.sectionDigests
      : {
          authority: nukoSessionRulesDigest(nextSections.authority),
          base: baseInfo.digest,
          rsi: nukoSessionRulesDigest(nextSections.rsi),
        };
  if (prevDigests.base !== nextDigests.base) {
    return fullSessionRulesUpdateText(rules);
  }
  const authorityChanged = prevDigests.authority !== nextDigests.authority;
  const rsiChanged = prevDigests.rsi !== nextDigests.rsi;
  if (authorityChanged === rsiChanged) {
    return fullSessionRulesUpdateText(rules);
  }
  if (authorityChanged) {
    return nextSections.authority === ""
      ? '<nuko_session_rules_update scope="authority">\nYour attested owner rules section changed (now empty; earlier attested owner rules no longer apply). Your static [Nuko Bot rules] in your system prompt and your current verified self-improvement strategies remain unchanged.\n</nuko_session_rules_update>'
      : `<nuko_session_rules_update scope="authority">\nYour attested owner rules section changed. This replaces only your current attested owner rules; your static [Nuko Bot rules] in your system prompt and your current verified self-improvement strategies remain unchanged:\n\n${escapeSessionRulesUpdateContent(nextSections.authority)}\n</nuko_session_rules_update>`;
  }
  return nextSections.rsi === ""
    ? '<nuko_session_rules_update scope="rsi">\nYour verified self-improvement strategies section changed (now empty; earlier self-improvement strategies no longer apply). Your current attested owner rules and your static [Nuko Bot rules] in your system prompt remain unchanged.\n</nuko_session_rules_update>'
    : `<nuko_session_rules_update scope="rsi">\nYour verified self-improvement strategies section changed. This replaces only your current verified self-improvement strategies; your current attested owner rules and your static [Nuko Bot rules] in your system prompt remain unchanged:\n\n${escapeSessionRulesUpdateContent(nextSections.rsi)}\n</nuko_session_rules_update>`;
};

const NUKO_CODEX_RULE_KEY_PREFIX = "nuko_bot_rules_";

/**
 * Replaces `nuko_bot_rules_*` entries in a thread's cached Codex additionalContext with freshly
 * composed rules (for compaction restoration) and reports whether the rule entries changed.
 */
export const nukoMergeCodexRuleContext = <
  T extends Record<string, { readonly kind: string; readonly value: string }>,
>(
  existing: T | undefined,
  rules: string | undefined,
): {
  readonly next: Record<string, { readonly kind: string; readonly value: string }> | undefined;
  readonly updatedRules: Record<string, { readonly kind: "application"; readonly value: string }>;
  readonly rulesChanged: boolean;
} => {
  const updatedRules = nukoCodexRuleEntries(rules);
  const previousRules: Record<string, string> = {};
  const preserved: Record<string, { readonly kind: string; readonly value: string }> = {};
  if (existing !== undefined) {
    for (const [key, entry] of Object.entries(existing)) {
      if (key.startsWith(NUKO_CODEX_RULE_KEY_PREFIX)) {
        previousRules[key] = entry.value;
      } else {
        preserved[key] = entry;
      }
    }
  }
  const prevKeys = Object.keys(previousRules);
  const nextKeys = Object.keys(updatedRules);
  const rulesChanged =
    prevKeys.length !== nextKeys.length ||
    nextKeys.some((key) => previousRules[key] !== updatedRules[key]?.value);
  const merged = { ...preserved, ...updatedRules };
  return {
    next: Object.keys(merged).length === 0 ? undefined : merged,
    updatedRules,
    rulesChanged,
  };
};
