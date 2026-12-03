import { nukoIsBot, type OrchestrationV2AppThread } from "@t3tools/contracts";

import { botSessionInstructions } from "../bots/botInstructions.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../provider/CodexDeveloperInstructions.ts";

/**
 * A Bot's rules travel with every turn input, and each adapter puts them in its session channel
 * (Claude's system prompt, Codex's additional context), so a wake no longer adds a copy to the
 * transcript. Other threads pass through unchanged.
 */
export const nukoWithSessionRules = <
  I extends { readonly appThread: Pick<OrchestrationV2AppThread, "botConfig" | "lineage"> },
>(
  input: I,
): I & { readonly nukoSessionInstructions?: string } =>
  nukoIsBot(input.appThread, true)
    ? { ...input, nukoSessionInstructions: botSessionInstructions() }
    : input;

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
