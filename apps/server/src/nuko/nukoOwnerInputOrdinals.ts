import { isBotChatReplyInput, type RunId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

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
}

export function nukoOwnerInputOrdinalsFromItems(
  items: ReadonlyArray<OwnerInputItem>,
): NukoOwnerInputOrdinals {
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
      (item.questionAnswer !== undefined || item.hasQuestionAnswer === true)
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

const encodeRunIds = (runIds: ReadonlyArray<RunId>) => JSON.stringify(runIds);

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
  const encodedRunIds = encodeRunIds(wantedRunIds);
  const rows = yield* sql<OwnerInputRow>`
    SELECT run_id, ordinal, type, turn_item_id, payload_json
    FROM orchestration_v2_projection_turn_items
      INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
    WHERE thread_id = ${threadId}
      AND type IN ('user_message', 'user_input_request')
      AND run_id IN (SELECT value FROM json_each(${encodedRunIds}))
    ORDER BY ordinal ASC, turn_item_id ASC
  `;
  return nukoOwnerInputOrdinalsFromItems(ownerInputItemsFromRows(rows));
});
