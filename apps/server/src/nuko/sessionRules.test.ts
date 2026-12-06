import { MessageId, NodeId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import { botSessionInstructions } from "../bots/botInstructions.ts";
import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { nukoTurnPrompt } from "./memory/turnMemory.ts";
import { nukoWithSessionRules } from "./sessionRules.ts";

const botId = ThreadId.make("bot-acme");
const topLevel = { rootThreadId: botId, parentThreadId: null, relationshipToParent: null } as const;
const bot = { enabled: true, muteChildren: false } as const;

describe("Bot rules in the session channel", () => {
  it.effect("go with a Bot's turns only", () =>
    Effect.gen(function* () {
      const rules = botSessionInstructions();
      expect(rules).toContain("[Nuko Bot rules]");
      const ruled = (appThread: Parameters<typeof nukoWithSessionRules>[0]["appThread"]) =>
        nukoWithSessionRules({ appThread }, () => Effect.succeed(null));
      expect(
        (yield* ruled({ botConfig: bot, lineage: topLevel, forkedFrom: null }))
          .nukoSessionInstructions,
      ).toBe(rules);
      expect(
        yield* ruled({ botConfig: null, lineage: topLevel, forkedFrom: null }),
      ).not.toHaveProperty("nukoSessionInstructions");
      const child = {
        rootThreadId: botId,
        parentThreadId: botId,
        relationshipToParent: "subagent",
      } as const;
      expect(yield* ruled({ botConfig: bot, lineage: child, forkedFrom: null })).not.toHaveProperty(
        "nukoSessionInstructions",
      );
    }),
  );

  // A native fork keeps the Bot's rules in its copied history, and a fork's parent is its source.
  it.effect(
    "tell every fork and side chat of a Bot that they no longer apply, and no one else",
    () =>
      Effect.gen(function* () {
        type RuleThread = Parameters<typeof nukoWithSessionRules>[0]["appThread"];
        const plainId = ThreadId.make("plain");
        const forkId = ThreadId.make("bot-acme:fork");
        const forkOf = (sourceId: ThreadId): RuleThread => ({
          botConfig: null,
          lineage: { rootThreadId: sourceId, parentThreadId: sourceId, relationshipToParent: null },
          forkedFrom: { type: "run", threadId: sourceId, runId: RunId.make(`run:${sourceId}`) },
        });
        const fork = forkOf(botId);
        const threads = new Map<ThreadId, RuleThread>([
          [botId, { botConfig: bot, lineage: topLevel, forkedFrom: null }],
          [
            plainId,
            {
              botConfig: null,
              lineage: { rootThreadId: plainId, parentThreadId: null, relationshipToParent: null },
              forkedFrom: null,
            },
          ],
          [forkId, fork],
        ]);
        const noteFor = (appThread: RuleThread) =>
          nukoWithSessionRules({ appThread }, (id) => Effect.succeed(threads.get(id) ?? null)).pipe(
            Effect.map((ruled) => ruled.nukoSessionInstructions),
          );

        for (const thread of [fork, forkOf(forkId)]) {
          expect(yield* noteFor(thread)).toContain("they no longer apply");
        }
        expect(yield* noteFor(forkOf(plainId))).toBeUndefined();
        expect(
          yield* noteFor({
            botConfig: null,
            lineage: {
              rootThreadId: botId,
              parentThreadId: botId,
              relationshipToParent: "subagent",
            },
            forkedFrom: { type: "node", nodeId: NodeId.make("node:bot-acme:delegate") },
          }),
        ).toBeUndefined();
      }),
  );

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
