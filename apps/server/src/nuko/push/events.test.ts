import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { botAvatarLook, type ThreadBotConfig } from "@t3tools/contracts/bots";
import { NUKO_BOT_APPROVAL_GRACE_MS } from "@t3tools/contracts/nuko/notifications";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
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
      launchFailureWakes: yield* PubSub.unbounded<string>(),
      startsInProgress: new Set(),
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
    nativeRequestRef?: OrchestrationV2RuntimeRequest["nativeRequestRef"];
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
      nativeRequestRef: input.nativeRequestRef ?? null,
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

it.effect(
  "uses live messages, respects quiet hours and routine/subagent rules, and rechecks on send",
  () =>
    Effect.gen(function* () {
      const { setBot, next, shells, emit, changes, sql } = yield* setup();
      const at = timeText(baseTime);
      const quiet = { start: "22:00", end: "07:00", timeZone: "America/New_York" };
      // Stale, standby, and subagent inherited Bot messages are ignored.
      yield* setBot(botConfig({ messagedAt: timeText(baseTime - 1) }));
      yield* setBot(
        botConfig({
          messagedAt: at,
          standbyOf: { homeEnvironmentId: environmentId, botThreadId: botId },
        }),
        standbyId,
      );
      const child = createShell(ThreadId.make("secret-tool-child"), {
        botConfig: botConfig({ chief: true, messagedAt: at }),
        lineage: { rootThreadId: botId, parentThreadId: botId, relationshipToParent: "subagent" },
      });
      shells.set(child.id, child);
      yield* emit(child.id, "thread.metadata-updated", child);

      yield* setBot(
        botConfig({
          chief: true,
          messagedAt: at,
          messagedKind: "failedNight",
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

      yield* SlowClock.adjust("2 minutes");
      const background = yield* item.read;
      assert.equal(background?.kind, "background");
      assert.deepEqual(background?.payload, {
        aps: { "content-available": 1 },
        body: { nukoPush: 1, environmentId },
      });
      const shell = shells.get(botId)!;
      shells.set(botId, { ...shell, lastVisitedAt: DateTime.makeUnsafe(baseTime + 1) });
      assert.isNull(yield* item.read);

      // During quiet hours (23:30 NY), only urgent messages and failedNight alert.
      yield* TestClock.setTime(Date.parse("2026-11-29T04:30:00.000Z"));
      const sendQuiet = function* (input: Partial<ThreadBotConfig>) {
        yield* SlowClock.adjust("1 second");
        const now = yield* Clock.currentTimeMillis;
        yield* setBot(
          botConfig({ messagedAt: timeText(now), notifications: { quietHours: quiet }, ...input }),
        );
        return yield* (yield* next).read;
      };
      assert.equal((yield* sendQuiet({ messagedPriority: "reply" }))?.kind, "background");
      assert.equal((yield* sendQuiet({ messagedPriority: "urgent" }))?.kind, "alert");
      assert.equal((yield* sendQuiet({ chief: true, messagedKind: "failedNight" }))?.kind, "alert");

      // Routine pending approvals silently refresh and clear once resolved.
      const taskId = ScheduledTaskId.make("task-1");
      yield* insertRoutineOwner(sql, taskId, botId);
      yield* updateRoutineOwner(sql, taskId, {
        pending: {
          requestedAt: timeText(yield* Clock.currentTimeMillis),
          title: "Check CI",
          prompt: "Check CI every minute.",
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: null,
          enabled: true,
        },
      });
      yield* PubSub.publish(changes, undefined);
      const routineItem = yield* next;
      assert.equal((yield* routineItem.read)?.kind, "background");
      yield* updateRoutineOwner(sql, taskId, { pending: null });
      assert.isNull(yield* routineItem.read);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("interrupts as Time Sensitive only for what needs Alex now", () =>
  Effect.gen(function* () {
    const { setBot, request, next } = yield* setup();
    const interruption = function* () {
      const alert = yield* (yield* next).read;
      if (alert?.kind !== "alert") throw new Error("Expected an alert");
      return [alert.payload.aps["interruption-level"], alert.payload.aps["relevance-score"]];
    };
    const message = (input: Partial<ThreadBotConfig>) =>
      Effect.gen(function* () {
        yield* SlowClock.adjust("1 second");
        yield* setBot(
          botConfig({ messagedAt: timeText(yield* Clock.currentTimeMillis), ...input }),
        );
      });

    yield* message({});
    assert.deepEqual(yield* interruption(), ["active", 0.2]);
    // A reply to Alex's message ranks above other messages but can wait.
    yield* message({ messagedPriority: "reply" });
    assert.deepEqual(yield* interruption(), ["active", 0.6]);
    // A heartbeat's message is list only unless the Bot flags it urgent.
    yield* message({ messagedListOnly: true, messagedPriority: "urgent" });
    assert.deepEqual(yield* interruption(), ["time-sensitive", 1]);
    yield* message({ chief: true, messagedKind: "failedNight" });
    assert.deepEqual(yield* interruption(), ["time-sensitive", 1]);
    yield* request({ id: "deploy", threadId: botId, choices: ["accept", "decline"] });
    assert.deepEqual(yield* interruption(), ["time-sensitive", 0.8]);

    // Alex turned urgent alerts off: everything is an ordinary alert again.
    yield* message({ chief: true, messagedKind: "failedNight", notifications: { urgent: false } });
    assert.deepEqual(yield* interruption(), ["active", 1]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("an alert says what the Bot said or asked, and never sends a secret to Apple", () =>
  Effect.gen(function* () {
    const { setBot, request, next, shells } = yield* setup();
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

    yield* SlowClock.adjust("1 second");
    yield* setBot(
      botConfig({
        messagedAt: timeText(baseTime + 1_000),
        messagePreview: "Set api_key=abcdef123456 in the service file.",
      }),
    );
    assert.deepEqual(yield* words(), { title: "Nico", body: "Sent you a message." });

    yield* SlowClock.adjust("1 second");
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

    // An opaque credential quoted in a citation link still holds its key label in `prefix`.
    yield* request({
      id: "quoted-secret",
      threadId: botId,
      choices: ["accept", "decline"],
      text: "Confirm [Assistant quote](t3-citation://v1/env/thread/msg?text=mySuperSecretPass99&start=9&end=28&prefix=password%3D&suffix=)?",
    });
    assert.deepEqual(yield* words(), {
      title: "Nico",
      body: "Needs an approval.",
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

    // Plugin ui.ask prompts can carry raw shell commands with literal credentials; never send their
    // prompt text to Apple from either a Bot thread or a non-side-chat subagent.
    const pluginRef = {
      driver: "claudeAgent" as NonNullable<
        OrchestrationV2RuntimeRequest["nativeRequestRef"]
      >["driver"],
      nativeId: "toolu_plugin_1ad489a73f364c85aab8a2d74d181dac",
      strength: "strong" as const,
    };
    yield* request({
      id: "bot-plugin-ask",
      kind: "user_input",
      threadId: botId,
      text: "Let Claude use ELEVENLABS_API_KEY for this?\n\ncurl -u admin:hunter2-pass https://example.com",
      nativeRequestRef: pluginRef,
    });
    assert.deepEqual(yield* words(), {
      title: "Nico",
      body: "Has a question for you.",
    });

    // A non-side-chat subagent's ordinary question stays coordinator-owned (suppressed), while
    // a Claude plugin ui.ask prompt alerts the user with generic text only.
    const subagent = createShell(ThreadId.make("subagent-plugin-thread"), {
      groupedUnderThreadId: botId,
      lineage: { rootThreadId: botId, parentThreadId: botId, relationshipToParent: "subagent" },
    });
    shells.set(subagent.id, subagent);
    yield* request({
      id: "subagent-model-ask",
      kind: "user_input",
      threadId: subagent.id,
      text: "Ordinary subagent question",
    });
    yield* request({
      id: "subagent-plugin-ask",
      kind: "user_input",
      threadId: subagent.id,
      text: "Let Claude use ELEVENLABS_API_KEY for this?\n\ncurl -u admin:hunter2-pass https://example.com",
      nativeRequestRef: pluginRef,
    });
    assert.deepEqual(yield* words(), {
      title: "Nico",
      body: "Has a question for you.",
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

    // Worker approval without explicit Bot question surfaces after grace and deduplicates updates.
    const waiting = yield* request({ id: "grace" });
    yield* waiting.publishCard;
    yield* SlowClock.adjust(NUKO_BOT_APPROVAL_GRACE_MS);
    const afterGrace = yield* (yield* next).read;
    if (afterGrace?.kind !== "alert") throw new Error("Expected an approval alert");
    assert.equal(afterGrace.payload.body.requestId, waiting.requestId);
    yield* waiting.publishCard;
    const person = yield* request({ id: "person", kind: "mcp-elicitation" });
    const latest = yield* (yield* next).read;
    if (latest?.kind !== "alert") throw new Error("Expected an approval alert");
    assert.equal(latest.payload.body.requestId, person.requestId);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "alerts once, from the Bot's machine, for a linked worker's approval it asked about",
  () =>
    Effect.gen(function* () {
      const { setBot, request, next } = yield* setup();
      const ask = (id: string) => ({
        environmentId: EnvironmentId.make("env-linked"),
        threadId: ThreadId.make("thread-linked-worker"),
        requestId: RuntimeRequestId.make(id),
        askedAt: timeText(baseTime),
        question: "Run `curl -u admin:hunter2-pass https://example.com`? Yes / No",
      });
      yield* setBot(botConfig({ approvalQuestions: [ask("deploy")] }));
      const item = yield* next;
      const alert = yield* item.read;
      if (alert?.kind !== "alert") throw new Error("Expected an approval alert");
      assert.include(alert.payload.body, {
        environmentId,
        botThreadId: botId,
        threadId: botId,
        requestId: RuntimeRequestId.make("deploy"),
        kind: "message",
      });
      assert.deepEqual(alert.payload.aps.alert, { title: "Nico", body: "Needs an approval." });
      assert.isUndefined(alert.payload.aps.category);

      yield* setBot(botConfig({ approvalQuestions: [ask("deploy"), ask("migrate")] }));
      const second = yield* (yield* next).read;
      if (second?.kind !== "alert") throw new Error("Expected an approval alert");
      assert.equal(second.payload.body.requestId, "migrate");

      yield* setBot(botConfig({ approvalQuestions: [] }));
      assert.isNull(yield* item.read);
      const marker = yield* request({ id: "marker", kind: "mcp-elicitation" });
      const last = yield* (yield* next).read;
      if (last?.kind !== "alert") throw new Error("Expected an approval alert");
      assert.equal(last.payload.body.requestId, marker.requestId);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("alerts at once for an approval of a worker's helper, which its Bot cannot answer", () =>
  Effect.gen(function* () {
    const { request, next, shells } = yield* setup();
    const helper = createShell(ThreadId.make("thread-helper"), {
      lineage: {
        rootThreadId: workerId,
        parentThreadId: workerId,
        relationshipToParent: "subagent",
      },
    });
    shells.set(helper.id, helper);
    const asked = yield* request({ id: "helper", threadId: helper.id });
    yield* request({ id: "marker", kind: "mcp-elicitation" });
    const first = yield* (yield* next).read;
    if (first?.kind !== "alert") throw new Error("Expected an approval alert");
    assert.equal(first.payload.body.requestId, asked.requestId);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("lists unreported work without alerting, while the Bot's own message still alerts", () =>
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
    // Message alerts are on, yet the escalation only refreshes the phone's list.
    yield* setBot(botConfig({ openWork: [item] }));
    const listed = yield* (yield* next).read;
    if (listed?.kind !== "background") throw new Error("Expected a silent list refresh");
    assert.deepEqual(listed.payload, {
      aps: { "content-available": 1 },
      body: { nukoPush: 1, environmentId },
    });

    yield* SlowClock.adjust("1 second");
    yield* setBot(
      botConfig({
        openWork: [item],
        messagedAt: timeText(baseTime + 1_000),
        messagePreview: "The release is out.",
      }),
    );
    const alert = yield* (yield* next).read;
    if (alert?.kind !== "alert") throw new Error("Expected the Bot's message to alert");
    assert.deepEqual(alert.payload.aps.alert, { title: "Nico", body: "The release is out." });
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("alerts a Bot's question card under its Questions setting and respects listOnly", () =>
  Effect.gen(function* () {
    const { next, setBot } = yield* setup();
    const chat = yield* NukoBotChat.NukoBotChat;
    yield* Effect.yieldNow;
    const ask = (question: string, listOnly?: boolean) =>
      chat
        .ask({
          botThreadId: botId,
          question,
          options: [{ label: "Yes, test it" }, { label: "No, hold off" }],
          runId: null,
          ...(listOnly ? { listOnly: true } : {}),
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

    yield* SlowClock.adjust("1 second");
    yield* ask("Save the new deploy rule to memory?", true);
    assert.strictEqual((yield* (yield* next).read)?.kind, "background");

    yield* setBot(botConfig({ notifications: { question: "list" } }));
    yield* SlowClock.adjust("1 second");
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
      yield* SlowClock.adjust("1 second");
      yield* setBot(
        botConfig({
          messagedAt: timeText(baseTime + 1_000),
          messagedPriority: "urgent",
          messagePreview: "Production deploy failed.",
        }),
      );
      assert.strictEqual((yield* (yield* next).read)?.kind, "alert");

      yield* SlowClock.adjust("1 second");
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
