import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";

import { banksForBot } from "./banks.ts";
import type { MemoryConfig } from "./config.ts";
import {
  type MemoryEngine,
  type MemoryMatch,
  interleave,
  type RecallBudget,
  type RecallScope,
  withinDeadline,
} from "./engines.ts";
import { sendJson } from "./http.ts";
import { holdsSecret } from "./secrets.ts";

export class MemoryUnavailable extends Schema.TaggedError<MemoryUnavailable>()(
  "MemoryUnavailable",
  {},
) {
  override get message() {
    return "Hindsight is unavailable.";
  }
}

const RecallResponse = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String })),
});
const RetainResponse = Schema.Struct({
  success: Schema.Literal(true),
  bank_id: Schema.String,
  items_count: Schema.Literal(1),
  async: Schema.Literal(false),
});

const isRecallResponse = Schema.is(RecallResponse);
const isRetainResponse = Schema.is(RetainResponse);

const post = (
  config: MemoryConfig,
  bank: string,
  recall: boolean,
  body: object,
  timeoutMs: number,
) =>
  sendJson({
    url: new URL(
      `v1/default/banks/${encodeURIComponent(bank)}/memories${recall ? "/recall" : ""}`,
      config.url,
    ),
    key: config.key,
    body,
    timeoutMs,
    // A bank exists only after its first save; recalling from one that was never written is empty.
    ...(recall ? { emptyOn404: { results: [] } } : {}),
  }).pipe(Effect.mapError(() => new MemoryUnavailable()));

interface BankRecall {
  readonly bank: string;
  readonly matches: readonly string[] | undefined;
}

/** Recalls each bank once under one deadline; a bank that fails or is late has no matches. */
const recallEachBank = Effect.fn("Hindsight.recallEachBank")(function* (
  config: MemoryConfig,
  banks: readonly string[],
  query: string,
  maxTokens: number,
  budget: Pick<RecallBudget, "timeoutMs" | "concurrency">,
) {
  const unique = [...new Set(banks)];
  // The standby reply reads banks without the engine guard; it still never sends a secret.
  if (holdsSecret(query)) return unique.map((bank): BankRecall => ({ bank, matches: [] }));
  const results = yield* withinDeadline(
    unique,
    (bank, timeoutMs) =>
      post(config, bank, true, { query, budget: "low", max_tokens: maxTokens }, timeoutMs).pipe(
        Effect.filterOrFail(isRecallResponse, () => new MemoryUnavailable()),
        Effect.map((body) => body.results.map(({ text }) => text)),
      ),
    budget,
  );
  return unique.map((bank, index): BankRecall => ({
    bank,
    matches: Option.getOrUndefined(results[index] ?? Option.none()),
  }));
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
) {
  const results = yield* recallEachBank(config, banks, query, maxTokens, {
    timeoutMs,
    concurrency: Math.max(1, banks.length),
  });
  return {
    matches: interleave(
      results.map(({ bank, matches }) => (matches ?? []).map((text) => ({ bank, text }))),
    ),
    unavailableBanks: results.flatMap(({ bank, matches }) => (matches === undefined ? [bank] : [])),
  } satisfies RecallResult;
});

interface LabeledBank {
  readonly bank: string;
  readonly memory: MemoryMatch["memory"];
  readonly bot?: ThreadId | undefined;
}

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
    const groups: MemoryMatch[][] = [];
    const unavailable: string[] = [];
    for (const { bank, matches } of results) {
      const label = labeled.get(bank);
      if (label === undefined) continue;
      if (matches === undefined) {
        unavailable.push(`hindsight: ${bank}`);
        continue;
      }
      groups.push(
        matches.map((text) => ({
          engine: "hindsight" as const,
          memory: label.memory,
          ...(label.bot === undefined ? {} : { bot: label.bot }),
          text,
        })),
      );
    }
    return { groups, unavailable, down: unavailable.length === labeled.size };
  });
  return { name: "hindsight", recall };
}

function documentKeyBytes(bank: string, content: string) {
  return new TextEncoder().encode(JSON.stringify([bank, content]));
}

export const retain = Effect.fn("Hindsight.retain")(function* (
  config: MemoryConfig,
  bank: string,
  content: string,
) {
  const documentId = yield* Digest.Digest.use((digest) =>
    digest.digestHex(Digest.sha256, documentKeyBytes(bank, content)),
  ).pipe(Effect.provide(Digest.layerWebCrypto));
  const response = yield* post(
    config,
    bank,
    false,
    { items: [{ content, document_id: documentId }] },
    30_000,
  );
  if (!isRetainResponse(response) || response.bank_id !== bank) {
    return yield* new MemoryUnavailable();
  }
});
