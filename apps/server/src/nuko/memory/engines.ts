import type { ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { holdsSecret } from "./secrets.ts";

export type EngineName = "hindsight" | "honcho" | "graphiti";

export interface MemoryMatch {
  readonly engine: EngineName;
  /** own: one bot's memory; shared: what every bot reads; archive: a bot's read-only bank. */
  readonly memory: "own" | "shared" | "archive";
  /** The Bot whose memory or chat it came from, when the engine knows. */
  readonly bot?: ThreadId | undefined;
  readonly text: string;
}

export interface EngineRecall {
  /** Each group keeps the engine's own ranking. */
  readonly groups: ReadonlyArray<ReadonlyArray<MemoryMatch>>;
  /** What could not be read, such as `hindsight: team` or `honcho`. */
  readonly unavailable: ReadonlyArray<string>;
  /** Nothing in this engine answered. */
  readonly down: boolean;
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
}

export interface ChatLine {
  readonly id: string;
  readonly author: "julio" | "bot";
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
  /** Read before a turn only when Julio typed the message: what this engine holds is about him. */
  readonly julioTurnsOnly?: boolean | undefined;
  readonly recall: (
    scope: RecallScope,
    query: string,
    budget: RecallBudget,
  ) => Effect.Effect<EngineRecall>;
  /** A Bot's exchange with Julio, for engines that learn from conversations. */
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
      ) => Effect.Effect<void>)
    | undefined;
  /** Removes what one save added, found again from what was saved. Never fails. */
  readonly forget?: ((save: SavedMemory) => Effect.Effect<ForgetResult>) | undefined;
}

/** One save by a Bot's memory tools, as Undo finds it again. */
export interface SavedMemory {
  readonly saveId: string;
  readonly bot: ThreadId;
  readonly memory: "own" | "shared";
  readonly text: string;
  /** The Hindsight bank it was retained in; absent when Hindsight did not keep it. */
  readonly hindsightBank?: string | undefined;
}

export type ForgetResult = { readonly removed: true } | { readonly removed: false; reason: string };

const NOTHING: EngineRecall = { groups: [], unavailable: [], down: false };

/**
 * Every text Nuko sends to an engine passes here: a query or line that holds a secret (a token, or
 * a command or path the credential check flags) never leaves Nuko.
 */
export function guardSecrets(engine: MemoryEngine): MemoryEngine {
  const { observe, save } = engine;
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
      ((bot, memory, text, botName, saveId) =>
        holdsSecret(text) ? Effect.void : save(bot, memory, text, botName, saveId)),
  };
}

export interface RecallResult {
  readonly matches: ReadonlyArray<MemoryMatch>;
  readonly unavailable: ReadonlyArray<string>;
}

/**
 * Give each group a turn before taking its next hit, and keep a text once: Hindsight can return
 * one fact as both a fact and an observation with the same text.
 */
export function interleave<T extends { readonly text: string }>(
  groups: ReadonlyArray<ReadonlyArray<T>>,
): T[] {
  const seen = new Set<string>();
  const merged: T[] = [];
  for (let rank = 0; groups.some((group) => rank < group.length); rank++) {
    for (const group of groups) {
      const item = group[rank];
      if (item === undefined || seen.has(item.text)) continue;
      seen.add(item.text);
      merged.push(item);
    }
  }
  return merged;
}

export function mergeRecalls(recalls: ReadonlyArray<EngineRecall>): RecallResult {
  return {
    matches: interleave(recalls.flatMap(({ groups }) => groups)),
    unavailable: recalls.flatMap(({ unavailable }) => unavailable),
  };
}

/**
 * Runs `run` for each item, at most `concurrency` at a time, all under one deadline. An item that
 * fails or is still running at the deadline is None.
 */
export const withinDeadline = Effect.fn("NukoMemory.withinDeadline")(function* <A, B, E>(
  items: Iterable<A>,
  run: (item: A, timeoutMs: number) => Effect.Effect<B, E>,
  budget: Pick<RecallBudget, "timeoutMs" | "concurrency">,
) {
  const deadline = (yield* Clock.currentTimeMillis) + budget.timeoutMs;
  return yield* Effect.forEach(
    items,
    (item) =>
      Effect.gen(function* () {
        const left = deadline - (yield* Clock.currentTimeMillis);
        if (left <= 0) return Option.none<B>();
        return yield* run(item, left).pipe(Effect.timeout(left), Effect.option);
      }),
    { concurrency: budget.concurrency },
  );
});
