import * as SlowClock from "../../../testkit/slowClock.ts";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  EnvironmentId,
  EventId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  ensureUserDeliveryOutboxTable,
  makeNukoPushOutboxDeliverer,
  pruneConfirmedUserDeliveries,
  type PushOutboxSendResult,
} from "../notifications/userDeliveryOutbox.ts";
import { RoutineEvents } from "../routines/RoutineEvents.ts";
import { buildNukoPushDelivery, type NukoPushEventDelivery } from "./events.ts";
import {
  layer as pushServiceLayer,
  makePushWakeSignal,
  NukoPush,
  runNukoPushOutboxScheduler,
  runNukoPushPruneScheduler,
} from "./service.ts";
import { createPushStore, setupPushStore } from "./store.ts";

const envId = EnvironmentId.make("env-test");
const botThreadId = ThreadId.make("thread-bot-1");
const baseMs = Date.parse("2026-10-01T16:00:00.000Z");

const makeBotShell = (): OrchestrationV2ThreadShell =>
  ({
    id: botThreadId,
    projectId: ProjectId.make("project-1"),
    title: "Chief Bot",
    archivedAt: null,
    deletedAt: null,
    lastVisitedAt: null,
    pendingRuntimeRequest: null,
    latestRunStartedAt: null,
    groupedUnderThreadId: null,
    lineage: {
      relationshipToParent: "root",
      parentThreadId: null,
      workflowStep: false,
      sideChat: false,
    },
    botConfig: {
      enabled: true,
      chief: true,
      notifications: {
        messages: "alert",
        questions: "alert",
        approvals: "alert",
        routines: "alert",
        failedNight: "alert",
      },
    },
  }) as unknown as OrchestrationV2ThreadShell;

const makeQuestionChat = (questionText = "Need input?") =>
  ({
    findQuestion: (questionId: string) =>
      Effect.succeed({
        questionId,
        botThreadId,
        status: "open" as const,
        chiefReviewPending: false,
        question: questionText,
        listOnly: false,
      }),
  }) as never;

const makeProjections = (): Pick<
  ProjectionStore.ProjectionStoreV2["Service"],
  "getThreadShell" | "getRunMessage" | "getThreadRecords"
> => ({
  getThreadShell: (id) => Effect.succeed(id === botThreadId ? makeBotShell() : null),
  getRunMessage: () => Effect.undefined,
  getThreadRecords: () => Effect.succeed({ messages: [], turnItems: [], runs: [] } as never),
});

const insertOutboxRow = (
  sql: SqlClient.SqlClient,
  input: {
    readonly deliveryId: string;
    readonly sourceId: string;
    readonly occurredAt: string;
    readonly threadDeliveredAt: string | null;
    readonly pushDeliveredAt?: string | null;
    readonly nextRetryAt?: number;
    readonly updatedAt?: string;
  },
) =>
  sql`
    INSERT INTO nuko_user_delivery_outbox (
      delivery_id, thread_id, kind, run_id, source_id, occurred_at,
      thread_delivered_at, push_delivered_at, pushed_tokens_json,
      attempts, next_retry_at, last_error, created_at, updated_at
    ) VALUES (
      ${input.deliveryId}, ${botThreadId}, 'question', NULL, ${input.sourceId},
      ${input.occurredAt}, ${input.threadDeliveredAt}, ${input.pushDeliveredAt ?? null},
      '[]', 0, ${input.nextRetryAt ?? 0}, NULL, ${input.occurredAt},
      ${input.updatedAt ?? input.occurredAt}
    )
  `;

const insertSession = (sql: SqlClient.SqlClient, sessionId: AuthSessionId, expiresAt: string) =>
  sql`
    INSERT INTO auth_sessions (
      session_id, subject, scopes, method, client_device_type, client_os, issued_at, expires_at
    ) VALUES (
      ${sessionId}, 'one-time-token', ${JSON.stringify([AuthOrchestrationReadScope])},
      'dpop-access-token', 'mobile', 'iOS',
      ${DateTime.formatIso(DateTime.makeUnsafe(baseMs))}, ${expiresAt}
    )
  `;

const settle = Effect.gen(function* () {
  for (let i = 0; i < 6; i += 1) {
    yield* Effect.yieldNow;
  }
});

describe("Nuko push outbox and prune schedulers", () => {
  it.effect("runs zero idle flush and prune cycles over an hour when empty", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(baseMs);
      const sql = yield* SqlClient.SqlClient;
      yield* setupPushStore(sql);
      yield* ensureUserDeliveryOutboxTable(sql);

      let flushRuns = 0;
      let pruneRuns = 0;
      const outboxWake = makePushWakeSignal();
      const pruneWake = makePushWakeSignal();
      const store = createPushStore(sql);

      yield* runNukoPushOutboxScheduler({
        sql,
        flush: () =>
          Effect.sync(() => {
            flushRuns += 1;
          }),
        wake: outboxWake,
        onFlushed: () => pruneWake.trigger(),
      }).pipe(Effect.forkScoped);

      yield* runNukoPushPruneScheduler({
        sql,
        includeRegistrations: true,
        prune: (now) =>
          Effect.sync(() => {
            pruneRuns += 1;
          }).pipe(
            Effect.andThen(store.prune(now)),
            Effect.andThen(pruneConfirmedUserDeliveries(sql, now)),
          ),
        wake: pruneWake,
      }).pipe(Effect.forkScoped);

      yield* settle;
      expect(flushRuns).toBe(1);
      expect(pruneRuns).toBe(1);

      yield* SlowClock.adjust("1 hour");
      yield* settle;
      expect(flushRuns).toBe(1);
      expect(pruneRuns).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "recovers pre-restart rows, retries at the exact retry deadline, and delivers new events immediately",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(baseMs);
        const sql = yield* SqlClient.SqlClient;
        yield* setupPushStore(sql);
        yield* ensureUserDeliveryOutboxTable(sql);

        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(baseMs));
        yield* insertOutboxRow(sql, {
          deliveryId: `question:${botThreadId}:q-pre`,
          sourceId: "q-pre",
          occurredAt: nowIso,
          threadDeliveredAt: nowIso,
        });

        const sent: Array<{ readonly at: number; readonly delivery: NukoPushEventDelivery }> = [];
        let attempts = 0;
        const deliverer = makeNukoPushOutboxDeliverer({
          sql,
          environmentId: envId,
          projections: makeProjections(),
          chat: makeQuestionChat(),
          buildDelivery: buildNukoPushDelivery,
          listTargets: () => Effect.succeed([{ token: "tok-1", registeredAt: baseMs }]),
          sendToTarget: (_target, delivery) =>
            Effect.gen(function* () {
              attempts += 1;
              const at = yield* Clock.currentTimeMillis;
              if (attempts === 1) {
                return {
                  status: "retry",
                  retryDelayMs: 3_000,
                  error: "transient",
                } satisfies PushOutboxSendResult;
              }
              sent.push({ at, delivery });
              return { status: "sent" } satisfies PushOutboxSendResult;
            }),
        });

        let flushRuns = 0;
        const outboxWake = makePushWakeSignal();
        yield* runNukoPushOutboxScheduler({
          sql,
          flush: () =>
            Effect.sync(() => {
              flushRuns += 1;
            }).pipe(Effect.andThen(deliverer.flush())),
          wake: outboxWake,
        }).pipe(Effect.forkScoped);

        yield* settle;
        expect(attempts).toBe(1);
        expect(sent).toHaveLength(0);

        yield* SlowClock.adjust("2999 millis");
        yield* settle;
        expect(attempts).toBe(1);

        yield* SlowClock.adjust("1 millis");
        yield* settle;
        expect(attempts).toBe(2);
        expect(sent).toHaveLength(1);
        expect(sent[0]?.at).toBe(baseMs + 3_000);

        const flushesAfterDelivery = flushRuns;
        yield* SlowClock.adjust("1 hour");
        yield* settle;
        expect(flushRuns).toBe(flushesAfterDelivery);

        const laterMs = yield* Clock.currentTimeMillis;
        const laterIso = DateTime.formatIso(DateTime.makeUnsafe(laterMs));
        yield* insertOutboxRow(sql, {
          deliveryId: `question:${botThreadId}:q-live`,
          sourceId: "q-live",
          occurredAt: laterIso,
          threadDeliveredAt: laterIso,
        });
        outboxWake.trigger();
        yield* settle;
        expect(sent).toHaveLength(2);
        expect(sent[1]?.at).toBe(laterMs);

        const flushesAfterLive = flushRuns;
        yield* SlowClock.adjust("1 hour");
        yield* settle;
        expect(flushRuns).toBe(flushesAfterLive);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("delivers a staged row whose thread confirmation commits shortly after wake", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(baseMs);
      const sql = yield* SqlClient.SqlClient;
      yield* setupPushStore(sql);
      yield* ensureUserDeliveryOutboxTable(sql);

      const sent: Array<number> = [];
      const deliverer = makeNukoPushOutboxDeliverer({
        sql,
        environmentId: envId,
        projections: makeProjections(),
        chat: makeQuestionChat(),
        buildDelivery: buildNukoPushDelivery,
        listTargets: () => Effect.succeed([{ token: "tok-1", registeredAt: baseMs }]),
        sendToTarget: () =>
          Clock.currentTimeMillis.pipe(
            Effect.tap((at) =>
              Effect.sync(() => {
                sent.push(at);
              }),
            ),
            Effect.as({ status: "sent" } satisfies PushOutboxSendResult),
          ),
      });

      let flushRuns = 0;
      const outboxWake = makePushWakeSignal();
      yield* runNukoPushOutboxScheduler({
        sql,
        flush: () =>
          Effect.sync(() => {
            flushRuns += 1;
          }).pipe(Effect.andThen(deliverer.flush())),
        wake: outboxWake,
      }).pipe(Effect.forkScoped);

      yield* settle;
      const nowIso = DateTime.formatIso(DateTime.makeUnsafe(baseMs));
      yield* insertOutboxRow(sql, {
        deliveryId: `question:${botThreadId}:q-race`,
        sourceId: "q-race",
        occurredAt: nowIso,
        threadDeliveredAt: null,
      });
      outboxWake.trigger();
      yield* settle;
      expect(sent).toHaveLength(0);

      yield* SlowClock.adjust("100 millis");
      yield* sql`
        UPDATE nuko_user_delivery_outbox
        SET thread_delivered_at = ${nowIso}
        WHERE delivery_id = ${`question:${botThreadId}:q-race`}
      `;
      yield* SlowClock.adjust("200 millis");
      yield* settle;
      expect(sent).toHaveLength(1);

      const flushesAfter = flushRuns;
      yield* SlowClock.adjust("1 hour");
      yield* settle;
      expect(flushRuns).toBe(flushesAfter);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "prunes registrations at session expiry and outbox rows at 24h expiry and 7d retention with zero idle polling",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(baseMs);
        const sql = yield* SqlClient.SqlClient;
        yield* setupPushStore(sql);
        yield* ensureUserDeliveryOutboxTable(sql);

        const store = createPushStore(sql);
        const sessionId = AuthSessionId.make("phone-expiring");
        const sessionExpiresIso = DateTime.formatIso(DateTime.makeUnsafe(baseMs + 2 * 60 * 60_000));
        yield* insertSession(sql, sessionId, sessionExpiresIso);
        yield* store.register({
          sessionId,
          token: "abcd",
          bundleId: "com.nukonova.nuko",
          environment: "production",
          now: baseMs,
        });

        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(baseMs));
        const deliveryId = `question:${botThreadId}:q-expire`;
        yield* insertOutboxRow(sql, {
          deliveryId,
          sourceId: "q-expire",
          occurredAt: nowIso,
          threadDeliveredAt: nowIso,
        });

        let pruneRuns = 0;
        const pruneWake = makePushWakeSignal();
        yield* runNukoPushPruneScheduler({
          sql,
          includeRegistrations: true,
          prune: (now) =>
            Effect.sync(() => {
              pruneRuns += 1;
            }).pipe(
              Effect.andThen(store.prune(now)),
              Effect.andThen(pruneConfirmedUserDeliveries(sql, now)),
            ),
          wake: pruneWake,
        }).pipe(Effect.forkScoped);

        yield* settle;
        expect(pruneRuns).toBe(1);

        yield* SlowClock.adjust("1 hour");
        yield* SlowClock.adjust("59 minutes");
        yield* settle;
        expect(pruneRuns).toBe(1);
        expect((yield* store.statuses("com.nukonova.nuko", "production")).has(sessionId)).toBe(
          true,
        );

        yield* SlowClock.adjust("2 minutes");
        yield* settle;
        expect(pruneRuns).toBe(2);
        expect((yield* store.statuses("com.nukonova.nuko", "production")).has(sessionId)).toBe(
          false,
        );

        yield* SlowClock.adjust("21 hours");
        yield* SlowClock.adjust("58 minutes");
        yield* settle;
        expect(pruneRuns).toBe(2);

        yield* SlowClock.adjust("2 minutes");
        yield* settle;
        expect(pruneRuns).toBe(3);
        const expiredRows = yield* sql<{
          readonly pushDeliveredAt: string | null;
          readonly lastError: string | null;
        }>`
          SELECT push_delivered_at AS "pushDeliveredAt", last_error AS "lastError"
          FROM nuko_user_delivery_outbox
          WHERE delivery_id = ${deliveryId}
        `;
        expect(expiredRows).toHaveLength(1);
        expect(expiredRows[0]?.pushDeliveredAt).not.toBeNull();
        expect(expiredRows[0]?.lastError).toBe("expired");

        yield* SlowClock.adjust("6 days");
        yield* SlowClock.adjust("23 hours");
        yield* SlowClock.adjust("58 minutes");
        yield* settle;
        expect(pruneRuns).toBe(3);

        yield* SlowClock.adjust("2 minutes");
        yield* settle;
        expect(pruneRuns).toBe(4);
        const remaining = yield* sql`
          SELECT delivery_id FROM nuko_user_delivery_outbox WHERE delivery_id = ${deliveryId}
        `;
        expect(remaining).toHaveLength(0);

        yield* SlowClock.adjust("24 hours");
        yield* settle;
        expect(pruneRuns).toBe(4);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "expires staged outbox rows on schedule through NukoPush.layer even when APNs is unconfigured",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(baseMs);
        const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
        const routineChanged = yield* PubSub.unbounded<void>();
        const orchestratorLayer = Layer.succeed(Orchestrator.OrchestratorV2, {
          streamDomainEvents: Stream.fromPubSub(events),
        } as unknown as Orchestrator.OrchestratorV2["Service"]);
        const envLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(envId),
        } as unknown as ServerEnvironment.ServerEnvironment["Service"]);
        const projectionsLayer = Layer.succeed(
          ProjectionStore.ProjectionStoreV2,
          makeProjections() as unknown as ProjectionStore.ProjectionStoreV2["Service"],
        );
        const routineLayer = Layer.succeed(RoutineEvents, {
          changed: routineChanged,
        } as unknown as RoutineEvents["Service"]);

        const appLayer = pushServiceLayer.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(orchestratorLayer),
          Layer.provide(envLayer),
          Layer.provide(projectionsLayer),
          Layer.provide(routineLayer),
        );

        yield* Effect.gen(function* () {
          yield* NukoPush;
          const sql = yield* SqlClient.SqlClient;
          yield* settle;
          yield* SlowClock.adjust("1 hour");
          yield* settle;

          const stagedMs = yield* Clock.currentTimeMillis;
          const stagedIso = DateTime.formatIso(DateTime.makeUnsafe(stagedMs));
          const deliveryId = `turn_reply:${botThreadId}:run-1`;
          yield* insertOutboxRow(sql, {
            deliveryId,
            sourceId: "run-1",
            occurredAt: stagedIso,
            threadDeliveredAt: null,
          });
          yield* PubSub.publish(events, {
            type: "run.updated",
            eventId: EventId.make("evt-1"),
            threadId: botThreadId,
            sequence: 1,
            occurredAt: DateTime.makeUnsafe(stagedMs),
            payload: {
              id: RunId.make("run-1"),
              status: "completed",
              startedAt: DateTime.makeUnsafe(stagedMs - 1_000),
              completedAt: DateTime.makeUnsafe(stagedMs),
            },
          } as unknown as OrchestrationV2DomainEvent);
          yield* settle;
          yield* sql`
            UPDATE nuko_user_delivery_outbox
            SET thread_delivered_at = ${stagedIso}
            WHERE delivery_id = ${deliveryId}
          `;

          yield* SlowClock.adjust("23 hours");
          yield* SlowClock.adjust("59 minutes");
          yield* settle;
          const beforeExpiry = yield* sql<{ readonly pushDeliveredAt: string | null }>`
            SELECT push_delivered_at AS "pushDeliveredAt"
            FROM nuko_user_delivery_outbox
            WHERE delivery_id = ${deliveryId}
          `;
          expect(beforeExpiry[0]?.pushDeliveredAt).toBeNull();

          yield* SlowClock.adjust("2 minutes");
          yield* settle;
          const afterExpiry = yield* sql<{ readonly pushDeliveredAt: string | null }>`
            SELECT push_delivered_at AS "pushDeliveredAt"
            FROM nuko_user_delivery_outbox
            WHERE delivery_id = ${deliveryId}
          `;
          expect(afterExpiry[0]?.pushDeliveredAt).not.toBeNull();
        }).pipe(Effect.provide(appLayer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "expires an overdue pre-restart unconfirmed row once thread confirmation commits without APNs",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(baseMs);
        const sql = yield* SqlClient.SqlClient;
        yield* setupPushStore(sql);
        yield* ensureUserDeliveryOutboxTable(sql);

        const overdueIso = DateTime.formatIso(DateTime.makeUnsafe(baseMs - 25 * 60 * 60_000));
        const deliveryId = `turn_reply:${botThreadId}:run-overdue`;
        yield* insertOutboxRow(sql, {
          deliveryId,
          sourceId: "run-overdue",
          occurredAt: overdueIso,
          threadDeliveredAt: null,
        });

        let pruneRuns = 0;
        const pruneWake = makePushWakeSignal();
        yield* runNukoPushPruneScheduler({
          sql,
          includeRegistrations: false,
          prune: (now) =>
            Effect.sync(() => {
              pruneRuns += 1;
            }).pipe(Effect.andThen(pruneConfirmedUserDeliveries(sql, now))),
          wake: pruneWake,
        }).pipe(Effect.forkScoped);

        yield* settle;
        expect(pruneRuns).toBe(1);

        yield* SlowClock.adjust("30 seconds");
        const confirmedIso = DateTime.formatIso(
          DateTime.makeUnsafe(yield* Clock.currentTimeMillis),
        );
        yield* sql`
          UPDATE nuko_user_delivery_outbox
          SET thread_delivered_at = ${confirmedIso}
          WHERE delivery_id = ${deliveryId}
        `;

        yield* SlowClock.adjust("31 seconds");
        yield* settle;
        expect(pruneRuns).toBe(2);
        const rows = yield* sql<{
          readonly pushDeliveredAt: string | null;
          readonly lastError: string | null;
        }>`
          SELECT push_delivered_at AS "pushDeliveredAt", last_error AS "lastError"
          FROM nuko_user_delivery_outbox
          WHERE delivery_id = ${deliveryId}
        `;
        expect(rows[0]?.pushDeliveredAt).not.toBeNull();
        expect(rows[0]?.lastError).toBe("expired");

        yield* SlowClock.adjust("24 hours");
        yield* settle;
        expect(pruneRuns).toBe(2);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("prunes a registered session promptly when woken by session revocation", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(baseMs);
      const sql = yield* SqlClient.SqlClient;
      yield* setupPushStore(sql);
      yield* ensureUserDeliveryOutboxTable(sql);

      const store = createPushStore(sql);
      const sessionId = AuthSessionId.make("phone-revoked");
      const farExpiryIso = DateTime.formatIso(DateTime.makeUnsafe(baseMs + 30 * 24 * 60 * 60_000));
      yield* insertSession(sql, sessionId, farExpiryIso);
      yield* store.register({
        sessionId,
        token: "beef",
        bundleId: "com.nukonova.nuko",
        environment: "production",
        now: baseMs,
      });

      let pruneRuns = 0;
      const pruneWake = makePushWakeSignal();
      yield* runNukoPushPruneScheduler({
        sql,
        includeRegistrations: true,
        prune: (now) =>
          Effect.sync(() => {
            pruneRuns += 1;
          }).pipe(
            Effect.andThen(store.prune(now)),
            Effect.andThen(pruneConfirmedUserDeliveries(sql, now)),
          ),
        wake: pruneWake,
      }).pipe(Effect.forkScoped);

      yield* settle;
      expect(pruneRuns).toBe(1);

      yield* SlowClock.adjust("1 hour");
      yield* settle;
      expect(pruneRuns).toBe(1);

      const revokedIso = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
      yield* sql`
        UPDATE auth_sessions
        SET revoked_at = ${revokedIso}
        WHERE session_id = ${sessionId}
      `;
      pruneWake.trigger();
      yield* settle;
      expect(pruneRuns).toBe(2);
      expect((yield* store.statuses("com.nukonova.nuko", "production")).has(sessionId)).toBe(false);

      yield* SlowClock.adjust("1 hour");
      yield* settle;
      expect(pruneRuns).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "delivers a pending outbox row within the 2-minute safety net when its wake event is dropped and recovers immediately on restart",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(baseMs);
        const sql = yield* SqlClient.SqlClient;
        yield* setupPushStore(sql);
        yield* ensureUserDeliveryOutboxTable(sql);

        const sent: Array<{ readonly at: number; readonly deliveryId: string | undefined }> = [];
        const deliverer = makeNukoPushOutboxDeliverer({
          sql,
          environmentId: envId,
          projections: makeProjections(),
          chat: makeQuestionChat(),
          buildDelivery: buildNukoPushDelivery,
          listTargets: () => Effect.succeed([{ token: "tok-1", registeredAt: baseMs }]),
          sendToTarget: (_target, delivery) =>
            Clock.currentTimeMillis.pipe(
              Effect.tap((at) =>
                Effect.sync(() => {
                  sent.push({
                    at,
                    deliveryId: delivery.kind === "alert" ? delivery.collapseId : undefined,
                  });
                }),
              ),
              Effect.as({ status: "sent" } satisfies PushOutboxSendResult),
            ),
        });

        let flushRuns = 0;
        const outboxWake = makePushWakeSignal();
        const firstRun = yield* runNukoPushOutboxScheduler({
          sql,
          flush: () =>
            Effect.sync(() => {
              flushRuns += 1;
            }).pipe(Effect.andThen(deliverer.flush())),
          wake: outboxWake,
        }).pipe(Effect.forkScoped);

        yield* settle;
        expect(flushRuns).toBe(1);
        expect(sent).toHaveLength(0);

        yield* SlowClock.adjust("30 seconds");
        const droppedMs = yield* Clock.currentTimeMillis;
        const droppedIso = DateTime.formatIso(DateTime.makeUnsafe(droppedMs));
        yield* insertOutboxRow(sql, {
          deliveryId: `question:${botThreadId}:q-dropped-wake`,
          sourceId: "q-dropped-wake",
          occurredAt: droppedIso,
          threadDeliveredAt: droppedIso,
        });

        yield* SlowClock.adjust("1 minute");
        yield* SlowClock.adjust("29 seconds");
        yield* settle;
        expect(sent).toHaveLength(0);

        yield* SlowClock.adjust("1 second");
        yield* settle;
        expect(sent).toHaveLength(1);
        expect(sent[0]?.at).toBe(baseMs + 2 * 60_000);
        expect(flushRuns).toBe(2);

        yield* Fiber.interrupt(firstRun);

        const crashMs = yield* Clock.currentTimeMillis;
        const crashIso = DateTime.formatIso(DateTime.makeUnsafe(crashMs));
        yield* insertOutboxRow(sql, {
          deliveryId: `question:${botThreadId}:q-crash-before-wake`,
          sourceId: "q-crash-before-wake",
          occurredAt: crashIso,
          threadDeliveredAt: crashIso,
        });

        const restartedWake = makePushWakeSignal();
        yield* runNukoPushOutboxScheduler({
          sql,
          flush: () =>
            Effect.sync(() => {
              flushRuns += 1;
            }).pipe(Effect.andThen(deliverer.flush())),
          wake: restartedWake,
        }).pipe(Effect.forkScoped);

        yield* settle;
        expect(sent).toHaveLength(2);
        expect(sent[1]?.at).toBe(crashMs);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "prunes a revoked registration within the 30-minute safety net even if revocation wake is missed",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(baseMs);
        const sql = yield* SqlClient.SqlClient;
        yield* setupPushStore(sql);
        yield* ensureUserDeliveryOutboxTable(sql);

        const store = createPushStore(sql);
        const sessionId = AuthSessionId.make("phone-missed-revoke");
        const farExpiryIso = DateTime.formatIso(
          DateTime.makeUnsafe(baseMs + 30 * 24 * 60 * 60_000),
        );
        yield* insertSession(sql, sessionId, farExpiryIso);
        yield* store.register({
          sessionId,
          token: "cafe",
          bundleId: "com.nukonova.nuko",
          environment: "production",
          now: baseMs,
        });

        let pruneRuns = 0;
        const pruneWake = makePushWakeSignal();
        yield* runNukoPushPruneScheduler({
          sql,
          includeRegistrations: true,
          prune: (now) =>
            Effect.sync(() => {
              pruneRuns += 1;
            }).pipe(
              Effect.andThen(store.prune(now)),
              Effect.andThen(pruneConfirmedUserDeliveries(sql, now)),
            ),
          wake: pruneWake,
        }).pipe(Effect.forkScoped);

        yield* settle;
        expect(pruneRuns).toBe(1);

        yield* SlowClock.adjust("5 minutes");
        const revokedIso = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
        yield* sql`
          UPDATE auth_sessions
          SET revoked_at = ${revokedIso}
          WHERE session_id = ${sessionId}
        `;

        yield* SlowClock.adjust("24 minutes");
        yield* settle;
        expect(pruneRuns).toBe(1);
        expect((yield* store.statuses("com.nukonova.nuko", "production")).has(sessionId)).toBe(
          true,
        );

        yield* SlowClock.adjust("1 minute");
        yield* settle;
        expect(pruneRuns).toBe(2);
        expect((yield* store.statuses("com.nukonova.nuko", "production")).has(sessionId)).toBe(
          false,
        );
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
  );
});
