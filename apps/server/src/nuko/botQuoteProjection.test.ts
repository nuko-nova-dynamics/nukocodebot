import { expect, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import { nukoResolveBotQuoteFilter } from "./botQuoteProjection.ts";

it.effect("reads queued inputs by send time and can find an older executed run", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const thread = ThreadId.make("chief");
    const queued = RunId.make("queued");
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES
        ('question', ${thread}, 1, 'codex', 'completed', '2026-11-30T05:00:00.000Z',
          '{"startedAt":"2026-11-30T05:00:00.000Z"}'),
        (${queued}, ${thread}, 2, 'codex', 'queued', '2026-11-30T05:09:00.000Z', '{"startedAt":null}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES
        ('yes', ${thread}, 'question', 'user', 0, '2026-11-30T05:08:42.000Z', '2026-11-30T05:08:42.000Z', '{}'),
        ('no', ${thread}, ${queued}, 'user', 0, '2026-11-30T05:09:00.000Z', '2026-11-30T05:09:00.000Z', '{}'),
        ('after-call', ${thread}, ${queued}, 'user', 0, '2026-11-30T05:12:00.000Z', '2026-11-30T05:12:00.000Z', '{}')
    `;
    expect(
      yield* nukoResolveBotQuoteFilter(sql, thread, {
        nukoQuoteTimeRange: {
          from: "2026-11-30T05:06:00.000Z",
          before: "2026-11-30T05:11:00.000Z",
        },
      }),
    ).toMatchObject({ messageIds: expect.arrayContaining(["yes", "no"]) });
    expect(
      yield* nukoResolveBotQuoteFilter(sql, thread, {
        nukoQuotePreviousRun: { at: "2026-11-30T05:09:00.000Z", exclude: queued },
      }),
    ).toMatchObject({ runIds: ["question"] });
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);
