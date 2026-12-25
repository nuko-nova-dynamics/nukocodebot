import {
  EventId,
  nukoIsBot,
  type NukoShows,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { SqlClient } from "effect/sql/SqlClient";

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
  "findThread" | "getThreadRecords" | "getTurnItem"
>;

const INPUTS: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "user_message",
  "notification",
  "user_input_request",
]);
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
  first.creationSource === "server" &&
  first.inputIntent === "turn_start" &&
  first.senderThreadId === undefined &&
  first.linkedSender === undefined &&
  first.scheduledTaskId === undefined;

export function nukoOpeningOf(
  run: OrchestrationV2Run | undefined,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  showedBefore: boolean,
): NukoOpening {
  const inputs = nukoByOrdinal(items).filter(
    (item) =>
      item.type === "user_message" || item.type === "notification" || nukoIsOwnersInput(item),
  );
  if (isSetup(run, inputs[0])) return { kind: "setup" };
  if (run?.nukoVisibility === "owner_final_only") return { kind: "final answer" };
  if (run?.nukoOwnerJoinedItemId !== undefined)
    return { kind: "item", itemId: run.nukoOwnerJoinedItemId };
  if (run?.nukoVisibility !== undefined)
    return { kind: run.nukoVisibility === "owner" ? "start" : "private" };
  const owners = inputs.find(nukoIsOwnersInput);
  if (!showedBefore && owners === undefined) return { kind: "private" };
  if (run?.nukoMixedOriginWake === true) return { kind: "final answer" };
  return owners === undefined || owners === inputs[0]
    ? { kind: "start" }
    : { kind: "item", itemId: owners.id };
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
) {
  const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
    turnItemRunId: runId,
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

export const makeNukoStampTexts = (sql: SqlClient, projections: Projections) => {
  const bots = new Map<ThreadId, boolean>();
  const undecided = new Set<TurnItemId>();

  const isBot = Effect.fnUntraced(function* (threadId: ThreadId) {
    const known = bots.get(threadId);
    if (known !== undefined) return known;
    const bot = nukoIsBot(yield* projections.findThread(threadId), true);
    if (bots.size >= 2_000) bots.clear();
    bots.set(threadId, bot);
    return bot;
  });

  const storedValue = Effect.fnUntraced(function* (threadId: ThreadId, text: Text) {
    if (text.nukoShows !== undefined) return text.nukoShows;
    if (undecided.has(text.id)) return undefined;
    const stored = yield* projections.getTurnItem({ threadId, itemId: text.id });
    const value = stored?.type === "assistant_message" ? stored.nukoShows : undefined;
    if (value === undefined) {
      if (undecided.size >= 5_000) undecided.clear();
      undecided.add(text.id);
    }
    return value;
  });

  const wroteAfter = (threadId: ThreadId, runId: RunId, ordinal: number) =>
    sql<{ readonly found: number }>`
      SELECT 1 AS found FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId} AND run_id = ${runId} AND ordinal > ${ordinal}
        AND type IN ('user_message', 'user_input_request')
      LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0));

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
      for (const item of changed.values()) {
        if (item.type !== "assistant_message") continue;
        const value = yield* storedValue(threadId, item);
        if (value === undefined) continue;
        values.set(item.id, value);
        changed.set(item.id, { ...item, nukoShows: value });
      }
      const runChanged = run !== undefined;
      run ??= (yield* projections.getThreadRecords(threadId, ["runs"], {
        runIds: [runId],
      })).runs.find((stored) => stored.id === runId);
      if (run === undefined) continue;
      const end = nukoTurnEnd(run.status);
      const finished = [...changed.values()].filter(
        (item) =>
          item.type === "assistant_message" && item.streaming !== true && !values.has(item.id),
      );
      const wrote = [...changed.values()].some((item) => INPUTS.has(item.type));
      const due =
        wrote ||
        (end !== "running" && (runChanged || finished.length > 0)) ||
        (finished.length > 0 &&
          (yield* wroteAfter(threadId, runId, Math.min(...finished.map((item) => item.ordinal)))));
      if (!due) continue;

      const items = yield* nukoRunItems(projections, threadId, runId, changed);
      const showedBefore =
        run.nukoVisibility === undefined &&
        (yield* readNukoChatRunIds(sql, threadId, [runId])).length > 0;
      const { decided } = nukoDecideTexts({
        items,
        opening: nukoOpeningOf(run, items, showedBefore),
        end,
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
