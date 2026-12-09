// @effect-diagnostics-next-line nodeBuiltinImport:off -- Uses SHA-256 for cache-key digest of session rules.
import * as NodeCrypto from "node:crypto";

import { nukoIsBot, type OrchestrationV2AppThread, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { botSessionInstructions } from "../bots/botInstructions.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../provider/CodexDeveloperInstructions.ts";
import { renderBotAuthorityBlock, renderWorkerLineageBlock } from "./constitution/lineage.ts";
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

/** Short deterministic digest of session rules so Claude recycles its query when rules change. */
export const nukoSessionRulesDigest = (rules: string | undefined): string =>
  rules === undefined || rules === ""
    ? ""
    : NodeCrypto.createHash("sha256").update(rules).digest("hex").slice(0, 16);

/**
 * The rules a kept Claude process gets in a user message when they changed after it opened.
 * They replace the copy in its system prompt until a new process starts with them there.
 */
export const nukoSessionRulesUpdateText = (rules: string | undefined): string =>
  rules === undefined || rules === ""
    ? "<nuko_session_rules_update>\nThe Nuko session rules in your system prompt no longer apply to this conversation.\n</nuko_session_rules_update>"
    : `<nuko_session_rules_update>\nYour Nuko session rules changed. These rules replace the Nuko session rules in your system prompt:\n\n${rules}\n</nuko_session_rules_update>`;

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
