// @effect-diagnostics-next-line nodeBuiltinImport:off -- Uses SHA-256 for cache-key digest of session rules.
import * as NodeCrypto from "node:crypto";

import { nukoIsBot, type OrchestrationV2AppThread, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { botSessionInstructions } from "../bots/botInstructions.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../provider/CodexDeveloperInstructions.ts";
import {
  BOT_AUTHORITY_FOOTER,
  renderBotAuthorityBlock,
  renderWorkerLineageBlock,
} from "./constitution/lineage.ts";
import { activeConstitutionStore, type ConstitutionStore } from "./constitution/store.ts";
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

const composeBotSessionRules = (
  appThread: SessionRulesThread,
  store: ConstitutionStore,
): string => {
  const base = botSessionInstructions();
  const preferences = appThread.id === undefined ? "" : store.readAttestedPreferences(appThread.id);
  const sharedRules = store.listActiveSharedRules();
  const tombstones = store.listTombstones(appThread.id);
  const authorityBlock = renderBotAuthorityBlock({ preferences, sharedRules, tombstones });
  return authorityBlock === undefined ? base : `${authorityBlock}\n\n${base}`;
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
 * Each adapter puts a Bot's rules in its session channel, with Julio's attested rules above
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
    const baseRules = composeBotSessionRules(input.appThread, store);
    const botId = input.appThread.id;
    return Effect.serviceOption(RsiService).pipe(
      Effect.flatMap((rsiOpt) =>
        Option.isSome(rsiOpt) && botId !== undefined
          ? rsiOpt.value.getActiveBehaviorRulesText(botId).pipe(Effect.orElseSucceed(() => null))
          : Effect.succeed(null),
      ),
      Effect.map((behaviorBlock) => ({
        ...input,
        nukoSessionInstructions:
          behaviorBlock === null ? baseRules : `${baseRules}\n\n${behaviorBlock}`,
      })),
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

const BASE_SECTION_HEADER = "[Nuko Bot rules]";
const RSI_SECTION_HEADER = "[Bot Verified Self-Improvement Strategies";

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
 * Using section-local keys (`authority`, `base`, `rsi`) and keeping blank-line separators on the
 * dynamic `authority`/`rsi` sections guarantees every `nuko_bot_rules_base_*` key and value stays
 * byte-identical across any authority chunk growth or RSI toggle, while joining back verbatim with "\n".
 */
export const nukoCodexRuleEntries = (
  rules: string | undefined,
): Record<string, { readonly kind: "application"; readonly value: string }> => {
  if (rules === undefined || rules.trim() === "") return {};
  const allLines = rules.split("\n");
  // Locate `[Nuko Bot rules]` strictly after the LAST attested authority footer when present
  // (so a quoted footer or heading inside owner preferences can never be mistaken for a boundary),
  // and locate RSI strategies strictly after `baseIdx`.
  const authorityFooterIdx = allLines.lastIndexOf(BOT_AUTHORITY_FOOTER);
  const baseSearchFrom = authorityFooterIdx === -1 ? 0 : authorityFooterIdx + 1;
  let baseIdx = -1;
  for (let i = baseSearchFrom; i < allLines.length; i += 1) {
    if (allLines[i]!.startsWith(BASE_SECTION_HEADER)) {
      baseIdx = i;
      break;
    }
  }
  let rsiIdx = -1;
  const rsiSearchFrom = baseIdx !== -1 ? baseIdx + 1 : baseSearchFrom;
  for (let i = allLines.length - 1; i >= rsiSearchFrom; i -= 1) {
    if (allLines[i]!.startsWith(RSI_SECTION_HEADER)) {
      rsiIdx = i;
      break;
    }
  }

  if (baseIdx === -1 && rsiIdx === -1) {
    const pieces = splitLinesIntoBoundedChunks(allLines);
    return Object.fromEntries(
      pieces.map((value, index) => [
        `nuko_bot_rules_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value },
      ]),
    );
  }

  const sections: Array<{ readonly kind: CodexRuleSectionKind; readonly lines: string[] }> = [];
  const firstStaticIdx = baseIdx !== -1 ? baseIdx : rsiIdx;
  if (firstStaticIdx > 0) {
    // Authority block precedes base/rsi; keep any trailing blank separator line inside authority
    // so base starts cleanly at `[Nuko Bot rules]` whether or not authority is present.
    sections.push({ kind: "authority", lines: allLines.slice(0, firstStaticIdx) });
  }
  if (baseIdx !== -1) {
    if (rsiIdx !== -1 && rsiIdx > baseIdx) {
      // Keep the blank separator line(s) before RSI on the RSI section so toggling RSI never
      // mutates the final static `base` chunk.
      let baseEnd = rsiIdx;
      while (baseEnd > baseIdx + 1 && allLines[baseEnd - 1] === "") {
        baseEnd -= 1;
      }
      sections.push({ kind: "base", lines: allLines.slice(baseIdx, baseEnd) });
      sections.push({ kind: "rsi", lines: allLines.slice(baseEnd) });
    } else {
      sections.push({ kind: "base", lines: allLines.slice(baseIdx) });
    }
  } else if (rsiIdx !== -1) {
    sections.push({ kind: "rsi", lines: allLines.slice(rsiIdx) });
  }

  const entries: Array<
    readonly [string, { readonly kind: "application"; readonly value: string }]
  > = [];
  for (const section of sections) {
    const pieces = splitLinesIntoBoundedChunks(section.lines);
    for (let i = 0; i < pieces.length; i += 1) {
      entries.push([
        `nuko_bot_rules_${section.kind}_${String(i + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: pieces[i]! },
      ]);
    }
  }
  return Object.fromEntries(entries);
};

/** Short deterministic digest of session rules so Claude recycles its query when rules change. */
export const nukoSessionRulesDigest = (rules: string | undefined): string =>
  rules === undefined || rules === ""
    ? ""
    : NodeCrypto.createHash("sha256").update(rules).digest("hex").slice(0, 16);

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
