import { assert, it } from "@effect/vitest";
import { AuthSessionId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadTimelineItem } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  ensureMessageSeenTable,
  nukoMessageSeenOnItems,
  readMessageSeen,
  recordMessageSeen,
} from "./seen.ts";

const bot = ThreadId.make("bot-nico");
const sent = TurnItemId.make("item-sent");
const other = TurnItemId.make("item-other");
const mac = AuthSessionId.make("session-mac");
const phone = AuthSessionId.make("session-phone");

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureMessageSeenTable(sql);
  for (const id of [sent, other]) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
      VALUES (${id}, ${bot}, 1, 'dynamic_tool', 'completed', '2026-11-30T15:43:48.000Z', '{}')
    `;
  }
  for (const [id, label] of [
    [mac, "owners-mac-nuko"],
    [phone, "iPhone"],
  ] as const) {
    yield* sql`
      INSERT INTO auth_sessions (session_id, subject, scopes, method, client_label, issued_at, expires_at)
      VALUES (${id}, 'one-time-token', '[]', 'bearer-access-token', ${label},
        '2026-11-30T00:00:00.000Z', '2027-11-30T00:00:00.000Z')
    `;
  }
  return sql;
});

const sighting = (seenAt: string, client: "desktop" | "ios" = "desktop") => ({
  threadId: bot,
  itemId: sent,
  client,
  appVersion: "0.1.31",
  seenAt,
});

it.effect("keeps each app's first sighting of a sent message, with the session's name", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    assert.isTrue(yield* recordMessageSeen(sql, mac, sighting("2026-11-30T15:44:00.000Z")));
    assert.isFalse(yield* recordMessageSeen(sql, mac, sighting("2026-11-30T16:00:00.000Z")));
    assert.isTrue(
      yield* recordMessageSeen(sql, phone, sighting("2026-11-30T15:50:00.000Z", "ios")),
    );
    // An id that is no tool call of the thread is not stored.
    assert.isFalse(
      yield* recordMessageSeen(sql, mac, {
        ...sighting("2026-11-30T15:44:00.000Z"),
        itemId: TurnItemId.make("item-elsewhere"),
      }),
    );

    const seen = (yield* readMessageSeen(sql, bot, [sent])).get(sent) ?? [];
    assert.deepStrictEqual(
      seen.map(({ client, session, seenAt }) => ({ client, session, seenAt })),
      [
        { client: "desktop", session: "owners-mac-nuko", seenAt: "2026-11-30T15:44:00.000Z" },
        { client: "ios", session: "iPhone", seenAt: "2026-11-30T15:50:00.000Z" },
      ],
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("tells a Bot's thread read where each sent message was seen, and when nowhere", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    const unseen = TurnItemId.make("item-unseen");
    yield* recordMessageSeen(sql, mac, sighting("2026-11-30T15:44:00.000Z"));
    const tool = (toolName: string, output: unknown) =>
      ({ type: "dynamic_tool", toolName, output }) as unknown as OrchestrationV2TurnItem;
    const rows = [
      { itemId: sent, item: tool("t3-code.send_to_user", { sentMessage: "Merged." }) },
      { itemId: unseen, item: tool("t3-code.send_to_user", { sentMessage: "Deployed." }) },
      { itemId: other, item: tool("t3-code.t3_thread_read", {}) },
    ];
    const read = (botConfig: object | null) =>
      nukoMessageSeenOnItems(
        { id: bot, botConfig, lineage: { parentThreadId: null } },
        rows.map((row) => ({ sourceThreadId: bot, sourceItemId: row.itemId, item: row.item })),
        rows.map(
          (row) =>
            ({ sourceThreadId: bot, itemId: row.itemId }) as OrchestratorMcpThreadTimelineItem,
        ),
      );

    const items = yield* read({ enabled: true, muteChildren: false });
    assert.deepStrictEqual(
      items.map((item) => item.seen?.map((entry) => entry.session)),
      [["owners-mac-nuko"], [], undefined],
    );
    // A coding thread's sent messages are not tracked, so its read says nothing about them.
    const coding = yield* read(null);
    assert.deepStrictEqual(
      coding.map((item) => item.seen),
      [undefined, undefined, undefined],
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
