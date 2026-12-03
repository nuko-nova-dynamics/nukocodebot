import {
  ContextTransferId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import { botSessionInstructions } from "../bots/botInstructions.ts";
import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as ThreadForkService from "../orchestration-v2/ThreadForkService.ts";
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
    const child = {
      rootThreadId: botId,
      parentThreadId: botId,
      relationshipToParent: "subagent",
    } as const;
    expect(
      nukoWithSessionRules({ appThread: { botConfig: bot, lineage: child, forkedFrom: null } }),
    ).not.toHaveProperty("nukoSessionInstructions");
  });

  // A native fork keeps the Bot's rules in its copied history, and a fork's parent is its source.
  it.effect(
    "tell every fork, side chat and native subagent of a Bot that they no longer apply",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const providerInstanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId: providerInstanceId, model: "gpt-6.2-sol" };
        const botThread: OrchestrationV2AppThread = {
          createdBy: "user",
          creationSource: "web",
          id: botId,
          projectId: ProjectId.make("project:bot-acme"),
          title: "Acme Bot",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: ProviderThreadId.make("provider-thread:bot-acme"),
          lineage: topLevel,
          forkedFrom: null,
          botConfig: bot,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        };
        const forkOf = (thread: OrchestrationV2AppThread, sideChat: boolean) =>
          Effect.gen(function* () {
            const service = yield* ThreadForkService.ThreadForkServiceV2;
            const runId = RunId.make(`run:${thread.id}`);
            const { targetThread } = yield* service.plan({
              sourceProjection: { thread },
              sourceRun: {
                id: runId,
                threadId: thread.id,
                ordinal: 1,
                providerInstanceId,
                modelSelection,
                providerThreadId: thread.activeProviderThreadId,
                userMessageId: MessageId.make(`message:${thread.id}`),
                rootNodeId: null,
                activeAttemptId: null,
                status: "completed",
                queuePosition: null,
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
              },
              sourceProviderThread: undefined,
              canonicalSourcePoint: { threadId: thread.id, runId },
              transferId: ContextTransferId.make(`context-transfer:${thread.id}:${sideChat}`),
              targetThreadId: ThreadId.make(`${thread.id}:${sideChat ? "side" : "fork"}`),
              ...(sideChat ? { sideChat: true } : {}),
              createdBy: "user",
              creationSource: "web",
              createdAt: now,
            });
            return targetThread;
          }).pipe(Effect.provide(ThreadForkService.layer));

        const fork = yield* forkOf(botThread, false);
        expect(fork.lineage.parentThreadId).toBe(botId);
        const subagent = {
          botConfig: null,
          lineage: { rootThreadId: botId, parentThreadId: botId, relationshipToParent: "subagent" },
          forkedFrom: { type: "node", nodeId: NodeId.make("node:bot-acme:spawn") },
        } as const;
        for (const thread of [
          fork,
          yield* forkOf(botThread, true),
          yield* forkOf(fork, false),
          subagent,
        ]) {
          expect(nukoWithSessionRules({ appThread: thread }).nukoSessionInstructions).toContain(
            "they no longer apply",
          );
        }
        // A worker the Bot started has a fresh conversation, so it gets nothing.
        expect(
          nukoWithSessionRules({
            appThread: { ...subagent, forkedFrom: null },
          }),
        ).not.toHaveProperty("nukoSessionInstructions");
      }),
  );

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
