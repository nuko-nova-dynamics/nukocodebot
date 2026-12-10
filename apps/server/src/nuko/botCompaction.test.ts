import { describe, expect, it } from "@effect/vitest";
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
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import {
  idleCompactionWindow,
  type IdleCompactionRecords,
} from "../orchestration-v2/IdleCompaction.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  loadNukoCompactionState,
  nukoBotCompactionInstructions,
  NUKO_BOT_COMPACTION_MAX_BYTES,
  nukoBotCompactionPrompt,
  nukoPreCompactionFlushText,
  nukoClaudeCompactionText,
  nukoCompactionCommand,
  isServerPreCompactionFlushMessage,
  nukoGuardSendToUser,
  nukoShouldDropMaintenanceDispatch,
} from "./botCompaction.ts";
import { JULIO_OWNER, swapNukoOwner } from "./owner.ts";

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
  it("still recognizes a flush written for another owner", () => {
    const restore = swapNukoOwner(JULIO_OWNER);
    const writtenForJulio = nukoPreCompactionFlushText();
    try {
      swapNukoOwner({ name: "Alex", pronouns: "they" });
      const flush = {
        id: "pre-compact-flush:thread-1:run-1",
        text: writtenForJulio,
        createdBy: "agent",
        creationSource: "server",
      };
      expect(isServerPreCompactionFlushMessage(flush)).toBe(true);
      expect(isServerPreCompactionFlushMessage({ ...flush, creationSource: "user" })).toBe(false);
      expect(isServerPreCompactionFlushMessage({ ...flush, id: "other:thread-1:run-1" })).toBe(
        false,
      );
    } finally {
      restore();
    }
  });

  it("sends the Bot's instructions for a server compaction on a Bot thread only", () => {
    expect(
      nukoClaudeCompactionText({ appThread: { botConfig, lineage }, message: serverCompaction }),
    ).toBe(nukoBotCompactionPrompt());
    expect(nukoBotCompactionPrompt().startsWith("/compact ")).toBe(true);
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
    expect(new TextEncoder().encode(nukoBotCompactionInstructions()).length).toBeLessThanOrEqual(
      NUKO_BOT_COMPACTION_MAX_BYTES,
    );
  });

  it("names the owner in the compaction instructions and the pre-compaction flush", () => {
    const restore = swapNukoOwner(JULIO_OWNER);
    expect(nukoBotCompactionInstructions()).toContain(
      "- Every question you asked Julio that he has not answered yet, with its Yes / No wording.",
    );
    expect(nukoBotCompactionInstructions()).toContain("- What Julio last asked for, in his words.");
    expect(nukoPreCompactionFlushText()).toContain("Do not call send_to_user or message Julio.");
    swapNukoOwner({ name: "Alex", pronouns: "they" });
    const alex = nukoBotCompactionInstructions();
    restore();
    expect(alex).toContain(
      "- Every question you asked Alex that they have not answered yet, with its Yes / No wording.",
    );
    expect(alex).toContain("- Approvals waiting on Alex, and what each one is for.");
    expect(alex).toContain("- What Alex last asked for, in their words.");
    expect(alex).not.toContain("Julio");
    expect(new TextEncoder().encode(alex).length).toBeLessThanOrEqual(
      NUKO_BOT_COMPACTION_MAX_BYTES,
    );
  });

  it("compacts a Bot's chat from 100,000 tokens, skips right after idle compaction, and compacts other threads from 200,000", () => {
    expect(idleCompactionWindow(records({ bot: true, usedTokens: 99_999 }), NOW_MS)).toBeNull();
    expect(idleCompactionWindow(records({ bot: true, usedTokens: 100_000 }), NOW_MS)?.runId).toBe(
      runId,
    );
    expect(
      idleCompactionWindow(
        records({
          bot: true,
          usedTokens: 150_000,
          message: { text: IDLE_COMPACTION_TEXT, createdBy: "agent" },
        }),
        NOW_MS,
      ),
    ).toBeNull();
    expect(idleCompactionWindow(records({ bot: false, usedTokens: 199_999 }), NOW_MS)).toBeNull();
    expect(idleCompactionWindow(records({ bot: false, usedTokens: 200_000 }), NOW_MS)?.runId).toBe(
      runId,
    );
  });

  it("dispatches a silent pre-compaction memory flush once for Bot threads when cache margin suffices", () => {
    const botThread = { id: threadId, botConfig, lineage };
    const normalUserMsg = {
      id: "msg:user",
      text: "Ship the invoice fix.",
      createdBy: "user",
      creationSource: "web",
    };
    const flush = nukoCompactionCommand({
      thread: botThread,
      runId,
      latestUserMessage: normalUserMsg,
      windowEndMs: NOW_MS + 120_000,
      nowMs: NOW_MS,
      alreadyFlushed: false,
    });
    expect(flush.kind).toBe("flush");
    expect(flush.command.text).toBe(nukoPreCompactionFlushText());
    expect(flush.command.text).toContain("t3_bot_remember");
    expect(flush.command.text).not.toContain("t3_bot_memory_save");

    // After flush completes (or if already flushed this spell), proceeds directly to /compact.
    const afterFlush = nukoCompactionCommand({
      thread: botThread,
      runId,
      latestUserMessage: {
        id: flush.command.messageId,
        text: flush.command.text,
        createdBy: "agent",
        creationSource: "server",
      },
      windowEndMs: NOW_MS + 100_000,
      nowMs: NOW_MS,
      alreadyFlushed: true,
    });
    expect(afterFlush.kind).toBe("compact");
    expect(afterFlush.command.text).toBe(IDLE_COMPACTION_TEXT);

    // Too close to cache expiry (< 45s) skips flush so /compact still lands while warm.
    const tightCache = nukoCompactionCommand({
      thread: botThread,
      runId,
      latestUserMessage: normalUserMsg,
      windowEndMs: NOW_MS + 30_000,
      nowMs: NOW_MS,
      alreadyFlushed: false,
    });
    expect(tightCache.kind).toBe("compact");

    // Non-Bot threads never flush and go straight to /compact.
    const nonBot = nukoCompactionCommand({
      thread: { id: threadId, botConfig: null, lineage },
      runId,
      latestUserMessage: normalUserMsg,
      windowEndMs: NOW_MS + 120_000,
      nowMs: NOW_MS,
      alreadyFlushed: false,
    });
    expect(nonBot.kind).toBe("compact");
  });

  it("drops stale flush or compact dispatches when thread is busy or a newer run landed", () => {
    const base = records({ bot: true, usedTokens: 150_000 });
    const flushCmd = nukoCompactionCommand({
      thread: base.thread,
      runId,
      windowEndMs: NOW_MS + 120_000,
      nowMs: NOW_MS,
      alreadyFlushed: false,
    }).command;
    const isActive = (run: (typeof base.runs)[number]) =>
      run.status === "running" || run.status === "starting" || run.status === "preparing";

    // Idle with matching latestRun -> allowed.
    expect(nukoShouldDropMaintenanceDispatch(flushCmd, base, isActive)).toBe(false);

    // A queued or newer run landed since timer read projection -> dropped.
    const newerRun = {
      ...base.runs[0]!,
      id: RunId.make("run-2"),
      ordinal: 2,
      status: "completed" as const,
    };
    expect(
      nukoShouldDropMaintenanceDispatch(
        flushCmd,
        { ...base, runs: [...base.runs, newerRun] },
        isActive,
      ),
    ).toBe(true);
    expect(
      nukoShouldDropMaintenanceDispatch(
        flushCmd,
        {
          ...base,
          runs: [...base.runs, { ...newerRun, status: "running" as const }],
        },
        isActive,
      ),
    ).toBe(true);
  });

  it.effect(
    "recovers /compact across restart while cache is warm after a failed flush omitting promptCacheExpiresAt",
    () =>
      Effect.gen(function* () {
        const beforeRestart = yield* loadNukoCompactionState;
        const base = records({ bot: true, usedTokens: 150_000 });
        const initialWindow = idleCompactionWindow(base, NOW_MS)!;
        expect(yield* beforeRestart.resolveWindow(base, NOW_MS, initialWindow)).toEqual(
          initialWindow,
        );
        const flushCmd = yield* beforeRestart.dispatchNext(
          () => Effect.void,
          base,
          runId,
          initialWindow,
          NOW_MS,
        );
        expect(flushCmd.text).toBe(nukoPreCompactionFlushText());

        const afterRestart = yield* loadNukoCompactionState;
        const failedFlushRun = {
          ...base.runs[0]!,
          id: RunId.make("run-flush-fail"),
          ordinal: 2,
          userMessageId: flushCmd.messageId,
          status: "failed" as const,
        };
        const afterFailedFlush = {
          ...base,
          runs: [...base.runs, failedFlushRun],
          messages: [
            ...base.messages,
            {
              ...base.messages[0]!,
              id: flushCmd.messageId,
              runId: failedFlushRun.id,
              text: flushCmd.text,
              createdBy: "agent" as const,
              creationSource: "server" as const,
            },
          ],
          providerTurns: [
            {
              ...base.providerTurns[0]!,
              tokenUsage: {
                usedTokens: 150_000,
                updatedAt: base.providerTurns[0]!.tokenUsage!.updatedAt,
              },
            },
          ],
        };
        expect(idleCompactionWindow(afterFailedFlush, NOW_MS + 5_000)).toBeNull();
        const recovered = yield* afterRestart.resolveWindow(afterFailedFlush, NOW_MS + 5_000, null);
        expect(recovered?.runId).toBe(failedFlushRun.id);
        const compactCmd = yield* afterRestart.dispatchNext(
          () => Effect.void,
          afterFailedFlush,
          failedFlushRun.id,
          recovered!,
          NOW_MS + 5_000,
        );
        expect(compactCmd.text).toBe(IDLE_COMPACTION_TEXT);
      }).pipe(
        Effect.provide(
          Layer.merge(
            SqlitePersistence.layerMemory,
            Layer.mock(EffectOutbox.EffectOutboxV2)({ get: () => Effect.succeedNone }),
          ),
        ),
      ),
  );

  it.effect("blocks send_to_user during a server-attested pre-compaction flush turn", () =>
    Effect.gen(function* () {
      const flushMessageId = MessageId.make(`pre-compact-flush:${threadId}:${runId}`);
      const scopeLayer = Layer.succeed(McpInvocationContext.McpInvocationContext, {
        thread: { threadId, bot: true },
      } as never);
      const continuedRunId = RunId.make("run-flush-continued");
      const flushThreadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () => Effect.succeed({ activeRunId: continuedRunId } as never),
        getThreadRecords: () =>
          Effect.succeed({
            runs: [
              { id: runId, ordinal: 1 },
              { id: continuedRunId, ordinal: 2, restartContinuationOfRunId: runId },
            ],
            messages: [
              {
                id: flushMessageId,
                runId,
                text: nukoPreCompactionFlushText(),
                createdBy: "agent",
                creationSource: "server",
              },
            ],
          } as never),
      });
      const denied = yield* Effect.flip(nukoGuardSendToUser).pipe(
        Effect.provide(Layer.merge(scopeLayer, flushThreadsLayer)),
      );
      expect(denied.code).toBe("capability_denied");

      // Normal user turn is allowed to call send_to_user.
      const normalThreadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () => Effect.succeed({ activeRunId: runId } as never),
        getThreadRecords: () =>
          Effect.succeed({
            messages: [
              {
                id: MessageId.make("msg:normal"),
                text: "Hello",
                createdBy: "user",
                creationSource: "web",
              },
            ],
          } as never),
      });
      yield* nukoGuardSendToUser.pipe(Effect.provide(Layer.merge(scopeLayer, normalThreadsLayer)));
    }),
  );
});
