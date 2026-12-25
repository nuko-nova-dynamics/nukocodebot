import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import { provideSql } from "../openWork/OpenWorkService.testkit.ts";
import { OWNER_MESSAGES_INDEX, readOwnerTexts } from "./ownerTexts.ts";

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
