import type { AuthSessionId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot, type NukoBotCandidate } from "@t3tools/contracts/nuko";
import type { NukoMessageSeen, NukoMessageSeenInput } from "@t3tools/contracts/nuko/botChat";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadTimelineItem } from "@t3tools/contracts/orchestratorMcp";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * When a client had a Bot's `send_to_user` bubble on screen: one row per message per paired
 * session and app, the first time only. No message text. Answers "was message X shown, where and
 * when?"
 */
export const ensureMessageSeenTable = Effect.fn("NukoMessageSeen.ensureTable")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_message_seen (
      thread_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      client TEXT NOT NULL,
      app_version TEXT NOT NULL,
      session_label TEXT,
      seen_at TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, item_id, session_id, client)
    )
  `;
});

/** Stores the first sighting; false when the item is not a tool call of that thread. */
export const recordMessageSeen = Effect.fn("NukoMessageSeen.record")(function* (
  sql: SqlClient.SqlClient,
  sessionId: AuthSessionId,
  input: NukoMessageSeenInput,
) {
  const recordedAt = DateTime.formatIso(yield* DateTime.now);
  const rows = yield* sql`
    INSERT INTO nuko_message_seen
      (thread_id, item_id, session_id, client, app_version, session_label, seen_at, recorded_at)
    SELECT ${input.threadId}, ${input.itemId}, ${sessionId}, ${input.client}, ${input.appVersion},
      (SELECT client_label FROM auth_sessions WHERE session_id = ${sessionId}),
      ${input.seenAt}, ${recordedAt}
    WHERE EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items
      WHERE turn_item_id = ${input.itemId} AND thread_id = ${input.threadId}
        AND type = 'dynamic_tool' AND status = 'completed'
    )
    ON CONFLICT DO NOTHING
    RETURNING item_id
  `;
  return rows.length > 0;
});

/** Each item's sightings, oldest first. */
export const readMessageSeen = Effect.fn("NukoMessageSeen.read")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  itemIds: ReadonlyArray<TurnItemId>,
) {
  const seen = new Map<string, Array<NukoMessageSeen>>();
  if (itemIds.length === 0) return seen;
  const rows = yield* sql<{
    itemId: string;
    client: NukoMessageSeen["client"];
    appVersion: string;
    session: string | null;
    seenAt: string;
    recordedAt: string;
  }>`
    SELECT item_id AS "itemId", client, app_version AS "appVersion",
      session_label AS "session", seen_at AS "seenAt", recorded_at AS "recordedAt"
    FROM nuko_message_seen
    WHERE thread_id = ${threadId} AND item_id IN ${sql.in(itemIds)}
    ORDER BY seen_at ASC
  `;
  for (const { itemId, ...row } of rows) {
    const list = seen.get(itemId) ?? [];
    list.push(row);
    seen.set(itemId, list);
  }
  return seen;
});

/**
 * Adds `seen` to each `send_to_user` item on a `t3_thread_read` page of a Bot's own thread:
 * every client that showed it, or an empty list when none did. A server whose table cannot be read
 * leaves the items as they are.
 */
export const nukoMessageSeenOnItems = Effect.fn("NukoMessageSeen.onItems")(function* <
  Item extends OrchestratorMcpThreadTimelineItem,
>(
  thread: NukoBotCandidate<object> & { readonly id: ThreadId },
  rows: ReadonlyArray<{
    readonly sourceThreadId: ThreadId;
    readonly sourceItemId: TurnItemId;
    readonly item: OrchestrationV2TurnItem;
  }>,
  items: ReadonlyArray<Item>,
) {
  // Only a Bot's chat reports sightings; elsewhere "seen by nobody" would mislead.
  if (!nukoIsBot(thread)) return items;
  const threadId = thread.id;
  const sent = new Set(
    rows.flatMap((row) =>
      row.sourceThreadId === threadId &&
      row.item.type === "dynamic_tool" &&
      sentMessageFromToolItem(row.item) !== undefined
        ? [row.sourceItemId]
        : [],
    ),
  );
  const asked = items.filter((item) => item.sourceThreadId === threadId && sent.has(item.itemId));
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  if (asked.length === 0 || sql === undefined) return items;
  const seen = yield* readMessageSeen(
    sql,
    threadId,
    asked.map((item) => item.itemId),
  ).pipe(Effect.option);
  if (Option.isNone(seen)) return items;
  return items.map((item) =>
    item.sourceThreadId === threadId && sent.has(item.itemId)
      ? { ...item, seen: seen.value.get(item.itemId) ?? [] }
      : item,
  );
});
