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
import {
  idleCompactionWindow,
  type IdleCompactionRecords,
} from "../orchestration-v2/IdleCompaction.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  loadNukoCompactionState,
  NUKO_BOT_COMPACTION_INSTRUCTIONS,
  NUKO_BOT_COMPACTION_MAX_BYTES,
  NUKO_BOT_COMPACTION_PROMPT,
  NUKO_PRE_COMPACTION_FLUSH_TEXT,
  nukoClaudeCompactionText,
  nukoCompactionCommand,
  nukoGuardSendToUser,
  nukoShouldDropMaintenanceDispatch,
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
    expect(flush.command.text).toBe(NUKO_PRE_COMPACTION_FLUSH_TEXT);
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
    "recovers /compact across restart while cache is warm when a flush fails or omits promptCacheExpiresAt",
    () =>
      Effect.gen(function* () {
        const nukoBeforeRestart = yield* loadNukoCompactionState;
        const base = records({ bot: true, usedTokens: 150_000 });
        const initialWindow = idleCompactionWindow(base, NOW_MS)!;
        expect(yield* nukoBeforeRestart.resolveWindow(base, NOW_MS, initialWindow)).toEqual(
          initialWindow,
        );
        // A flush dropped as a metadata-only update (e.g. wake raced ahead) reverts flushedForSpell
        // so the next due turn still runs the flush instead of skipping to /compact.
        const nukoDropCheck = yield* loadNukoCompactionState;
        const droppedFlushCmd = yield* nukoDropCheck.dispatchNext(
          () => Effect.succeed({ storedEvents: [{ event: { type: "thread.metadata-updated" } }] }),
          base,
          runId,
          initialWindow,
          NOW_MS,
        );
        expect(droppedFlushCmd.text).toBe(NUKO_PRE_COMPACTION_FLUSH_TEXT);
        const retryFlushCmd = yield* nukoDropCheck.dispatchNext(
          () => Effect.succeed({ storedEvents: [{ event: { type: "run.created" } }] }),
          base,
          runId,
          initialWindow,
          NOW_MS,
        );
        expect(retryFlushCmd.text).toBe(NUKO_PRE_COMPACTION_FLUSH_TEXT);

        // Persisted deadline survives restart even when a refreshed window has a later startMs.
        const earlierDeadline = NOW_MS + 10_000;
        expect(yield* nukoDropCheck.keepDeadline(threadId, earlierDeadline, NOW_MS + 60_000)).toBe(
          earlierDeadline,
        );
        const nukoReloaded = yield* loadNukoCompactionState;
        expect(yield* nukoReloaded.keepDeadline(threadId, undefined, NOW_MS + 120_000)).toBe(
          earlierDeadline,
        );

        // A newer regular user turn that finished before shutdown opens a fresh idle spell and does
        // NOT inherit the previous spell's earlier deadline or flushed flag.
        const freshRunId = RunId.make("run-fresh-user");
        const freshUserMsgId = MessageId.make("msg-fresh-user");
        const freshTurnRecords = {
          ...base,
          runs: [
            ...base.runs,
            {
              ...base.runs[0]!,
              id: freshRunId,
              ordinal: 2,
              userMessageId: freshUserMsgId,
            },
          ],
          messages: [
            ...base.messages,
            {
              ...base.messages[0]!,
              id: freshUserMsgId,
              runId: freshRunId,
              text: "New user turn right before shutdown.",
            },
          ],
        };
        const freshWindow = {
          runId: freshRunId,
          startMs: NOW_MS + 120_000,
          endMs: NOW_MS + 240_000,
        };
        expect(yield* nukoReloaded.resolveWindow(freshTurnRecords, NOW_MS, freshWindow)).toEqual(
          freshWindow,
        );
        // Even if an earlier timer passes a stale local deadlineMs from a previous spell,
        // keepDeadline uses the fresh spell's window.startMs.
        expect(
          yield* nukoReloaded.keepDeadline(threadId, earlierDeadline, freshWindow.startMs),
        ).toBe(freshWindow.startMs);

        // If a flush receipt is replayed (e.g. an unstarted flush was cancelled on restart),
        // dispatchNext immediately falls through to /compact while the cache is still warm.
        const dispatchedTexts: Array<string> = [];
        const replayFallthrough = yield* nukoReloaded.dispatchNext(
          (cmd) => {
            dispatchedTexts.push(cmd.text);
            return cmd.text === NUKO_PRE_COMPACTION_FLUSH_TEXT
              ? Effect.succeed({ replayed: true, storedEvents: [] })
              : Effect.succeed({ storedEvents: [{ event: { type: "run.created" } }] });
          },
          freshTurnRecords,
          freshRunId,
          freshWindow,
          NOW_MS,
        );
        expect(replayFallthrough.text).toBe(IDLE_COMPACTION_TEXT);
        expect(dispatchedTexts).toEqual([NUKO_PRE_COMPACTION_FLUSH_TEXT, IDLE_COMPACTION_TEXT]);

        const flushCmd = yield* nukoBeforeRestart.dispatchNext(
          () => Effect.void,
          base,
          runId,
          initialWindow,
          NOW_MS,
        );
        expect(flushCmd.text).toBe(NUKO_PRE_COMPACTION_FLUSH_TEXT);

        // Simulate a server restart: reload state from SQLite (`nuko_compaction_state`).
        const nukoAfterRestart = yield* loadNukoCompactionState;
        const failedFlushRun = {
          ...base.runs[0]!,
          id: RunId.make("run-flush-fail"),
          ordinal: 2,
          userMessageId: flushCmd.messageId,
          status: "failed" as const,
        };
        const flushMsg = {
          ...base.messages[0]!,
          id: flushCmd.messageId,
          runId: failedFlushRun.id,
          text: flushCmd.text,
          createdBy: "agent" as const,
          creationSource: "server" as const,
        };
        const afterFailedFlush = {
          ...base,
          runs: [...base.runs, failedFlushRun],
          messages: [...base.messages, flushMsg],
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
        const recovered = yield* nukoAfterRestart.resolveWindow(
          afterFailedFlush,
          NOW_MS + 5_000,
          null,
        );
        expect(recovered?.runId).toBe(failedFlushRun.id);

        // If /compact dispatch fails, persisted state stays intact so a later restart still recovers.
        yield* Effect.ignore(
          nukoAfterRestart.dispatchNext(
            () => Effect.fail("dispatch failed"),
            afterFailedFlush,
            failedFlushRun.id,
            recovered!,
            NOW_MS + 5_000,
          ),
        );
        const nukoAfterSecondRestart = yield* loadNukoCompactionState;
        const recoveredAgain = yield* nukoAfterSecondRestart.resolveWindow(
          afterFailedFlush,
          NOW_MS + 6_000,
          null,
        );
        expect(recoveredAgain?.runId).toBe(failedFlushRun.id);
        const compactCmd = yield* nukoAfterSecondRestart.dispatchNext(
          () => Effect.void,
          afterFailedFlush,
          failedFlushRun.id,
          recoveredAgain!,
          NOW_MS + 6_000,
        );
        expect(compactCmd.text).toBe(IDLE_COMPACTION_TEXT);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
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
                text: NUKO_PRE_COMPACTION_FLUSH_TEXT,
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

  // nuko: regression: the guard read every caller's thread, so send_to_user on a thread that is
  // not a Bot failed wherever those reads could not run.
  it.effect("leaves send_to_user on a thread that is not a Bot without reading it", () =>
    Effect.gen(function* () {
      const scopeLayer = Layer.succeed(McpInvocationContext.McpInvocationContext, {
        thread: { threadId },
      } as never);
      // Answers nothing, so any read fails the test.
      const unreadThreadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({});
      const allowed = yield* nukoGuardSendToUser.pipe(
        Effect.provide(Layer.merge(scopeLayer, unreadThreadsLayer)),
      );
      expect(allowed).toEqual({ suppressUrgent: false });
    }),
  );
});
