// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses SHA-256 for deterministic APNs collapse IDs.
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  type EnvironmentId,
  type NukoBotChatLine,
  nukoBotMessageKind,
  nukoBotMessageListOnly,
  nukoBotMessageUrgent,
  nukoIsBot,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadShell,
  type RunId,
  type ThreadBotConfig,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import {
  sentMessageFromToolItem,
  sentPushedFromToolItem,
  sentUrgentFromToolItem,
} from "@t3tools/shared/toolOutput";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type { NukoBotChat } from "../botChat/BotChatService.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import type {
  buildNukoPushDelivery,
  NukoPushCurrentItem,
  NukoPushEventDelivery,
} from "../push/events.ts";
import {
  nukoLoadRunHumanReplies,
  nukoMessaged,
  nukoMessagedKind,
  nukoOpeningSend,
  nukoRunChat,
  nukoStoredPreview,
} from "./messagedKind.ts";

export type NukoUserDeliveryKind = "turn_reply" | "send_to_user" | "question";

export interface NukoUserDeliveryRow {
  readonly deliveryId: string;
  readonly threadId: ThreadId;
  readonly kind: NukoUserDeliveryKind;
  readonly runId: RunId | null;
  readonly sourceId: string;
  readonly occurredAt: string;
  readonly threadDeliveredAt: string | null;
  readonly pushDeliveredAt: string | null;
  readonly pushedTokensJson: string;
  readonly attempts: number;
  readonly nextRetryAt: number;
  readonly lastError: string | null;
}

/** Catch-up retries keep trying for up to 24 hours so server restarts/outages never drop alerts. */
const NUKO_USER_DELIVERY_CATCHUP_TTL_MS = 24 * 60 * 60_000;
/** APNs expiration window per individual push attempt. */
const APNS_ATTEMPT_LIFETIME_MS = 5 * 60_000;
const FIRST_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 60_000;
const CONFIRMED_RETENTION_MS = 7 * 24 * 60 * 60_000;

export const turnReplyDeliveryId = (threadId: ThreadId, runId: RunId): string =>
  `turn_reply:${threadId}:${runId}`;

const sendToUserDeliveryId = (threadId: ThreadId, turnItemId: TurnItemId): string =>
  `send_to_user:${threadId}:${turnItemId}`;

const questionDeliveryId = (threadId: ThreadId, questionId: string): string =>
  `question:${threadId}:${questionId}`;

export const ensureUserDeliveryOutboxTable = Effect.fn("NukoUserDeliveryOutbox.ensureTable")(
  function* (sql: SqlClient.SqlClient) {
    yield* sql`
      CREATE TABLE IF NOT EXISTS nuko_user_delivery_outbox (
        delivery_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        run_id TEXT,
        source_id TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        thread_delivered_at TEXT,
        push_delivered_at TEXT,
        pushed_tokens_json TEXT NOT NULL DEFAULT '[]',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS nuko_user_delivery_outbox_pending_idx
      ON nuko_user_delivery_outbox(next_retry_at)
      WHERE thread_delivered_at IS NULL OR push_delivered_at IS NULL
    `;
  },
);

/** Deterministic APNs collapse/dedup ID (`<= 64` ASCII bytes) for an outbox delivery. */
export const nukoOutboxPushCollapseId = (deliveryId: string): string =>
  `nuko-d:${NodeCrypto.createHash("sha256").update(deliveryId).digest("hex").slice(0, 48)}`;

const retryDelayMs = (attempts: number) =>
  Math.min(MAX_RETRY_DELAY_MS, FIRST_RETRY_DELAY_MS * 2 ** Math.min(attempts, 10));

const encodeTokens = (tokens: ReadonlySet<string>): string => JSON.stringify([...tokens]);

const parsePushedTokens = (raw: string): Set<string> => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((entry): entry is string => typeof entry === "string"));
    }
  } catch {
    // Ignore malformed JSON and treat as no tokens confirmed yet.
  }
  return new Set();
};

const isActiveLiveBot = (
  thread: OrchestrationV2ThreadShell | null,
): thread is OrchestrationV2ThreadShell & { readonly botConfig: ThreadBotConfig } =>
  thread !== null && thread.archivedAt === null && thread.deletedAt === null && nukoIsBot(thread);

/**
 * Stages Bot-to-user deliveries (`turn_reply` on run completion and `send_to_user` on tool
 * completion) inside the same SQLite transaction that commits the orchestration events.
 * Reads the projection before this batch applies so already-completed runs are not re-staged.
 */
export const nukoStageUserDeliveries = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) {
  const completedRuns: Array<{
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly occurredAt: string;
  }> = [];
  const sentItems: Array<{
    readonly threadId: ThreadId;
    readonly runId: RunId | null;
    readonly itemId: TurnItemId;
    readonly occurredAt: string;
  }> = [];

  for (const { event } of events) {
    if (
      event.type === "run.updated" &&
      event.payload.status === "completed" &&
      event.payload.startedAt !== null &&
      event.payload.completedAt !== null
    ) {
      completedRuns.push({
        threadId: event.threadId,
        runId: event.payload.id,
        occurredAt: DateTime.formatIso(event.payload.completedAt),
      });
    } else if (
      event.type === "turn-item.updated" &&
      event.payload.type === "dynamic_tool" &&
      event.payload.status === "completed" &&
      sentMessageFromToolItem({
        toolName: event.payload.toolName,
        output: event.payload.output,
      }) !== undefined
    ) {
      sentItems.push({
        threadId: event.threadId,
        runId: event.payload.runId,
        itemId: event.payload.id,
        occurredAt: DateTime.formatIso(event.payload.completedAt ?? event.payload.updatedAt),
      });
    }
  }
  if (completedRuns.length === 0 && sentItems.length === 0) return;

  const nowIso = DateTime.formatIso(yield* DateTime.now);
  let ensuredTable = false;
  const ensureTableOnce = Effect.gen(function* () {
    if (ensuredTable) return;
    yield* ensureUserDeliveryOutboxTable(sql);
    ensuredTable = true;
  });

  if (completedRuns.length > 0) {
    const runIds = completedRuns.map((entry) => entry.runId);
    const eligible = yield* sql<{ readonly runId: RunId; readonly threadId: ThreadId }>`
      SELECT run.run_id AS "runId", run.thread_id AS "threadId"
      FROM orchestration_v2_projection_runs AS run
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = run.thread_id
      WHERE run.run_id IN ${sql.in(runIds)}
        AND run.status <> 'completed'
        AND thread.deleted_at IS NULL
        AND thread.archived_at IS NULL
        AND json_extract(thread.payload_json, '$.botConfig.enabled') = 1
        AND json_extract(thread.payload_json, '$.botConfig.standbyOf') IS NULL
    `;
    const eligibleRunIds = new Set(eligible.map((row) => row.runId));
    if (eligibleRunIds.size > 0) {
      yield* ensureTableOnce;
      for (const entry of completedRuns) {
        if (!eligibleRunIds.has(entry.runId)) continue;
        const deliveryId = turnReplyDeliveryId(entry.threadId, entry.runId);
        yield* sql`
          INSERT OR IGNORE INTO nuko_user_delivery_outbox (
            delivery_id, thread_id, kind, run_id, source_id, occurred_at,
            thread_delivered_at, push_delivered_at, pushed_tokens_json,
            attempts, next_retry_at, last_error, created_at, updated_at
          ) VALUES (
            ${deliveryId}, ${entry.threadId}, 'turn_reply', ${entry.runId}, ${entry.runId},
            ${entry.occurredAt}, NULL, NULL, '[]', 0, 0, NULL, ${nowIso}, ${nowIso}
          )
        `;
      }
    }
  }
  if (sentItems.length > 0) {
    const threadIds = [...new Set(sentItems.map((entry) => entry.threadId))];
    const botThreads = yield* sql<{ readonly threadId: ThreadId }>`
      SELECT thread_id AS "threadId"
      FROM orchestration_v2_projection_threads
      WHERE thread_id IN ${sql.in(threadIds)}
        AND deleted_at IS NULL
        AND archived_at IS NULL
        AND json_extract(payload_json, '$.botConfig.enabled') = 1
        AND json_extract(payload_json, '$.botConfig.standbyOf') IS NULL
    `;
    const botThreadIds = new Set(botThreads.map((row) => row.threadId));
    if (botThreadIds.size > 0) {
      yield* ensureTableOnce;
      for (const entry of sentItems) {
        if (!botThreadIds.has(entry.threadId)) continue;
        const deliveryId = sendToUserDeliveryId(entry.threadId, entry.itemId);
        yield* sql`
          INSERT OR IGNORE INTO nuko_user_delivery_outbox (
            delivery_id, thread_id, kind, run_id, source_id, occurred_at,
            thread_delivered_at, push_delivered_at, pushed_tokens_json,
            attempts, next_retry_at, last_error, created_at, updated_at
          ) VALUES (
            ${deliveryId}, ${entry.threadId}, 'send_to_user', ${entry.runId}, ${entry.itemId},
            ${entry.occurredAt}, NULL, NULL, '[]', 0, 0, NULL, ${nowIso}, ${nowIso}
          )
        `;
      }
    }
  }
});

/**
 * Stages a newly announced question card for durable push delivery. Propagates SQL errors so
 * callers can commit question persistence and outbox staging in one transaction.
 */
export const stageQuestionUserDelivery = Effect.fn("NukoUserDeliveryOutbox.stageQuestion")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly botThreadId: ThreadId;
      readonly questionId: string;
      readonly createdAt: string;
    },
  ) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const deliveryId = questionDeliveryId(input.botThreadId, input.questionId);
    yield* sql`
      INSERT OR IGNORE INTO nuko_user_delivery_outbox (
        delivery_id, thread_id, kind, run_id, source_id, occurred_at,
        thread_delivered_at, push_delivered_at, pushed_tokens_json,
        attempts, next_retry_at, last_error, created_at, updated_at
      ) VALUES (
        ${deliveryId}, ${input.botThreadId}, 'question', NULL, ${input.questionId},
        ${input.createdAt}, ${nowIso}, NULL, '[]', 0, 0, NULL, ${nowIso}, ${nowIso}
      )
    `;
  },
);

export const pruneConfirmedUserDeliveries = Effect.fn("NukoUserDeliveryOutbox.prune")(function* (
  sql: SqlClient.SqlClient,
  nowMs: number,
) {
  const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
  const pushExpiryIso = DateTime.formatIso(
    DateTime.makeUnsafe(nowMs - NUKO_USER_DELIVERY_CATCHUP_TTL_MS),
  );
  // Expire push-pending rows past the catch-up window so servers without APNs never leave them in
  // the partial pending index forever.
  yield* sql`
    UPDATE nuko_user_delivery_outbox
    SET push_delivered_at = ${nowIso},
        last_error = CASE WHEN last_error LIKE 'apns_%' THEN last_error ELSE 'expired' END,
        updated_at = ${nowIso}
    WHERE thread_delivered_at IS NOT NULL
      AND push_delivered_at IS NULL
      AND occurred_at < ${pushExpiryIso}
  `;
  const cutoffIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs - CONFIRMED_RETENTION_MS));
  yield* sql`
    DELETE FROM nuko_user_delivery_outbox
    WHERE thread_delivered_at IS NOT NULL
      AND push_delivered_at IS NOT NULL
      AND updated_at < ${cutoffIso}
  `;
});

const selectPendingThreadDeliveries = (sql: SqlClient.SqlClient, nowMs: number) =>
  sql<NukoUserDeliveryRow>`
    SELECT
      delivery_id AS "deliveryId",
      thread_id AS "threadId",
      kind,
      run_id AS "runId",
      source_id AS "sourceId",
      occurred_at AS "occurredAt",
      thread_delivered_at AS "threadDeliveredAt",
      push_delivered_at AS "pushDeliveredAt",
      pushed_tokens_json AS "pushedTokensJson",
      attempts,
      next_retry_at AS "nextRetryAt",
      last_error AS "lastError"
    FROM nuko_user_delivery_outbox
    WHERE thread_delivered_at IS NULL AND next_retry_at <= ${nowMs}
    ORDER BY occurred_at ASC
    LIMIT 64
  `;

const selectPendingPushDeliveries = (sql: SqlClient.SqlClient, nowMs: number) =>
  sql<NukoUserDeliveryRow>`
    SELECT
      delivery_id AS "deliveryId",
      thread_id AS "threadId",
      kind,
      run_id AS "runId",
      source_id AS "sourceId",
      occurred_at AS "occurredAt",
      thread_delivered_at AS "threadDeliveredAt",
      push_delivered_at AS "pushDeliveredAt",
      pushed_tokens_json AS "pushedTokensJson",
      attempts,
      next_retry_at AS "nextRetryAt",
      last_error AS "lastError"
    FROM nuko_user_delivery_outbox
    WHERE thread_delivered_at IS NOT NULL
      AND push_delivered_at IS NULL
      AND next_retry_at <= ${nowMs}
    ORDER BY occurred_at ASC
    LIMIT 64
  `;

const markThreadDelivered = (
  sql: SqlClient.SqlClient,
  deliveryId: string,
  nowIso: string,
  alsoConfirmPush = false,
) =>
  alsoConfirmPush
    ? sql`
        UPDATE nuko_user_delivery_outbox
        SET thread_delivered_at = coalesce(thread_delivered_at, ${nowIso}),
            push_delivered_at = coalesce(push_delivered_at, ${nowIso}),
            attempts = 0,
            next_retry_at = 0,
            last_error = NULL,
            updated_at = ${nowIso}
        WHERE delivery_id = ${deliveryId}
      `
    : sql`
        UPDATE nuko_user_delivery_outbox
        SET thread_delivered_at = coalesce(thread_delivered_at, ${nowIso}),
            attempts = 0,
            next_retry_at = 0,
            last_error = NULL,
            updated_at = ${nowIso}
        WHERE delivery_id = ${deliveryId}
      `;

const recordDeliveryRetry = (
  sql: SqlClient.SqlClient,
  deliveryId: string,
  attempts: number,
  nowMs: number,
  nowIso: string,
  error: string,
) =>
  sql`
    UPDATE nuko_user_delivery_outbox
    SET attempts = ${attempts + 1},
        next_retry_at = ${nowMs + retryDelayMs(attempts)},
        last_error = ${error.slice(0, 500)},
        updated_at = ${nowIso}
    WHERE delivery_id = ${deliveryId}
  `;

const markPushDelivered = (
  sql: SqlClient.SqlClient,
  deliveryId: string,
  pushedTokens: ReadonlySet<string>,
  nowIso: string,
  lastError: string | null = null,
) =>
  sql`
    UPDATE nuko_user_delivery_outbox
    SET push_delivered_at = coalesce(push_delivered_at, ${nowIso}),
        pushed_tokens_json = ${JSON.stringify([...pushedTokens])},
        last_error = CASE
          WHEN last_error LIKE 'apns_%' AND coalesce(${lastError}, '') NOT LIKE 'apns_%'
            THEN last_error
          ELSE ${lastError}
        END,
        updated_at = ${nowIso}
    WHERE delivery_id = ${deliveryId}
  `;

const recordConfirmedTokens = (
  sql: SqlClient.SqlClient,
  deliveryId: string,
  pushedTokens: ReadonlySet<string>,
  nowIso: string,
) =>
  sql`
    UPDATE nuko_user_delivery_outbox
    SET pushed_tokens_json = ${JSON.stringify([...pushedTokens])},
        updated_at = ${nowIso}
    WHERE delivery_id = ${deliveryId}
  `;

/** Checks whether the outbox already tracks a given `delivery_id` so live push listeners do not double-send. */
export const hasOutboxDeliveryForMessage = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  occurredAt: string,
) =>
  sql<{ readonly found: number }>`
    SELECT 1 AS found
    FROM nuko_user_delivery_outbox
    WHERE thread_id = ${threadId}
      AND kind IN ('turn_reply', 'send_to_user')
      AND occurred_at = ${occurredAt}
    LIMIT 1
  `.pipe(
    Effect.map((rows) => rows.length > 0),
    Effect.orElseSucceed(() => false),
  );

export const hasAllOutboxSendDeliveries = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  itemIds: ReadonlyArray<TurnItemId>,
) => {
  if (itemIds.length === 0) return Effect.succeed(false);
  const deliveryIds = [...new Set(itemIds.map((itemId) => sendToUserDeliveryId(threadId, itemId)))];
  return sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count
    FROM nuko_user_delivery_outbox
    WHERE delivery_id IN ${sql.in(deliveryIds)}
  `.pipe(
    Effect.map((rows) => (rows[0]?.count ?? 0) >= deliveryIds.length),
    Effect.orElseSucceed(() => false),
  );
};

export const hasOutboxDeliveryForQuestion = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  questionId: string,
) =>
  sql<{ readonly found: number }>`
    SELECT 1 AS found
    FROM nuko_user_delivery_outbox
    WHERE delivery_id = ${questionDeliveryId(threadId, questionId)}
    LIMIT 1
  `.pipe(
    Effect.map((rows) => rows.length > 0),
    Effect.orElseSucceed(() => false),
  );

/**
 * Confirms thread-level delivery (`messagedAt`, `messagePreview`, `messagedPriority`, `chatLine`)
 * for staged `turn_reply` and `send_to_user` rows. Retries with backoff after transient failures
 * or server restarts until confirmed, using deterministic command IDs so retries never duplicate.
 */
export const makeNukoUserDeliveryProcessor = (deps: {
  readonly sql: SqlClient.SqlClient;
  readonly engine: Pick<Orchestrator.OrchestratorV2["Service"], "dispatch">;
  readonly projections: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "getThreadShell" | "getRunMessage" | "getThreadRecords"
  >;
}) => {
  const { sql, engine, projections } = deps;
  const lock = Semaphore.makeUnsafe(1);

  const dispatchChatLineIfNewer = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell & { readonly botConfig: ThreadBotConfig },
    deliveryId: string,
    atIso: string,
    text: string,
  ) {
    const existingAt =
      thread.botConfig.chatLine === undefined
        ? Number.NaN
        : Date.parse(thread.botConfig.chatLine.at);
    const nextAt = Date.parse(atIso);
    if (!Number.isNaN(existingAt) && !Number.isNaN(nextAt) && existingAt > nextAt) return;
    const preview = nukoStoredPreview(text);
    const chatLine: NukoBotChatLine = {
      at: atIso,
      ...(preview === null ? {} : { text: preview }),
    };
    yield* engine.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`nuko-user-delivery-chatline:${deliveryId}`),
      threadId: thread.id,
      nukoBotChain: { chatLine },
    });
  });

  const dispatchMessagedIfNotOlder = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell & { readonly botConfig: ThreadBotConfig },
    deliveryId: string,
    occurredAt: string,
    messaged: ReturnType<typeof nukoMessagedKind>,
  ) {
    const existingAt =
      thread.botConfig.messagedAt === undefined
        ? Number.NaN
        : Date.parse(thread.botConfig.messagedAt);
    const nextAt = Date.parse(occurredAt);
    if (!Number.isNaN(existingAt) && !Number.isNaN(nextAt) && existingAt > nextAt) return;
    yield* engine.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`nuko-user-delivery-messaged:${deliveryId}`),
      threadId: thread.id,
      botMessagedAt: occurredAt,
      ...messaged,
    });
  });

  const processRow = Effect.fn("NukoUserDeliveryProcessor.processRow")(function* (
    row: NukoUserDeliveryRow,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const thread = yield* projections.getThreadShell(row.threadId);
    if (!isActiveLiveBot(thread)) {
      yield* markThreadDelivered(sql, row.deliveryId, nowIso, true);
      return;
    }

    if (row.kind === "turn_reply") {
      const runId = (row.runId ?? row.sourceId) as RunId;
      const startedBy = yield* projections.getRunMessage(row.threadId, runId);
      const replies = yield* nukoLoadRunHumanReplies(
        projections as ProjectionStore.ProjectionStoreV2["Service"],
        row.threadId,
        runId,
        startedBy,
      );
      if (replies.length === 0) {
        // Check if this run had any send_to_user tool calls not already covered by their own outbox row.
        const { turnItems } = yield* projections.getThreadRecords(row.threadId, ["turnItems"], {
          turnItemRunId: runId,
          turnItemTypes: ["dynamic_tool"],
          turnItemStatuses: ["completed"],
        });
        const sendItems = turnItems.filter(
          (item) =>
            item.type === "dynamic_tool" &&
            sentMessageFromToolItem({ toolName: item.toolName, output: item.output }) !== undefined,
        );
        if (sendItems.length === 0) {
          yield* markThreadDelivered(sql, row.deliveryId, nowIso, true);
          return;
        }
        const sendIds = sendItems.map((item) => sendToUserDeliveryId(row.threadId, item.id));
        const stagedSends = yield* sql<{ readonly deliveryId: string }>`
          SELECT delivery_id AS "deliveryId"
          FROM nuko_user_delivery_outbox
          WHERE delivery_id IN ${sql.in(sendIds)}
        `;
        if (
          stagedSends.length >= sendItems.length &&
          nukoOpeningSend(startedBy, turnItems)?.only !== true
        ) {
          // Every send_to_user in this private run has its own outbox entry; avoid duplicate push.
          yield* markThreadDelivered(sql, row.deliveryId, nowIso, true);
          return;
        }
        const messaged = yield* nukoMessaged(
          projections as ProjectionStore.ProjectionStoreV2["Service"],
          row.threadId,
          runId,
          startedBy,
        );
        yield* dispatchMessagedIfNotOlder(thread, row.deliveryId, row.occurredAt, messaged);
        yield* markThreadDelivered(sql, row.deliveryId, nowIso, false);
        return;
      }

      const messaged = yield* nukoMessaged(
        projections as ProjectionStore.ProjectionStoreV2["Service"],
        row.threadId,
        runId,
        startedBy,
      );
      const lastReply = replies.at(-1)!;
      yield* dispatchMessagedIfNotOlder(thread, row.deliveryId, row.occurredAt, messaged);
      yield* dispatchChatLineIfNewer(
        thread,
        row.deliveryId,
        DateTime.formatIso(DateTime.makeUnsafe(lastReply.at)),
        lastReply.text,
      );
      yield* markThreadDelivered(sql, row.deliveryId, nowIso, false);
      return;
    }

    if (row.kind === "send_to_user") {
      const { turnItems } = yield* projections.getThreadRecords(row.threadId, ["turnItems"], {
        ...(row.runId === null ? {} : { turnItemRunId: row.runId }),
        turnItemTypes: ["dynamic_tool"],
        turnItemStatuses: ["completed"],
      });
      const item = turnItems.find((candidate) => String(candidate.id) === row.sourceId);
      const text =
        item?.type === "dynamic_tool"
          ? sentMessageFromToolItem({ toolName: item.toolName, output: item.output })
          : undefined;
      if (item === undefined || item.type !== "dynamic_tool" || text === undefined) {
        yield* markThreadDelivered(sql, row.deliveryId, nowIso, true);
        return;
      }
      const urgent = sentUrgentFromToolItem({ toolName: item.toolName, output: item.output });
      const rawStartedBy =
        row.runId === null ? undefined : yield* projections.getRunMessage(row.threadId, row.runId);
      const { chain, effectiveStartedBy, shows } =
        row.runId === null
          ? { chain: [], effectiveStartedBy: rawStartedBy, shows: false }
          : yield* nukoRunChat(projections, row.threadId, row.runId, rawStartedBy);
      const chainRunIds =
        chain.length > 0 ? chain.map((r) => r.id) : row.runId === null ? [] : [row.runId];
      const ownerJoined =
        shows ||
        (chainRunIds.length === 0
          ? false
          : (yield* projections.getThreadRecords(row.threadId, ["messages"], {
              messageRunIds: chainRunIds,
              messageRoles: ["user"],
            })).messages.some(
              (message) =>
                nukoIsOwnerMessage(message) &&
                (message.runId !== row.runId ||
                  DateTime.toEpochMillis(message.createdAt) <= Date.parse(row.occurredAt)),
            ));
      const messaged = nukoMessagedKind(
        effectiveStartedBy,
        nukoStoredPreview(text),
        urgent,
        ownerJoined,
        nukoOpeningSend(rawStartedBy, turnItems)?.id === item.id,
      );
      yield* dispatchMessagedIfNotOlder(thread, row.deliveryId, row.occurredAt, messaged);
      yield* dispatchChatLineIfNewer(thread, row.deliveryId, row.occurredAt, text);
      yield* markThreadDelivered(sql, row.deliveryId, nowIso, false);
      return;
    }

    yield* markThreadDelivered(sql, row.deliveryId, nowIso, false);
  });

  const flush = Effect.fn("NukoUserDeliveryProcessor.flush")(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const rows = yield* selectPendingThreadDeliveries(sql, nowMs).pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<NukoUserDeliveryRow>),
    );
    for (const row of rows) {
      yield* processRow(row).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const failMs = yield* Clock.currentTimeMillis;
            const failIso = DateTime.formatIso(DateTime.makeUnsafe(failMs));
            yield* recordDeliveryRetry(
              sql,
              row.deliveryId,
              row.attempts,
              failMs,
              failIso,
              Cause.pretty(cause),
            ).pipe(Effect.ignore);
          }),
        ),
      );
    }
  }, lock.withPermits(1));

  const onDomainEvent = (event: OrchestrationV2DomainEvent) => {
    if (
      (event.type === "run.updated" && event.payload.status === "completed") ||
      (event.type === "turn-item.updated" &&
        event.payload.type === "dynamic_tool" &&
        event.payload.status === "completed")
    ) {
      return flush();
    }
    return Effect.void;
  };

  return { flush, onDomainEvent };
};

export interface PushOutboxTarget {
  readonly token: string;
  readonly registeredAt: number;
}

export interface PushOutboxSendResult {
  readonly status: "sent" | "invalid_token" | "rejected" | "retry";
  readonly retryDelayMs?: number | undefined;
  readonly error?: string | undefined;
}

/**
 * Retries push delivery for every outbox row confirmed in the thread but not yet pushed, tracking
 * confirmed device tokens in SQLite so retries after crashes or restarts never duplicate alerts.
 */
export const makeNukoPushOutboxDeliverer = (deps: {
  readonly sql: SqlClient.SqlClient;
  readonly environmentId: EnvironmentId;
  readonly projections: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "getThreadShell" | "getRunMessage" | "getThreadRecords"
  >;
  readonly chat?: NukoBotChat["Service"] | undefined;
  readonly isDesktopActive?: (botThreadId: ThreadId, nowMs: number) => boolean;
  readonly buildDelivery: typeof buildNukoPushDelivery;
  readonly listTargets: (
    nowMs: number,
  ) => Effect.Effect<ReadonlyArray<PushOutboxTarget>, SqlError.SqlError | string>;
  readonly sendToTarget: (
    target: PushOutboxTarget,
    delivery: NukoPushEventDelivery,
  ) => Effect.Effect<PushOutboxSendResult>;
}) => {
  const {
    sql,
    environmentId,
    projections,
    chat,
    isDesktopActive,
    buildDelivery,
    listTargets,
    sendToTarget,
  } = deps;
  const lock = Semaphore.makeUnsafe(1);

  const openingAsAnswer = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
    startedBy: OrchestrationV2ConversationMessage | undefined,
  ) {
    if (startedBy === undefined || !nukoIsOwnerMessage(startedBy)) return undefined;
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunId: runId,
      turnItemTypes: ["dynamic_tool"],
      turnItemStatuses: ["completed"],
    });
    const opening = nukoOpeningSend(startedBy, turnItems);
    return opening?.only === true ? opening : undefined;
  });

  const buildItemForRow = Effect.fnUntraced(function* (row: NukoUserDeliveryRow) {
    const thread = yield* projections.getThreadShell(row.threadId);
    if (!isActiveLiveBot(thread)) return null;
    const occurredMs = Date.parse(row.occurredAt);
    if (
      !Number.isNaN(occurredMs) &&
      thread.lastVisitedAt != null &&
      DateTime.toEpochMillis(thread.lastVisitedAt) >= occurredMs
    ) {
      return null;
    }

    if (row.kind === "question") {
      if (chat === undefined) return null;
      const question = yield* chat.findQuestion(row.sourceId);
      if (
        question?.botThreadId !== thread.id ||
        question.status !== "open" ||
        question.chiefReviewPending === true
      )
        return null;
      const questionItem: NukoPushCurrentItem = {
        bot: thread,
        threadId: thread.id,
        kind: "question",
        routeKind: "message",
        text: question.question,
        ...(question.listOnly ? { listOnly: true as const } : {}),
      };
      return questionItem;
    }

    if (row.kind === "turn_reply") {
      const pending = thread.pendingRuntimeRequest;
      if (
        pending !== null &&
        pending.kind !== "auth_refresh" &&
        pending.kind !== "dynamic_tool_call"
      ) {
        return null;
      }
      const runId = (row.runId ?? row.sourceId) as RunId;
      const startedBy = yield* projections.getRunMessage(row.threadId, runId);
      const { chain, effectiveStartedBy, shows } = yield* nukoRunChat(
        projections,
        row.threadId,
        runId,
        startedBy,
      );
      const replies = yield* nukoLoadRunHumanReplies(
        projections as ProjectionStore.ProjectionStoreV2["Service"],
        row.threadId,
        runId,
        startedBy,
      );
      const lastReply = replies.at(-1) ?? (yield* openingAsAnswer(row.threadId, runId, startedBy));
      if (lastReply === undefined) return null;
      const chainRunIds = chain.length > 0 ? chain.map((r) => r.id) : [runId];
      const ownerJoined =
        shows ||
        (yield* projections.getThreadRecords(row.threadId, ["messages"], {
          messageRunIds: chainRunIds,
          messageRoles: ["user"],
        })).messages.some(
          (message) =>
            nukoIsOwnerMessage(message) &&
            (message.runId !== runId || DateTime.toEpochMillis(message.createdAt) <= lastReply.at),
        );
      const derived = nukoMessagedKind(
        effectiveStartedBy,
        nukoStoredPreview(lastReply.text),
        false,
        ownerJoined,
      );
      const effectiveConfig = {
        ...thread.botConfig,
        messagedKind: derived.nukoBotChain.messagedKind ?? undefined,
        messagedListOnly: derived.nukoBotChain.messagedListOnly ?? undefined,
        messagedPriority: derived.nukoBotChain.messagedPriority ?? undefined,
      };
      const turnReplyItem: NukoPushCurrentItem = {
        bot: thread,
        threadId: thread.id,
        kind: nukoBotMessageKind(effectiveConfig),
        ...(nukoBotMessageListOnly(effectiveConfig) ? { listOnly: true as const } : {}),
        ...(nukoBotMessageUrgent(effectiveConfig)
          ? { priority: "urgent" as const }
          : effectiveConfig.messagedPriority === "reply"
            ? { priority: "reply" as const }
            : {}),
        text: derived.nukoBotChain.messagePreview,
      };
      return turnReplyItem;
    }

    if (row.kind === "send_to_user") {
      const { turnItems } = yield* projections.getThreadRecords(row.threadId, ["turnItems"], {
        ...(row.runId === null ? {} : { turnItemRunId: row.runId }),
        turnItemTypes: ["dynamic_tool"],
        turnItemStatuses: ["completed"],
      });
      const item = turnItems.find((candidate) => String(candidate.id) === row.sourceId);
      const text =
        item?.type === "dynamic_tool"
          ? sentMessageFromToolItem({ toolName: item.toolName, output: item.output })
          : undefined;
      if (item === undefined || item.type !== "dynamic_tool" || text === undefined) return null;
      if (sentPushedFromToolItem({ toolName: item.toolName, output: item.output })) return null;
      const urgent = sentUrgentFromToolItem({ toolName: item.toolName, output: item.output });
      const rawStartedBy =
        row.runId === null ? undefined : yield* projections.getRunMessage(row.threadId, row.runId);
      const { chain, effectiveStartedBy, shows } =
        row.runId === null
          ? { chain: [], effectiveStartedBy: rawStartedBy, shows: false }
          : yield* nukoRunChat(projections, row.threadId, row.runId, rawStartedBy);
      const chainRunIds =
        chain.length > 0 ? chain.map((r) => r.id) : row.runId === null ? [] : [row.runId];
      const ownerJoined =
        shows ||
        (chainRunIds.length === 0
          ? false
          : (yield* projections.getThreadRecords(row.threadId, ["messages"], {
              messageRunIds: chainRunIds,
              messageRoles: ["user"],
            })).messages.some(
              (message) =>
                nukoIsOwnerMessage(message) &&
                (message.runId !== row.runId ||
                  DateTime.toEpochMillis(message.createdAt) <= Date.parse(row.occurredAt)),
            ));
      const derived = nukoMessagedKind(
        effectiveStartedBy,
        nukoStoredPreview(text),
        urgent,
        ownerJoined,
        nukoOpeningSend(rawStartedBy, turnItems)?.id === item.id,
      );
      const effectiveConfig = {
        ...thread.botConfig,
        messagedKind: derived.nukoBotChain.messagedKind ?? undefined,
        messagedListOnly: derived.nukoBotChain.messagedListOnly ?? undefined,
        messagedPriority: derived.nukoBotChain.messagedPriority ?? undefined,
      };
      const sentItem: NukoPushCurrentItem = {
        bot: thread,
        threadId: thread.id,
        kind: nukoBotMessageKind(effectiveConfig),
        ...(nukoBotMessageListOnly(effectiveConfig) ? { listOnly: true as const } : {}),
        ...(nukoBotMessageUrgent(effectiveConfig)
          ? { priority: "urgent" as const }
          : effectiveConfig.messagedPriority === "reply"
            ? { priority: "reply" as const }
            : {}),
        text: derived.nukoBotChain.messagePreview,
      };
      return sentItem;
    }

    return null;
  });

  const deliverRow = Effect.fn("NukoPushOutboxDeliverer.deliverRow")(function* (
    row: NukoUserDeliveryRow,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const confirmed = parsePushedTokens(row.pushedTokensJson);
    const occurredMs = Date.parse(row.occurredAt);
    if (!Number.isNaN(occurredMs) && nowMs - occurredMs > NUKO_USER_DELIVERY_CATCHUP_TTL_MS) {
      yield* markPushDelivered(sql, row.deliveryId, confirmed, nowIso, "expired");
      return;
    }

    const item = yield* buildItemForRow(row);
    if (item === null) {
      yield* markPushDelivered(sql, row.deliveryId, confirmed, nowIso);
      return;
    }

    const until = nowMs + APNS_ATTEMPT_LIFETIME_MS;
    const collapseId = nukoOutboxPushCollapseId(row.deliveryId);
    const delivery = buildDelivery(
      item,
      environmentId,
      nowMs,
      until,
      isDesktopActive?.(item.bot.id, nowMs) ?? false,
      collapseId,
    );
    if (delivery === null) {
      yield* markPushDelivered(sql, row.deliveryId, confirmed, nowIso);
      return;
    }

    const targets = yield* listTargets(nowMs);
    if (targets.length === 0) {
      yield* markPushDelivered(sql, row.deliveryId, confirmed, nowIso, "no_registered_device");
      return;
    }

    let retryRequested = false;
    let maxDelay = 0;
    let lastError: string | null = null;
    let rejected: string | null = row.lastError?.startsWith("apns_") ? row.lastError : null;

    for (const target of targets) {
      if (confirmed.has(target.token)) continue;
      const result = yield* sendToTarget(target, delivery);
      if (
        result.status === "sent" ||
        result.status === "invalid_token" ||
        result.status === "rejected"
      ) {
        if (result.status === "rejected") rejected = `apns_rejected: ${result.error ?? "unknown"}`;
        if (result.status === "invalid_token") rejected ??= "apns_invalid_token";
        confirmed.add(target.token);
        const stepIso = DateTime.formatIso(yield* DateTime.now);
        yield* recordConfirmedTokens(sql, row.deliveryId, confirmed, stepIso);
      } else {
        retryRequested = true;
        maxDelay = Math.max(maxDelay, result.retryDelayMs ?? retryDelayMs(row.attempts));
        lastError = result.error ?? "transient_push_failure";
      }
    }

    const doneMs = yield* Clock.currentTimeMillis;
    const doneIso = DateTime.formatIso(DateTime.makeUnsafe(doneMs));
    if (!retryRequested) {
      yield* markPushDelivered(sql, row.deliveryId, confirmed, doneIso, rejected);
    } else {
      const encodedConfirmed = encodeTokens(confirmed);
      yield* sql`
        UPDATE nuko_user_delivery_outbox
        SET pushed_tokens_json = ${encodedConfirmed},
            attempts = ${row.attempts + 1},
            next_retry_at = ${doneMs + maxDelay},
            last_error = ${(rejected ?? lastError ?? "retry").slice(0, 500)},
            updated_at = ${doneIso}
        WHERE delivery_id = ${row.deliveryId}
      `;
    }
  });

  const flush = Effect.fn("NukoPushOutboxDeliverer.flush")(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const rows = yield* selectPendingPushDeliveries(sql, nowMs).pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<NukoUserDeliveryRow>),
    );
    for (const row of rows) {
      yield* deliverRow(row).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const failMs = yield* Clock.currentTimeMillis;
            const failIso = DateTime.formatIso(DateTime.makeUnsafe(failMs));
            yield* recordDeliveryRetry(
              sql,
              row.deliveryId,
              row.attempts,
              failMs,
              failIso,
              Cause.pretty(cause),
            ).pipe(Effect.ignore);
          }),
        ),
      );
    }
  }, lock.withPermits(1));

  return { flush };
};
