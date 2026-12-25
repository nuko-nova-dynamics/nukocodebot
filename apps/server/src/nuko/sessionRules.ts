// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses SHA-256 for cache-key digest of session rules.
import * as NodeCrypto from "node:crypto";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { botSessionInstructions } from "../bots/botInstructions.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../provider/CodexDeveloperInstructions.ts";
import {
  renderBotAuthorityBlock,
  renderWorkerLineageBlock,
  tagPreferenceLines,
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
  const preferences =
    appThread.id === undefined ? "" : tagPreferenceLines(store.readPreferenceLines(appThread.id));
  const sharedRules = store.listActiveSharedRules();
  const authorityBlock = renderBotAuthorityBlock({ preferences, sharedRules });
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
      Effect.andThen(Effect.serviceOption(RsiService)),
      Effect.flatMap((rsiOpt) =>
        Option.isSome(rsiOpt) && botId !== undefined
          ? rsiOpt.value.getActiveBehaviorRulesText(botId).pipe(Effect.orElseSucceed(() => null))
          : Effect.succeed(null),
      ),
      Effect.map((behaviorBlock) => {
        const baseRules = composeBotSessionRules(input.appThread, store);
        return {
          ...input,
          nukoSessionInstructions:
            behaviorBlock === null ? baseRules : `${baseRules}\n\n${behaviorBlock}`,
        };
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
  const baseBody = botSessionInstructions();
  // Use lastIndexOf so quoting the static base rules inside owner preferences still isolates the real base block.
  const baseOffset = rules.lastIndexOf(baseBody);

  if (baseOffset === -1) {
    const pieces = splitLinesIntoBoundedChunks(rules.split("\n"));
    return Object.fromEntries(
      pieces.map((value, index) => [
        `nuko_bot_rules_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value },
      ]),
    );
  }

  const beforeBase = rules.slice(0, baseOffset);
  const afterBase = rules.slice(baseOffset + baseBody.length);
  const sections: Array<{ readonly kind: CodexRuleSectionKind; readonly lines: string[] }> = [];

  if (beforeBase !== "") {
    // Joining with "\n" re-inserts one newline between authority and base, so strip one trailing "\n" if present.
    const authorityText = beforeBase.endsWith("\n") ? beforeBase.slice(0, -1) : beforeBase;
    sections.push({ kind: "authority", lines: authorityText.split("\n") });
  }
  sections.push({ kind: "base", lines: baseBody.split("\n") });
  if (afterBase !== "") {
    // Joining with "\n" re-inserts one newline between base and rsi, so strip one leading "\n" if present.
    const rsiText = afterBase.startsWith("\n") ? afterBase.slice(1) : afterBase;
    sections.push({ kind: "rsi", lines: rsiText.split("\n") });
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
  const baseBody = botSessionInstructions();
  const baseOffset = rules.indexOf(baseBody);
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
export const nukoSessionRulesDigest = (rules: string | undefined): string =>
  rules === undefined || rules === ""
    ? ""
    : NodeCrypto.createHash("sha256").update(rules).digest("hex").slice(0, 16);

/** Per-section digests (`authority`, `base`, `rsi`) for section-delta mid-session rule updates. */
export const nukoSessionRuleSectionDigests = (
  rules: string | undefined,
): NukoSessionRuleSectionDigests | null => {
  const sections = splitBotSessionRuleSections(rules);
  if (sections === null) return null;
  return {
    authority: nukoSessionRulesDigest(sections.authority),
    base: nukoSessionRulesDigest(sections.base),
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
  const nextSections = splitBotSessionRuleSections(rules);
  if (prevDigests === null || nextSections === null) {
    return fullSessionRulesUpdateText(rules);
  }
  const nextDigests: NukoSessionRuleSectionDigests = {
    authority: nukoSessionRulesDigest(nextSections.authority),
    base: nukoSessionRulesDigest(nextSections.base),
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
