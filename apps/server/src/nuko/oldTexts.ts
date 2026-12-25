import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { botChatRunIds, botFinalAnswerOnlyRunIds } from "@t3tools/contracts/bots";
import type { NukoShows } from "@t3tools/contracts/nuko/botTurnNote";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { nukoIsBookkeeping } from "@t3tools/shared/nuko/chatEvent";
import { sentListOnlyFromToolItem, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { readNukoChatRunIds } from "./nukoChatRunIds.ts";
import { nukoTextsTheOldChatShowed, type OldChatEntry } from "./oldChatRule.ts";
import { nukoByOrdinal, nukoDecideTexts } from "./shownTexts.ts";
import { nukoOpeningOf, nukoRunItems, nukoTurnEnd } from "./shownTextsStamp.ts";

type Text = Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }>;

const TURNS_AT_A_TIME = 25;
const PAUSE = "50 millis";
const LOOK_FOR_A_GAP = "2 seconds";

type TurnValues = ReadonlyArray<readonly [id: string, shows: NukoShows]>;

const entryOf = (item: OrchestrationV2TurnItem): OldChatEntry | null => {
  switch (item.type) {
    case "user_message":
      return item.inputIntent === "queued_turn" && item.status === "pending"
        ? null
        : { ...item, kind: "user", id: item.messageId, createdBy: item.createdBy ?? "user" };
    case "assistant_message":
      return item.status === "cancelled"
        ? null
        : { ...item, kind: "assistant", id: item.messageId };
    case "reasoning":
    case "todo_list":
    case "checkpoint":
      return null;
    case "notification":
      if (item.source.kind === "nuko_bot_group") return null;
      break;
    case "dynamic_tool": {
      const text = item.status === "completed" ? sentMessageFromToolItem(item) : undefined;
      if (text !== undefined)
        return {
          kind: "sent-to-user",
          runId: item.runId,
          text,
          listOnly: sentListOnlyFromToolItem(item),
        };
    }
  }
  return { kind: "work", runId: item.runId, bookkeeping: nukoIsBookkeeping(item) };
};

const answerOf = (id: string, runId: string): OldChatEntry => ({
  kind: "user",
  id,
  messageId: id,
  runId,
  createdBy: "user",
});

const isWritten = (item: OrchestrationV2TurnItem): item is Text =>
  item.type === "assistant_message" && item.text.trim() !== "";

export const makeNukoStoreOldTexts = (
  sql: SqlClient.SqlClient,
  projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadRecords">,
) => {
  const valuesOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    const runs = (yield* projections.getThreadRecords(threadId, ["runs"])).runs.toSorted(
      (left, right) => left.ordinal - right.ordinal,
    );
    const shownBefore = new Set(
      yield* readNukoChatRunIds(
        sql,
        threadId,
        runs.filter((run) => run.nukoVisibility === undefined).map((run) => run.id),
      ),
    );
    const entriesOf = new Map<RunId, OldChatEntry[]>();
    const answered = new Set<string>();
    const messages: Array<
      Pick<OrchestrationV2ConversationMessage, "id" | "role" | "runId" | "createdBy">
    > = [];
    const cards: Array<{ readonly at: number; readonly id: string; readonly runId: RunId }> = [];
    const joined = new Set<string>();
    const turns: Array<{
      readonly run: OrchestrationV2Run;
      readonly texts: ReadonlyArray<Text>;
      readonly rule: ReadonlyMap<string, NukoShows>;
      readonly setup: boolean;
    }> = [];
    let setupPromptId: string | undefined;
    for (const [index, run] of runs.entries()) {
      if (index % TURNS_AT_A_TIME === TURNS_AT_A_TIME - 1) yield* Effect.sleep(PAUSE);
      const items = nukoByOrdinal(yield* nukoRunItems(projections, threadId, run.id));
      const entries: OldChatEntry[] = [];
      entriesOf.set(run.id, entries);
      for (const item of items) {
        if (item.type === "user_message" && item.status === "completed")
          messages.push({
            ...item,
            id: item.messageId,
            role: "user",
            createdBy: item.createdBy ?? "user",
          });
        if (item.type === "user_input_request" && item.questionAnswer !== undefined) {
          const id = `async-answer:${item.questionAnswer.requestId}`;
          if (item.responseMode === "message") {
            cards.push({ at: entries.length, id, runId: run.id });
            continue;
          }
          joined.add(run.id);
          entries.push(answerOf(id, run.id));
          answered.add(id);
          continue;
        }
        const entry = entryOf(item);
        if (entry !== null) entries.push(entry);
        if (entry?.kind === "user") answered.add(entry.id);
      }
      const end = nukoTurnEnd(run.status);
      if (end === "running") continue;
      const opening = nukoOpeningOf(run, items, shownBefore.has(run.id));
      if (opening.kind === "setup")
        setupPromptId ??= items.find((item) => item.type === "user_message")?.messageId;
      const texts = items.filter(isWritten);
      if (texts.length > 0 && texts.every((text) => text.nukoShows === undefined))
        turns.push({
          run,
          texts,
          rule: nukoDecideTexts({ items, opening, end }).decided,
          setup: opening.kind === "setup",
        });
    }
    for (const card of cards.toReversed()) {
      if (answered.has(card.id)) continue;
      joined.add(card.runId);
      entriesOf.get(card.runId)?.splice(card.at, 0, answerOf(card.id, card.runId));
    }
    const projection = { messages, runs, nukoChatRunIds: [...shownBefore] };
    const known = botChatRunIds(projection);
    const options = {
      knownHumanChatRunIds: known,
      finalAnswerOnlyRunIds: botFinalAnswerOnlyRunIds(projection),
      ...(setupPromptId === undefined ? {} : { setupPromptId }),
    };
    const shown = new Set<string>();
    const toBots = new Set<string>();
    for (let at = 0; at < runs.length; at += TURNS_AT_A_TIME) {
      const chat = nukoTextsTheOldChatShowed(
        runs.slice(at, at + TURNS_AT_A_TIME).flatMap((run) => entriesOf.get(run.id) ?? []),
        options,
      );
      for (const id of chat.shown) shown.add(id);
      for (const id of chat.toBots) toBots.add(id);
      yield* Effect.sleep("1 millis");
    }
    return turns.map(({ run, texts, rule, setup }): TurnValues => {
      const inChat = setup || known.has(run.id) || joined.has(run.id);
      return texts.map((text) => {
        const value = rule.get(text.id);
        if (inChat && shown.has(text.messageId))
          return [text.id, value === "also" ? "also" : "answer"];
        return [text.id, value === "bot" || toBots.has(text.messageId) ? "bot" : "kept"];
      });
    });
  });

  const isWorking = (threadId: ThreadId) =>
    projections
      .getThreadRecords(threadId, ["runs"], { latestRunLimit: 5 })
      .pipe(Effect.map(({ runs }) => runs.some((run) => nukoTurnEnd(run.status) === "running")));

  const store = (values: ReadonlyArray<readonly [id: string, shows: NukoShows]>) => sql`
    UPDATE orchestration_v2_projection_turn_items
    SET payload_json = json_set(payload_json, '$.nukoShows', text.value)
    FROM json_each(${JSON.stringify(Object.fromEntries(values))}) AS text
    WHERE turn_item_id = text.key AND json_extract(payload_json, '$.nukoShows') IS NULL
  `;

  const markDone = (what: string) =>
    Effect.flatMap(
      DateTime.now,
      (now) => sql`
        INSERT OR IGNORE INTO nuko_old_texts_stored (thread_id, at)
        VALUES (${what}, ${DateTime.formatIso(now)})
      `,
    );

  return Effect.fn("nuko.storeOldTexts")(function* () {
    yield* sql`
      CREATE TABLE IF NOT EXISTS nuko_old_texts_stored (thread_id TEXT PRIMARY KEY, at TEXT NOT NULL)
    `;
    const [all] = yield* sql`SELECT 1 FROM nuko_old_texts_stored WHERE thread_id = 'all'`;
    if (all !== undefined) return;
    const bots = yield* sql<{ readonly id: ThreadId }>`
      SELECT thread_id AS id FROM orchestration_v2_projection_threads
      WHERE json_extract(payload_json, '$.botConfig.enabled') = 1
        AND thread_id NOT IN (SELECT thread_id FROM nuko_old_texts_stored)
    `;
    const left = new Map<ThreadId, ReadonlyArray<TurnValues>>();
    let unreadable = 0;
    for (const { id } of bots) {
      const turns = yield* valuesOf(id).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Could not read a Bot's old turns.", { threadId: id, cause }).pipe(
            Effect.as(undefined),
          ),
        ),
      );
      if (turns === undefined) unreadable += 1;
      else left.set(id, turns);
    }
    while (left.size > 0) {
      let wrote = false;
      for (const [id, turns] of left) {
        if (turns.length === 0) {
          yield* markDone(id);
          left.delete(id);
        } else if (!(yield* isWorking(id))) {
          yield* store(turns.slice(0, TURNS_AT_A_TIME).flat());
          left.set(id, turns.slice(TURNS_AT_A_TIME));
          wrote = true;
          yield* Effect.sleep(PAUSE);
        }
      }
      if (!wrote && left.size > 0) yield* Effect.sleep(LOOK_FOR_A_GAP);
    }
    if (unreadable === 0) yield* markDone("all");
  });
};
