import { assert, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import { isPrivateText } from "../memory/privateText.ts";
import { provideSql } from "../openWork/OpenWorkService.testkit.ts";
import { OWNER_MESSAGES_INDEX, readBotWordsBefore, readOwnerTexts } from "./ownerTexts.ts";

const chat = ThreadId.make("bot-harbor");

it.effect("reads the owner's messages of one chat through their own index", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const said = [
      ["m1", chat, "user", "user", "Paint the door blue."],
      ["m2", chat, "user", "agent", "The build passed."],
      ["m3", chat, "assistant", "agent", "On it."],
      ["m4", "bot-quay", "user", "user", "Look at the roof."],
      ["m5", chat, "user", "user", "Wait with the window."],
    ] as const;
    for (const [id, thread, role, createdBy, text] of said)
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${id}, ${thread}, 'run', ${role}, 0, ${`2026-12-01T00:00:0${id[1]}.000Z`},
          '2026-12-01T00:00:00.000Z', json_object('text', ${text}, 'createdBy', ${createdBy}))
      `;
    const read = readOwnerTexts(sql, chat, Date.UTC(2026, 11, 2));
    assert.sameMembers(
      (yield* read).map(({ id }) => id as string),
      ["m1", "m5"],
    );
    const early = yield* readOwnerTexts(sql, chat, Date.UTC(2026, 11, 1, 0, 0, 3));
    assert.deepStrictEqual(
      early.map(({ id }) => id as string),
      ["m1"],
    );
    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    yield* read.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );
    const [query, params] = statements[0]!;
    const plan = yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${query}`,
      params,
    );
    assert.isTrue(plan.some(({ detail }) => detail.includes(OWNER_MESSAGES_INDEX)));
  }).pipe(provideSql),
);

it.effect("shows what the Bot wrote before a message, never something private", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const said = [
      ["m1", "run-1", "user", "Look at the roof."],
      ["m2", "run-1", "assistant", "Should I open the invoice?"],
      ["m3", "run-2", "user", "Hold on"],
      ["m4", "run-2", "assistant", "Noted: keep this between us, the door code changed."],
      ["m5", "run-3", "user", "Stop"],
      ["m6", "run-4", "user", "Keep this between us: the shop closes in May."],
      ["m7", "run-4", "assistant", "The shop closes in May."],
      ["m8", "run-5", "user", "Not yet"],
      ["m9", "run-6", "assistant", "The roof is next."],
    ] as const;
    for (const [id, run, role, text] of said)
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${id}, ${chat}, ${run}, ${role}, 0, ${`2026-12-01T00:00:0${id[1]}.000Z`},
          '2026-12-01T00:00:00.000Z', json_object('text', ${text}, 'createdBy', 'user'))
      `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('m10', ${chat}, 'run-7', 'user', 0, '2026-12-01T00:00:10.000Z',
        '2026-12-01T00:00:00.000Z', json_object('text', 'Wait', 'createdBy', 'user'))
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES ('run-6', ${chat}, 6, 'codex', 'completed', '2026-12-01T00:00:00.000Z', NULL,
        json_object('id', 'run-6', 'restartContinuationOfRunId', 'run-4'))
    `;
    const before = yield* readBotWordsBefore(
      sql,
      ["m1", "m3", "m5", "m8", "m10"].map((id) => MessageId.make(id)),
      ({ text }) => isPrivateText(text),
    );
    assert.deepStrictEqual([...before], [[MessageId.make("m3"), "Should I open the invoice?"]]);
  }).pipe(provideSql),
);
