import { MessageId, ProviderInstanceId, ProviderThreadId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import { botSessionInstructions } from "../bots/botInstructions.ts";
import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../provider/CodexDeveloperInstructions.ts";
import { nukoTurnPrompt } from "./memory/turnMemory.ts";
import { nukoCodexRuleEntries, nukoWithSessionRules } from "./sessionRules.ts";

const botId = ThreadId.make("bot-acme");
const topLevel = { rootThreadId: botId, parentThreadId: null, relationshipToParent: null } as const;
const bot = { enabled: true, muteChildren: false } as const;

describe("Bot rules in the session channel", () => {
  it("go with a Bot's turns only", () => {
    const rules = botSessionInstructions();
    expect(rules).toContain("[Nuko Bot rules]");
    expect(
      nukoWithSessionRules({ appThread: { botConfig: bot, lineage: topLevel, forkedFrom: null } })
        .nukoSessionInstructions,
    ).toBe(rules);
    expect(
      nukoWithSessionRules({ appThread: { botConfig: null, lineage: topLevel, forkedFrom: null } }),
    ).not.toHaveProperty("nukoSessionInstructions");
    // A fork keeps a native provider's history of the Bot's rules, so it is told they are void.
    const fork = nukoWithSessionRules({
      appThread: {
        botConfig: null,
        lineage: topLevel,
        forkedFrom: {
          type: "provider_thread",
          providerThreadId: ProviderThreadId.make("bot-provider-thread"),
        },
      },
    });
    expect(fork.nukoSessionInstructions).toContain("no longer apply");
    const child = {
      rootThreadId: botId,
      parentThreadId: botId,
      relationshipToParent: "subagent",
    } as const;
    expect(
      nukoWithSessionRules({ appThread: { botConfig: bot, lineage: child, forkedFrom: null } }),
    ).not.toHaveProperty("nukoSessionInstructions");
  });

  it("split into Codex context entries under its size cap, losing nothing", () => {
    const rules = botSessionInstructions();
    const entries = Object.values(nukoCodexRuleEntries(rules));
    expect(entries.length).toBeGreaterThan(1);
    for (const { value } of entries) {
      expect(Buffer.byteLength(value)).toBeLessThanOrEqual(
        CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
      );
    }
    expect(entries.map(({ value }) => value).join("\n")).toBe(rules);
    expect(nukoCodexRuleEntries(undefined)).toEqual({});
  });

  it("stay in Claude's system prompt when a compacted session is resumed", () => {
    const rules = botSessionInstructions();
    for (const resume of [false, true]) {
      const { systemPrompt } = makeClaudeQueryOptions({
        modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude" },
        nativeThreadId: "bot-session",
        resume,
        cwd: null,
        nukoSessionInstructions: rules,
      });
      expect((systemPrompt as { readonly append?: string }).append).toContain(rules);
    }
  });

  it.effect("leave a Bot turn's prompt", () =>
    Effect.gen(function* () {
      const message = {
        id: MessageId.make("julio-1"),
        role: "user" as const,
        text: "Check the inbox.",
        runId: null,
        streaming: false,
        createdBy: "user" as const,
        creationSource: "web" as const,
      };
      const prompt = yield* nukoTurnPrompt(
        { id: botId, lineage: topLevel, botConfig: bot },
        false,
        message,
        [],
        message.text,
        "[Tools note]",
      );
      expect(prompt).not.toContain("[Nuko Bot rules]");
      expect(prompt.startsWith("Check the inbox.\n\n[Tools note]")).toBe(true);
    }),
  );
});
