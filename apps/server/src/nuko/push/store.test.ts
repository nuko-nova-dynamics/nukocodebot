import * as DateTime from "effect/DateTime";
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { createPushStore, setupPushStore } from "./store.ts";

const firstPhone = AuthSessionId.make("phone-one");
const secondPhone = AuthSessionId.make("phone-two");
const now = Date.parse("2026-10-01T16:00:00.000Z");
const app = { bundleId: "com.nukonova.nuko", environment: "production" };

const setup = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* setupPushStore(sql);
  const addSession = (
    id: AuthSessionId,
    options?: { subject?: string; os?: string; scope?: string },
  ) =>
    sql`
      INSERT INTO auth_sessions (
        session_id, subject, scopes, method, client_device_type, client_os, issued_at, expires_at
      ) VALUES (
        ${id}, ${options?.subject ?? "one-time-token"},
        ${JSON.stringify([options?.scope ?? AuthOrchestrationReadScope])},
        'dpop-access-token', 'mobile', ${options?.os ?? "iOS"},
        ${DateTime.formatIso(DateTime.makeUnsafe(now))}, '2026-11-01T16:00:00.000Z'
      )
    `;
  return { sql, addSession, store: createPushStore(sql) };
});

it.effect("only live iPhone pairing sessions with orchestration access can register", () =>
  Effect.gen(function* () {
    const { store, sql, addSession } = yield* setup();
    const android = AuthSessionId.make("android");
    const cloud = AuthSessionId.make("cloud");
    const limited = AuthSessionId.make("limited");
    yield* addSession(firstPhone);
    yield* addSession(secondPhone);
    yield* addSession(android, { os: "Android" });
    yield* addSession(cloud, { subject: "cloud-connect" });
    yield* addSession(limited, { scope: "access:read" });
    for (const sessionId of [android, cloud, limited]) {
      assert.isFalse(yield* store.register({ ...app, sessionId, token: "1111", now }));
    }
    assert.isTrue(yield* store.register({ ...app, sessionId: firstPhone, token: "abcd", now }));
    assert.isTrue(yield* store.register({ ...app, sessionId: secondPhone, token: "dcba", now }));
    yield* sql`UPDATE auth_sessions SET revoked_at = '2026-10-01T16:01:00.000Z' WHERE session_id = ${firstPhone}`;
    assert.isFalse(yield* store.register({ ...app, sessionId: firstPhone, token: "abcd", now }));
    const targets = yield* store.targets(app.bundleId, app.environment, now + 1);
    assert.deepEqual(
      targets.map((target) => target.token),
      ["dcba"],
    );
    yield* store.prune(now + 1);
    assert.isFalse((yield* store.statuses(app.bundleId, app.environment)).has(firstPhone));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("deduplicates tokens and ignores invalidation for newer registrations", () =>
  Effect.gen(function* () {
    const { store, addSession } = yield* setup();
    yield* addSession(firstPhone);
    yield* addSession(secondPhone);
    yield* store.register({ ...app, sessionId: firstPhone, token: "abcd", now });
    yield* store.register({ ...app, sessionId: secondPhone, token: "abcd", now });
    assert.lengthOf(yield* store.targets(app.bundleId, app.environment, now), 1);
    yield* store.register({ ...app, sessionId: firstPhone, token: "ef01", now: now + 10 });
    yield* store.record({
      ...app,
      token: "abcd",
      registeredAt: now,
      successAt: null,
      appleError: "Unregistered",
      invalidAt: now + 1,
    });
    const statuses = yield* store.statuses(app.bundleId, app.environment);
    assert.deepEqual(statuses.get(firstPhone), {
      registered: true,
      lastSucceededAt: null,
      lastAppleError: null,
    });
    assert.deepEqual(statuses.get(secondPhone), {
      registered: false,
      lastSucceededAt: null,
      lastAppleError: "Unregistered",
    });
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
