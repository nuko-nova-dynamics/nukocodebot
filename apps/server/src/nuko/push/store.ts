import * as DateTime from "effect/DateTime";
import { AuthOrchestrationReadScope, type AuthClientSession } from "@t3tools/contracts/auth";
import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { NukoPushStatus } from "@t3tools/contracts/nuko/pushStatus";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export function isPairedIphone(session: AuthClientSession) {
  return (
    session.subject === "one-time-token" &&
    session.method !== "browser-session-cookie" &&
    session.client.deviceType === "mobile" &&
    session.client.os?.toLowerCase() === "ios" &&
    session.scopes.includes(AuthOrchestrationReadScope)
  );
}

export const unregistered: NukoPushStatus = {
  registered: false,
  lastSucceededAt: null,
  lastAppleError: null,
};

export const setupPushStore = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS nuko_push_registrations (
    session_id TEXT PRIMARY KEY REFERENCES auth_sessions(session_id) ON DELETE CASCADE,
    token TEXT,
    bundle_id TEXT NOT NULL,
    environment TEXT NOT NULL,
    registered_at INTEGER NOT NULL,
    last_succeeded_at TEXT,
    last_apple_error TEXT,
    paused INTEGER NOT NULL DEFAULT 0
  )
`;

const activeSession = (sql: SqlClient.SqlClient, now: number) => sql`
  SELECT session_id FROM auth_sessions
  WHERE revoked_at IS NULL AND expires_at > ${DateTime.formatIso(DateTime.makeUnsafe(now))}
    AND subject = 'one-time-token'
    AND method IN ('bearer-access-token', 'dpop-access-token')
    AND client_device_type = 'mobile' AND lower(client_os) = 'ios'
    AND EXISTS (
      SELECT 1 FROM json_each(auth_sessions.scopes)
      WHERE value = ${AuthOrchestrationReadScope}
    )
`;

export function createPushStore(sql: SqlClient.SqlClient) {
  const register = Effect.fn("NukoPushStore.register")(function* (input: {
    sessionId: AuthSessionId;
    token: string;
    bundleId: string;
    environment: string;
    now: number;
  }) {
    const rows = yield* sql`
      INSERT INTO nuko_push_registrations (session_id, token, bundle_id, environment, registered_at)
      SELECT session_id, ${input.token}, ${input.bundleId}, ${input.environment}, ${input.now}
      FROM (${activeSession(sql, input.now)}) WHERE session_id = ${input.sessionId}
      ON CONFLICT(session_id) DO UPDATE SET
        registered_at = max(nuko_push_registrations.registered_at + 1, excluded.registered_at),
        last_succeeded_at = CASE WHEN nuko_push_registrations.token = excluded.token
          AND nuko_push_registrations.bundle_id = excluded.bundle_id
          AND nuko_push_registrations.environment = excluded.environment
          THEN nuko_push_registrations.last_succeeded_at ELSE NULL END,
        last_apple_error = CASE WHEN nuko_push_registrations.token = excluded.token
          AND nuko_push_registrations.bundle_id = excluded.bundle_id
          AND nuko_push_registrations.environment = excluded.environment
          THEN nuko_push_registrations.last_apple_error ELSE NULL END,
        paused = 0, token = excluded.token, bundle_id = excluded.bundle_id,
        environment = excluded.environment
      RETURNING session_id
    `;
    return rows.length > 0;
  });

  const unregister = Effect.fn("NukoPushStore.unregister")(function* (sessionId: AuthSessionId) {
    yield* sql`DELETE FROM nuko_push_registrations WHERE session_id = ${sessionId}`;
  });

  const statuses = Effect.fn("NukoPushStore.statuses")(function* (
    bundleId: string,
    environment: string,
  ) {
    const rows = yield* sql<{
      sessionId: AuthSessionId;
      registered: 0 | 1;
      lastSucceededAt: string | null;
      lastAppleError: string | null;
    }>`
      SELECT session_id AS "sessionId", token IS NOT NULL AS "registered",
        last_succeeded_at AS "lastSucceededAt", last_apple_error AS "lastAppleError"
      FROM nuko_push_registrations WHERE bundle_id = ${bundleId} AND environment = ${environment}
    `;
    return new Map(
      rows.map(
        ({ sessionId, registered, ...status }) =>
          [sessionId, { ...status, registered: registered === 1 }] as const,
      ),
    );
  });

  const targets = Effect.fn("NukoPushStore.targets")(function* (
    bundleId: string,
    environment: string,
    now: number,
  ) {
    return yield* sql<{ token: string; registeredAt: number }>`
      SELECT token, MAX(registered_at) AS "registeredAt" FROM nuko_push_registrations
      WHERE session_id IN (${activeSession(sql, now)}) AND token IS NOT NULL
        AND bundle_id = ${bundleId} AND environment = ${environment}
        AND paused = 0
      GROUP BY token
    `;
  });

  const isCurrent = Effect.fn("NukoPushStore.isCurrent")(function* (input: {
    token: string;
    bundleId: string;
    environment: string;
    registeredAt: number;
    now: number;
  }) {
    const rows = yield* sql`
      SELECT 1 FROM nuko_push_registrations
      WHERE token = ${input.token} AND bundle_id = ${input.bundleId}
        AND environment = ${input.environment} AND registered_at = ${input.registeredAt}
        AND paused = 0 AND session_id IN (${activeSession(sql, input.now)}) LIMIT 1
    `;
    return rows.length > 0;
  });

  const record = Effect.fn("NukoPushStore.record")(function* (input: {
    token: string;
    bundleId: string;
    environment: string;
    registeredAt: number;
    successAt: string | null;
    appleError: string | null;
    invalidAt: number | null;
  }) {
    const before =
      input.invalidAt === null ? input.registeredAt : Math.min(input.registeredAt, input.invalidAt);
    const changed = yield* sql`
      UPDATE nuko_push_registrations
      SET last_succeeded_at = coalesce(${input.successAt}, last_succeeded_at),
        last_apple_error = ${input.appleError},
        paused = CASE WHEN ${input.appleError} IN ('BadDeviceToken', 'DeviceTokenNotForTopic') THEN 1 ELSE 0 END,
        token = CASE WHEN ${input.invalidAt !== null} THEN NULL ELSE token END
      WHERE token = ${input.token} AND bundle_id = ${input.bundleId}
        AND environment = ${input.environment} AND registered_at <= ${before}
      RETURNING session_id
    `;
    return changed.length > 0;
  });

  const prune = Effect.fn("NukoPushStore.prune")(function* (now: number) {
    yield* sql`DELETE FROM nuko_push_registrations WHERE session_id NOT IN (${activeSession(sql, now)})`;
  });

  return { register, unregister, statuses, targets, isCurrent, record, prune };
}
