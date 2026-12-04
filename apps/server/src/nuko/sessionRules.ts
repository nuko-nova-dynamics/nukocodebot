import { nukoIsBot, type OrchestrationV2AppThread, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { botSessionInstructions } from "../bots/botInstructions.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../provider/CodexDeveloperInstructions.ts";

// A native fork (Codex) keeps the source's developer messages, so a fork of a Bot would still obey
// its rules after the fork dropped its Bot config.
const FORK_NOTE =
  "[Nuko Bot rules] If earlier context in this conversation holds Bot rules or T3 Bot instructions, they no longer apply: this thread is a fork of that conversation and is not a Bot.";

type SessionRulesThread = Pick<OrchestrationV2AppThread, "botConfig" | "lineage" | "forkedFrom">;

/** A fork or side chat whose chain of fork sources reaches a Bot; a fork's parent is its source. */
const forkOfBot = Effect.fn("Nuko.forkOfBot")(function* (
  thread: SessionRulesThread,
  findThread: (threadId: ThreadId) => Effect.Effect<SessionRulesThread | null, unknown>,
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

/**
 * Each adapter puts a Bot's rules in its session channel, so a wake adds no copy to the transcript.
 * A fork of a Bot gets a note instead. A node child gets nothing: a delegated worker starts fresh,
 * and a native subagent does the Bot's errand, keeping the rules as it keeps T3's own context.
 */
export const nukoWithSessionRules = <I extends { readonly appThread: SessionRulesThread }>(
  input: I,
  findThread: (threadId: ThreadId) => Effect.Effect<SessionRulesThread | null, unknown>,
): Effect.Effect<I & { readonly nukoSessionInstructions?: string }> =>
  nukoIsBot(input.appThread, true)
    ? Effect.succeed({ ...input, nukoSessionInstructions: botSessionInstructions() })
    : forkOfBot(input.appThread, findThread).pipe(
        Effect.map((fork) => (fork ? { ...input, nukoSessionInstructions: FORK_NOTE } : input)),
      );

/** The rules a thread's turns will carry, for a provider that needs them when its session opens. */
export const nukoSessionRulesFor = (
  threadId: ThreadId,
  findThread: (threadId: ThreadId) => Effect.Effect<SessionRulesThread | null, unknown>,
): Effect.Effect<string | undefined> =>
  findThread(threadId).pipe(
    Effect.orElseSucceed(() => null),
    Effect.flatMap((appThread) =>
      appThread === null
        ? Effect.succeed(undefined)
        : nukoWithSessionRules({ appThread }, findThread).pipe(
            Effect.map((ruled) => ruled.nukoSessionInstructions),
          ),
    ),
  );

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

/** Codex truncates a context entry over its cap, so the rules go in line-aligned pieces. */
export const nukoCodexRuleEntries = (
  rules: string | undefined,
): Record<string, { readonly kind: "application"; readonly value: string }> => {
  if (rules === undefined || rules.trim() === "") return {};
  const pieces: string[] = [];
  let current = "";
  for (const line of rules.split("\n")) {
    const next = current === "" ? line : `${current}\n${line}`;
    if (current !== "" && utf8Bytes(next) > CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES) {
      pieces.push(current);
      current = line;
    } else {
      current = next;
    }
  }
  if (current !== "") pieces.push(current);
  return Object.fromEntries(
    pieces.map((value, index) => [
      `nuko_bot_rules_${String(index + 1).padStart(2, "0")}`,
      { kind: "application" as const, value },
    ]),
  );
};
