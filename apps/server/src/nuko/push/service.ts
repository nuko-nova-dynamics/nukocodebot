import {
  NukoPushError,
  type AuthClientSession,
  type AuthSessionId,
  type NukoDesktopPresenceInput,
  type NukoPushRegistration,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { createApnsClient, isApnsDeadline, readApnsConfig } from "./apns.ts";
import { createDesktopPresenceTracker } from "./desktopPresence.ts";
import { runNukoPushEvents } from "./events.ts";
import { createPushStore, isPairedIphone, setupPushStore, unregistered } from "./store.ts";

const unavailable = () => new NukoPushError({ reason: "unavailable" });
const invalidSession = () => new NukoPushError({ reason: "session" });
const storageError = () => new NukoPushError({ reason: "storage" });

export class NukoPush extends Context.Service<
  NukoPush,
  {
    readonly register: (
      session: AuthenticatedSession,
      input: NukoPushRegistration,
    ) => Effect.Effect<typeof unregistered, NukoPushError>;
    readonly unregister: (session: AuthenticatedSession) => Effect.Effect<void, NukoPushError>;
    readonly status: (
      session: AuthenticatedSession,
    ) => Effect.Effect<typeof unregistered, NukoPushError>;
    readonly decorateSessions: (
      sessions: ReadonlyArray<AuthClientSession>,
    ) => Effect.Effect<ReadonlyArray<AuthClientSession>>;
    readonly setDesktopPresence: (
      viewerId: string,
      input: NukoDesktopPresenceInput,
    ) => Effect.Effect<void>;
    readonly clearDesktopPresence: (viewerId: string) => Effect.Effect<void>;
    readonly changes: Stream.Stream<void>;
  }
>()("t3/nuko/push/service/NukoPush") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const setup = yield* setupPushStore(sql).pipe(
    Effect.as(true),
    Effect.catch(() =>
      Effect.logWarning("Nuko could not initialize push storage").pipe(Effect.as(false)),
    ),
  );
  const config = yield* Effect.tryPromise({
    try: () => readApnsConfig(),
    catch: unavailable,
  }).pipe(
    Effect.catch(() => Effect.logWarning("Nuko APNs settings are invalid").pipe(Effect.as(null))),
  );
  const store = createPushStore(sql);
  const desktopPresence = createDesktopPresenceTracker();
  const changes = yield* PubSub.sliding<void>(1);
  const publish = PubSub.publish(changes, undefined);
  const scope = yield* Effect.scope;

  if (setup && config !== null) {
    const client = yield* Effect.acquireRelease(
      Effect.sync(() => createApnsClient(config)),
      (instance) => Effect.sync(() => instance.close()),
    );
    const pending = new Set<string>();
    const simultaneousSends = yield* Semaphore.make(4);
    const run = runNukoPushEvents(
      (item) =>
        Effect.gen(function* () {
          if (pending.has(item.id) || pending.size >= 128) return;
          pending.add(item.id);
          yield* Effect.forkIn(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              yield* store.prune(now);
              const targets = yield* store.targets(config.bundleId, config.environment, now);
              yield* Effect.forEach(
                targets,
                (target) =>
                  Effect.gen(function* () {
                    for (let attempt = 0; attempt < 2; attempt += 1) {
                      const retry = yield* simultaneousSends.withPermit(
                        Effect.gen(function* () {
                          const current = {
                            ...target,
                            bundleId: config.bundleId,
                            environment: config.environment,
                          };
                          const checkedAt = yield* Clock.currentTimeMillis;
                          if (!(yield* store.isCurrent({ ...current, now: checkedAt })))
                            return null;
                          const delivery = yield* item.read;
                          const now = yield* Clock.currentTimeMillis;
                          if (delivery === null || delivery.expiration * 1000 <= now) return null;
                          const result = yield* Effect.tryPromise({
                            try: () =>
                              client.send({
                                token: current.token,
                                kind: delivery.kind,
                                payload: delivery.payload,
                                expiration: delivery.expiration,
                                ...(delivery.kind === "background"
                                  ? { collapseId: "nuko-needs-you" }
                                  : {}),
                              }),
                            catch: (error) => (isApnsDeadline(error) ? "deadline" : "transport"),
                          }).pipe(
                            Effect.map((response) => ({ response })),
                            Effect.catch((failure) => Effect.succeed({ failure })),
                          );
                          if ("failure" in result) {
                            return result.failure === "deadline"
                              ? null
                              : { delay: 60_000, now, expiration: delivery.expiration };
                          }
                          const { status, reason, invalidAt } = result.response;
                          const succeeded = status >= 200 && status < 300;
                          const stale =
                            status === 410 &&
                            (reason === "Unregistered" || reason === "ExpiredToken");
                          const changed = yield* store.record({
                            ...current,
                            successAt: succeeded ? DateTime.formatIso(yield* DateTime.now) : null,
                            appleError: succeeded ? null : (reason ?? String(status)),
                            invalidAt: stale ? (invalidAt ?? current.registeredAt) : null,
                          });
                          if (changed) yield* publish;
                          const delay =
                            status === 429 && reason === "TooManyRequests"
                              ? 60_000
                              : status >= 500
                                ? 900_000
                                : 0;
                          return { delay, now, expiration: delivery.expiration };
                        }),
                      );
                      if (
                        attempt > 0 ||
                        retry === null ||
                        retry.delay === 0 ||
                        retry.now + retry.delay >= retry.expiration * 1000
                      )
                        return;
                      yield* Effect.sleep(retry.delay);
                    }
                  }),
                { concurrency: 4, discard: true },
              );
            }).pipe(
              Effect.catch(() => Effect.logWarning("Nuko could not update push delivery state")),
              Effect.ensuring(
                Effect.sync(() => {
                  pending.delete(item.id);
                }),
              ),
            ),
            scope,
          );
        }),
      {
        isDesktopActive: (botThreadId, now) => desktopPresence.isActive(botThreadId, now),
      },
    );
    yield* Effect.forkScoped(run);
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.sleep("1 minute").pipe(
          Effect.andThen(Clock.currentTimeMillis),
          Effect.flatMap(store.prune),
          Effect.ignore,
        ),
      ),
    );
  }

  const hasPairedSession = (session: AuthenticatedSession) =>
    session.subject === "one-time-token" && session.method !== "browser-session-cookie";

  const status = Effect.fn("NukoPush.status")(function* (session: AuthenticatedSession) {
    if (!hasPairedSession(session)) return yield* invalidSession();
    if (config === null || !setup) return yield* unavailable();
    const statuses = yield* store
      .statuses(config.bundleId, config.environment)
      .pipe(Effect.mapError(storageError));
    return statuses.get(session.sessionId) ?? unregistered;
  });
  const unregister = Effect.fn("NukoPush.unregister")(function* (session: AuthenticatedSession) {
    if (!hasPairedSession(session)) return yield* invalidSession();
    if (!setup) return yield* storageError();
    yield* store.unregister(session.sessionId).pipe(Effect.mapError(storageError));
    yield* publish;
  });
  const register = Effect.fn("NukoPush.register")(function* (
    session: AuthenticatedSession,
    input: NukoPushRegistration,
  ) {
    if (!hasPairedSession(session)) return yield* invalidSession();
    if (config === null || !setup) return yield* unavailable();
    if (input.bundleId !== config.bundleId || input.environment !== config.environment) {
      return yield* new NukoPushError({ reason: "app-mismatch" });
    }
    const token = Redacted.value(input.token);
    if (!/^(?:[a-fA-F0-9]{2}){1,512}$/u.test(token)) {
      return yield* new NukoPushError({ reason: "invalid-token" });
    }
    const registered = yield* store
      .register({
        sessionId: session.sessionId,
        token: token.toLowerCase(),
        bundleId: config.bundleId,
        environment: config.environment,
        now: yield* Clock.currentTimeMillis,
      })
      .pipe(Effect.mapError(storageError));
    if (!registered) return yield* invalidSession();
    yield* publish;
    return yield* status(session);
  });
  const decorateSessions = Effect.fn("NukoPush.decorateSessions")(function* (
    sessions: ReadonlyArray<AuthClientSession>,
  ) {
    if (!sessions.some(isPairedIphone)) return sessions;
    const statuses =
      config === null || !setup
        ? new Map<AuthSessionId, typeof unregistered>()
        : yield* store
            .statuses(config.bundleId, config.environment)
            .pipe(Effect.orElseSucceed(() => new Map()));
    return sessions.map((session) =>
      isPairedIphone(session)
        ? { ...session, nukoPush: statuses.get(session.sessionId) ?? unregistered }
        : session,
    );
  });
  const setDesktopPresence = Effect.fn("NukoPush.setDesktopPresence")(function* (
    viewerId: string,
    input: NukoDesktopPresenceInput,
  ) {
    const now = yield* Clock.currentTimeMillis;
    desktopPresence.set(viewerId, input, now);
  });
  const clearDesktopPresence = (viewerId: string) =>
    Effect.sync(() => {
      desktopPresence.clear(viewerId);
    }).pipe(Effect.withSpan("NukoPush.clearDesktopPresence"));
  return NukoPush.of({
    register,
    unregister,
    status,
    decorateSessions,
    setDesktopPresence,
    clearDesktopPresence,
    changes: Stream.fromPubSub(changes),
  });
});

export const layer = Layer.effect(NukoPush, make);
