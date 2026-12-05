import { assert, it } from "@effect/vitest";
import {
  botAvatarLook,
  EnvironmentId,
  EventId,
  NodeId,
  NUKO_BOT_APPROVAL_GRACE_MS,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  type ProviderApprovalDecision,
  ProviderSessionId,
  RuntimeRequestId,
  ScheduledTaskId,
  type ThreadBotConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as NukoBotChat from "../botChat/BotChatService.ts";
import { RoutineEvents } from "../routines/RoutineEvents.ts";
import {
  ensureRoutineTables,
  insertRoutineOwner,
  updateRoutineOwner,
} from "../routines/routineStore.ts";
import { createDesktopPresenceTracker } from "./desktopPresence.ts";
import { type NukoPushEventItem, runNukoPushEvents } from "./events.ts";

const environmentId = EnvironmentId.make("env-home");
const botId = ThreadId.make("thread-bot");
const standbyId = ThreadId.make("thread-standby");
const workerId = ThreadId.make("thread-worker");
const baseTime = Date.parse("2026-11-29T02:58:00.000Z");
const timeText = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));
const botConfig = (input: Partial<ThreadBotConfig> = {}): ThreadBotConfig => ({
  enabled: true,
  muteChildren: false,
  ...input,
});

const createShell = (
  id: ThreadId,
  input: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell =>
  ({
    id,
    title: "Nico",
    lineage: { parentThreadId: null, relationshipToParent: null },
    pendingRuntimeRequest: null,
    archivedAt: null,
    deletedAt: null,
    ...input,
  }) as OrchestrationV2ThreadShell;

const setup = Effect.fnUntraced(function* (options?: {
  readonly desktopPresence?: ReturnType<typeof createDesktopPresenceTracker>;
}) {
  yield* TestClock.setTime(baseTime);
  const sql = yield* SqlClient.SqlClient;
  yield* ensureRoutineTables(sql);
  const changes = yield* PubSub.sliding<void>(1);
  const stream = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const deliveries = yield* Queue.unbounded<NukoPushEventItem>();
  const bot = createShell(botId, { botConfig: botConfig() });
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
    [bot.id, bot],
    [workerId, createShell(workerId, { groupedUnderThreadId: bot.id })],
  ]);
  const requests = new Map<RuntimeRequestId, ProjectionStore.ProjectionRuntimeResponseContext>();

  const services = Layer.merge(
    Layer.mock(Orchestrator.OrchestratorV2)({
      streamDomainEvents: Stream.fromQueue(stream),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadShell: (id) => Effect.sync(() => shells.get(id) ?? null),
      getRuntimeResponseContext: (_threadId, requestId) =>
        Effect.sync(
          () =>
            requests.get(requestId) ?? {
              request: undefined,
              node: undefined,
              item: undefined,
              session: undefined,
            },
        ),
    }),
  );
  yield* runNukoPushEvents(
    (item) => Queue.offer(deliveries, item).pipe(Effect.asVoid),
    options?.desktopPresence === undefined
      ? undefined
      : {
          isDesktopActive: (id, nowMs) => options.desktopPresence!.isActive(id, nowMs),
        },
  ).pipe(
    Effect.provide(services),
    Effect.provideService(RoutineEvents, {
      changed: changes,
      ownersChanged: changes,
      lock: yield* Semaphore.make(1),
    }),
    Effect.provideService(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(environmentId),
      getDescriptor: Effect.die("Descriptor was requested"),
    }),
    Effect.forkScoped({ startImmediately: true }),
  );

  const emit = Effect.fnUntraced(function* (threadId: ThreadId, type: string, payload: unknown) {
    const now = yield* Clock.currentTimeMillis;
    yield* Queue.offer(stream, {
      id: EventId.make(`${type}:${threadId}:${now}`),
      threadId,
      occurredAt: DateTime.makeUnsafe(now),
      type,
      payload,
    } as OrchestrationV2DomainEvent);
  });
  const setBot = Effect.fnUntraced(function* (configuration: ThreadBotConfig, id = botId) {
    const updated = createShell(id, { botConfig: configuration });
    shells.set(updated.id, updated);
    yield* emit(updated.id, "thread.metadata-updated", updated);
  });
  const request = Effect.fnUntraced(function* (input: {
    id: string;
    choices?: readonly ProviderApprovalDecision[];
    createdAt?: number;
    kind?: OrchestrationV2RuntimeRequest["kind"];
    threadId?: ThreadId;
    withCard?: boolean;
    /** What the request asks: the approval's prompt, or the question. */
    text?: string;
  }) {
    const requestId = RuntimeRequestId.make(input.id);
    const at = input.createdAt ?? (yield* Clock.currentTimeMillis);
    const threadId = input.threadId ?? workerId;
    const sessionId = ProviderSessionId.make("session-provider");
    const runtime: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId: NodeId.make(`node-${requestId}`),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: input.kind ?? "command",
      status: "pending",
      responseCapability: { type: "live", providerSessionId: sessionId },
      createdAt: DateTime.makeUnsafe(at),
      resolvedAt: null,
    };
    const item = {
      type: runtime.kind === "user_input" ? "user_input_request" : "approval_request",
      status: "waiting",
      requestId,
      options: input.choices?.map((decision) => ({ decision, label: decision })),
      ...(runtime.kind === "user_input"
        ? {
            questions:
              input.text === undefined
                ? []
                : [{ id: "q", header: "Question", question: input.text, options: [] }],
          }
        : input.text === undefined
          ? {}
          : { prompt: input.text }),
    } as ProjectionStore.ProjectionRuntimeResponseContext["item"];
    const context = {
      request: runtime,
      item: input.withCard === false ? undefined : item,
      node: undefined,
      session: {
        id: sessionId,
        status: "waiting",
      } as ProjectionStore.ProjectionRuntimeResponseContext["session"],
    };
    requests.set(requestId, context);
    yield* emit(threadId, "runtime-request.updated", runtime);
    return {
      requestId,
      publishCard: Effect.sync(() => requests.set(requestId, { ...context, item })).pipe(
        Effect.andThen(emit(threadId, "turn-item.updated", item)),
      ),
      resolve: Effect.sync(() =>
        requests.set(requestId, {
          ...context,
          request: { ...runtime, status: "resolved" },
        }),
      ),
    };
  });

  return { setBot, request, shells, changes, next: Queue.take(deliveries), sql, emit };
});

it.effect("uses live messages and checks quiet hours again when a send starts", () =>
  Effect.gen(function* () {
    const { setBot, next, shells } = yield* setup();
    const at = timeText(baseTime);
    const quiet = { start: "22:00", end: "07:00", timeZone: "America/New_York" };
    yield* setBot(botConfig({ messagedAt: timeText(baseTime - 1) }));
    yield* setBot(
      botConfig({
        messagedAt: at,
        standbyOf: { homeEnvironmentId: environmentId, botThreadId: botId },
      }),
      standbyId,
    );
    yield* setBot(
      botConfig({
        chief: true,
        messagedAt: at,
        messagedKind: "failedNight",
        // With urgent alerts off, even a failed night waits for the end of quiet hours.
        notifications: { quietHours: quiet, urgent: false },
      }),
    );

    const item = yield* next;
    const alert = yield* item.read;
    assert.equal(alert?.kind, "alert");
    assert.equal(alert?.payload.body.environmentId, environmentId);
    assert.equal(alert?.expiration, (baseTime + 2 * 60_000) / 1_000);
    if (alert?.kind !== "alert") throw new Error("Expected an alert");
    assert.equal(alert.payload.body.kind, "failedNight");
    assert.equal(alert.payload.body.botThreadId, botId);
    assert.equal(alert.payload.aps["interruption-level"], "active");

    yield* TestClock.adjust("2 minutes");
    const background = yield* item.read;
    assert.equal(background?.kind, "background");
    assert.deepEqual(background?.payload, {
      aps: { "content-available": 1 },
      body: { nukoPush: 1, environmentId },
    });
    const shell = shells.get(botId)!;
    shells.set(botId, { ...shell, lastVisitedAt: DateTime.makeUnsafe(baseTime + 1) });
    assert.isNull(yield* item.read);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("records each initial already-visited decision once without recording late reads", () =>
  Effect.gen(function* () {
    const { setBot, shells, emit, next, sql } = yield* setup();
    const secondVisited = ThreadId.make("thread-second-visited");
    const staleId = ThreadId.make("thread-replaced-message");
    const unreadId = ThreadId.make("thread-unread");
    const config = botConfig({
      messagedAt: timeText(baseTime),
      messagePreview: "synthetic content must not reach the audit",
    });
    const visited = (id: ThreadId, bot: ThreadBotConfig = config) =>
      createShell(id, { botConfig: bot, lastVisitedAt: DateTime.makeUnsafe(baseTime + 1) });
    for (const id of [botId, secondVisited]) shells.set(id, visited(id));
    yield* emit(botId, "thread.metadata-updated", shells.get(botId));
    yield* TestClock.adjust("1 millis");
    yield* emit(botId, "thread.metadata-updated", shells.get(botId));
    yield* emit(secondVisited, "thread.metadata-updated", shells.get(secondVisited));

    shells.set(staleId, visited(staleId, { ...config, messagedAt: timeText(baseTime + 1) }));
    yield* emit(staleId, "thread.metadata-updated", visited(staleId));
    yield* setBot(config, unreadId);

    // This event travels through the same ordered source as the preceding skips.
    const unread = yield* next;
    assert.equal(unread.id, JSON.stringify(["message", unreadId, config.messagedAt]));
    shells.set(unreadId, visited(unreadId));
    assert.isNull(yield* unread.read);
    assert.isNull(yield* unread.read);

    yield* TestClock.adjust("30 seconds");
    const hasAudit = yield* sql`
      SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'nuko_push_decision_audit'
    `;
    const rows =
      hasAudit.length === 0
        ? []
        : yield* sql`
            SELECT environment_id, bot_thread_id, message_at_ms, reason
            FROM nuko_push_decision_audit ORDER BY bot_thread_id
          `;
    assert.deepEqual(
      rows,
      [botId, secondVisited].map((id) => ({
        environment_id: environmentId,
        bot_thread_id: id,
        message_at_ms: baseTime,
        reason: "already_visited",
      })),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("keeps push event evaluation running when the metadata audit cannot write", () =>
  Effect.gen(function* () {
    const { setBot, shells, emit, next, sql } = yield* setup();
    // A broken audit table in this disposable database must not affect delivery.
    yield* sql`CREATE TABLE nuko_push_decision_audit (wrong_schema INTEGER)`;
    const visited = createShell(botId, {
      botConfig: botConfig({ messagedAt: timeText(baseTime) }),
      lastVisitedAt: DateTime.makeUnsafe(baseTime),
    });
    shells.set(botId, visited);
    yield* emit(botId, "thread.metadata-updated", visited);
    yield* setBot(botConfig({ messagedAt: timeText(baseTime) }), workerId);
    const before = yield* next;
    assert.equal(before.id, JSON.stringify(["message", workerId, timeText(baseTime)]));

    yield* TestClock.adjust("30 seconds");
    const afterAt = timeText(baseTime + 30_000);
    yield* setBot(botConfig({ messagedAt: afterAt }), workerId);
    const after = yield* next;
    assert.equal(after.id, JSON.stringify(["message", workerId, afterAt]));
    assert.isNotNull(yield* after.read);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("interrupts as Time Sensitive only for what needs Julio now", () =>
  Effect.gen(function* () {
    const { setBot, request, next } = yield* setup();
    const interruption = function* () {
      const alert = yield* (yield* next).read;
      if (alert?.kind !== "alert") throw new Error("Expected an alert");
      return [alert.payload.aps["interruption-level"], alert.payload.aps["relevance-score"]];
    };
    const message = (input: Partial<ThreadBotConfig>) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("1 second");
        yield* setBot(
          botConfig({ messagedAt: timeText(yield* Clock.currentTimeMillis), ...input }),
        );
      });

    yield* message({});
    assert.deepEqual(yield* interruption(), ["active", 0.2]);
    // A reply to Julio's message ranks above other messages but can wait.
    yield* message({ messagedPriority: "reply" });
    assert.deepEqual(yield* interruption(), ["active", 0.6]);
    // A heartbeat's message is list only unless the Bot flags it urgent.
    yield* message({ messagedListOnly: true, messagedPriority: "urgent" });
    assert.deepEqual(yield* interruption(), ["time-sensitive", 1]);
    yield* message({ chief: true, messagedKind: "failedNight" });
    assert.deepEqual(yield* interruption(), ["time-sensitive", 1]);
    yield* request({ id: "deploy", threadId: botId, choices: ["accept", "decline"] });
    assert.deepEqual(yield* interruption(), ["time-sensitive", 0.8]);

    // Julio turned urgent alerts off: everything is an ordinary alert again.
    yield* message({ chief: true, messagedKind: "failedNight", notifications: { urgent: false } });
    assert.deepEqual(yield* interruption(), ["active", 1]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("shows each alert as a message from its Bot, with the Bot's avatar", () =>
  Effect.gen(function* () {
    const { setBot, request, next, shells, emit } = yield* setup();
    const alert = function* () {
      const delivery = yield* (yield* next).read;
      if (delivery?.kind !== "alert") throw new Error("Expected an alert");
      return delivery.payload;
    };

    yield* setBot(
      botConfig({
        messagedAt: timeText(baseTime),
        avatar: { shape: "rocket", color: "#1f7cf2" },
      }),
    );
    const nico = yield* alert();
    assert.deepEqual(nico.body.sender, {
      threadId: botId,
      name: "Nico",
      avatar: { shape: "rocket", color: "#1f7cf2" },
    });
    assert.equal(nico.aps["mutable-content"], 1);
    assert.equal(nico.aps["thread-id"], botId);
    assert.equal(nico.aps["interruption-level"], "active");

    // A Bot without a chosen avatar sends the one every client picks from its thread id.
    const otherId = ThreadId.make("thread-sh-ahf");
    const other = createShell(otherId, {
      title: "SH AHF",
      botConfig: botConfig({ messagedAt: timeText(baseTime) }),
    });
    shells.set(otherId, other);
    yield* emit(otherId, "thread.metadata-updated", other);
    const sh = yield* alert();
    assert.deepEqual(sh.body.sender, {
      threadId: otherId,
      name: "SH AHF",
      avatar: botAvatarLook(otherId),
    });
    assert.equal(sh.aps["thread-id"], otherId);

    // A worker's question comes from its Bot and groups with the Bot's other alerts.
    yield* TestClock.adjust("1 second");
    yield* request({ id: "which", kind: "user_input", text: "Which machine?" });
    const question = yield* alert();
    assert.equal(question.body.threadId, workerId);
    assert.equal(question.body.sender.threadId, botId);
    assert.equal(question.aps["thread-id"], botId);
    assert.equal(question.aps["mutable-content"], 1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("lets failures and urgent messages through quiet hours, and nothing else", () =>
  Effect.gen(function* () {
    const { setBot, next } = yield* setup();
    // 23:30 in New York.
    yield* TestClock.setTime(Date.parse("2026-11-29T04:30:00.000Z"));
    const notifications = {
      quietHours: { start: "22:00", end: "07:00", timeZone: "America/New_York" },
    };
    const send = function* (input: Partial<ThreadBotConfig>) {
      yield* TestClock.adjust("1 second");
      const at = yield* Clock.currentTimeMillis;
      yield* setBot(botConfig({ messagedAt: timeText(at), notifications, ...input }));
      return yield* (yield* next).read;
    };

    assert.equal((yield* send({ messagedPriority: "reply" }))?.kind, "background");
    const urgent = yield* send({ messagedPriority: "urgent" });
    assert.equal(urgent?.kind, "alert");
    // It is not cut short at the start of quiet hours.
    assert.equal(urgent?.expiration, (yield* Clock.currentTimeMillis) / 1_000 + 5 * 60);
    assert.equal((yield* send({ chief: true, messagedKind: "failedNight" }))?.kind, "alert");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("an alert says what the Bot said or asked, and never sends a secret to Apple", () =>
  Effect.gen(function* () {
    const { setBot, request, next } = yield* setup();
    const words = function* () {
      const alert = yield* (yield* next).read;
      if (alert?.kind !== "alert") throw new Error("Expected an alert");
      return alert.payload.aps.alert;
    };

    yield* setBot(
      botConfig({
        messagedAt: timeText(baseTime),
        messagePreview: "The build is green and #29 is merged.",
      }),
    );
    assert.deepEqual(yield* words(), {
      title: "Nico",
      body: "The build is green and #29 is merged.",
    });

    yield* TestClock.adjust("1 second");
    yield* setBot(
      botConfig({
        messagedAt: timeText(baseTime + 1_000),
        messagePreview: "Set api_key=abcdef123456 in the service file.",
      }),
    );
    assert.deepEqual(yield* words(), { title: "Nico", body: "Sent you a message." });

    yield* TestClock.adjust("1 second");
    yield* setBot(botConfig({ messagedAt: timeText(baseTime + 2_000) }));
    assert.deepEqual(yield* words(), { title: "Nico", body: "Sent you a message." });

    yield* request({
      id: "install",
      threadId: botId,
      choices: ["accept", "decline"],
      text: "Run **pnpm install** in the Nuko checkout?",
    });
    assert.deepEqual(yield* words(), {
      title: "Nico",
      subtitle: "Needs an approval.",
      body: "Run pnpm install in the Nuko checkout?",
    });

    yield* request({
      id: "which-machine",
      kind: "user_input",
      threadId: botId,
      text: "Which machine should build it?",
    });
    assert.deepEqual(yield* words(), {
      title: "Nico",
      subtitle: "Has a question for you.",
      body: "Which machine should build it?",
    });
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("waits for the worker's exact approval and exposes only its offered actions", () =>
  Effect.gen(function* () {
    const { setBot, request, next } = yield* setup();
    const old = yield* request({ id: "old", createdAt: baseTime - 1 });
    yield* setBot(
      botConfig({
        approvalQuestions: [
          {
            threadId: workerId,
            requestId: old.requestId,
            askedAt: timeText(baseTime - 1),
            question: "Old?",
          },
        ],
      }),
    );
    const command = yield* request({
      id: "command",
      choices: ["accept", "decline"],
      withCard: false,
    });
    yield* setBot(
      botConfig({
        approvalQuestions: [
          {
            threadId: workerId,
            requestId: command.requestId,
            askedAt: timeText(baseTime),
            question: "Proceed?",
          },
        ],
      }),
    );
    const marker = yield* request({ id: "card-order-marker", kind: "user_input" });
    const preceding = yield* (yield* next).read;
    if (preceding?.kind !== "alert") throw new Error("Expected the question alert");
    assert.equal(preceding.payload.body.requestId, marker.requestId);
    yield* command.publishCard;

    const item = yield* next;
    const alert = yield* item.read;
    if (alert?.kind !== "alert") throw new Error("Expected an approval alert");
    assert.deepEqual(alert.payload.body, {
      nukoPush: 1,
      environmentId,
      botThreadId: botId,
      threadId: workerId,
      requestId: command.requestId,
      kind: "approval",
      canApprove: true,
      sender: { threadId: botId, name: "Nico", avatar: botAvatarLook(botId) },
    });
    assert.equal(alert.payload.aps.category, "NUKO_APPROVAL");

    yield* command.resolve;
    const onlyAlways = yield* request({
      id: "persistent",
      choices: ["acceptAlways", "decline"],
      kind: "mcp-elicitation",
    });
    assert.isNull(yield* item.read);
    const other = yield* (yield* next).read;
    if (other?.kind !== "alert") throw new Error("Expected a different approval alert");
    assert.equal(other.payload.body.requestId, onlyAlways.requestId);
    assert.isUndefined(other.payload.aps.category);
    assert.isUndefined(other.payload.body.canApprove);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("surfaces a worker approval after grace and deduplicates repeated item updates", () =>
  Effect.gen(function* () {
    const { request, next } = yield* setup();
    const waiting = yield* request({ id: "grace" });
    yield* waiting.publishCard;
    const question = yield* request({ id: "question", kind: "user_input" });
    const initial = yield* (yield* next).read;
    if (initial?.kind !== "alert") throw new Error("Expected a question alert");
    assert.equal(initial.payload.body.kind, "question");
    yield* TestClock.adjust(NUKO_BOT_APPROVAL_GRACE_MS);
    const afterGrace = yield* (yield* next).read;
    if (afterGrace?.kind !== "alert") throw new Error("Expected an approval alert");
    assert.equal(afterGrace.payload.body.kind, "approval");
    assert.equal(afterGrace.payload.body.requestId, waiting.requestId);
    yield* waiting.publishCard;
    yield* question.publishCard;
    const person = yield* request({ id: "person", kind: "mcp-elicitation" });
    const latest = yield* (yield* next).read;
    if (latest?.kind !== "alert") throw new Error("Expected an approval alert");
    assert.equal(latest.payload.body.requestId, person.requestId);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("uses routine approvals and silently refreshes by default", () =>
  Effect.gen(function* () {
    const { changes, next, sql } = yield* setup();
    const taskId = ScheduledTaskId.make("task-1");
    yield* insertRoutineOwner(sql, taskId, botId);
    yield* updateRoutineOwner(sql, taskId, {
      pending: {
        requestedAt: timeText(baseTime),
        title: "Check CI",
        prompt: "Check CI every minute.",
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: null,
        enabled: true,
      },
    });
    yield* PubSub.publish(changes, undefined);
    const item = yield* next;
    assert.deepEqual((yield* item.read)?.payload, {
      aps: { "content-available": 1 },
      body: { nukoPush: 1, environmentId },
    });
    yield* updateRoutineOwner(sql, taskId, { pending: null });
    assert.isNull(yield* item.read);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("raises unreported work as a message from its Bot, under the Bot's message setting", () =>
  Effect.gen(function* () {
    const { setBot, next } = yield* setup();
    const item = {
      id: "item-1",
      title: "Build the release",
      threadId: workerId,
      state: "ended" as const,
      outcome: "completed" as const,
      startedAt: timeText(baseTime - 3_600_000),
      changedAt: timeText(baseTime - 3_000_000),
      unreported: true as const,
      listedAt: timeText(baseTime),
    };
    // Its last real message stays as it was; the item travels on its own.
    yield* setBot(botConfig({ openWork: [item] }));
    const alert = yield* (yield* next).read;
    if (alert?.kind !== "alert") throw new Error("Expected an alert");
    assert.deepEqual(alert.payload.aps.alert, {
      title: "Nico",
      body: "Build the release finished, not reported",
    });
    assert.strictEqual(alert.payload.body.kind, "message");
    assert.strictEqual(alert.payload.body.threadId, botId);

    yield* TestClock.adjust("1 second");
    yield* setBot(
      botConfig({
        openWork: [{ ...item, id: "item-2", listedAt: timeText(baseTime + 1_000) }],
        notifications: { message: "list" },
      }),
    );
    assert.strictEqual((yield* (yield* next).read)?.kind, "background");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("does not send the child's inherited Bot message", () =>
  Effect.gen(function* () {
    const { setBot, next, shells, emit } = yield* setup();
    const configuration = botConfig({ chief: true, messagedAt: timeText(baseTime) });
    const child = createShell(ThreadId.make("secret-tool-child"), {
      botConfig: configuration,
      lineage: { rootThreadId: botId, parentThreadId: botId, relationshipToParent: "subagent" },
    });
    shells.set(child.id, child);
    yield* emit(child.id, "thread.metadata-updated", child);
    yield* setBot(configuration);
    const item = yield* next;
    const alert = yield* item.read;
    assert.equal(alert?.kind, "alert");
    if (alert?.kind !== "alert") throw new Error("Expected an alert");
    assert.equal(alert.payload.body.botThreadId, botId);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("alerts a Bot's question card under its Questions setting, until Julio answers it", () =>
  Effect.gen(function* () {
    const { next, setBot } = yield* setup();
    const chat = yield* NukoBotChat.NukoBotChat;
    yield* Effect.yieldNow;
    const ask = (question: string) =>
      chat
        .ask({
          botThreadId: botId,
          question,
          options: [{ label: "Yes, test it" }, { label: "No, hold off" }],
          runId: null,
        })
        .pipe(Effect.map(({ questionId }) => questionId));
    const questionId = yield* ask("Try it once layer 1 lands?");
    const item = yield* next;
    const alert = yield* item.read;
    if (alert?.kind !== "alert") throw new Error("Expected an alert");
    assert.deepEqual(alert.payload.aps.alert, {
      title: "Nico",
      subtitle: "Has a question for you.",
      body: "Try it once layer 1 lands?",
    });
    assert.strictEqual(alert.payload.body.kind, "message");
    assert.strictEqual(alert.payload.body.threadId, botId);
    assert.isUndefined(alert.payload.body.requestId);
    yield* chat.recordAnswer({ threadId: botId, questionId, answer: { option: 0 }, source: "web" });
    assert.isNull(yield* item.read);

    yield* setBot(botConfig({ notifications: { question: "list" } }));
    yield* TestClock.adjust("1 second");
    yield* ask("Merge #12?");
    assert.strictEqual((yield* (yield* next).read)?.kind, "background");
  }).pipe(
    Effect.provide(
      Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-push-ask-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

// nuko: a card a nightly dream's wake asked is listed, like the wake's messages, not alerted.
it.effect("lists a Bot's question card asked in a list-only turn instead of alerting", () =>
  Effect.gen(function* () {
    const { next } = yield* setup();
    const chat = yield* NukoBotChat.NukoBotChat;
    yield* Effect.yieldNow;
    yield* chat.ask({
      botThreadId: botId,
      question: "Save the new deploy rule to memory?",
      options: [{ label: "Yes, save it" }, { label: "No, skip it" }],
      runId: null,
      listOnly: true,
    });
    assert.strictEqual((yield* (yield* next).read)?.kind, "background");
  }).pipe(
    Effect.provide(
      Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-push-ask-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

// nuko: a question card waits on Julio's answer, so viewing the Bot on desktop keeps it loud.
it.effect("keeps a Bot's question card an alert while desktop is active on that Bot", () =>
  Effect.gen(function* () {
    const desktopPresence = createDesktopPresenceTracker(60_000);
    const { next } = yield* setup({ desktopPresence });
    desktopPresence.set("desktop-1", { threadId: botId, client: "desktop" }, baseTime);
    const chat = yield* NukoBotChat.NukoBotChat;
    yield* Effect.yieldNow;
    yield* chat.ask({
      botThreadId: botId,
      question: "Try it once layer 1 lands?",
      options: [{ label: "Yes, test it" }, { label: "No, hold off" }],
      runId: null,
    });
    const alert = yield* (yield* next).read;
    assert.strictEqual(alert?.kind, "alert");
    if (alert?.kind !== "alert") throw new Error("Expected an alert");
    assert.strictEqual(alert.payload.aps.alert.subtitle, "Has a question for you.");
  }).pipe(
    Effect.provide(
      Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-push-ask-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect(
  "downgrades non-urgent Bot messages to silent background pushes while desktop is active on that Bot, and preserves urgent, failedNight, and approval alerts",
  () =>
    Effect.gen(function* () {
      const desktopPresence = createDesktopPresenceTracker(60_000);
      const { setBot, request, next } = yield* setup({ desktopPresence });
      desktopPresence.set("desktop-1", { threadId: botId, client: "desktop" }, baseTime);

      // Ordinary Bot message downgrades to silent background sync while viewing that Bot.
      yield* setBot(
        botConfig({
          messagedAt: timeText(baseTime),
          messagePreview: "Checks passed on PR #280.",
        }),
      );
      const msgItem = yield* next;
      assert.strictEqual((yield* msgItem.read)?.kind, "background");

      // Clearing desktop presence restores alert immediately on re-read.
      desktopPresence.clear("desktop-1");
      assert.strictEqual((yield* msgItem.read)?.kind, "alert");

      // Re-activate desktop presence: urgent message, failedNight, and approval still alert.
      desktopPresence.set("desktop-1", { threadId: botId, client: "desktop" }, baseTime);
      yield* TestClock.adjust("1 second");
      yield* setBot(
        botConfig({
          messagedAt: timeText(baseTime + 1_000),
          messagedPriority: "urgent",
          messagePreview: "Production deploy failed.",
        }),
      );
      assert.strictEqual((yield* (yield* next).read)?.kind, "alert");

      yield* TestClock.adjust("1 second");
      yield* setBot(
        botConfig({
          chief: true,
          messagedAt: timeText(baseTime + 2_000),
          messagedKind: "failedNight",
          messagePreview: "Nightly catch-up failed.",
        }),
      );
      assert.strictEqual((yield* (yield* next).read)?.kind, "alert");

      yield* request({ id: "req-desktop-active", threadId: botId, text: "Approve deploy?" });
      assert.strictEqual((yield* (yield* next).read)?.kind, "alert");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
