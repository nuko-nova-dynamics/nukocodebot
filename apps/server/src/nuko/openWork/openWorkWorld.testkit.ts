import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as Fixtures from "../../../testkit/PersistenceFixtures.ts";
import * as BotService from "../../bots/BotService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import type { Shell, Start } from "./OpenWorkService.testkit.ts";
import * as OpenWork from "./OpenWorkService.ts";

const layerThreads = (sql: SqlClient.SqlClient) => {
  const databaseLayer = Layer.succeed(SqlClient.SqlClient, sql);
  const stores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provideMerge(databaseLayer));
  const orchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "open-work" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer, runEffectWorker: false },
  );
  const environment = ServerEnvironment.ServerEnvironment.of({
    getEnvironmentId: Effect.succeed(EnvironmentId.make("env-home")),
    getDescriptor: Effect.die("Open work reads only the environment's id."),
  });
  return ThreadManagementService.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(databaseLayer))),
    Layer.provideMerge(Layer.mergeAll(orchestrator, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(stores))),
    Layer.provideMerge(stores),
    Layer.provideMerge(Layer.succeed(ServerEnvironment.ServerEnvironment, environment)),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

type RealServices = Layer.Success<ReturnType<typeof layerThreads>> | BotService.BotService;

export interface WorldRun {
  ordinal: number;
  status: string;
  restartContinuationOfRunId?: RunId;
  startedAt?: null;
  completedAt?: DateTime.Utc;
  queueHeld?: boolean;
  restartCancelledBackgroundWork?: ReadonlyArray<{ kind: string }>;
}

interface Said {
  readonly text: string;
  readonly at: number;
}

interface UserSaid extends Said {
  readonly id: MessageId;
  readonly createdBy: "user" | "agent";
  readonly creationSource: "web" | "server" | "mcp";
  readonly senderThreadId?: ThreadId;
}

export interface WorldState {
  readonly shells: Map<ThreadId, Shell>;
  readonly runs: Map<string, WorldRun>;
  readonly continuations: Map<RunId, RunId>;
  readonly stops: Set<RunId>;
  readonly starts: Map<string, Start>;
  readonly sent: Map<string, Array<Said>>;
  readonly replies: Map<string, Array<Said>>;
  readonly runUserMessages: Map<string, Array<UserSaid & { readonly role: "user" }>>;
  readonly ownerRuns: Set<string>;
  readonly wakeRuns: Set<string>;
  readonly steeredOwnerRuns: Set<RunId>;
  readonly tasks: Map<
    ThreadId,
    Array<{
      id: string;
      childThreadId: ThreadId;
      completionDelivery: { state: string; observedByRunId: RunId | null };
    }>
  >;
  readonly notices: Map<
    ThreadId,
    Array<{ runId: RunId; delegatedCompletion: { taskIds: ReadonlyArray<string> } }>
  >;
}

const ACTIVE = new Set(["preparing", "starting", "running", "waiting"]);

let written = 0;

const makeStore = (w: WorldState, lead: ThreadId) => {
  const seen = new Map<string, string>();
  const since = new Map<string, DateTime.Utc>();
  const ordinals = new Map<string, number>();
  const requests = new Map<string, ThreadId>();
  const known = new Map<ThreadId, Set<RunId>>();

  const runIdsOf = (shell: Shell) => {
    const prefix = `${shell.id}:`;
    const keyed = [w.runs, w.starts, w.sent, w.replies, w.runUserMessages].flatMap((map) =>
      [...map.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length)),
    );
    const loose = shell.id === lead ? [...w.ownerRuns, ...w.wakeRuns, ...w.steeredOwnerRuns] : [];
    const told = (w.notices.get(shell.id) ?? []).map((notice) => notice.runId);
    const continued = keyed.flatMap((id) => w.continuations.get(RunId.make(id)) ?? []);
    const active = shell.activeRunId === null ? [] : [shell.activeRunId];
    const ids = known.get(shell.id) ?? new Set<RunId>();
    known.set(shell.id, ids);
    for (const id of [...keyed, ...loose, ...told, ...continued, ...active])
      ids.add(RunId.make(id));
    return [...ids];
  };

  const pending = Effect.fn("OpenWorkWorld.pending")(function* () {
    const now = yield* DateTime.now;
    const events: Array<OrchestrationV2DomainEvent> = [];
    const firstTime = (key: string) => {
      const known = since.get(key) ?? now;
      since.set(key, known);
      return known;
    };
    const add = (key: string, make: (eventId: string) => OrchestrationV2DomainEvent) => {
      const event = make("event");
      const text = JSON.stringify(event.payload);
      if (seen.get(key) === text) return;
      seen.set(key, text);
      written += 1;
      events.push({ ...event, id: EventId.make(`world-event-${written}`) });
    };

    for (const shell of w.shells.values()) {
      const created = firstTime(`thread:${shell.id}`);
      const instant = (at: string | null) => (at === null ? null : DateTime.makeUnsafe(at));
      const thread = Fixtures.makeThread(shell.id, created, {
        title: shell.title,
        createdBy: shell.createdBy ?? "user",
        archivedAt: instant(shell.archivedAt),
        deletedAt: instant(shell.deletedAt),
        ...(shell.botConfig === null
          ? {}
          : { botConfig: { muteChildren: false, ...shell.botConfig } }),
        ...(shell.pullRequests === undefined ? {} : { pullRequests: shell.pullRequests }),
      } as Partial<OrchestrationV2AppThread>);
      const isNew = !seen.has(`thread:${shell.id}`);
      add(`thread:${shell.id}`, (id) => ({
        ...Fixtures.threadCreatedEvent(id, thread, now),
        type: (isNew ? "thread.created" : "thread.metadata-updated") as "thread.created",
      }));

      const runIds = runIdsOf(shell);
      const taken = new Set(runIds.flatMap((id) => w.runs.get(`${shell.id}:${id}`)?.ordinal ?? []));
      for (const runId of runIds) {
        const key = `${shell.id}:${runId}`;
        const entry = w.runs.get(key);
        let ordinal = entry?.ordinal ?? ordinals.get(key) ?? 1;
        while (entry === undefined && taken.has(ordinal)) ordinal += 1;
        taken.add(ordinal);
        ordinals.set(key, ordinal);
        const status = entry?.status ?? (shell.activeRunId === runId ? "running" : "completed");
        const started = DateTime.subtract(firstTime(`run:${key}`), { milliseconds: 2 });
        const source = [...w.continuations].find(([, next]) => next === runId)?.[0];
        const told = w.starts.get(key);
        const joined = w.runUserMessages.get(key);
        const began: Start =
          told !== undefined && !(w.wakeRuns.has(runId) && told.createdBy === "user")
            ? told
            : w.ownerRuns.has(runId)
              ? { text: "How did it go?", createdBy: "user", creationSource: "web" }
              : { text: "Open work update.", createdBy: "agent", creationSource: "server" };
        const at = DateTime.toEpochMillis(started);
        const start = {
          id: MessageId.make(
            source === undefined ? `start-${runId}` : `message:restart-continuation:${source}`,
          ),
          at,
          ...began,
        };
        const steer: UserSaid = {
          id: MessageId.make(`steer-${runId}`),
          at,
          text: "Report on that task too.",
          createdBy: "user",
          creationSource: "web",
        };
        const said: ReadonlyArray<UserSaid> =
          joined !== undefined
            ? told === undefined
              ? joined
              : [start, ...joined]
            : w.steeredOwnerRuns.has(runId)
              ? [start, steer]
              : [start];
        const ends = !ACTIVE.has(status) && status !== "queued";
        const run = Fixtures.makeRun(shell.id, runId, started, {
          ordinal,
          status: status as OrchestrationV2Run["status"],
          userMessageId: said[0]!.id,
          startedAt: entry?.startedAt === null || status === "queued" ? null : started,
          completedAt: ends ? (entry?.completedAt ?? firstTime(`end:${key}:${status}`)) : null,
          ...(entry?.queueHeld === undefined ? {} : { queueHeld: entry.queueHeld }),
          ...(entry?.restartContinuationOfRunId === undefined
            ? {}
            : { restartContinuationOfRunId: entry.restartContinuationOfRunId }),
          ...(entry?.restartCancelledBackgroundWork === undefined
            ? {}
            : { restartCancelledBackgroundWork: entry.restartCancelledBackgroundWork as never }),
        });
        const newRun = !seen.has(`run:${key}`);
        add(`run:${key}`, (id) =>
          Fixtures.runEvent(id, newRun ? "run.created" : "run.updated", run, now),
        );
        for (const [index, one] of said.entries()) {
          const at = DateTime.makeUnsafe(one.at);
          const { text, createdBy, creationSource, senderThreadId } = one;
          const sender = senderThreadId === undefined ? {} : { senderThreadId };
          add(`message:${key}:${one.id}`, (id) =>
            Fixtures.messageUpdatedEvent(
              id,
              Fixtures.makeMessage(shell.id, one.id, at, {
                runId,
                role: "user",
                text,
                createdBy,
                creationSource,
                ...sender,
              }),
              now,
            ),
          );
          add(`item:${key}:${one.id}`, (id) =>
            Fixtures.turnItemUpdatedEvent(
              id,
              Fixtures.makeTurnItem(shell.id, TurnItemId.make(`item-${one.id}`), at, {
                type: "user_message",
                runId,
                ordinal: index + 1,
                messageId: one.id,
                inputIntent: index === 0 ? "turn_start" : "steer",
                text,
                attachments: [],
                createdBy,
                creationSource,
                ...sender,
              }),
              now,
            ),
          );
        }
        if (w.stops.has(runId))
          add(`stop:${key}`, (id) =>
            Fixtures.turnItemUpdatedEvent(
              id,
              Fixtures.makeTurnItem(shell.id, TurnItemId.make(`stop-${key}`), started, {
                type: "run_interrupt_request",
                runId,
                ordinal: 99,
                message: "Stop",
              }),
              now,
            ),
          );
        for (const [index, one] of (w.sent.get(key) ?? []).entries())
          add(`sent:${key}:${index}`, (id) =>
            Fixtures.turnItemUpdatedEvent(
              id,
              Fixtures.makeDynamicToolItem(
                shell.id,
                TurnItemId.make(`sent-${key}-${index}`),
                DateTime.makeUnsafe(one.at),
                {
                  runId,
                  ordinal: 100 + index,
                  toolName: "mcp__t3-code__send_to_user",
                  output: { structuredContent: { sentMessage: one.text } },
                },
              ),
              now,
            ),
          );
        for (const [index, one] of (w.replies.get(key) ?? []).entries())
          add(`reply:${key}:${index}`, (id) =>
            Fixtures.messageUpdatedEvent(
              id,
              Fixtures.makeMessage(
                shell.id,
                MessageId.make(`reply-${key}-${index}`),
                DateTime.makeUnsafe(one.at),
                { runId, text: one.text },
              ),
              now,
            ),
          );
      }

      for (const [index, notice] of (w.notices.get(shell.id) ?? []).entries())
        add(`notice:${shell.id}:${index}`, (id) =>
          Fixtures.messageUpdatedEvent(
            id,
            Fixtures.makeMessage(shell.id, MessageId.make(`notice-${shell.id}-${index}`), created, {
              runId: notice.runId,
              role: "user",
              createdBy: "agent",
              creationSource: "server",
              text: "Delegated work finished.",
              delegatedCompletion: {
                parentRunId: notice.runId,
                generation: 1,
                taskIds: notice.delegatedCompletion.taskIds.map((task) => NodeId.make(task)),
              },
            }),
            now,
          ),
        );
      for (const task of w.tasks.get(shell.id) ?? []) {
        const id = NodeId.make(task.id);
        add(`task:${shell.id}:${task.id}`, (eventId) => ({
          id: EventId.make(eventId),
          type: "subagent.updated",
          threadId: shell.id,
          nodeId: id,
          occurredAt: now,
          payload: {
            id,
            threadId: shell.id,
            runId: null,
            parentNodeId: id,
            origin: "app_owned",
            createdBy: "agent",
            driver: Fixtures.TEST_PROVIDER_DRIVER,
            providerInstanceId: Fixtures.TEST_PROVIDER_INSTANCE_ID,
            providerThreadId: null,
            childThreadId: task.childThreadId,
            nativeTaskRef: null,
            prompt: "Research it.",
            title: null,
            model: null,
            status: "completed",
            result: "Done.",
            startedAt: created,
            completedAt: now,
            updatedAt: now,
            completionDelivery: task.completionDelivery,
          } as OrchestrationV2Subagent,
        }));
      }
      if (shell.pendingBackgroundTasks !== undefined)
        add(`background:${shell.id}`, (id) =>
          Fixtures.providerThreadUpdatedEvent(
            id,
            Fixtures.makeProviderThread(
              shell.id,
              ProviderThreadId.make(`provider:${shell.id}`),
              created,
              { pendingBackgroundTasks: [...shell.pendingBackgroundTasks!] as never },
            ),
            now,
          ),
        );
      const asked = shell.pendingRuntimeRequest?.id;
      if (asked !== undefined) requests.set(asked, shell.id);
      for (const [request, threadId] of requests) {
        if (threadId !== shell.id) continue;
        add(`request:${request}`, (id) => ({
          id: EventId.make(id),
          type: "runtime-request.updated",
          threadId: shell.id,
          nodeId: NodeId.make(`node-${request}`),
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make(request),
            nodeId: NodeId.make(`node-${request}`),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: request === asked ? "pending" : "resolved",
            responseCapability: { type: "message" },
            createdAt: created,
            resolvedAt: request === asked ? null : created,
          },
        }));
      }
    }
    return events;
  });

  const save = Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const events = yield* pending();
    if (events.length === 0) return;
    yield* sink.write({ commandId: CommandId.make(`world-command-${written}`), events });
  }).pipe(Effect.orDie);

  const load = Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    for (const shell of w.shells.values()) {
      if (shell.botConfig === null) continue;
      const saved = yield* projections.findThread(shell.id);
      if (saved?.botConfig != null) shell.botConfig = saved.botConfig as Shell["botConfig"];
    }
  }).pipe(Effect.orDie);

  return { save, load };
};

export const makeOpenWorkStarter = (
  w: WorldState,
  options: {
    readonly lead: ThreadId;
    readonly wakes: Array<BotService.BotWake>;
    readonly messaged: Array<ThreadId>;
    readonly refuseWakes: { readonly now: boolean };
    readonly chats?: Layer.Layer<ThreadManagementService.ThreadManagementService> | undefined;
  },
) => {
  const store = makeStore(w, options.lead);
  const layerBots = Layer.effect(
    BotService.BotService,
    Effect.map(ProjectionStore.ProjectionStoreV2, (projections) => {
      const isBot = (threadId: ThreadId) =>
        projections.findThread(threadId).pipe(
          Effect.map(
            (thread) =>
              nukoIsBot(thread) && thread.archivedAt === null && thread.deletedAt === null,
          ),
          Effect.orDie,
        );
      return {
        isBot,
        wakeLinkedLaunch: Effect.fnUntraced(function* (wake: BotService.BotWake) {
          if (options.refuseWakes.now || !(yield* isBot(wake.botThreadId))) return false;
          options.wakes.push(wake);
          return true;
        }),
      } as unknown as BotService.BotService["Service"];
    }),
  );
  const layerRecordedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.map(ThreadManagementService.ThreadManagementService, (threads) =>
      ThreadManagementService.ThreadManagementService.of({
        ...threads,
        dispatch: (command) => {
          if (command.type === "thread.metadata.update" && command.botMessagedAt !== undefined)
            options.messaged.push(command.threadId);
          return threads.dispatch(command);
        },
      }),
    ),
  );
  let services: Context.Context<RealServices> | undefined;

  return <A, E>(use: (service: OpenWork.OpenWork["Service"]) => Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      services ??= yield* Layer.build(
        Layer.merge(layerBots, layerRecordedThreads).pipe(
          Layer.provideMerge(layerThreads(yield* SqlClient.SqlClient)),
        ),
      );
      return yield* Effect.gen(function* () {
        yield* store.save;
        const context = services!;
        const inWorld = <B, F, R>(call: Effect.Effect<B, F, R>) =>
          store.save.pipe(
            Effect.andThen(call),
            Effect.ensuring(store.load),
            Effect.provide(context),
          );
        const clock = yield* TestClock.testClockWith(Effect.succeed);
        const worldClock: TestClock.TestClock = {
          ...clock,
          adjust: (duration) => inWorld(clock.adjust(duration)),
          setTime: (timestamp) => inWorld(clock.setTime(timestamp)),
        };
        const openWork = OpenWork.layer.pipe(
          options.chats === undefined ? (layer) => layer : Layer.provide(options.chats),
        );
        return yield* OpenWork.OpenWork.pipe(
          Effect.tap(() => store.load),
          Effect.flatMap((service) =>
            use(
              Object.fromEntries(
                Object.entries(service).map(([name, member]) => [
                  name,
                  typeof member === "function"
                    ? (...args: ReadonlyArray<never>) =>
                        inWorld(
                          (member as (...a: ReadonlyArray<never>) => Effect.Effect<unknown>)(
                            ...args,
                          ),
                        )
                    : Effect.isEffect(member)
                      ? inWorld(member as Effect.Effect<unknown>)
                      : member,
                ]),
              ) as unknown as OpenWork.OpenWork["Service"],
            ).pipe(Effect.provideService(Clock.Clock, worldClock)),
          ),
          Effect.provide(openWork),
        );
      }).pipe(Effect.provide(services));
    });
};
