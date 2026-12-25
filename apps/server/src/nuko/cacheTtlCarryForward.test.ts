import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  idleCompactionWindow,
  type IdleCompactionRecords,
} from "../orchestration-v2/IdleCompaction.ts";
import {
  nukoClearCarriedPromptCacheTtl,
  getCarriedPromptCacheTtl,
  resetCarriedPromptCacheTtlsForTest,
} from "./cacheTtlCarryForward.ts";

const NOW_MS = Date.parse("2026-12-10T12:00:00.000Z");
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const LEAD_MS = 2 * MINUTE_MS;
const at = (offsetMs = 0) => DateTime.makeUnsafe(NOW_MS + offsetMs);

const makeRecords = (options: {
  readonly threadId?: ThreadId;
  readonly providerThreadId?: ProviderThreadId;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly providerSessionId?: ProviderSessionId | null;
  readonly runOrdinal?: number;
  readonly runId?: RunId;
  readonly runCompletedAtMs?: number;
  readonly messageText?: string;
  readonly extraRuns?: IdleCompactionRecords["runs"];
  readonly extraMessages?: IdleCompactionRecords["messages"];
  readonly turns: ReadonlyArray<{
    readonly id: string;
    readonly ordinal: number;
    readonly usedTokens: number;
    readonly cachedInputTokens?: number;
    readonly promptCacheTtlMs?: number;
    readonly promptCacheExpiresAtMs?: number;
    readonly startedAtMs?: number | null;
    readonly updatedAtMs: number;
    readonly nativeSessionId?: string;
  }>;
}): IdleCompactionRecords => {
  const threadId = options.threadId ?? ThreadId.make("ttl-thread-1");
  const providerThreadId = options.providerThreadId ?? ProviderThreadId.make("pt-1");
  const providerInstanceId = options.providerInstanceId ?? ProviderInstanceId.make("claudeAgent");
  const runOrdinal = options.runOrdinal ?? 1;
  const runId = options.runId ?? RunId.make(`run-${runOrdinal}`);
  const messageId = MessageId.make(`msg-${runOrdinal}`);
  const nodeId = NodeId.make("root-node");
  const modelSelection = { instanceId: providerInstanceId, model: "claude-opus-5-5" };
  const runCompletedAt =
    options.runCompletedAtMs === undefined ? at() : DateTime.makeUnsafe(options.runCompletedAtMs);

  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project-1"),
      title: "TTL carry-forward thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-10 * MINUTE_MS),
      updatedAt: runCompletedAt,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: runCompletedAt,
      deletedAt: null,
    },
    runs: [
      ...(options.extraRuns ?? []),
      {
        id: runId,
        threadId,
        ordinal: runOrdinal,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: at(-MINUTE_MS),
        startedAt: at(-MINUTE_MS),
        completedAt: runCompletedAt,
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    messages: [
      ...(options.extraMessages ?? []),
      {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: options.messageText ?? "Continue analysis",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId,
        providerSessionId: options.providerSessionId ?? ProviderSessionId.make("sess-1"),
        appThreadId: threadId,
        ownerNodeId: nodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: runOrdinal,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(-10 * MINUTE_MS),
        updatedAt: runCompletedAt,
      },
    ],
    providerTurns: options.turns.map((turn) => ({
      id: ProviderTurnId.make(turn.id),
      providerThreadId,
      nodeId,
      runAttemptId: null,
      nativeTurnRef: null,
      ...(turn.nativeSessionId === undefined
        ? {}
        : {
            nativeThreadRef: {
              driver: ProviderDriverKind.make("claudeAgent"),
              nativeId: turn.nativeSessionId,
              strength: "strong" as const,
            },
          }),
      ordinal: turn.ordinal,
      status: "completed",
      startedAt:
        turn.startedAtMs === null
          ? null
          : DateTime.makeUnsafe(turn.startedAtMs ?? turn.updatedAtMs - 10_000),
      completedAt: DateTime.makeUnsafe(turn.updatedAtMs),
      tokenUsage: {
        usedTokens: turn.usedTokens,
        ...(turn.cachedInputTokens === undefined
          ? {}
          : { cachedInputTokens: turn.cachedInputTokens }),
        ...(turn.promptCacheTtlMs === undefined ? {} : { promptCacheTtlMs: turn.promptCacheTtlMs }),
        ...(turn.promptCacheExpiresAtMs === undefined
          ? {}
          : {
              promptCacheExpiresAt: DateTime.formatIso(
                DateTime.makeUnsafe(turn.promptCacheExpiresAtMs),
              ),
            }),
        updatedAt: DateTime.formatIso(DateTime.makeUnsafe(turn.updatedAtMs)),
      },
    })),
    runtimeRequests: [],
    turnItems: [],
    contextTransfers: [],
  };
};

describe("cacheTtlCarryForward", () => {
  afterEach(() => {
    resetCarriedPromptCacheTtlsForTest();
  });

  it("carries forward observed 1h promptCacheTtlMs across consecutive 100%-cache-hit turns using request-start timestamps", () => {
    const threadId = ThreadId.make("ttl-1h");

    // Turn 1: cache-write turn reports 1h TTL and promptCacheExpiresAt.
    const turn1 = makeRecords({
      threadId,
      runOrdinal: 1,
      turns: [
        {
          id: "turn-1",
          ordinal: 1,
          usedTokens: 240_000,
          cachedInputTokens: 200_000,
          promptCacheTtlMs: HOUR_MS,
          promptCacheExpiresAtMs: NOW_MS + HOUR_MS,
          startedAtMs: NOW_MS - 10_000,
          updatedAtMs: NOW_MS,
        },
      ],
    });
    const win1 = idleCompactionWindow(turn1, NOW_MS);
    expect(win1).toEqual({
      runId: RunId.make("run-1"),
      startMs: NOW_MS + HOUR_MS - LEAD_MS,
      endMs: NOW_MS + HOUR_MS,
      hasNativeBackgroundWork: false,
    });
    expect(getCarriedPromptCacheTtl(threadId)).toBe(HOUR_MS);

    // Turn 2 (10m later): 100% cache hit omits promptCacheTtlMs and promptCacheExpiresAt.
    // Expiry is computed from request-start (`startedAt`), NOT response-end (`updatedAt`).
    const t2Start = NOW_MS + 10 * MINUTE_MS - 15_000;
    const t2End = NOW_MS + 10 * MINUTE_MS;
    const turn2 = makeRecords({
      threadId,
      runOrdinal: 2,
      turns: [
        {
          id: "turn-2",
          ordinal: 2,
          usedTokens: 255_000,
          cachedInputTokens: 250_000,
          startedAtMs: t2Start,
          updatedAtMs: t2End,
        },
      ],
    });
    const win2 = idleCompactionWindow(turn2, t2End);
    expect(win2).toEqual({
      runId: RunId.make("run-2"),
      startMs: t2Start + HOUR_MS - LEAD_MS,
      endMs: t2Start + HOUR_MS,
      hasNativeBackgroundWork: false,
    });

    // Turn 3 (another 15m later): second consecutive 100% cache hit still carries forward 1h TTL.
    const t3Start = NOW_MS + 25 * MINUTE_MS - 20_000;
    const t3End = NOW_MS + 25 * MINUTE_MS;
    const turn3 = makeRecords({
      threadId,
      runOrdinal: 3,
      turns: [
        {
          id: "turn-3",
          ordinal: 3,
          usedTokens: 262_000,
          cachedInputTokens: 258_000,
          startedAtMs: t3Start,
          updatedAtMs: t3End,
        },
      ],
    });
    const win3 = idleCompactionWindow(turn3, t3End);
    expect(win3).toEqual({
      runId: RunId.make("run-3"),
      startMs: t3Start + HOUR_MS - LEAD_MS,
      endMs: t3Start + HOUR_MS,
      hasNativeBackgroundWork: false,
    });
  });

  it("uses request-start timestamp on 5m TTL so a 4-minute streaming response never schedules cold compaction, and fails safe when startedAt is missing", () => {
    const threadId = ThreadId.make("ttl-5m-stream");
    const ttl5m = 5 * MINUTE_MS;

    // Seed 5m API-key TTL on turn 1.
    const turn1 = makeRecords({
      threadId,
      runOrdinal: 1,
      turns: [
        {
          id: "turn-1",
          ordinal: 1,
          usedTokens: 220_000,
          cachedInputTokens: 180_000,
          promptCacheTtlMs: ttl5m,
          promptCacheExpiresAtMs: NOW_MS + ttl5m,
          startedAtMs: NOW_MS,
          updatedAtMs: NOW_MS + 5_000,
        },
      ],
    });
    expect(idleCompactionWindow(turn1, NOW_MS + 5_000)).not.toBeNull();

    // 4-minute streaming response on a 5-minute TTL: started at +1m, finished at +5m.
    // Actual expiry is +6m (1m left), NOT +10m (`updatedAt + 5m`).
    const streamStart = NOW_MS + MINUTE_MS;
    const streamEnd4m = streamStart + 4 * MINUTE_MS;
    const fourMinStream = makeRecords({
      threadId,
      runOrdinal: 2,
      turns: [
        {
          id: "turn-2",
          ordinal: 2,
          usedTokens: 225_000,
          cachedInputTokens: 222_000,
          startedAtMs: streamStart,
          updatedAtMs: streamEnd4m,
        },
      ],
    });
    expect(idleCompactionWindow(fourMinStream, streamEnd4m)).toEqual({
      runId: RunId.make("run-2"),
      startMs: streamStart + ttl5m - LEAD_MS,
      endMs: streamStart + ttl5m,
      hasNativeBackgroundWork: false,
    });

    // 5m10s streaming response on a 5-minute TTL: cache already expired at requestStart + 5m.
    // Must return null rather than scheduling a cold compaction after actual expiry.
    const streamEndExpired = streamStart + 5 * MINUTE_MS + 10_000;
    const expiredStream = makeRecords({
      threadId,
      runOrdinal: 3,
      turns: [
        {
          id: "turn-3",
          ordinal: 3,
          usedTokens: 228_000,
          cachedInputTokens: 225_000,
          startedAtMs: streamStart,
          updatedAtMs: streamEndExpired,
        },
      ],
    });
    expect(idleCompactionWindow(expiredStream, streamEndExpired)).toBeNull();

    // Missing request-start timestamp (`startedAt: null`) must fail safe -> null (never guess from `updatedAt`).
    const missingStart = makeRecords({
      threadId,
      runOrdinal: 4,
      turns: [
        {
          id: "turn-4",
          ordinal: 4,
          usedTokens: 230_000,
          cachedInputTokens: 226_000,
          startedAtMs: null,
          updatedAtMs: NOW_MS + 2 * MINUTE_MS,
        },
      ],
    });
    expect(idleCompactionWindow(missingStart, NOW_MS + 2 * MINUTE_MS)).toBeNull();
  });

  it("carries forward 5m API-key TTL from earlier same-session turns in providerTurns on a fresh process, ignoring turns from other sessions", () => {
    const threadId = ThreadId.make("ttl-5m-history");
    const ttl5m = 5 * MINUTE_MS;
    const t2Start = NOW_MS + 2 * MINUTE_MS - 10_000;
    const t2End = NOW_MS + 2 * MINUTE_MS;

    const multiTurnSameSession = makeRecords({
      threadId,
      runOrdinal: 2,
      turns: [
        {
          id: "turn-1",
          ordinal: 1,
          usedTokens: 220_000,
          cachedInputTokens: 180_000,
          promptCacheTtlMs: ttl5m,
          promptCacheExpiresAtMs: NOW_MS + ttl5m,
          startedAtMs: NOW_MS,
          updatedAtMs: NOW_MS + 5_000,
          nativeSessionId: "native-sess-a",
        },
        {
          id: "turn-2",
          ordinal: 2,
          usedTokens: 225_000,
          cachedInputTokens: 222_000,
          startedAtMs: t2Start,
          updatedAtMs: t2End,
          nativeSessionId: "native-sess-a",
        },
      ],
    });
    expect(idleCompactionWindow(multiTurnSameSession, t2End)).toEqual({
      runId: RunId.make("run-2"),
      startMs: t2Start + ttl5m - LEAD_MS,
      endMs: t2Start + ttl5m,
      hasNativeBackgroundWork: false,
    });

    // On a fresh process, an earlier turn from a DIFFERENT native session must NOT be reused.
    resetCarriedPromptCacheTtlsForTest();
    const multiTurnCrossSession = makeRecords({
      threadId,
      runOrdinal: 2,
      turns: [
        {
          id: "turn-1",
          ordinal: 1,
          usedTokens: 220_000,
          cachedInputTokens: 180_000,
          promptCacheTtlMs: ttl5m,
          promptCacheExpiresAtMs: NOW_MS + ttl5m,
          startedAtMs: NOW_MS,
          updatedAtMs: NOW_MS + 5_000,
          nativeSessionId: "native-sess-old",
        },
        {
          id: "turn-2",
          ordinal: 2,
          usedTokens: 225_000,
          cachedInputTokens: 222_000,
          startedAtMs: t2Start,
          updatedAtMs: t2End,
          nativeSessionId: "native-sess-new",
        },
      ],
    });
    expect(idleCompactionWindow(multiTurnCrossSession, t2End)).toBeNull();
  });

  it("clears carried TTL immediately on /compact runs (even with latest-run-only projection slices), on restarts, and on session or provider switches", () => {
    const threadId = ThreadId.make("ttl-reset");

    // Seed 1h TTL on session 1, run 1.
    const seeded = makeRecords({
      threadId,
      providerThreadId: ProviderThreadId.make("pt-1"),
      providerSessionId: ProviderSessionId.make("sess-1"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      runOrdinal: 1,
      turns: [
        {
          id: "turn-1",
          ordinal: 1,
          usedTokens: 240_000,
          cachedInputTokens: 200_000,
          promptCacheTtlMs: HOUR_MS,
          promptCacheExpiresAtMs: NOW_MS + HOUR_MS,
          startedAtMs: NOW_MS - 10_000,
          updatedAtMs: NOW_MS,
        },
      ],
    });
    expect(idleCompactionWindow(seeded, NOW_MS)).not.toBeNull();
    expect(getCarriedPromptCacheTtl(threadId)).toBe(HOUR_MS);

    // Non-cache-hit turn (cachedInputTokens absent/0) still skips compaction.
    const uncached = makeRecords({
      threadId,
      providerThreadId: ProviderThreadId.make("pt-1"),
      providerSessionId: ProviderSessionId.make("sess-1"),
      runOrdinal: 2,
      turns: [
        {
          id: "turn-2",
          ordinal: 2,
          usedTokens: 250_000,
          startedAtMs: NOW_MS + MINUTE_MS - 10_000,
          updatedAtMs: NOW_MS + MINUTE_MS,
        },
      ],
    });
    expect(idleCompactionWindow(uncached, NOW_MS + MINUTE_MS)).toBeNull();

    // Partial cache hit (100 cached tokens out of 230,000 input) must NOT inherit the 1h TTL.
    const partialHit = makeRecords({
      threadId,
      providerThreadId: ProviderThreadId.make("pt-1"),
      providerSessionId: ProviderSessionId.make("sess-1"),
      runOrdinal: 2,
      turns: [
        {
          id: "turn-2-partial",
          ordinal: 2,
          usedTokens: 230_000,
          cachedInputTokens: 100,
          startedAtMs: NOW_MS + MINUTE_MS - 10_000,
          updatedAtMs: NOW_MS + MINUTE_MS,
        },
      ],
    });
    expect(idleCompactionWindow(partialHit, NOW_MS + MINUTE_MS)).toBeNull();

    // Compaction boundary notification (from ClaudeAdapter compact_boundary, even in "When you
    // return" mode) clears carried TTL and stamps completedAtMs immediately.
    nukoClearCarriedPromptCacheTtl(
      threadId,
      undefined,
      DateTime.makeUnsafe(NOW_MS + 2 * MINUTE_MS),
    );
    expect(getCarriedPromptCacheTtl(threadId)).toBeUndefined();

    // An older pre-compaction usage row with an explicit expiry MUST NOT re-seed TTL even when
    // latestRun.ordinal has advanced past the boundary.
    const stalePreCompactUsage = makeRecords({
      threadId,
      providerThreadId: ProviderThreadId.make("pt-1"),
      providerSessionId: ProviderSessionId.make("sess-1"),
      runOrdinal: 4,
      turns: [
        {
          id: "turn-1",
          ordinal: 1,
          usedTokens: 240_000,
          cachedInputTokens: 200_000,
          promptCacheTtlMs: HOUR_MS,
          promptCacheExpiresAtMs: NOW_MS + HOUR_MS,
          startedAtMs: NOW_MS - 10_000,
          updatedAtMs: NOW_MS,
        },
      ],
    });
    expect(idleCompactionWindow(stalePreCompactUsage, NOW_MS + 3 * MINUTE_MS)).not.toBeNull();
    expect(getCarriedPromptCacheTtl(threadId)).toBeUndefined();

    // Next turn after /compact with latest-run-only slice (no /compact in runs/messages) MUST NOT reuse run 1's TTL.
    const afterCompactSlice = makeRecords({
      threadId,
      providerThreadId: ProviderThreadId.make("pt-1"),
      providerSessionId: ProviderSessionId.make("sess-1"),
      runOrdinal: 4,
      turns: [
        {
          id: "turn-4",
          ordinal: 4,
          usedTokens: 240_000,
          cachedInputTokens: 235_000,
          startedAtMs: NOW_MS + 3 * MINUTE_MS - 10_000,
          updatedAtMs: NOW_MS + 3 * MINUTE_MS,
        },
      ],
    });
    expect(idleCompactionWindow(afterCompactSlice, NOW_MS + 3 * MINUTE_MS)).toBeNull();

    // Even if providerTurns still includes pre-compaction turn 1, it is older than the /compact boundary -> ignored!
    const afterCompactWithStaleTurn = makeRecords({
      threadId,
      providerThreadId: ProviderThreadId.make("pt-1"),
      providerSessionId: ProviderSessionId.make("sess-1"),
      runOrdinal: 4,
      turns: [
        {
          id: "turn-1",
          ordinal: 1,
          usedTokens: 240_000,
          cachedInputTokens: 200_000,
          promptCacheTtlMs: HOUR_MS,
          promptCacheExpiresAtMs: NOW_MS + HOUR_MS,
          startedAtMs: NOW_MS - 10_000,
          updatedAtMs: NOW_MS,
        },
        {
          id: "turn-4",
          ordinal: 4,
          usedTokens: 240_000,
          cachedInputTokens: 235_000,
          startedAtMs: NOW_MS + 3 * MINUTE_MS - 10_000,
          updatedAtMs: NOW_MS + 3 * MINUTE_MS,
        },
      ],
    });
    expect(idleCompactionWindow(afterCompactWithStaleTurn, NOW_MS + 3 * MINUTE_MS)).toBeNull();

    // Post-compaction turn 5 with explicit expiry re-seeds carried TTL cleanly.
    const postCompactSeed = makeRecords({
      threadId,
      providerThreadId: ProviderThreadId.make("pt-1"),
      providerSessionId: ProviderSessionId.make("sess-1"),
      runOrdinal: 5,
      turns: [
        {
          id: "turn-5",
          ordinal: 5,
          usedTokens: 240_000,
          cachedInputTokens: 200_000,
          promptCacheTtlMs: HOUR_MS,
          promptCacheExpiresAtMs: NOW_MS + 4 * MINUTE_MS + HOUR_MS,
          startedAtMs: NOW_MS + 4 * MINUTE_MS - 10_000,
          updatedAtMs: NOW_MS + 4 * MINUTE_MS,
        },
      ],
    });
    expect(idleCompactionWindow(postCompactSeed, NOW_MS + 4 * MINUTE_MS)).not.toBeNull();
    expect(getCarriedPromptCacheTtl(threadId)).toBe(HOUR_MS);

    // Session reset (new providerSessionId) clears carried TTL and skips until a fresh TTL is seen.
    const afterSessionReset = makeRecords({
      threadId,
      providerThreadId: ProviderThreadId.make("pt-1"),
      providerSessionId: ProviderSessionId.make("sess-2"),
      runOrdinal: 6,
      turns: [
        {
          id: "turn-6",
          ordinal: 6,
          usedTokens: 250_000,
          cachedInputTokens: 245_000,
          startedAtMs: NOW_MS + 5 * MINUTE_MS - 10_000,
          updatedAtMs: NOW_MS + 5 * MINUTE_MS,
        },
      ],
    });
    expect(idleCompactionWindow(afterSessionReset, NOW_MS + 5 * MINUTE_MS)).toBeNull();
    expect(getCarriedPromptCacheTtl(threadId)).toBeUndefined();

    // Re-seed then switch provider instance -> clears carried TTL.
    expect(idleCompactionWindow(postCompactSeed, NOW_MS + 4 * MINUTE_MS)).not.toBeNull();
    const afterProviderSwitch = makeRecords({
      threadId,
      providerThreadId: ProviderThreadId.make("pt-1"),
      providerSessionId: ProviderSessionId.make("sess-1"),
      providerInstanceId: ProviderInstanceId.make("claude-secondary"),
      runOrdinal: 7,
      turns: [
        {
          id: "turn-7",
          ordinal: 7,
          usedTokens: 250_000,
          cachedInputTokens: 245_000,
          startedAtMs: NOW_MS + 6 * MINUTE_MS - 10_000,
          updatedAtMs: NOW_MS + 6 * MINUTE_MS,
        },
      ],
    });
    expect(idleCompactionWindow(afterProviderSwitch, NOW_MS + 6 * MINUTE_MS)).toBeNull();
    expect(getCarriedPromptCacheTtl(threadId)).toBeUndefined();

    // Simulated process restart clears in-memory state so stale TTL is never reused.
    expect(idleCompactionWindow(postCompactSeed, NOW_MS + 4 * MINUTE_MS)).not.toBeNull();
    resetCarriedPromptCacheTtlsForTest();
    expect(idleCompactionWindow(afterCompactSlice, NOW_MS + 3 * MINUTE_MS)).toBeNull();

    // Explicit clear helper removes tracked TTL.
    expect(idleCompactionWindow(postCompactSeed, NOW_MS + 4 * MINUTE_MS)).not.toBeNull();
    nukoClearCarriedPromptCacheTtl(threadId);
    expect(getCarriedPromptCacheTtl(threadId)).toBeUndefined();
  });
});
