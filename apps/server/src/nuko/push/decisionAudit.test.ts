import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { persistAlreadyVisitedPushDecisions } from "./decisionAudit.ts";

const today = Date.UTC(2026, 11, 5);
const week = 7 * 24 * 60 * 60 * 1_000;
const original = {
  environmentId: EnvironmentId.make("fixture-home"),
  botThreadId: ThreadId.make("fixture-bot"),
  messageAtMs: today - 10_000,
  observedAtMs: today,
};

it.effect("counts each scoped skip once and stores only its identifying metadata", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const noisyInput = { ...original, messagePreview: "fixture content not for the audit" };
    yield* persistAlreadyVisitedPushDecisions(sql, [noisyInput, noisyInput], today);
    yield* persistAlreadyVisitedPushDecisions(
      sql,
      [
        { ...noisyInput, observedAtMs: today + 5 },
        { ...original, environmentId: EnvironmentId.make("fixture-other") },
        { ...original, botThreadId: ThreadId.make("fixture-second-bot") },
      ],
      today + 5,
    );
    const rows =
      yield* sql`SELECT * FROM nuko_push_decision_audit ORDER BY environment_id, bot_thread_id`;
    const expected = {
      environment_id: original.environmentId,
      bot_thread_id: original.botThreadId,
      message_at_ms: original.messageAtMs,
      reason: "already_visited",
      observed_at_ms: today,
    };
    assert.deepEqual(rows, [
      expected,
      { ...expected, bot_thread_id: "fixture-second-bot" },
      { ...expected, environment_id: "fixture-other" },
    ]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("ages out first observations on an idle flush and discards late batches", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Message age is not observation age.
    yield* persistAlreadyVisitedPushDecisions(sql, [original], today);
    yield* persistAlreadyVisitedPushDecisions(
      sql,
      [{ ...original, observedAtMs: today + week - 1 }],
      today + week - 1,
    );
    assert.lengthOf(yield* sql`SELECT 1 FROM nuko_push_decision_audit`, 1);
    yield* persistAlreadyVisitedPushDecisions(sql, [], today + week);
    yield* persistAlreadyVisitedPushDecisions(sql, [original], today + week);
    assert.lengthOf(yield* sql`SELECT 1 FROM nuko_push_decision_audit`, 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("bounds tied observations deterministically across the entire local server", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Put the two oldest logical messages first and last: insertion order cannot break this tie.
    const tied = Array.from({ length: 1_001 }, (_, index) => ({
      ...original,
      messageAtMs: today - (index + 1),
    }));
    const newer = {
      ...original,
      environmentId: EnvironmentId.make("another-env"),
      observedAtMs: today + 1,
    };
    yield* persistAlreadyVisitedPushDecisions(
      sql,
      [tied[999]!, ...tied.slice(0, 999), newer, tied[1_000]!],
      today + 1,
    );
    const [count] = yield* sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM nuko_push_decision_audit`;
    assert.equal(count?.count, 1_000);
    const [oldestKept] = yield* sql<{ at: number }>`
      SELECT MIN(message_at_ms) AS at FROM nuko_push_decision_audit WHERE environment_id = ${original.environmentId}
    `;
    assert.equal(oldestKept?.at, today - 999);
    assert.lengthOf(
      yield* sql`SELECT 1 FROM nuko_push_decision_audit WHERE environment_id = ${newer.environmentId}`,
      1,
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
