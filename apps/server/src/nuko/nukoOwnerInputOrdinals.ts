import { isBotChatReplyInput, type RunId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { readNukoChatRunIds } from "./nukoChatRunIds.ts";

export type NukoOwnerInputOrdinals = Readonly<Record<string, number>>;

interface OwnerInputItem {
  readonly type: string;
  readonly runId?: string | null | undefined;
  readonly ordinal?: number | undefined;
  readonly id?: string | undefined;
  readonly messageId?: string | undefined;
  readonly createdBy?: string | undefined;
  readonly creationSource?: string | undefined;
  readonly idleCompaction?: unknown;
  readonly scheduledTaskId?: unknown;
  readonly senderThreadId?: unknown;
  readonly linkedSender?: unknown;
  readonly nukoBotGroup?: unknown;
  readonly questionAnswer?: unknown;
  readonly hasQuestionAnswer?: boolean | undefined;
  readonly requestId?: string | undefined;
  readonly responseMode?: string | undefined;
}

const answerDeliveryId = (item: OwnerInputItem): string | undefined => {
  const answer = item.questionAnswer as { readonly requestId?: unknown } | undefined;
  const requestId = typeof answer?.requestId === "string" ? answer.requestId : item.requestId;
  return requestId === undefined ? undefined : `async-answer:${requestId}`;
};

const answerCountsForRun = (
  card: OwnerInputItem,
  deliveryRunByMessageId: ReadonlyMap<string, string | null>,
): boolean => {
  const deliveryId = answerDeliveryId(card);
  if (deliveryId !== undefined && deliveryRunByMessageId.has(deliveryId)) {
    return deliveryRunByMessageId.get(deliveryId) === card.runId;
  }
  return card.responseMode !== "message";
};

export function nukoOwnerInputOrdinalsFromItems(
  items: ReadonlyArray<OwnerInputItem>,
  answerDeliveries: ReadonlyArray<OwnerInputItem> = [],
): NukoOwnerInputOrdinals {
  const deliveryRunByMessageId = new Map<string, string | null>();
  for (const item of [...answerDeliveries, ...items]) {
    const messageId = item.messageId ?? item.id;
    if (item.type === "user_message" && messageId?.startsWith("async-answer:") === true) {
      deliveryRunByMessageId.set(messageId, item.runId ?? null);
    }
  }
  const chatOrdinals = new Map<string, number>();
  const cardOrdinals = new Map<string, number>();
  for (const item of items) {
    if (item.runId == null || item.ordinal === undefined) continue;
    if (item.type === "user_message") {
      const sender = {
        id: item.messageId ?? item.id,
        createdBy: item.createdBy ?? "user",
        creationSource: item.creationSource,
        idleCompaction: item.idleCompaction,
        scheduledTaskId: item.scheduledTaskId,
        senderThreadId: item.senderThreadId,
        linkedSender: item.linkedSender,
        nukoBotGroup: item.nukoBotGroup,
      };
      if (!isBotChatReplyInput(sender as never)) continue;
      const current = chatOrdinals.get(item.runId);
      if (current === undefined || item.ordinal < current) {
        chatOrdinals.set(item.runId, item.ordinal);
      }
    } else if (
      item.type === "user_input_request" &&
      (item.questionAnswer !== undefined || item.hasQuestionAnswer === true) &&
      answerCountsForRun(item, deliveryRunByMessageId)
    ) {
      const current = cardOrdinals.get(item.runId);
      if (current === undefined || item.ordinal < current) {
        cardOrdinals.set(item.runId, item.ordinal);
      }
    }
  }
  const result: Record<string, number> = {};
  for (const [runId, ordinal] of chatOrdinals) result[runId] = ordinal;
  for (const [runId, ordinal] of cardOrdinals) {
    if (result[runId] === undefined) result[runId] = ordinal;
  }
  return result;
}

export function mergeNukoOwnerInputOrdinals(
  left: NukoOwnerInputOrdinals | undefined,
  right: NukoOwnerInputOrdinals | undefined,
): NukoOwnerInputOrdinals | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  const merged: Record<string, number> = { ...left };
  for (const [runId, ordinal] of Object.entries(right)) {
    if (merged[runId] === undefined) merged[runId] = ordinal;
  }
  return Object.keys(merged).length === 0 ? undefined : merged;
}

const encodeIds = (ids: ReadonlyArray<string>) => JSON.stringify(ids);

interface OwnerInputRow {
  readonly run_id: string;
  readonly ordinal: number;
  readonly type: string;
  readonly turn_item_id: string;
  readonly payload_json: string;
}

function ownerInputItemsFromRows(rows: ReadonlyArray<OwnerInputRow>): OwnerInputItem[] {
  const items: OwnerInputItem[] = [];
  for (const row of rows) {
    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(row.payload_json);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      payload = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    items.push({
      type: row.type,
      runId: row.run_id,
      ordinal: row.ordinal,
      id: typeof payload.id === "string" ? payload.id : row.turn_item_id,
      messageId: typeof payload.messageId === "string" ? payload.messageId : undefined,
      createdBy: typeof payload.createdBy === "string" ? payload.createdBy : undefined,
      creationSource:
        typeof payload.creationSource === "string" ? payload.creationSource : undefined,
      idleCompaction: payload.idleCompaction,
      scheduledTaskId: payload.scheduledTaskId,
      senderThreadId: payload.senderThreadId,
      linkedSender: payload.linkedSender,
      nukoBotGroup: payload.nukoBotGroup,
      questionAnswer: payload.questionAnswer,
      hasQuestionAnswer:
        typeof payload.hasQuestionAnswer === "boolean" ? payload.hasQuestionAnswer : undefined,
      requestId: typeof payload.requestId === "string" ? payload.requestId : undefined,
      responseMode: typeof payload.responseMode === "string" ? payload.responseMode : undefined,
    });
  }
  return items;
}

export const readNukoOwnerInputOrdinals = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  wantedRunIds: ReadonlyArray<RunId>,
) {
  if (wantedRunIds.length === 0) return {} as NukoOwnerInputOrdinals;
  const encodedRunIds = encodeIds(wantedRunIds);
  const rows = yield* sql<OwnerInputRow>`
    SELECT run_id, ordinal, type, turn_item_id, payload_json
    FROM orchestration_v2_projection_turn_items
      INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
    WHERE thread_id = ${threadId}
      AND type IN ('user_message', 'user_input_request')
      AND run_id IN (SELECT value FROM json_each(${encodedRunIds}))
    ORDER BY ordinal ASC, turn_item_id ASC
  `;
  const items = ownerInputItemsFromRows(rows);
  const deliveryIds = items.flatMap((item) => {
    if (item.type !== "user_input_request") return [];
    const deliveryId = answerDeliveryId(item);
    return deliveryId === undefined ? [] : [deliveryId];
  });
  const deliveries =
    deliveryIds.length === 0
      ? []
      : ownerInputItemsFromRows(
          yield* sql<OwnerInputRow>`
            SELECT run_id, ordinal, type, turn_item_id, payload_json
            FROM orchestration_v2_projection_turn_items
              INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
            WHERE thread_id = ${threadId}
              AND type = 'user_message'
              AND json_extract(payload_json, '$.messageId') IN (
                SELECT value FROM json_each(${encodeIds(deliveryIds)})
              )
          `,
        );
  const ordinals: Record<string, number> = {
    ...nukoOwnerInputOrdinalsFromItems(items, deliveries),
  };
  for (const runId of yield* readNukoChatRunIds(sql, threadId, wantedRunIds, 1)) {
    ordinals[runId] = -1;
  }
  return ordinals as NukoOwnerInputOrdinals;
});
