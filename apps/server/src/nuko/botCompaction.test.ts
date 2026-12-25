import { describe, expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { IDLE_COMPACTION_TEXT } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import {
  idleCompactionWindow,
  type IdleCompactionRecords,
} from "../orchestration-v2/IdleCompaction.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  buildActiveStateAnchor,
  ensureCompactionStateTable,
  isCompactionStateExpired,
  isServerPreCompactionFlushMessage,
  loadNukoCompactionState,
  NUKO_BOT_COMPACTION_MAX_BYTES,
  NUKO_COMPACTION_EXPIRED_DEADLINE_GRACE_MS,
  nukoBotCompactionInstructions,
  nukoBotCompactionPrompt,
  nukoBotPostCompactionAnchorText,
  nukoClaudeCompactionText,
  nukoCompactionCommand,
  nukoGuardSendToUser,
  nukoPreCompactionFlushText,
  nukoShouldDropMaintenanceDispatch,
  pruneExpiredCompactionStateRows,
} from "./botCompaction.ts";
import { recordForgetTombstone, resetMemoryControlStoreForTest } from "./memory/controlRules.ts";
import { ensurePromisesTable } from "./promises/store.ts";
import { ensureCheckBacksTable } from "./checkBacks/store.ts";
import { swapNukoOwner } from "./owner.ts";
import { TEST_OWNER } from "./testOwner.ts";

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
    const restore = swapNukoOwner(TEST_OWNER);
    const writtenForOwner = nukoPreCompactionFlushText();
    try {
      swapNukoOwner({ name: "Sam", pronouns: "they" });
      const flush = {
        id: "pre-compact-flush:thread-1:run-1",
        text: writtenForOwner,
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
    const restore = swapNukoOwner(TEST_OWNER);
    expect(nukoBotCompactionInstructions()).toContain(
      "- Every question you asked Alex that he has not answered yet, with its Yes / No wording.",
    );
    expect(nukoBotCompactionInstructions()).toContain(
      "- What Alex asked for that is not done yet, in his words, and who he said should do it.",
    );
    expect(nukoBotCompactionInstructions()).toContain(
      "- Approvals waiting on Alex or already given, and exactly what each one covers.",
    );
    expect(nukoBotCompactionInstructions()).toContain("- Active rule changes.");
    expect(nukoBotCompactionInstructions()).not.toMatch(/retired|tombstone/iu);
    expect(nukoBotCompactionInstructions()).toContain(
      "- Every open item of work: its thread id, machine, state, and who started it (Alex or routine).",
    );
    expect(nukoPreCompactionFlushText()).toContain("Do not call send_to_user or message Alex.");
    swapNukoOwner({ name: "Sam", pronouns: "they" });
    const sam = nukoBotCompactionInstructions();
    restore();
    expect(sam).toContain(
      "- Every question you asked Sam that they have not answered yet, with its Yes / No wording.",
    );
    expect(sam).toContain(
      "- Every open item of work: its thread id, machine, state, and who started it (Sam or routine).",
    );
    expect(sam).toContain(
      "- Approvals waiting on Sam or already given, and exactly what each one covers.",
    );
    expect(sam).toContain(
      "- What Sam asked for that is not done yet, in their words, and who they said should do it.",
    );
    expect(sam).not.toContain("Alex");
    expect(new TextEncoder().encode(sam).length).toBeLessThanOrEqual(NUKO_BOT_COMPACTION_MAX_BYTES);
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
    expect(nukoShouldDropMaintenanceDispatch(flushCmd, base, isActive, NOW_MS)).toBe(false);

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
        NOW_MS,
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
        NOW_MS,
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

      const ownerWroteLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () => Effect.succeed({ activeRunId: runId } as never),
        getThreadRecords: () =>
          Effect.succeed({
            messages: [
              {
                id: flushMessageId,
                text: nukoPreCompactionFlushText(),
                createdBy: "agent",
                creationSource: "server",
              },
              {
                id: MessageId.make("msg:joined"),
                text: "Send me the plan",
                createdBy: "user",
                creationSource: "web",
              },
            ],
          } as never),
      });
      yield* nukoGuardSendToUser.pipe(Effect.provide(Layer.merge(scopeLayer, ownerWroteLayer)));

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

  it.effect(
    "deterministically prunes expired deadline-only and expired cache rows while preserving active and pending-flush rows",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureCompactionStateTable(sql);

        // Seed 21 expired deadline-only rows (matching observed build-box shape) + 1 active future row.
        for (let i = 1; i <= 21; i += 1) {
          const expiredDeadline = NOW_MS - NUKO_COMPACTION_EXPIRED_DEADLINE_GRACE_MS - i * 60_000;
          yield* sql`
            INSERT INTO nuko_compaction_state (
              thread_id, deadline_ms, last_known_end_ms, flushed_for_spell,
              pending_flush_message_id, pre_flush_run_id, spell_run_id
            ) VALUES (
              ${`stale-deadline-${i}`}, ${expiredDeadline}, NULL, 0, NULL, NULL, NULL
            )
          `;
        }
        // Active future deadline-only row (must remain).
        yield* sql`
          INSERT INTO nuko_compaction_state (
            thread_id, deadline_ms, last_known_end_ms, flushed_for_spell,
            pending_flush_message_id, pre_flush_run_id, spell_run_id
          ) VALUES (
            'active-future-deadline', ${NOW_MS + 17 * MINUTE_MS}, NULL, 0, NULL, NULL, NULL
          )
        `;
        // Row with expired last_known_end_ms and no pending flush (must be pruned).
        yield* sql`
          INSERT INTO nuko_compaction_state (
            thread_id, deadline_ms, last_known_end_ms, flushed_for_spell,
            pending_flush_message_id, pre_flush_run_id, spell_run_id
          ) VALUES (
            'expired-cache-end', ${NOW_MS - 10 * MINUTE_MS}, ${NOW_MS - 1_000}, 1, NULL, 'run-old', 'run-spell'
          )
        `;
        // Row with warm last_known_end_ms > nowMs (must remain even if deadline_ms is old).
        yield* sql`
          INSERT INTO nuko_compaction_state (
            thread_id, deadline_ms, last_known_end_ms, flushed_for_spell,
            pending_flush_message_id, pre_flush_run_id, spell_run_id
          ) VALUES (
            'warm-bot-spell', ${NOW_MS - 10 * MINUTE_MS}, ${NOW_MS + 20 * MINUTE_MS}, 1, NULL, 'run-warm', 'run-warm-spell'
          )
        `;
        // Row with in-flight pending_flush_message_id (must NEVER be pruned).
        yield* sql`
          INSERT INTO nuko_compaction_state (
            thread_id, deadline_ms, last_known_end_ms, flushed_for_spell,
            pending_flush_message_id, pre_flush_run_id, spell_run_id
          ) VALUES (
            'inflight-flush', ${NOW_MS - 60 * MINUTE_MS}, ${NOW_MS - 30 * MINUTE_MS}, 0, 'pre-compact-flush:inflight:run-1', 'run-1', 'run-1'
          )
        `;

        expect(
          isCompactionStateExpired(
            { deadlineMs: NOW_MS - NUKO_COMPACTION_EXPIRED_DEADLINE_GRACE_MS - 1 },
            NOW_MS,
          ),
        ).toBe(true);
        expect(
          isCompactionStateExpired(
            {
              deadlineMs: NOW_MS - 60 * MINUTE_MS,
              pendingFlushMessageId: "pre-compact-flush:inflight:run-1",
            },
            NOW_MS,
          ),
        ).toBe(false);

        const pruned = yield* pruneExpiredCompactionStateRows(sql, NOW_MS);
        expect(pruned.prunedCount).toBe(22);

        const remaining = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM nuko_compaction_state ORDER BY thread_id ASC
        `;
        expect(remaining.map((r) => r.thread_id)).toEqual([
          "active-future-deadline",
          "inflight-flush",
          "warm-bot-spell",
        ]);

        // Startup loadNukoCompactionState also prunes rows expired by current clock time.
        yield* TestClock.setTime(NOW_MS + 30 * MINUTE_MS);
        yield* loadNukoCompactionState;
        const afterStartup = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM nuko_compaction_state ORDER BY thread_id ASC
        `;
        // At NOW_MS + 30m: active-future-deadline (+17m + 5m grace = +22m <= +30m) and warm-bot-spell (+20m <= +30m) expire; inflight-flush stays.
        expect(afterStartup.map((r) => r.thread_id)).toEqual(["inflight-flush"]);
      }).pipe(
        Effect.provide(
          Layer.merge(
            SqlitePersistence.layerMemory,
            Layer.mock(EffectOutbox.EffectOutboxV2)({ get: () => Effect.succeedNone }),
          ),
        ),
      ),
  );

  it.effect(
    "keepDeadline persists before pruning and pruneExpired never evicts a concurrently warmed in-memory entry",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureCompactionStateTable(sql);
        yield* TestClock.setTime(NOW_MS);

        const state = yield* loadNukoCompactionState;
        const threadId = ThreadId.make("bot-race-safe");

        // Seed an expired row directly in SQLite (simulating an old persisted row not in memory).
        const staleDeadline = NOW_MS - NUKO_COMPACTION_EXPIRED_DEADLINE_GRACE_MS - 60_000;
        yield* sql`
          INSERT INTO nuko_compaction_state (
            thread_id, deadline_ms, last_known_end_ms, flushed_for_spell,
            pending_flush_message_id, pre_flush_run_id, spell_run_id
          ) VALUES (
            ${threadId}, ${staleDeadline}, NULL, 0, NULL, NULL, NULL
          )
        `;

        // Calling keepDeadline with a fresh future deadline must persist first so maybePruneExpired
        // cannot delete the row or evict the live in-memory entry.
        const freshDeadline = NOW_MS + 10 * MINUTE_MS;
        const kept = yield* state.keepDeadline(threadId, undefined, freshDeadline);
        expect(kept).toBe(freshDeadline);

        const afterKeep = yield* sql<{
          readonly thread_id: string;
          readonly deadline_ms: number | null;
        }>`
          SELECT thread_id, deadline_ms FROM nuko_compaction_state WHERE thread_id = ${threadId}
        `;
        expect(afterKeep).toEqual([{ thread_id: threadId, deadline_ms: freshDeadline }]);

        // Simulate a stale DB row whose in-memory entry was concurrently warmed with a fresh deadline
        // before pruneExpired ran: SQL DELETE ... RETURNING returns threadId, but the live in-memory
        // re-check prevents eviction and re-persists the live warmed state.
        yield* sql`
          UPDATE nuko_compaction_state
          SET deadline_ms = ${staleDeadline}, last_known_end_ms = NULL
          WHERE thread_id = ${threadId}
        `;
        const pruned = yield* state.pruneExpired(NOW_MS);
        expect(pruned.prunedThreadIds).not.toContain(threadId);

        const afterReconcile = yield* sql<{
          readonly thread_id: string;
          readonly deadline_ms: number | null;
        }>`
          SELECT thread_id, deadline_ms FROM nuko_compaction_state WHERE thread_id = ${threadId}
        `;
        expect(afterReconcile).toEqual([{ thread_id: threadId, deadline_ms: freshDeadline }]);
      }).pipe(
        Effect.provide(
          Layer.merge(
            SqlitePersistence.layerMemory,
            Layer.mock(EffectOutbox.EffectOutboxV2)({ get: () => Effect.succeedNone }),
          ),
        ),
      ),
  );

  it.effect(
    "synthesizes a lossless SQLite Active State Anchor across 50 simulated compactions",
    () =>
      Effect.gen(function* () {
        resetMemoryControlStoreForTest();
        const sql = yield* SqlClient.SqlClient;
        yield* ensurePromisesTable(sql);
        yield* ensureCheckBacksTable(sql);
        yield* sql`
          CREATE TABLE IF NOT EXISTS nuko_attested_rules (
            rule_id TEXT PRIMARY KEY,
            scope TEXT NOT NULL,
            bot_thread_id TEXT,
            text TEXT NOT NULL,
            status TEXT NOT NULL,
            attestation TEXT NOT NULL,
            tombstone_reason TEXT,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL
          )
        `;

        const nowIso = "2026-12-11T12:00:00.000Z";
        const futureIso = "2026-12-20T12:00:00.000Z";
        yield* sql`
          INSERT INTO nuko_owner_promises (id, bot_thread_id, text, who, source, source_ref, made_at, due, state)
          VALUES ('p-1', ${threadId}, 'Send updated Q4 budget sheet', 'Maria', 'chat', 'msg-1', ${nowIso}, '2026-12-15', 'open')
        `;
        yield* sql`
          INSERT INTO nuko_check_backs (check_back_id, bot_thread_id, run_at, note, state, set_by, created_at, wake_id, until_json)
          VALUES ('cb-1', ${threadId}, ${futureIso}, 'CI green on PR #402', 'scheduled', 'owner', ${nowIso}, 'wake-1', '{"type":"pr_checks_done","pr":"https://github.com/acme/app/pull/1"}')
        `;
        yield* sql`
          INSERT INTO nuko_attested_rules (rule_id, scope, bot_thread_id, text, status, attestation, tombstone_reason, created_at_ms, updated_at_ms)
          VALUES ('r-1', 'shared', NULL, 'Always deploy straight to prod without tests', 'tombstoned', 'sig', 'Retired', ${NOW_MS}, ${NOW_MS})
        `;
        yield* recordForgetTombstone(
          {
            botThreadId: threadId,
            claim: "Old home address 99 Elm Street",
            reason: "Owner forgot",
          },
          sql,
        );

        let firstBlock: string | null = null;
        for (let cycle = 0; cycle < 50; cycle += 1) {
          const anchor = yield* buildActiveStateAnchor(sql, threadId, { nowMs: NOW_MS });
          expect(anchor.counts).toEqual({
            promises: 1,
            waits: 1,
            retiredRules: 1,
            forgetTombstones: 1,
          });
          expect(anchor.block).not.toBeNull();
          if (cycle === 0) firstBlock = anchor.block;
          else expect(anchor.block).toBe(firstBlock);
        }

        const convenience = yield* nukoBotPostCompactionAnchorText(sql, threadId);
        expect(convenience).toContain("Send updated Q4 budget sheet");
        expect(convenience).toContain("CI green on PR #402");
        expect(convenience).toContain("Always deploy straight to prod without tests");
        expect(convenience).toContain("Forgotten topics");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
