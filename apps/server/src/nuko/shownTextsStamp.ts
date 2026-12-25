import {
  EventId,
  type RunId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { isBotSetupPromptCandidate } from "@t3tools/contracts/bots";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { NukoShows } from "@t3tools/contracts/nuko/botTurnNote";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { readNukoChatRunIds } from "./nukoChatRunIds.ts";
import {
  nukoByOrdinal,
  nukoDecideTexts,
  nukoIsOwnersInput,
  type NukoOpening,
  type NukoTurn,
} from "./shownTexts.ts";

type ItemEvent = Extract<OrchestrationV2DomainEvent, { type: "turn-item.updated" }>;
type RunEvent = Extract<OrchestrationV2DomainEvent, { type: "run.created" | "run.updated" }>;
type Text = Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }>;
type Projections = Pick<
  ProjectionStore.ProjectionStoreV2["Service"],
  "findThread" | "getThreadRecords"
>;

export const NUKO_INPUTS = [
  "user_message",
  "notification",
  "user_input_request",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;
const INPUTS: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set(NUKO_INPUTS);
const CUT: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

const isRunEvent = (event: OrchestrationV2DomainEvent): event is RunEvent =>
  event.type === "run.created" || event.type === "run.updated";
const isItemEvent = (event: OrchestrationV2DomainEvent): event is ItemEvent =>
  event.type === "turn-item.updated";

export const nukoTurnEnd = (status: OrchestrationV2Run["status"]): NukoTurn["end"] =>
  status === "completed" ? "completed" : CUT.has(status) ? "cut" : "running";

const isSetup = (run: OrchestrationV2Run | undefined, first: OrchestrationV2TurnItem | undefined) =>
  run?.ordinal === 1 &&
  first?.type === "user_message" &&
  isBotSetupPromptCandidate({ ...first, id: first.messageId });

export function nukoOpeningOf(
  run: OrchestrationV2Run | undefined,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  showedBefore: boolean,
): NukoOpening {
  if (run?.nukoVisibility === "owner_final_only") return { kind: "final answer" };
  if (run?.nukoOwnerJoinedItemId !== undefined)
    return { kind: "item", itemId: run.nukoOwnerJoinedItemId };
  if (run?.nukoVisibility === "owner") return { kind: "start" };
  const ordered = nukoByOrdinal(items);
  const joins = ordered.find(nukoIsOwnersInput);
  if (joins !== undefined) return { kind: "item", itemId: joins.id };
  if (run?.nukoVisibility === undefined && showedBefore)
    return { kind: run?.nukoMixedOriginWake === true ? "final answer" : "start" };
  const first = ordered.find((item) => item.type === "user_message");
  return { kind: isSetup(run, first) ? "setup" : "private" };
}

export const nukoRunItems = Effect.fnUntraced(function* <E>(
  projections: {
    readonly getThreadRecords: <const K extends readonly ("messages" | "turnItems")[]>(
      threadId: ThreadId,
      fields: K,
      filter?: Parameters<ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"]>[2],
    ) => Effect.Effect<
      Pick<
        {
          readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
          readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
        },
        K[number]
      >,
      E
    >;
  },
  threadId: ThreadId,
  runId: RunId,
  changed: ReadonlyMap<TurnItemId, OrchestrationV2TurnItem> = new Map(),
  types?: ReadonlyArray<OrchestrationV2TurnItem["type"]>,
) {
  const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
    turnItemRunId: runId,
    ...(types === undefined ? {} : { turnItemTypes: types }),
  });
  const items = new Map(turnItems.map((item) => [item.id, item]));
  for (const [id, item] of changed) items.set(id, item);
  const omitted = [...items.values()].flatMap((item) =>
    item.type === "assistant_message" && item.textOmitted === true ? [item.messageId] : [],
  );
  if (omitted.length === 0) return [...items.values()];
  const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
    messageIds: omitted,
  });
  const texts = new Map(messages.map((message) => [message.id, message.text]));
  return [...items.values()].map((item) => {
    if (item.type !== "assistant_message" || item.textOmitted !== true) return item;
    const { textOmitted: _omitted, ...whole } = item;
    return { ...whole, text: texts.get(item.messageId) ?? item.text };
  });
});

export const makeNukoStampTexts = (sql: SqlClient.SqlClient, projections: Projections) => {
  const bots = new Map<ThreadId, boolean>();
  const undecided = new Set<TurnItemId>();

  const isBot = Effect.fnUntraced(function* (threadId: ThreadId) {
    const known = bots.get(threadId);
    if (known !== undefined) return known;
    const thread = yield* projections.findThread(threadId);
    if (thread === null) return false;
    const bot = nukoIsBot(thread, true);
    if (bots.size >= 2_000) bots.clear();
    bots.set(threadId, bot);
    return bot;
  });

  const storedOf = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId, text: Text) {
    const finished = text.streaming !== true;
    if (text.nukoShows !== undefined || (!finished && undecided.has(text.id)))
      return { shows: text.nukoShows, due: false };
    const [stored] = yield* sql<{
      readonly shows: NukoShows | null;
      readonly status: OrchestrationV2Run["status"] | null;
      readonly wroteAfter: number;
    }>`
      SELECT
        (SELECT json_extract(payload_json, '$.nukoShows')
          FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${text.id}) AS shows,
        (SELECT status FROM orchestration_v2_projection_runs WHERE run_id = ${runId}) AS status,
        EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND run_id = ${runId} AND ordinal > ${text.ordinal}
            AND type IN ('user_message', 'user_input_request', 'notification')
        ) AS "wroteAfter"
    `;
    if (stored?.shows != null) return { shows: stored.shows, due: false };
    if (undecided.size >= 5_000) undecided.clear();
    undecided.add(text.id);
    const ended = stored?.status != null && nukoTurnEnd(stored.status) !== "running";
    return { shows: undefined, due: finished && (ended || stored?.wroteAfter === 1) };
  });

  const stamp = Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2DomainEvent>) {
    const touched = new Map<
      RunId,
      { readonly threadId: ThreadId; readonly by: ItemEvent | RunEvent }
    >();
    for (const event of events) {
      if (isRunEvent(event)) touched.set(event.payload.id, { threadId: event.threadId, by: event });
      else if (
        isItemEvent(event) &&
        event.payload.runId !== null &&
        (event.payload.type === "assistant_message" || INPUTS.has(event.payload.type))
      )
        touched.set(event.payload.runId, { threadId: event.threadId, by: event });
    }
    if (touched.size === 0) return events;

    const values = new Map<TurnItemId, NukoShows>();
    const added: Array<OrchestrationV2DomainEvent> = [];
    for (const [runId, { threadId, by }] of touched) {
      if (!(yield* isBot(threadId))) continue;
      const changed = new Map<TurnItemId, OrchestrationV2TurnItem>();
      let run: OrchestrationV2Run | undefined;
      for (const event of events) {
        if (isRunEvent(event) && event.payload.id === runId) run = event.payload;
        else if (isItemEvent(event) && event.payload.runId === runId)
          changed.set(event.payload.id, event.payload);
      }
      let due =
        (run !== undefined && nukoTurnEnd(run.status) !== "running") ||
        [...changed.values()].some((item) => INPUTS.has(item.type));
      for (const item of changed.values()) {
        if (item.type !== "assistant_message") continue;
        const stored = yield* storedOf(threadId, runId, item);
        due ||= stored.due;
        if (stored.shows === undefined) continue;
        values.set(item.id, stored.shows);
        changed.set(item.id, { ...item, nukoShows: stored.shows });
      }
      if (!due) continue;
      run ??= (yield* projections.getThreadRecords(threadId, ["runs"], {
        runIds: [runId],
      })).runs.find((stored) => stored.id === runId);
      if (run === undefined) continue;

      const items = yield* nukoRunItems(projections, threadId, runId, changed);
      const showedBefore =
        run.nukoVisibility === undefined &&
        (yield* readNukoChatRunIds(sql, threadId, [runId])).length > 0;
      const decided = nukoDecideTexts({
        items,
        opening: nukoOpeningOf(run, items, showedBefore),
        end: nukoTurnEnd(run.status),
      });
      for (const [id, value] of decided) {
        values.set(id, value);
        undecided.delete(id);
        if (changed.has(id)) continue;
        const item = items.find((candidate) => candidate.id === id);
        if (item === undefined || item.type !== "assistant_message") continue;
        added.push({
          id: EventId.make(`${by.id}:nuko-shows:${id}`),
          type: "turn-item.updated",
          threadId,
          runId,
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          ...(by.providerInstanceId === undefined
            ? {}
            : { providerInstanceId: by.providerInstanceId }),
          occurredAt: by.occurredAt,
          payload: { ...item, nukoShows: value },
        });
      }
    }
    if (values.size === 0) return events;
    return [
      ...events.map((event) => {
        if (!isItemEvent(event) || event.payload.type !== "assistant_message") return event;
        const nukoShows = values.get(event.payload.id);
        return nukoShows === undefined || event.payload.nukoShows === nukoShows
          ? event
          : { ...event, payload: { ...event.payload, nukoShows } };
      }),
      ...added,
    ];
  });

  return (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
    stamp(events).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Could not decide which of a Bot's texts show.", { cause }).pipe(
          Effect.as(events),
        ),
      ),
    );
};
