import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import * as Sqlite from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../../persistence/Migrations.ts";
import {
  ensureHandBackTables,
  hasPendingHandBack,
  importHandBack,
  readHandBackBatch,
  readHandBackHistory,
  readHandBackPrompt,
  recordStandbyReceipt,
} from "./handBack.ts";

it.layer(Sqlite.layer({ filename: ":memory:" }))("standby hand-backs", (it) => {
  it.effect("returns the newest whole exchanges within one MiB across hand-backs", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({});
      yield* ensureHandBackTables(sql);
      const bot = ThreadId.make("archive-bot");
      const record = {
        standbyEnvironmentId: EnvironmentId.make("standby"),
        homeRevision: 1,
        summary: "",
      };
      for (const period of [1, 2]) {
        const exchanges = Array.from({ length: 20 }, (_, i) => ({
          messageId: MessageId.make(`${period}-${i}`),
          receivedAt: "2026-01-01T00:00:00Z",
          text: "u".repeat(16_000),
          reply: "b".repeat(32_000),
          status: "answered" as const,
          memoryUnavailable: false,
        }));
        yield* importHandBack(sql, bot, { ...record, handBackId: `outage-${period}`, exchanges });
      }
      const history = yield* readHandBackHistory(sql, bot);
      assert.lengthOf(history, 21);
      assert.equal(history[0]?.messageId, "1-19");
      assert.equal(history.at(-1)?.messageId, "2-19");
    }),
  );
  it.effect(
    "leads with the period and latest replies and pages the older conversation in order",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureHandBackTables(sql);
        const bot = ThreadId.make("paging-bot");
        const exchanges = Array.from({ length: 15 }, (_, i) => ({
          messageId: MessageId.make(`message-${i}`),
          receivedAt: `2026-01-01T00:${String(i).padStart(2, "0")}:00.000Z`,
          text: `User ${i} ` + "x".repeat(470),
          reply: `Reply ${i} ` + "y".repeat(570),
          status: "answered" as const,
          memoryUnavailable: false,
        }));
        yield* importHandBack(sql, bot, {
          handBackId: "bounded-return",
          standbyEnvironmentId: EnvironmentId.make("standby"),
          homeRevision: 1,
          summary: "",
          exchanges,
        });
        assert.isTrue(hasPendingHandBack(sql, bot));
        const prompt = () =>
          readHandBackPrompt(sql, bot, "Current turn", [], Effect.succeed(2_600));
        const first = (yield* prompt())!;
        assert.include(first.context, '"messageCount":15');
        assert.include(first.context, exchanges[0]!.receivedAt);
        assert.include(first.context, exchanges[14]!.receivedAt);
        assert.include(first.context, exchanges[14]!.reply);
        assert.notInclude(first.context, exchanges[13]!.text);
        assert.isBelow(first.context.indexOf("standby digest"), first.context.indexOf("User 0"));
        yield* recordStandbyReceipt(sql, {
          threadId: bot,
          status: "completed",
          nukoStandbyThrough: first.through,
        });
        const second = (yield* prompt())!;
        assert.notInclude(second.context, "standby digest");
        assert.notInclude(second.context, "Reply 14");
        assert.include(second.context, "Reply 0");
        assert.include(second.context, "User 1");
      }),
  );
  it.effect(
    "keeps ordered history on a lost acknowledgement, rejecting changes, and pages lengthy quoted replies without splitting characters",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({});
        yield* ensureHandBackTables(sql);
        const bot = ThreadId.make("home-bot");
        const reply = "🌅".repeat(1_500);
        const record = {
          handBackId: "return-1",
          standbyEnvironmentId: EnvironmentId.make("standby"),
          homeRevision: 1,
          summary: "The tide changed.",
          exchanges: [
            {
              messageId: MessageId.make("outage-1"),
              text: "?",
              receivedAt: "2026-01-01T00:00:00Z",
              reply,
              status: "answered" as const,
              memoryUnavailable: false,
            },
          ],
        };
        yield* importHandBack(sql, bot, record);
        yield* importHandBack(sql, bot, { ...record });
        assert.equal(
          (yield* Effect.flip(importHandBack(sql, bot, { ...record, homeRevision: 2 })))._tag,
          "StandbyError",
        );
        const later = {
          ...record,
          handBackId: "return-2",
          exchanges: [
            {
              ...record.exchanges[0]!,
              messageId: MessageId.make("outage-2"),
              text: "Later",
              reply: null,
              status: "interrupted" as const,
            },
          ],
        };
        yield* importHandBack(sql, bot, later);
        assert.deepEqual(yield* readHandBackHistory(sql, bot), [
          ...record.exchanges,
          ...later.exchanges,
        ]);
        assert.deepEqual(yield* readHandBackHistory(sql, ThreadId.make("other")), []);
        let through = 0;
        let transcript = "";
        for (;;) {
          const page = yield* readHandBackBatch(sql, bot, through, 2_000);
          if (!page.entries.length) break;
          assert.isAbove(page.through, through);
          for (const entry of page.entries) {
            const data = JSON.parse(entry) as { speaker: string; text: string };
            if (data.speaker === "bot") {
              assert.isTrue(data.text.isWellFormed());
              transcript += data.text;
            }
          }
          through = page.through;
        }
        assert.equal(transcript, reply);
      }),
  );
});

it.effect("reloads pending imports and keeps receipts durable across database connections", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filename = yield* fs.makeTempFileScoped();
    const bot = ThreadId.make("durable-bot");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureHandBackTables(sql);
      yield* importHandBack(sql, bot, {
        handBackId: "durable-return",
        standbyEnvironmentId: EnvironmentId.make("standby"),
        homeRevision: 1,
        summary: "A prior exchange",
        exchanges: [],
      });
    }).pipe(Effect.provide(Sqlite.layer({ filename })));
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureHandBackTables(sql);
      assert.isTrue(hasPendingHandBack(sql, bot));
      const prompt = readHandBackPrompt(sql, bot, "", [], Effect.succeed(8_000));
      const first = (yield* prompt)!;
      const receipt = recordStandbyReceipt(sql, {
        threadId: bot,
        status: "completed",
        nukoStandbyThrough: first.through,
      });
      yield* sql
        .withTransaction(Effect.andThen(receipt, Effect.fail("rollback")))
        .pipe(Effect.flip);
      assert.deepEqual(yield* prompt, first);
      yield* receipt;
    }).pipe(Effect.provide(Sqlite.layer({ filename })));
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureHandBackTables(sql);
      assert.isFalse(hasPendingHandBack(sql, bot));
      assert.lengthOf(yield* sql`SELECT * FROM nuko_standby_received_context WHERE bot=${bot}`, 1);
    }).pipe(Effect.provide(Sqlite.layer({ filename })));
  }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
);
