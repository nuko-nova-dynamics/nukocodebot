import { describe, expect, it } from "vite-plus/test";
import {
  IDLE_COMPACTION_TEXT,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  idleCompactionWindow,
  type IdleCompactionRecords,
} from "../orchestration-v2/IdleCompaction.ts";
import {
  NUKO_BOT_COMPACTION_INSTRUCTIONS,
  NUKO_BOT_COMPACTION_MAX_BYTES,
  NUKO_BOT_COMPACTION_PROMPT,
  nukoClaudeCompactionText,
} from "./botCompaction.ts";

const NOW_MS = Date.parse("2026-11-29T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offset = 0) => DateTime.makeUnsafe(NOW_MS + offset);
const threadId = ThreadId.make("bot-thread");
const runId = RunId.make("run-1");
const messageId = MessageId.make("message-1");
const nodeId = NodeId.make("root-node");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread");
const modelSelection = { instanceId, model: "claude-opus-5-5" };
const lineage = {
  rootThreadId: ThreadId.make("bot"),
  parentThreadId: null,
  relationshipToParent: null,
};
const botConfig = { enabled: true as const, muteChildren: false };

function records(input: {
  readonly bot: boolean;
  readonly usedTokens: number;
  readonly message?: { readonly text: string; readonly createdBy: "user" | "agent" };
}): IdleCompactionRecords {
  const message = input.message ?? { text: "What is left on the deploy?", createdBy: "user" };
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Nico",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-MINUTE_MS),
      updatedAt: at(),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: at(),
      deletedAt: null,
      ...(input.bot ? { botConfig } : {}),
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: at(-MINUTE_MS),
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: message.text,
        attachments: [],
        streaming: false,
        createdBy: message.createdBy,
        creationSource: message.createdBy === "agent" ? "server" : "web",
        createdAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: nodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(-MINUTE_MS),
        updatedAt: at(),
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("provider-turn-1"),
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        tokenUsage: {
          usedTokens: input.usedTokens,
          promptCacheExpiresAt: DateTime.formatIso(at(60 * MINUTE_MS)),
          updatedAt: DateTime.formatIso(at()),
        },
      },
    ],
    runtimeRequests: [],
    turnItems: [],
    contextTransfers: [],
  };
}

const serverCompaction = {
  text: "/compact",
  attachments: [],
  createdBy: "agent",
  creationSource: "server",
} as const;

describe("Nuko Bot compaction", () => {
  it("sends the Bot's instructions for a server compaction on a Bot thread only", () => {
    expect(
      nukoClaudeCompactionText({ appThread: { botConfig, lineage }, message: serverCompaction }),
    ).toBe(NUKO_BOT_COMPACTION_PROMPT);
    expect(NUKO_BOT_COMPACTION_PROMPT.startsWith("/compact ")).toBe(true);
    expect(
      nukoClaudeCompactionText({
        appThread: { botConfig: null, lineage },
        message: serverCompaction,
      }),
    ).toBe("/compact");
    expect(nukoClaudeCompactionText({ appThread: { lineage }, message: serverCompaction })).toBe(
      "/compact",
    );
    expect(
      nukoClaudeCompactionText({
        appThread: { botConfig, lineage },
        message: { ...serverCompaction, createdBy: "user", creationSource: "web" },
      }),
    ).toBe("/compact");
    // Any other prompt on a Bot thread, even one the server sent, passes unchanged.
    expect(
      nukoClaudeCompactionText({
        appThread: { botConfig, lineage },
        message: { ...serverCompaction, text: "Open work update." },
      }),
    ).toBe("Open work update.");
    expect(new TextEncoder().encode(NUKO_BOT_COMPACTION_INSTRUCTIONS).length).toBeLessThanOrEqual(
      NUKO_BOT_COMPACTION_MAX_BYTES,
    );
    expect(NUKO_BOT_COMPACTION_INSTRUCTIONS).toContain("## Unverified / Working Hypotheses");
    expect(NUKO_BOT_COMPACTION_INSTRUCTIONS).toContain("Exact identifiers");
  });

  it("never compacts a Bot's chat again right after its own idle compaction", () => {
    const compacted = records({
      bot: true,
      usedTokens: 150_000,
      message: { text: IDLE_COMPACTION_TEXT, createdBy: "agent" },
    });
    expect(idleCompactionWindow(compacted, NOW_MS)).toBeNull();
  });

  it("compacts a Bot's chat from 100,000 tokens and other threads from 200,000", () => {
    expect(idleCompactionWindow(records({ bot: true, usedTokens: 99_999 }), NOW_MS)).toBeNull();
    expect(idleCompactionWindow(records({ bot: true, usedTokens: 100_000 }), NOW_MS)?.runId).toBe(
      runId,
    );
    expect(idleCompactionWindow(records({ bot: false, usedTokens: 199_999 }), NOW_MS)).toBeNull();
    expect(idleCompactionWindow(records({ bot: false, usedTokens: 200_000 }), NOW_MS)?.runId).toBe(
      runId,
    );
  });
});
