import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import {
  IDLE_COMPACTION_TEXT,
  isListedThreadLineage,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import type { IdleCompactionRecords } from "../orchestration-v2/IdleCompaction.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  NUKO_MAINTENANCE_MESSAGE_PREFIX,
  nukoRunContinuationChain,
} from "./notifications/messagedKind.ts";
import {
  formatForgetTombstonesForCompaction,
  listActiveControlRules,
  loadActiveControlRulesReadOnly,
} from "./memory/controlRules.ts";
import { privateMomentsNote } from "./memory/offTheRecord/privateMoments.ts";
import { factWords } from "./memory/hygiene.ts";
import { stripMemoryEnvelope } from "./memory/scope.ts";
import { maskSecretsIn } from "./memory/secrets.ts";
import { renderOwnerText } from "./owner.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";
import { ensurePromisesTable } from "./promises/store.ts";

// Claude Code reads text after `/compact` as instructions for its summary. The stored message
// stays `/compact`, so every client and query that matches it exactly keeps seeing a compaction;
// only the prompt Claude receives carries this text. It names the current owner.
export const nukoBotCompactionInstructions = (botThreadId?: ThreadId): string => {
  const base =
    renderOwnerText(`This chat belongs to a Bot that keeps its lasting knowledge in notes and memory. In the summary, keep, verbatim where short:
- Every question you asked {{owner}} that {{they}} {{verb:has|have}} not answered yet, with its Yes / No wording.
- Every open item of work: its thread id, machine, state, and who started it ({{owner}} or routine).
- Approvals waiting on {{owner}} or already given, and exactly what each one covers.
- Every commitment you made to {{owner}}, such as "I'll tell you when it finishes".
- What {{owner}} asked for that is not done yet, in {{their}} words, and who {{they}} said should do it.
- Exact identifiers still needed (PR numbers, commit SHAs, branch names, file paths, URLs).
- Active rule changes.
- Uncertain claims or working hypotheses under "## Unverified / Working Hypotheses" as "UNVERIFIED: <claim> (basis: <basis>)" (never state them as fact).
Drop tool output and worker text that is already saved in notes or memory; keep only what you concluded from it.`);
  if (botThreadId === undefined) return base;
  const tombstones = formatForgetTombstonesForCompaction(
    listActiveControlRules(botThreadId, { modes: ["forget"] }),
  );
  return [base, tombstones, privateMomentsNote(botThreadId)]
    .filter((part) => part !== null)
    .join("\n");
};

/** Claude Code takes the instructions as one prompt; keep it well under a screen of text. */
export const NUKO_BOT_COMPACTION_MAX_BYTES = 1024;

export const nukoBotCompactionPrompt = (botThreadId?: ThreadId): string =>
  `/compact ${nukoBotCompactionInstructions(botThreadId)}`;

/** Idle compaction's floor for a Bot's chat; other threads keep upstream's. */
const NUKO_BOT_IDLE_COMPACTION_MIN_TOKENS = 100_000;

/**
 * The prompt text Claude receives: Nuko's instructions after `/compact` when the server started
 * the compaction on a Bot's thread, otherwise the turn's own text. The turn context keeps the
 * plain `/compact`, so the adapter's own compaction checks still match it.
 */
export const nukoClaudeCompactionText = (input: {
  readonly appThread: Pick<OrchestrationV2AppThread, "botConfig" | "lineage"> &
    Partial<Pick<OrchestrationV2AppThread, "id">>;
  readonly message: {
    readonly text: string;
    readonly attachments: ReadonlyArray<unknown>;
    readonly createdBy: string;
    readonly creationSource: string;
  };
}): string =>
  nukoIsBot(input.appThread, true) &&
  input.message.text === "/compact" &&
  input.message.attachments.length === 0 &&
  input.message.createdBy === "agent" &&
  input.message.creationSource === "server"
    ? nukoBotCompactionPrompt(input.appThread.id)
    : input.message.text;

export const nukoIdleCompactionMinTokens = (
  thread: Pick<OrchestrationV2AppThread, "botConfig" | "lineage">,
  upstreamMinTokens: number,
): number => (nukoIsBot(thread, true) ? NUKO_BOT_IDLE_COMPACTION_MIN_TOKENS : upstreamMinTokens);

/** Silent pre-compaction memory flush prompt sent once before idle compaction on a Bot thread. */
// The flush is recognized by its server-written id and this first line, never the owner's name,
// so a flush written before an owner change still counts.
const PRE_COMPACT_FLUSH_HEADER = "[Pre-compaction memory flush, from Nuko]";

export const nukoPreCompactionFlushText = (botThreadId?: ThreadId): string => {
  const flush = renderOwnerText(`${PRE_COMPACT_FLUSH_HEADER}
This chat is about to compact while the prompt cache is warm. Save any durable facts, decisions, or preferences from recent turns using t3_bot_remember (include scope and source for service/account/machine rules) or t3_bot_note_write (skip secrets and ephemeral details). Do not call send_to_user or message {{owner}}. When done, reply FLUSHED.`);
  const privateMoments = botThreadId === undefined ? null : privateMomentsNote(botThreadId);
  return privateMoments === null ? flush : `${flush}\n${privateMoments}`;
};

/** Minimum remaining prompt-cache TTL required to run a silent flush turn before `/compact`. */
const NUKO_PRE_COMPACTION_MIN_MARGIN_MS = 45_000;

const PRE_COMPACT_FLUSH_PREFIX = "pre-compact-flush:";
const IDLE_COMPACT_PREFIX = "idle-compact:";
/** Marks a later `/compact` for the same run after an earlier one never reached Claude. */
const IDLE_COMPACT_RETRY_SUFFIX = /:retry-\d+$/;
/** Bounds how many replayed receipts one completed run can skip before it gives up. */
const NUKO_IDLE_COMPACT_MAX_ATTEMPTS = 8;
const DREAM_LIST_ONLY_WAKE_PREFIX = "nuko-list-only:routine-wake:dream:";

export const isServerPreCompactionFlushMessage = (message: {
  readonly id: string;
  readonly text: string;
  readonly createdBy: string;
  readonly creationSource: string;
}): boolean =>
  message.createdBy === "agent" &&
  message.creationSource === "server" &&
  message.id.startsWith(PRE_COMPACT_FLUSH_PREFIX) &&
  message.text.trim().startsWith(PRE_COMPACT_FLUSH_HEADER);

/**
 * Blocks `send_to_user` during a server-attested pre-compaction flush turn (including continuations)
 * the owner did not write in, and downgrades `urgent` to list-only during a nightly dream wake turn.
 */
export const nukoGuardSendToUser = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadId = scope.thread?.threadId;
  if (threadId === undefined) return { suppressUrgent: false, failedNight: false };
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  const activeRunId = shell?.activeRunId ?? null;
  if (activeRunId === null) return { suppressUrgent: false, failedNight: false };
  const chain = yield* nukoRunContinuationChain(threads, threadId, activeRunId);
  const chainIds = chain.length > 0 ? chain.map((run) => run.id) : [activeRunId];
  const { messages } = yield* threads
    .getThreadRecords(threadId, ["messages"], { messageRunIds: chainIds, messageRoles: ["user"] })
    .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
  if (messages.some(isServerPreCompactionFlushMessage) && !messages.some(nukoIsOwnerMessage)) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Pre-compaction memory flush turns are silent and cannot message the user.",
    });
  }
  const suppressUrgent = messages.some(
    (msg) =>
      msg.createdBy === "agent" &&
      msg.creationSource === "server" &&
      msg.id.startsWith(DREAM_LIST_ONLY_WAKE_PREFIX),
  );
  const failedNight = messages.some((msg) => msg.id.startsWith(NUKO_MAINTENANCE_MESSAGE_PREFIX));
  return { suppressUrgent, failedNight };
});

const isSettledOrSnoozed = (
  thread: Pick<OrchestrationV2AppThread, "settledAt" | "settledOverride" | "snoozedUntil">,
  nowMs: number,
): boolean =>
  thread.settledAt !== null ||
  thread.settledOverride === "settled" ||
  (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs);

/**
 * Drops a stale idle compaction or pre-compaction flush dispatch if the thread was settled or
 * snoozed, its prompt-cache window has passed, the thread is no longer idle, or another run has
 * landed since the completed run the timer targeted.
 */
export const nukoShouldDropMaintenanceDispatch = (
  command: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly createdBy: string;
    readonly creationSource: string;
    readonly idleCompaction?: string | undefined;
    readonly nukoCacheWindowEndMs?: number | undefined;
  },
  projection: {
    readonly thread: Pick<
      OrchestrationV2AppThread,
      "settledAt" | "settledOverride" | "snoozedUntil"
    >;
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly messages: ReadonlyArray<{ readonly id: MessageId }>;
  },
  isActiveRun: (run: OrchestrationV2Run) => boolean,
  nowMs: number,
): boolean => {
  const isFlush =
    command.createdBy === "agent" &&
    command.creationSource === "server" &&
    command.messageId.startsWith(`${PRE_COMPACT_FLUSH_PREFIX}${command.threadId}:`);
  const isCompact =
    command.idleCompaction === "beforeCacheExpires" &&
    command.messageId.startsWith(`${IDLE_COMPACT_PREFIX}${command.threadId}:`);
  if (!isFlush && !isCompact) return false;
  if (isSettledOrSnoozed(projection.thread, nowMs)) return true;
  if (command.nukoCacheWindowEndMs !== undefined && nowMs >= command.nukoCacheWindowEndMs) {
    return true;
  }

  const busy = projection.runs.some(
    (run) =>
      run.status === "queued" ||
      isActiveRun(run) ||
      (run.delegatedCompletion?.disposition === "open" &&
        run.delegatedCompletion.delivery !== null &&
        !projection.messages.some(
          (message) => message.id === run.delegatedCompletion?.delivery?.messageId,
        )),
  );
  if (busy) return true;

  const prefix = `${isFlush ? PRE_COMPACT_FLUSH_PREFIX : IDLE_COMPACT_PREFIX}${command.threadId}:`;
  const targetRunId = command.messageId.slice(prefix.length);
  const expectedRunId = isCompact
    ? targetRunId.replace(IDLE_COMPACT_RETRY_SUFFIX, "")
    : targetRunId;
  const latestRun = projection.runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<OrchestrationV2Run | undefined>(
      (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
      undefined,
    );
  return latestRun === undefined || latestRun.id !== expectedRunId;
};

/**
 * Decides whether a due idle compaction dispatches a silent pre-compaction memory flush first
 * (for a Bot thread that has not flushed in this idle spell and still has enough cache margin)
 * or proceeds directly to `/compact`.
 */
export const nukoCompactionCommand = (input: {
  readonly thread: Pick<OrchestrationV2AppThread, "id" | "botConfig" | "lineage">;
  readonly runId: RunId;
  readonly latestUserMessage?:
    | {
        readonly id: string;
        readonly text: string;
        readonly createdBy: string;
        readonly creationSource: string;
      }
    | undefined;
  readonly windowEndMs: number;
  readonly nowMs: number;
  readonly alreadyFlushed: boolean;
  /** A retry after an earlier `/compact` for this run was dropped or cancelled unstarted. */
  readonly attempt?: number | undefined;
}) => {
  const alreadyFlushMessage =
    input.latestUserMessage !== undefined &&
    isServerPreCompactionFlushMessage(input.latestUserMessage);
  const shouldFlush =
    nukoIsBot(input.thread, true) &&
    !input.alreadyFlushed &&
    !alreadyFlushMessage &&
    input.windowEndMs - input.nowMs >= NUKO_PRE_COMPACTION_MIN_MARGIN_MS;
  if (shouldFlush) {
    return {
      kind: "flush" as const,
      command: {
        type: "message.dispatch" as const,
        commandId: CommandId.make(
          `server:${PRE_COMPACT_FLUSH_PREFIX}${input.thread.id}:${input.runId}`,
        ),
        messageId: MessageId.make(`${PRE_COMPACT_FLUSH_PREFIX}${input.thread.id}:${input.runId}`),
        threadId: input.thread.id,
        text: nukoPreCompactionFlushText(input.thread.id),
        attachments: [],
        createdBy: "agent" as const,
        creationSource: "server" as const,
        nukoCacheWindowEndMs: input.windowEndMs,
        dispatchMode: { type: "start_immediately" as const },
      },
    };
  }
  const compactId = `${IDLE_COMPACT_PREFIX}${input.thread.id}:${input.runId}${
    (input.attempt ?? 0) > 0 ? `:retry-${input.attempt}` : ""
  }`;
  return {
    kind: "compact" as const,
    command: {
      type: "message.dispatch" as const,
      // One compaction per completed run, even across duplicate events.
      commandId: CommandId.make(`server:${compactId}`),
      messageId: MessageId.make(compactId),
      threadId: input.thread.id,
      text: IDLE_COMPACTION_TEXT,
      attachments: [],
      createdBy: "agent" as const,
      creationSource: "server" as const,
      idleCompaction: "beforeCacheExpires" as const,
      nukoCacheWindowEndMs: input.windowEndMs,
      dispatchMode: { type: "start_immediately" as const },
    },
  };
};

type BotRunKind = "normal" | "wake" | "flush";

const classifyBotRun = Effect.fn("Nuko.classifyBotRun")(
  function* (
    projections: Pick<
      ProjectionStore.ProjectionStoreV2["Service"],
      "getThread" | "getThreadRecords"
    >,
    threadId: ThreadId,
    run: { readonly id: RunId; readonly userMessageId: MessageId },
  ) {
    if (!nukoIsBot(yield* projections.getThread(threadId), true)) return "normal" as BotRunKind;
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageRunIds: [run.id],
      messageRoles: ["user"],
    });
    const message = messages.find((candidate) => candidate.id === run.userMessageId);
    if (message === undefined) return "normal" as BotRunKind;
    if (isServerPreCompactionFlushMessage(message)) return "flush" as BotRunKind;
    if (message.creationSource === "server" && message.notification !== undefined)
      return "wake" as BotRunKind;
    return "normal" as BotRunKind;
  },
  Effect.orElseSucceed((): BotRunKind => "normal"),
);

interface CompactionWindow {
  readonly runId: RunId;
  readonly startMs: number;
  readonly endMs: number;
  readonly hasNativeBackgroundWork: boolean;
}

interface ThreadCompactionState {
  deadlineMs?: number | undefined;
  lastKnownEndMs?: number | undefined;
  flushedForSpell: boolean;
  pendingFlushMessageId?: MessageId | undefined;
  preFlushRunId?: RunId | undefined;
  /** The normal user run that opened this idle spell; a newer normal run resets saved deadlines. */
  spellRunId?: RunId | undefined;
}

interface CompactionStateRow {
  readonly thread_id: string;
  readonly deadline_ms: number | null;
  readonly last_known_end_ms: number | null;
  readonly flushed_for_spell: number;
  readonly pending_flush_message_id: string | null;
  readonly pre_flush_run_id: string | null;
  readonly spell_run_id: string | null;
}

/** Grace period past `deadline_ms` (when `last_known_end_ms` is absent) before pruning a stale row. */
export const NUKO_COMPACTION_EXPIRED_DEADLINE_GRACE_MS = 5 * 60_000;

/** Minimum interval between automatic in-process expired-row sweeps. */
const NUKO_COMPACTION_PRUNE_INTERVAL_MS = 15 * 60_000;

export interface CompactionStateExpirationCheck {
  readonly deadlineMs?: number | null | undefined;
  readonly lastKnownEndMs?: number | null | undefined;
  readonly flushedForSpell?: boolean | undefined;
  readonly pendingFlushMessageId?: string | null | undefined;
  readonly preFlushRunId?: string | null | undefined;
  readonly spellRunId?: string | null | undefined;
}

/**
 * Pure predicate deciding whether a `nuko_compaction_state` row has expired and can be safely
 * pruned. Rows with an in-flight `pendingFlushMessageId` are never pruned.
 */
export function isCompactionStateExpired(
  state: CompactionStateExpirationCheck,
  nowMs: number,
  graceMs = NUKO_COMPACTION_EXPIRED_DEADLINE_GRACE_MS,
): boolean {
  if (!Number.isFinite(nowMs)) return false;
  if (state.pendingFlushMessageId != null && state.pendingFlushMessageId !== "") return false;
  const safeGraceMs = Number.isFinite(graceMs) && graceMs >= 0 ? graceMs : 0;
  if (state.lastKnownEndMs != null) {
    return state.lastKnownEndMs <= nowMs;
  }
  if (state.deadlineMs != null) {
    return state.deadlineMs <= nowMs - safeGraceMs;
  }
  return (
    state.flushedForSpell !== true &&
    (state.preFlushRunId == null || state.preFlushRunId === "") &&
    (state.spellRunId == null || state.spellRunId === "")
  );
}

export interface PruneCompactionStateResult {
  readonly prunedThreadIds: ReadonlyArray<ThreadId>;
  readonly prunedCount: number;
}

/**
 * Deterministically prunes expired rows from `nuko_compaction_state` (expired `last_known_end_ms`,
 * deadline-only rows past `graceMs`, and empty shell rows), never pruning rows with a pending flush.
 */
export const pruneExpiredCompactionStateRows = Effect.fn("Nuko.pruneExpiredCompactionStateRows")(
  function* (
    sql: SqlClient.SqlClient,
    nowMs: number,
    options?: { readonly graceMs?: number | undefined },
  ) {
    if (!Number.isFinite(nowMs)) {
      return { prunedThreadIds: [], prunedCount: 0 };
    }
    yield* ensureCompactionStateTable(sql);
    const rawGraceMs = options?.graceMs ?? NUKO_COMPACTION_EXPIRED_DEADLINE_GRACE_MS;
    const graceMs = Number.isFinite(rawGraceMs) && rawGraceMs >= 0 ? Math.floor(rawGraceMs) : 0;
    const deadlineCutoffMs = nowMs - graceMs;

    const deletedRows = yield* sql<{ readonly thread_id: string }>`
      DELETE FROM nuko_compaction_state
      WHERE pending_flush_message_id IS NULL
        AND (
          (last_known_end_ms IS NOT NULL AND last_known_end_ms <= ${nowMs})
          OR (last_known_end_ms IS NULL AND deadline_ms IS NOT NULL AND deadline_ms <= ${deadlineCutoffMs})
          OR (
            last_known_end_ms IS NULL
            AND deadline_ms IS NULL
            AND flushed_for_spell = 0
            AND pre_flush_run_id IS NULL
            AND spell_run_id IS NULL
          )
        )
      RETURNING thread_id
    `;

    const prunedThreadIds = deletedRows.map((row) => row.thread_id as ThreadId);
    return { prunedThreadIds, prunedCount: prunedThreadIds.length };
  },
);

export const ensureCompactionStateTable = Effect.fn("Nuko.ensureCompactionStateTable")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_compaction_state (
      thread_id TEXT PRIMARY KEY,
      deadline_ms INTEGER,
      last_known_end_ms INTEGER,
      flushed_for_spell INTEGER NOT NULL DEFAULT 0,
      pending_flush_message_id TEXT,
      pre_flush_run_id TEXT,
      spell_run_id TEXT
    )
  `;
  const cols = new Set(
    (yield* sql<{ name: string }>`PRAGMA table_info(nuko_compaction_state)`).map((c) => c.name),
  );
  if (!cols.has("spell_run_id")) {
    yield* sql.unsafe("ALTER TABLE nuko_compaction_state ADD COLUMN spell_run_id TEXT");
  }
});

const isPostFlushFallbackSafe = (records: IdleCompactionRecords, nowMs: number) => {
  const {
    thread,
    runs,
    messages,
    providerThreads,
    providerTurns,
    runtimeRequests,
    turnItems,
    contextTransfers,
  } = records;
  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  if (isSettledOrSnoozed(thread, nowMs)) return null;
  if (!isListedThreadLineage(thread.lineage)) return null;
  const latestRun = runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );
  if (
    latestRun === null ||
    (latestRun.status !== "completed" &&
      latestRun.status !== "failed" &&
      latestRun.status !== "cancelled" &&
      latestRun.status !== "interrupted")
  ) {
    return null;
  }
  const latestMessage = messages.find((candidate) => candidate.id === latestRun.userMessageId);
  if (latestMessage === undefined || !isServerPreCompactionFlushMessage(latestMessage)) return null;
  const ownerWaits =
    latestRun.status !== "completed" &&
    messages.some((message) => message.runId === latestRun.id && nukoIsOwnerMessage(message));
  if (ownerWaits) return null;
  if (
    runtimeRequests.some((request) => request.status === "pending") ||
    contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending",
    ) ||
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems: turnItems.filter(
        (item) => item.type !== "subagent" || item.origin !== "app_owned",
      ),
      activeProviderThreadId: thread.activeProviderThreadId,
    }).length > 0
  ) {
    return null;
  }
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  if (
    providerThread?.driver !== "claudeAgent" ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId ||
    latestRun.modelSelection.model !== thread.modelSelection.model
  ) {
    return null;
  }
  const usages = providerTurns
    .filter((turn) => turn.providerThreadId === providerThread.id && turn.tokenUsage !== undefined)
    .map((turn) => turn.tokenUsage!)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  if ((usages[0]?.usedTokens ?? 0) < NUKO_BOT_IDLE_COMPACTION_MIN_TOKENS) return null;
  return latestRun;
};

export const nukoPostFlushFallbackSafe = isPostFlushFallbackSafe;

/**
 * Encapsulates Nuko's Bot idle-compaction lifecycle (kept wake deadlines, once-per-idle-spell
 * pre-compaction flush, and fallback to `/compact` when a flush fails or omits cache expiry)
 * backed by `nuko_compaction_state` when SQLite is present so restarts do not strand compaction.
 */
function makeNukoCompactionState(
  outbox: EffectOutbox.EffectOutboxV2Shape,
  sql?: SqlClient.SqlClient,
  initial?: ReadonlyMap<ThreadId, ThreadCompactionState>,
) {
  const states = new Map<ThreadId, ThreadCompactionState>(initial);
  let lastPrunedAtMs = Number.NEGATIVE_INFINITY;

  const pruneExpired = Effect.fn("Nuko.pruneExpiredCompactionState")(function* (
    nowMs: number,
    options?: { readonly graceMs?: number | undefined },
  ): Effect.fn.Return<PruneCompactionStateResult> {
    const graceMs = options?.graceMs ?? NUKO_COMPACTION_EXPIRED_DEADLINE_GRACE_MS;
    const prunedSet = new Set<ThreadId>();
    for (const [threadId, state] of states) {
      if (isCompactionStateExpired(state, nowMs, graceMs)) {
        states.delete(threadId);
        prunedSet.add(threadId);
      }
    }
    if (sql !== undefined) {
      const sqlPruned = yield* pruneExpiredCompactionStateRows(sql, nowMs, { graceMs }).pipe(
        Effect.orElseSucceed((): PruneCompactionStateResult => ({
          prunedThreadIds: [],
          prunedCount: 0,
        })),
      );
      for (const id of sqlPruned.prunedThreadIds) {
        const current = states.get(id);
        if (current !== undefined) {
          if (!isCompactionStateExpired(current, nowMs, graceMs)) {
            yield* persist(id, current);
            continue;
          }
          states.delete(id);
        }
        prunedSet.add(id);
      }
    }
    lastPrunedAtMs = nowMs;
    const prunedThreadIds = [...prunedSet];
    return { prunedThreadIds, prunedCount: prunedThreadIds.length };
  });

  const maybePruneExpired = (nowMs: number): Effect.Effect<void> => {
    if (!Number.isFinite(nowMs) || nowMs - lastPrunedAtMs < NUKO_COMPACTION_PRUNE_INTERVAL_MS) {
      return Effect.void;
    }
    return pruneExpired(nowMs).pipe(Effect.asVoid, Effect.ignore);
  };

  const getOrCreate = (threadId: ThreadId): ThreadCompactionState => {
    let state = states.get(threadId);
    if (state === undefined) {
      state = { flushedForSpell: false };
      states.set(threadId, state);
    }
    return state;
  };

  const persist = (threadId: ThreadId, state: ThreadCompactionState) =>
    sql === undefined
      ? Effect.void
      : sql`
          INSERT INTO nuko_compaction_state (
            thread_id,
            deadline_ms,
            last_known_end_ms,
            flushed_for_spell,
            pending_flush_message_id,
            pre_flush_run_id,
            spell_run_id
          ) VALUES (
            ${threadId},
            ${state.deadlineMs ?? null},
            ${state.lastKnownEndMs ?? null},
            ${state.flushedForSpell ? 1 : 0},
            ${state.pendingFlushMessageId ?? null},
            ${state.preFlushRunId ?? null},
            ${state.spellRunId ?? null}
          )
          ON CONFLICT (thread_id) DO UPDATE SET
            deadline_ms = excluded.deadline_ms,
            last_known_end_ms = excluded.last_known_end_ms,
            flushed_for_spell = excluded.flushed_for_spell,
            pending_flush_message_id = excluded.pending_flush_message_id,
            pre_flush_run_id = excluded.pre_flush_run_id,
            spell_run_id = excluded.spell_run_id
        `.pipe(Effect.asVoid, Effect.ignore);

  const clear = (threadId: ThreadId) => {
    states.delete(threadId);
    return sql === undefined
      ? Effect.void
      : sql`DELETE FROM nuko_compaction_state WHERE thread_id = ${threadId}`.pipe(
          Effect.asVoid,
          Effect.ignore,
        );
  };

  const latestSpellOpeningRunId = (threadId: ThreadId) =>
    sql === undefined
      ? Effect.succeed<RunId | null>(null)
      : sql<{ readonly run_id: string }>`
          SELECT r.run_id
          FROM orchestration_v2_projection_runs r
          JOIN orchestration_v2_projection_messages m
            ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
          WHERE r.thread_id = ${threadId}
            AND (
              r.status = 'completed'
              -- A /compact that reached Claude ends the spell even when it failed or was stopped.
              OR (
                m.message_id LIKE 'idle-compact:%'
                AND r.status IN ('failed', 'interrupted', 'cancelled')
                AND json_extract(r.payload_json, '$.startedAt') IS NOT NULL
              )
            )
            AND NOT (
              json_extract(m.payload_json, '$.creationSource') = 'server'
              AND (
                json_extract(m.payload_json, '$.notification') IS NOT NULL
                OR m.message_id LIKE 'pre-compact-flush:%'
              )
            )
          ORDER BY r.ordinal DESC
          LIMIT 1
        `.pipe(
          Effect.map((rows) => (rows[0]?.run_id === undefined ? null : (rows[0].run_id as RunId))),
          Effect.orElseSucceed(() => null),
        );

  return {
    /**
     * Waits out the run's turn-end checkpoint capture and reports whether it waited. Until that
     * capture settles the orchestrator treats the finished run as unfinished and drops the
     * dispatch, and the receipt it keeps under the run's command id makes every retry a no-op.
     */
    awaitCheckpointCapture(runId: RunId): Effect.Effect<boolean> {
      // The id RunExecutionService gives a run's turn-end capture.
      const effectId = `effect:checkpoint.capture:${runId}`;
      return outbox.get(effectId).pipe(
        Effect.flatMap((effect) =>
          Option.exists(effect, ({ status }) => status === "pending" || status === "running")
            ? outbox.awaitSettled(effectId).pipe(Effect.as(true))
            : Effect.succeed(false),
        ),
        Effect.orElseSucceed(() => false),
      );
    },

    /** Keeps the last known cache expiry for Bots and recovers post-flush `/compact` while warm. */
    resolveWindow(
      records: IdleCompactionRecords,
      nowMs: number,
      upstreamWindow: CompactionWindow | null,
    ): Effect.Effect<CompactionWindow | null> {
      const threadId = records.thread.id;
      if (!nukoIsBot(records.thread, true)) {
        return maybePruneExpired(nowMs).pipe(Effect.as(upstreamWindow));
      }
      return Effect.gen(function* () {
        yield* maybePruneExpired(nowMs);
        const latestRun = records.runs
          .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
          .reduce<(typeof records.runs)[number] | undefined>(
            (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
            undefined,
          );
        const latestMessage = records.messages.find(
          (candidate) => candidate.id === latestRun?.userMessageId,
        );
        const latestIsFlush =
          latestMessage !== undefined && isServerPreCompactionFlushMessage(latestMessage);
        const latestIsWake =
          latestMessage !== undefined &&
          latestMessage.creationSource === "server" &&
          latestMessage.notification !== undefined;

        const observedNormalRunId =
          latestRun !== undefined && !latestIsWake && !latestIsFlush
            ? latestRun.id
            : yield* latestSpellOpeningRunId(threadId);

        if (upstreamWindow !== null) {
          const existing = states.get(threadId);
          // A newer regular user turn opens a fresh idle spell even if a wake followed it before
          // shutdown or an earlier timer took over the newer run.
          if (
            observedNormalRunId !== null &&
            existing !== undefined &&
            existing.spellRunId !== observedNormalRunId
          ) {
            const fresh: ThreadCompactionState = {
              flushedForSpell: false,
              lastKnownEndMs: upstreamWindow.endMs,
              spellRunId: observedNormalRunId,
            };
            states.set(threadId, fresh);
            yield* persist(threadId, fresh);
            return upstreamWindow;
          }
          const entry = getOrCreate(threadId);
          entry.lastKnownEndMs = upstreamWindow.endMs;
          if (observedNormalRunId !== null && entry.spellRunId === undefined) {
            entry.spellRunId = observedNormalRunId;
          }
          if (latestIsFlush) {
            entry.flushedForSpell = true;
          }
          yield* persist(threadId, entry);
          return upstreamWindow;
        }
        const state = states.get(threadId);
        if (state === undefined || state.lastKnownEndMs === undefined) {
          return null;
        }
        if (!state.flushedForSpell && !latestIsFlush) {
          return null;
        }
        if (nowMs >= state.lastKnownEndMs) {
          yield* clear(threadId);
          return null;
        }
        const flushRun = isPostFlushFallbackSafe(records, nowMs);
        if (flushRun === null) return null;
        return {
          runId: flushRun.id,
          startMs: state.deadlineMs ?? nowMs,
          endMs: state.lastKnownEndMs,
          hasNativeBackgroundWork: false,
        };
      });
    },

    /** Records and returns the earliest deadline kept across wake, flush, and restart recovery. */
    keepDeadline(
      threadId: ThreadId,
      inheritedDeadlineMs: number | undefined,
      windowStartMs: number,
    ): Effect.Effect<number> {
      const existing = states.get(threadId);
      // If `resolveWindow` just started a fresh spell (deadlineMs === undefined with spellRunId set),
      // do not let a stale local inheritedDeadlineMs from a taken-over timer overwrite the fresh spell.
      const effectiveInherited =
        existing !== undefined &&
        existing.deadlineMs === undefined &&
        existing.spellRunId !== undefined
          ? undefined
          : (inheritedDeadlineMs ?? existing?.deadlineMs);
      const deadlineMs = Math.min(effectiveInherited ?? windowStartMs, windowStartMs);
      const entry = getOrCreate(threadId);
      entry.deadlineMs = deadlineMs;
      return persist(threadId, entry).pipe(
        Effect.andThen(Clock.currentTimeMillis),
        Effect.flatMap((nowMs) => maybePruneExpired(nowMs)),
        Effect.as(deadlineMs),
      );
    },

    /** Deterministically prunes expired deadline/cache rows from both memory and SQLite. */
    pruneExpired,

    /**
     * Chooses flush vs `/compact`, dispatches it, and updates persisted state in crash-safe order:
     * pre-dispatch persists cache expiry with `flushedForSpell = false` so a crash before commit
     * never skips the flush; if a flush command replays an old receipt (e.g. an unstarted flush
     * was cancelled on restart), falls through immediately to `/compact`.
     */
    dispatchNext<E, R>(
      dispatch: (
        command: ReturnType<typeof nukoCompactionCommand>["command"],
      ) => Effect.Effect<unknown, E, R>,
      records: IdleCompactionRecords,
      runId: RunId,
      window: CompactionWindow,
      nowMs: number,
    ): Effect.Effect<ReturnType<typeof nukoCompactionCommand>["command"], E, R> {
      const threadId = records.thread.id;
      const state = states.get(threadId);
      const latestRun = records.runs.find((candidate) => candidate.id === runId);
      const latestMessage = records.messages.find(
        (candidate) => candidate.id === latestRun?.userMessageId,
      );
      const expectedFlushMsgId = MessageId.make(`${PRE_COMPACT_FLUSH_PREFIX}${threadId}:${runId}`);
      const alreadyAttemptedForRun =
        records.runs.some((candidate) => candidate.userMessageId === expectedFlushMsgId) ||
        records.messages.some((candidate) => candidate.id === expectedFlushMsgId);
      const next = nukoCompactionCommand({
        thread: records.thread,
        runId,
        latestUserMessage: latestMessage,
        windowEndMs: window.endMs,
        nowMs,
        alreadyFlushed: state?.flushedForSpell === true || alreadyAttemptedForRun,
      });
      const wasDroppedAsMetadataOnly = (result: unknown): boolean => {
        if (result === null || typeof result !== "object" || !("storedEvents" in result)) {
          return false;
        }
        const stored = (
          result as {
            readonly storedEvents?: ReadonlyArray<{ readonly event?: { readonly type?: string } }>;
          }
        ).storedEvents;
        if (!Array.isArray(stored) || stored.length === 0) return false;
        return !stored.some(
          (item) => item.event?.type === "run.created" || item.event?.type === "message.created",
        );
      };
      const wasReplayed = (result: unknown): boolean =>
        result !== null &&
        typeof result === "object" &&
        (result as { readonly replayed?: boolean }).replayed === true;
      // Dispatch runs only while this run is the latest started one, so a replayed receipt is an
      // attempt that never reached Claude (dropped as busy, or cancelled unstarted by restart
      // recovery). Send the next attempt; the orchestrator still drops it if the thread is busy.
      const dispatchCompact = (
        attempt: number,
      ): Effect.Effect<ReturnType<typeof nukoCompactionCommand>["command"], E, R> => {
        const compact = nukoCompactionCommand({
          thread: records.thread,
          runId,
          latestUserMessage: latestMessage,
          windowEndMs: window.endMs,
          nowMs,
          alreadyFlushed: true,
          attempt,
        });
        // A Bot keeps its spell's state until the `/compact` turn completes (a normal run, which
        // clears it): restart recovery may cancel that turn unstarted, and a flush that reported
        // no cache expiry leaves the saved window as the only way to send it again.
        const settle = (result: unknown) =>
          wasDroppedAsMetadataOnly(result) || nukoIsBot(records.thread, true)
            ? Effect.void
            : clear(threadId);
        return dispatch(compact.command).pipe(
          Effect.flatMap((result) =>
            wasReplayed(result) && attempt + 1 < NUKO_IDLE_COMPACT_MAX_ATTEMPTS
              ? dispatchCompact(attempt + 1)
              : settle(result).pipe(Effect.as(compact.command)),
          ),
        );
      };

      if (next.kind === "flush") {
        const previous = state === undefined ? undefined : { ...state };
        const entry = getOrCreate(threadId);
        entry.flushedForSpell = false;
        entry.pendingFlushMessageId = next.command.messageId;
        entry.preFlushRunId = runId;
        entry.lastKnownEndMs = window.endMs;
        entry.deadlineMs = entry.deadlineMs ?? window.startMs;
        const revertFlush = Effect.suspend(() => {
          if (previous === undefined) return clear(threadId);
          states.set(threadId, previous);
          return persist(threadId, previous);
        });
        return persist(threadId, entry).pipe(
          Effect.andThen(dispatch(next.command)),
          Effect.tapError(() => revertFlush),
          Effect.flatMap((result) => {
            if (wasReplayed(result)) {
              // The flush command was already committed before a restart cancelled it unstarted:
              // proceed straight to /compact while the prompt cache is still warm.
              entry.flushedForSpell = true;
              return persist(threadId, entry).pipe(Effect.andThen(dispatchCompact(0)));
            }
            if (wasDroppedAsMetadataOnly(result)) {
              return revertFlush.pipe(Effect.as(next.command));
            }
            entry.flushedForSpell = true;
            return persist(threadId, entry).pipe(Effect.as(next.command));
          }),
        );
      }
      return dispatchCompact(0);
    },

    /** Handles `run.updated` domain events: keeps wake deadlines and rearms `/compact` after any flush outcome. */
    handleRunEvent<E, R>(
      projections: Pick<
        ProjectionStore.ProjectionStoreV2["Service"],
        "getThread" | "getThreadRecords"
      >,
      event: OrchestrationV2DomainEvent,
      arm: (
        threadId: ThreadId,
        runId: RunId,
        inheritedDeadlineMs: number | undefined,
      ) => Effect.Effect<void, E, R>,
    ): Effect.Effect<void, E, R> {
      if (event.type !== "run.updated") return Effect.void;
      const run = event.payload;
      if (run.status === "completed") {
        return classifyBotRun(projections, event.threadId, run).pipe(
          Effect.flatMap((kind) => {
            if (kind === "normal") {
              return clear(event.threadId).pipe(
                Effect.andThen(arm(event.threadId, run.id, undefined)),
              );
            }
            const state = getOrCreate(event.threadId);
            if (kind === "flush") {
              state.flushedForSpell = true;
              state.pendingFlushMessageId = undefined;
            }
            return persist(event.threadId, state).pipe(
              Effect.andThen(arm(event.threadId, run.id, state.deadlineMs)),
            );
          }),
        );
      }
      if (run.status === "failed" || run.status === "cancelled" || run.status === "interrupted") {
        const state = states.get(event.threadId);
        const matchesPending =
          state?.pendingFlushMessageId !== undefined &&
          run.userMessageId === state.pendingFlushMessageId;
        return (
          matchesPending
            ? Effect.succeed<BotRunKind>("flush")
            : state?.flushedForSpell === true
              ? classifyBotRun(projections, event.threadId, run)
              : Effect.succeed<BotRunKind>("normal")
        ).pipe(
          Effect.flatMap((kind) => {
            if (kind !== "flush") return Effect.void;
            const entry = getOrCreate(event.threadId);
            entry.flushedForSpell = true;
            entry.pendingFlushMessageId = undefined;
            const targetRunId =
              run.status === "cancelled" && run.startedAt === null
                ? (entry.preFlushRunId ?? run.id)
                : run.id;
            return persist(event.threadId, entry).pipe(
              Effect.andThen(arm(event.threadId, targetRunId, entry.deadlineMs)),
            );
          }),
        );
      }
      return Effect.void;
    },
  };
}

/** Loads persisted Bot compaction state from SQLite (if available) for `IdleCompactionService`. */
export const loadNukoCompactionState = Effect.gen(function* () {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(sqlOpt)) return makeNukoCompactionState(outbox);
  const sql = sqlOpt.value;
  yield* ensureCompactionStateTable(sql).pipe(Effect.ignore);
  const nowMs = yield* Clock.currentTimeMillis;
  yield* pruneExpiredCompactionStateRows(sql, nowMs).pipe(Effect.ignore);
  const rows = yield* sql<CompactionStateRow>`SELECT * FROM nuko_compaction_state`.pipe(
    Effect.orElseSucceed(() => []),
  );
  const initial = new Map<ThreadId, ThreadCompactionState>();
  for (const row of rows) {
    initial.set(row.thread_id as ThreadId, {
      deadlineMs: row.deadline_ms ?? undefined,
      lastKnownEndMs: row.last_known_end_ms ?? undefined,
      flushedForSpell: row.flushed_for_spell === 1,
      pendingFlushMessageId:
        row.pending_flush_message_id === null
          ? undefined
          : MessageId.make(row.pending_flush_message_id),
      preFlushRunId: row.pre_flush_run_id === null ? undefined : (row.pre_flush_run_id as RunId),
      spellRunId: row.spell_run_id === null ? undefined : (row.spell_run_id as RunId),
    });
  }
  return makeNukoCompactionState(outbox, sql, initial);
});

export interface ActiveStateAnchorResult {
  readonly block: string | null;
  readonly counts: {
    readonly promises: number;
    readonly waits: number;
    readonly retiredRules: number;
    readonly forgetTombstones: number;
  };
}

const DEFAULT_ACTIVE_STATE_ANCHOR_MAX_CHARS = 1_600;

const sanitizeAnchorLine = (text: string, maxLen = 140): string =>
  maskSecretsIn(text).text.replace(/\s+/gu, " ").trim().slice(0, maxLen);

/**
 * Synthesizes a deterministic `[Active State Anchor]` from SQLite promises, check-backs waiting on a condition,
 * retired rules, and forget tombstones so commitments survive repeated compactions.
 */
export const buildActiveStateAnchor = Effect.fn("Nuko.buildActiveStateAnchor")(function* (
  sql: SqlClient.SqlClient | undefined,
  botThreadId: ThreadId,
  options?: {
    readonly maxChars?: number | undefined;
    readonly nowMs?: number | undefined;
  },
): Effect.fn.Return<ActiveStateAnchorResult> {
  const nowMs = options?.nowMs ?? (yield* Clock.currentTimeMillis);
  const maxChars = Math.max(
    320,
    Math.min(4_000, options?.maxChars ?? DEFAULT_ACTIVE_STATE_ANCHOR_MAX_CHARS),
  );

  const safeQuery = <T extends object, E>(effect: Effect.Effect<ReadonlyArray<T>, E>) =>
    effect.pipe(Effect.orElseSucceed((): ReadonlyArray<T> => []));

  const promises =
    sql === undefined
      ? []
      : yield* safeQuery(
          // Ensured first: on a first start after an upgrade it renames the table from before.
          ensurePromisesTable(sql).pipe(
            Effect.andThen(
              sql<{ readonly text: string; readonly who: string; readonly due: string | null }>`
                SELECT text, who, due FROM nuko_owner_promises
                WHERE state = 'open' AND bot_thread_id = ${botThreadId}
                ORDER BY COALESCE(due, made_at) ASC
                LIMIT 8
              `,
            ),
          ),
        );

  const waits =
    sql === undefined
      ? []
      : yield* safeQuery(
          sql<{ readonly note: string; readonly run_at: string }>`
            SELECT note, run_at FROM nuko_check_backs
            WHERE bot_thread_id = ${botThreadId} AND state = 'scheduled' AND until_json IS NOT NULL
            UNION ALL
            SELECT note, run_at FROM nuko_thread_reminders
            WHERE bot_thread_id = ${botThreadId} AND state = 'scheduled' AND until_json IS NOT NULL
            ORDER BY run_at ASC
            LIMIT 8
          `,
        );

  const retiredRules =
    sql === undefined
      ? []
      : yield* safeQuery(
          sql<{ readonly text: string; readonly tombstone_reason: string | null }>`
            SELECT text, tombstone_reason FROM nuko_attested_rules
            WHERE status = 'tombstoned' AND (scope = 'shared' OR bot_thread_id = ${botThreadId})
            ORDER BY updated_at_ms DESC
            LIMIT 8
          `,
        );

  const forgetRules = yield* loadActiveControlRulesReadOnly(sql, botThreadId, {
    modes: ["forget"],
    nowMs,
  }).pipe(Effect.orElseSucceed(() => []));

  const counts = {
    promises: promises.length,
    waits: waits.length,
    retiredRules: retiredRules.length,
    forgetTombstones: forgetRules.length,
  };

  if (
    counts.promises === 0 &&
    counts.waits === 0 &&
    counts.retiredRules === 0 &&
    counts.forgetTombstones === 0
  ) {
    return { block: null, counts };
  }

  const sections: string[] = [];
  if (promises.length > 0) {
    sections.push(
      `Open promises (${promises.length}): ${promises
        .map(
          (p) =>
            `"${sanitizeAnchorLine(p.text, 90)}" (to ${sanitizeAnchorLine(p.who, 30)}${
              p.due ? `, due ${p.due}` : ""
            })`,
        )
        .join("; ")}`,
    );
  }
  if (waits.length > 0) {
    sections.push(
      `Check-backs waiting on a condition (${waits.length}): ${waits
        .map((w) => `"${sanitizeAnchorLine(w.note, 120)}" (deadline ${w.run_at})`)
        .join("; ")}`,
    );
  }
  if (retiredRules.length > 0) {
    sections.push(
      `Retired rules (never re-introduce): ${retiredRules
        .map((r) => `"${sanitizeAnchorLine(r.text, 90)}"`)
        .join("; ")}`,
    );
  }
  if (forgetRules.length > 0) {
    const forgetCues = forgetRules
      .slice(0, 8)
      .map((r) => factWords(stripMemoryEnvelope(r.rawClaim)).slice(0, 4).join(" ") || r.id)
      .join("; ");
    sections.push(`Forgotten topics (do not re-surface): ${forgetCues}`);
  }

  const header = "[Active State Anchor (authoritative SQLite state; survives compaction)]\n";
  const footer = "[End of Active State Anchor]";
  let body = "";
  for (const line of sections) {
    const candidate = `${line}\n`;
    if (header.length + body.length + candidate.length + footer.length > maxChars) {
      const rem = maxChars - header.length - body.length - footer.length - 2;
      if (rem > 24) body += `${line.slice(0, rem)}…\n`;
      break;
    }
    body += candidate;
  }

  return {
    block: body === "" ? null : `${header}${body}${footer}`,
    counts,
  };
});

/** Convenience wrapper returning the formatted `[Active State Anchor]` block (or `null` if empty). */
export const nukoBotPostCompactionAnchorText = (
  sql: SqlClient.SqlClient | undefined,
  botThreadId: ThreadId,
  options?: { readonly maxChars?: number | undefined },
): Effect.Effect<string | null> =>
  buildActiveStateAnchor(sql, botThreadId, options).pipe(Effect.map((res) => res.block));
