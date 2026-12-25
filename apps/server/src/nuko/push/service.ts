import type { AuthClientSession } from "@t3tools/contracts/auth";
import type { AuthSessionId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import { nukoBotMessageKind, nukoUrgentAlerts } from "@t3tools/contracts/nuko/notifications";
import {
  NukoPushError,
  type NukoDesktopPresenceInput,
  type NukoPushRegistration,
} from "@t3tools/contracts/nuko/push";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { NukoBotChat } from "../botChat/BotChatService.ts";
import {
  ensureUserDeliveryOutboxTable,
  hasOutboxDeliveryForMessage,
  hasOutboxDeliveryForQuestion,
  makeNukoPushOutboxDeliverer,
  pruneConfirmedUserDeliveries,
  type PushOutboxSendResult,
  type PushOutboxTarget,
} from "../notifications/userDeliveryOutbox.ts";
import { createApnsClient, isApnsDeadline, readApnsConfig } from "./apns.ts";
import { createDesktopPresenceTracker } from "./desktopPresence.ts";
import { buildNukoPushDelivery, type NukoPushEventDelivery, runNukoPushEvents } from "./events.ts";
import { tellPagingBroken } from "./pagingCheck.ts";
import { createPushStore, isPairedIphone, setupPushStore, unregistered } from "./store.ts";

const parseOutboxCandidate = (
  itemId: string,
):
  | { readonly kind: "message"; readonly threadId: ThreadId; readonly at: string }
  | { readonly kind: "question"; readonly threadId: ThreadId; readonly questionId: string }
  | null => {
  try {
    const parsed: unknown = JSON.parse(itemId);
    if (!Array.isArray(parsed) || parsed.length < 3) return null;
    const [kind, threadId, third, fourth] = parsed;
    if (typeof threadId !== "string") return null;
    if (kind === "message" && typeof third === "string") {
      return { kind: "message", threadId: threadId as ThreadId, at: third };
    }
    if (kind === "question" && typeof fourth === "string") {
      return { kind: "question", threadId: threadId as ThreadId, questionId: fourth };
    }
  } catch {
    // Not a JSON candidate id.
  }
  return null;
};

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
    readonly sendUrgent: (input: {
      readonly botThreadId: ThreadId;
      readonly text: string;
      readonly collapseId: string;
      readonly failedNight: boolean;
    }) => Effect.Effect<NukoUrgentPushResult>;
    readonly pagingBroken: (why: string) => Effect.Effect<void>;
    readonly changes: Stream.Stream<void>;
  }
>()("t3/nuko/push/service/NukoPush") {}

export type NukoUrgentPushResult =
  | { readonly state: "delivered"; readonly devices: number }
  | {
      readonly state: "failed";
      readonly devices: number;
      readonly failed: number;
      readonly reason: string;
      readonly retryable: boolean;
    }
  | { readonly state: "error" }
  | {
      readonly state: "skipped";
      readonly reason:
        | "push_not_configured"
        | "not_a_bot"
        | "urgent_alerts_off"
        | "notifications_off"
        | "no_registered_iphone";
    };

const URGENT_PUSH_LIFETIME_MS = 60 * 60_000;

export const makeNukoUrgentPusher = (deps: {
  readonly environmentId: EnvironmentId;
  readonly getThreadShell: ProjectionStore.ProjectionStoreV2["Service"]["getThreadShell"];
  readonly listTargets: (
    now: number,
  ) => Effect.Effect<ReadonlyArray<PushOutboxTarget>, SqlError.SqlError | string>;
  readonly sendToTarget: (
    target: PushOutboxTarget,
    delivery: NukoPushEventDelivery,
  ) => Effect.Effect<PushOutboxSendResult>;
}): NukoPush["Service"]["sendUrgent"] =>
  Effect.fn("NukoPush.sendUrgent")(
    function* (input) {
      const thread = yield* deps.getThreadShell(input.botThreadId);
      if (
        thread === null ||
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        !nukoIsBot(thread)
      ) {
        return { state: "skipped", reason: "not_a_bot" } as const;
      }
      if (!nukoUrgentAlerts(thread.botConfig.notifications)) {
        return { state: "skipped", reason: "urgent_alerts_off" } as const;
      }
      const now = yield* Clock.currentTimeMillis;
      const delivery = buildNukoPushDelivery(
        {
          bot: thread,
          threadId: thread.id,
          kind: nukoBotMessageKind({
            chief: thread.botConfig.chief,
            messagedKind: input.failedNight ? "failedNight" : undefined,
          }),
          priority: "urgent",
          text: input.text,
        },
        deps.environmentId,
        now,
        now + URGENT_PUSH_LIFETIME_MS,
        false,
        input.collapseId,
      );
      if (delivery?.kind !== "alert") {
        return { state: "skipped", reason: "notifications_off" } as const;
      }
      const targets = yield* deps.listTargets(now);
      if (targets.length === 0)
        return { state: "skipped", reason: "no_registered_iphone" } as const;
      const results = yield* Effect.forEach(
        targets,
        (target) => deps.sendToTarget(target, delivery),
        { concurrency: 4 },
      );
      const failures = results.filter((result) => result.status !== "sent");
      const outcome: NukoUrgentPushResult =
        failures.length === 0
          ? { state: "delivered", devices: targets.length }
          : {
              state: "failed",
              devices: targets.length,
              failed: failures.length,
              reason: failures.map((result) => result.error ?? result.status).join("; "),
              retryable: failures.some((result) => result.status === "retry"),
            };
      yield* Effect.logInfo("Nuko urgent push", outcome);
      return outcome;
    },
    Effect.orElseSucceed((): NukoUrgentPushResult => ({ state: "error" })),
  );

export function classifyApnsPushResponse(response: {
  readonly status: number;
  readonly reason: string | null;
}): PushOutboxSendResult {
  const { status, reason } = response;
  if (status >= 200 && status < 300) return { status: "sent" };
  const stale = status === 410 && (reason === "Unregistered" || reason === "ExpiredToken");
  const invalidToken = stale || reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic";
  if (invalidToken) return { status: "invalid_token" };
  if (status === 429) {
    return { status: "retry", retryDelayMs: 60_000, error: reason ?? "TooManyRequests" };
  }
  if (status >= 500) {
    return { status: "retry", retryDelayMs: 60_000, error: reason ?? String(status) };
  }
  // Non-retryable 4xx (e.g. PayloadTooLarge): do not loop forever.
  return { status: "rejected", error: `${status} ${reason ?? "unknown"}` };
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const setup = yield* setupPushStore(sql).pipe(
    Effect.andThen(ensureUserDeliveryOutboxTable(sql)),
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

  const pushNotConfigured: NukoUrgentPushResult = {
    state: "skipped",
    reason: "push_not_configured",
  };
  let sendUrgent: NukoPush["Service"]["sendUrgent"] = Effect.fn("NukoPush.sendUrgent")(() =>
    Effect.succeed(pushNotConfigured),
  );

  if (setup && config !== null) {
    const client = yield* Effect.acquireRelease(
      Effect.sync(() => createApnsClient(config)),
      (instance) => Effect.sync(() => instance.close()),
    );
    const pending = new Set<string>();
    const simultaneousSends = yield* Semaphore.make(4);
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const environmentId = yield* environment.getEnvironmentId;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const chat = yield* Effect.serviceOption(NukoBotChat);

    const sendDeliveryToTarget = (
      target: { readonly token: string; readonly registeredAt: number },
      delivery: NukoPushEventDelivery,
    ): Effect.Effect<PushOutboxSendResult> =>
      simultaneousSends.withPermit(
        Effect.gen(function* () {
          const current = {
            ...target,
            bundleId: config.bundleId,
            environment: config.environment,
          };
          const checkedAt = yield* Clock.currentTimeMillis;
          if (!(yield* store.isCurrent({ ...current, now: checkedAt }))) {
            return { status: "invalid_token" as const };
          }
          const now = yield* Clock.currentTimeMillis;
          if (delivery.expiration * 1000 <= now) {
            return { status: "retry" as const, retryDelayMs: 5_000, error: "expired_attempt" };
          }
          const result = yield* Effect.tryPromise({
            try: () =>
              client.send({
                token: current.token,
                kind: delivery.kind,
                payload: delivery.payload,
                expiration: delivery.expiration,
                ...(delivery.kind === "background"
                  ? { collapseId: "nuko-needs-you" }
                  : delivery.collapseId !== undefined
                    ? { collapseId: delivery.collapseId }
                    : {}),
              }),
            catch: (error) => (isApnsDeadline(error) ? "deadline" : "transport"),
          }).pipe(
            Effect.map((response) => ({ response })),
            Effect.catch((failure) => Effect.succeed({ failure })),
          );
          if ("failure" in result) {
            return {
              status: "retry" as const,
              retryDelayMs: result.failure === "deadline" ? 15_000 : 60_000,
              error: result.failure,
            };
          }
          const { status, reason, invalidAt } = result.response;
          yield* Effect.annotateCurrentSpan({
            "nuko.apns.status": status,
            "nuko.apns.reason": reason ?? "",
            "nuko.apns.kind": delivery.kind,
          });
          const succeeded = status >= 200 && status < 300;
          const stale = status === 410 && (reason === "Unregistered" || reason === "ExpiredToken");
          const changed = yield* store.record({
            ...current,
            successAt: succeeded ? DateTime.formatIso(yield* DateTime.now) : null,
            appleError: succeeded ? null : (reason ?? String(status)),
            invalidAt: stale ? (invalidAt ?? current.registeredAt) : null,
          });
          if (changed) yield* publish;
          return classifyApnsPushResponse(result.response);
        }).pipe(
          Effect.orElseSucceed(() => ({
            status: "retry" as const,
            retryDelayMs: 60_000,
            error: "storage_error",
          })),
        ),
      );

    sendUrgent = makeNukoUrgentPusher({
      environmentId,
      getThreadShell: projections.getThreadShell,
      listTargets: (now) =>
        store
          .prune(now)
          .pipe(Effect.andThen(store.targets(config.bundleId, config.environment, now))),
      sendToTarget: sendDeliveryToTarget,
    });

    const pushOutbox = makeNukoPushOutboxDeliverer({
      sql,
      environmentId,
      projections,
      ...(Option.isSome(chat) ? { chat: chat.value } : {}),
      isDesktopActive: (botThreadId, now) => desktopPresence.isActive(botThreadId, now),
      buildDelivery: buildNukoPushDelivery,
      listTargets: (now) =>
        store
          .prune(now)
          .pipe(Effect.andThen(store.targets(config.bundleId, config.environment, now))),
      sendToTarget: sendDeliveryToTarget,
    });

    const isTrackedInOutbox = Effect.fnUntraced(function* (itemId: string) {
      const candidate = parseOutboxCandidate(itemId);
      if (candidate === null) return false;
      if (candidate.kind === "message") {
        return yield* hasOutboxDeliveryForMessage(sql, candidate.threadId, candidate.at);
      }
      return yield* hasOutboxDeliveryForQuestion(sql, candidate.threadId, candidate.questionId);
    });

    const run = runNukoPushEvents(
      (item) =>
        Effect.gen(function* () {
          // If this message or question card is tracked in the durable outbox, let the outbox own
          // delivery so there are no duplicate pushes and retries survive restarts.
          if (yield* isTrackedInOutbox(item.id)) {
            yield* Effect.forkIn(pushOutbox.flush().pipe(Effect.ignoreCause), scope);
            return;
          }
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
                                  : delivery.collapseId !== undefined
                                    ? { collapseId: delivery.collapseId }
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
                          const delay = status === 429 ? 60_000 : status >= 500 ? 900_000 : 0;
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
    // Immediately catch up any unconfirmed outbox pushes from before a restart, then sweep periodically.
    yield* Effect.forkScoped(
      pushOutbox
        .flush()
        .pipe(
          Effect.ignoreCause,
          Effect.andThen(
            Effect.forever(
              Effect.sleep("5 seconds").pipe(
                Effect.andThen(pushOutbox.flush()),
                Effect.ignoreCause,
              ),
            ),
          ),
        ),
    );
  }
  // Run outbox expiration/pruning even when APNs is unconfigured so confirmed and expired rows
  // never accumulate in SQLite or the partial pending index.
  if (setup) {
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.sleep("1 minute").pipe(
          Effect.andThen(Clock.currentTimeMillis),
          Effect.flatMap((now) =>
            (config === null ? Effect.void : store.prune(now)).pipe(
              Effect.andThen(pruneConfirmedUserDeliveries(sql, now)),
            ),
          ),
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
    sendUrgent,
    pagingBroken: Effect.fn("NukoPush.pagingBroken")((why: string) =>
      tellPagingBroken(sql, why).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Nuko could not tell the chief that a page failed.", { cause }),
        ),
        Effect.asVoid,
      ),
    ),
    changes: Stream.fromPubSub(changes),
  });
});

export const layer = Layer.effect(NukoPush, make);
