// oxlint-disable t3code/no-mock-soup-in-tests -- The real Bot tools also need git, secrets, launch and schedule services that no story reaches.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { botChatRunIds } from "@t3tools/contracts/bots";
import type { NukoBotChainUpdate } from "@t3tools/contracts/nuko";
import type { OrchestrationV2Notification } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";

import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as BotService from "../../../bots/BotService.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../../mcp/OrchestratorMcpService.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { limitRecoveryCommand } from "../../../orchestration-v2/usageLimitRecovery.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import { nukoRunLive } from "../../botCallsInFlight.ts";
import { makeNukoBotChatLine } from "../../botChatLine.ts";
import { nukoSendToBot } from "../../botMessage.ts";
import { nukoCompactionCommand } from "../../botCompaction.ts";
import { nukoCaptureWithThreads } from "../../botTurnNote.ts";
import { BotWakeBatchWindowMs } from "../../botWakeBatch.ts";
import { nukoCallerTurn } from "../../callerTurn.ts";
import { nukoLoadRunHumanReplies, nukoMessaged } from "../../notifications/messagedKind.ts";
import { readNukoChatRunIds } from "../../nukoChatRunIds.ts";

export type SendMode = Parameters<typeof nukoSendToBot>[0]["mode"];
export const SEND_NOW = "steer" satisfies SendMode;
export const QUEUE = "queue" satisfies SendMode;

export const home = EnvironmentId.make("env:owner-chat");

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "nuko-owner-chat-",
}).pipe(Layer.provide(NodeServices.layer));

export const layerMcpService = OrchestratorMcpService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerServerConfig,
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(RemoteDelegation.RemoteDelegation)({}),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({
        list: () => Effect.succeed({ tasks: [] }),
      }),
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed([]),
      }),
      ServerSettings.layerTest(),
      NodeCrypto.layer,
    ),
  ),
);

const asBot = (bot: ThreadId) =>
  Effect.provideService(McpInvocationContext.McpInvocationContext, {
    environmentId: home,
    requestNamespace: `session:${bot}`,
    capabilities: new Set(["orchestration" as const]),
    issuedAt: 1,
    client: undefined,
    thread: {
      threadId: bot,
      bot: true,
      providerSessionId: `session:${bot}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
  });

const sendToBot = Effect.fn("OwnerChat.sendToBot")(function* (
  bot: ThreadId,
  to: ThreadId,
  message: string,
  mode: SendMode,
  needsAnswer?: boolean,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* threads.getThreadShell(bot);
  if (shell?.activeRunId != null) yield* nukoRunLive(bot, shell.activeRunId);
  return yield* nukoCaptureWithThreads(threads)(
    "t3_bot_message",
    nukoSendToBot({
      bot: to,
      message,
      ...(mode === undefined ? {} : { mode }),
      ...(needsAnswer === undefined ? {} : { needsAnswer }),
    }),
  ).pipe(
    Effect.provideService(BotService.BotService, {
      otherBots: () => Effect.succeed([{ threadId: to, name: to }]),
    } as never),
    asBot(bot),
    Effect.provide(layerMcpService),
  );
});

export const mac = EnvironmentId.make("env:linked-mac");
const linkedBot = (bot: ThreadId) => ThreadId.make(`${bot}-on-the-mac`);
export const layerBots = BotService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: Effect.succeed("/unused"),
      } as never),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(home),
      }),
      layerServerConfig,
      NodeServices.layer,
      NodeCrypto.layer,
    ),
  ),
);

type Threads = ThreadManagementService.ThreadManagementServiceShape;
export const linkedTurnEnds = (
  bot: ThreadId,
  there: string,
  thread = linkedBot(bot),
  {
    outcome = "completed",
    text = `Watch update. ${there} ${outcome}.`,
    asks = false,
    askedEarlier = false,
    seen = (threads) => threads,
  }: {
    readonly outcome?: "completed" | "failed";
    readonly text?: string;
    readonly asks?: boolean;
    readonly askedEarlier?: boolean;
    readonly seen?: (threads: Threads) => Threads;
  } = {},
): Steps =>
  Story.perform(
    `linked turn ${there} ends`,
    Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const target = { environmentId: mac, threadId: thread };
      const wake = {
        botThreadId: bot,
        key: `["${mac}","${thread}","${bot}","run:${there}"]`,
        text,
        notification: { source: { kind: "system" }, outcome, summary: there },
        ends: [],
        urgent: asks,
        worker: {
          ...target,
          phase: "end",
          ended: { runId: RunId.make(there), startedAt: null, completedAt: null },
        },
      } satisfies BotService.BotWake;
      if (!askedEarlier) return yield* bots.wakeLinkedLaunch(wake);
      yield* bots.addWatch(bot, { ...target, reason: "manual" });
      const reply = {
        runId: RunId.make(`${there}-earlier`),
        ordinal: 1,
        completedAt: "2026-12-01T00:00:00.000Z",
        origin: "watcher" as const,
        asks: true,
        summary: "Which branch?",
      };
      return yield* bots.wakeLinkedWorker({
        ...wake,
        target,
        worker: { ...wake.worker, reply },
      });
    }).pipe(
      Effect.provide(layerBots),
      Effect.provideService(BotWakeBatchWindowMs, 0),
      Effect.updateService(ThreadManagementService.ThreadManagementService, seen),
      Effect.scoped,
    ),
  );

export const wakesFlush: Steps = Story.perform(
  "the server sends the updates that wait",
  Effect.flatMap(BotService.BotService, (bots) => bots.flushWakeBatches()).pipe(
    Effect.provide(layerBots),
    Effect.provideService(BotWakeBatchWindowMs, 0),
    Effect.scoped,
  ),
);

export const usageLimitSweep = (thread: ThreadId): Steps =>
  Story.perform(
    "usage-limit recovery sweep",
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
        ({ id }) => id === thread,
      )!;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const command = limitRecoveryCommand(shell, true, now);
      if (command?.type === "thread.metadata.update" && command.limitRecovery != null)
        yield* orchestrator.autoArmLimitRecovery({
          commandId: command.commandId,
          threadId: thread,
          limitRecovery: command.limitRecovery,
        });
      else if (command !== null) yield* orchestrator.dispatch(command);
    }),
  );

const postToGroup = Effect.fn("OwnerChat.postToGroup")(
  function* (
    bot: ThreadId,
    to: ThreadId,
    message: string,
    mode: SendMode,
    conversationId: string | undefined,
  ) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    return yield* service.sendToThread(
      scope,
      { threadId: to, message, mode },
      {
        nukoBotGroup: {
          ...(conversationId === undefined ? {} : { conversationId }),
          groupId: "group:opening",
          groupName: "Opening",
          hop: 0,
          recentSpeakers: [],
          sender: { threadId: bot, name: bot },
          members: [bot, to].map((threadId) => ({ threadId, name: threadId })),
        },
      },
    );
  },
  (effect, bot) => effect.pipe(asBot(bot), Effect.provide(layerMcpService)),
);

export const stopsBot = (
  by: ThreadId,
  bot: ThreadId,
  how: "the turn" | "the thread" = "the turn",
  time = "once",
): Steps =>
  Story.perform(
    `another Bot stops ${how}`,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const shell = yield* threads.getThreadShell(bot);
      const stop = {
        threadId: bot,
        commandId: CommandId.make(`command:other-bot-stops:${time}`),
        reason: "Stopped by an agent",
        stoppedBy: { threadId: by },
      };
      if (how === "the turn")
        yield* threads.interruptThread({ ...stop, projectId: shell!.projectId });
      else yield* threads.dispatch({ ...stop, type: "thread.stop" });
    }),
  );

export const forceStops = (bot: ThreadId, nukoReason?: string): Steps =>
  Story.perform(
    `${nukoReason ?? "the owner"} force stops ${bot}`,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.forceStopThread({
        threadId: bot,
        ...(nukoReason === undefined ? {} : { nukoReason }),
      });
    }),
  );

export const postsToGroup = (
  bot: ThreadId,
  to: ThreadId,
  message: string,
  mode: SendMode = QUEUE,
  conversationId?: string,
): Steps =>
  Story.perform(
    `${bot} posts to a group with ${to}: ${message}`,
    postToGroup(bot, to, message, mode, conversationId),
  );

export const messagesBot = (
  bot: ThreadId,
  to: ThreadId,
  message: string,
  mode: SendMode,
  needsAnswer?: boolean,
): ReadonlyArray<Steps> => [
  Story.advance("1 second"),
  Story.perform(
    `${bot} messages ${to}: ${message}`,
    sendToBot(bot, to, message, mode, needsAnswer),
  ),
];

export const assertSent = (
  bot: ThreadId,
  to: ThreadId,
  message: string,
  mode: SendMode,
  expected: { readonly delivery: string; readonly happened: RegExp },
): Steps =>
  Story.perform(
    `${bot} sends ${to}: ${message}`,
    sendToBot(bot, to, message, mode).pipe(
      Effect.map((sent) => {
        assert.strictEqual(sent.delivery, expected.delivery);
        assert.match(sent.happened ?? "", expected.happened);
      }),
    ),
  );

export const assertNotSent = (
  bot: ThreadId,
  to: ThreadId,
  message: string,
  mode: SendMode,
  why: RegExp,
): Steps =>
  Story.perform(
    `${bot} cannot send ${to}: ${message}`,
    sendToBot(bot, to, message, mode).pipe(
      Effect.flip,
      Effect.map((error) => assert.match((error as { readonly message: string }).message, why)),
    ),
  );

export const createsBots = (...bots: ReadonlyArray<ThreadId>): ReadonlyArray<Steps> =>
  bots.map((bot) => Story.when(Thread.create(bot, { title: bot, bot: true })));

export const answers = (thread: ThreadId, text: string): ReadonlyArray<Steps> => [
  Story.emit(Provider.assistantMessage(thread, text)),
  Story.emit(Provider.turnCompleted(thread)),
];

export const ownerJoins = (bot: ThreadId, text: string): ReadonlyArray<Steps> => [
  Story.when(Thread.steer(bot, text)),
  Story.call(Provider.steerTurn, { threadId: bot }),
  Story.succeed(Provider.steerTurn),
  Story.emit(Provider.steerUpdated(bot, { status: "completed" })),
];

export const routineStarts = (bot: ThreadId, text: string): ReadonlyArray<Steps> => [
  Story.when(
    Thread.send(bot, text, {
      createdBy: "agent",
      creationSource: "server",
      scheduledTaskId: ScheduledTaskId.make("scheduled-task:hotels"),
    }),
  ),
  Story.turnStarts(bot),
];

export const ownerStarts = (bot: ThreadId, text: string): ReadonlyArray<Steps> => [
  Story.when(Thread.send(bot, text)),
  Story.turnStarts(bot),
];

export const savesMemoryOf = (bot: ThreadId): ReadonlyArray<Steps> => [
  Story.perform(
    "the server saves the Bot's memory before a compaction",
    Effect.gen(function* () {
      const { thread, runs, messages } =
        yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(bot);
      const latest = runs.at(-1)!;
      const nowMs = yield* Clock.currentTimeMillis;
      const { kind, command } = nukoCompactionCommand({
        thread,
        runId: latest.id,
        latestUserMessage: messages.find(({ id }) => id === latest.userMessageId),
        windowEndMs: nowMs + 115_000,
        nowMs,
        alreadyFlushed: false,
      });
      assert.strictEqual(kind, "flush");
      yield* (yield* ThreadManagementService.ThreadManagementService).dispatch(command);
    }),
  ),
  ...Story.turnStarts(bot, /Pre-compaction memory flush/),
];

export const backgroundWorkReports = (
  bot: ThreadId,
  launchedBy: string | ReadonlyArray<string>,
  summary: string,
  outcome: OrchestrationV2Notification["outcome"] = "completed",
  delivery: "adapter_buffered" | "message_text" = "adapter_buffered",
): Steps =>
  Story.perform(
    `background work of ${bot}: ${summary}`,
    Effect.scoped(
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { messages, runs, thread } = yield* orchestrator.getThreadProjection(bot);
        const launchers = [launchedBy]
          .flat()
          .map((text) => messages.find((message) => message.text === text)!.runId!);
        const started = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "message.updated" && event.payload.notification?.summary === summary,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId: bot,
          providerThreadId:
            runs.find(({ id }) => id === launchers[0])?.providerThreadId ??
            thread.activeProviderThreadId ??
            ProviderThreadId.make("unknown"),
          delivery,
          onRunEndedWithoutStarting: () => Effect.void,
          driver: ProviderDriverKind.make("codex"),
          detail: summary,
          notification: { source: { kind: "command" }, outcome, summary },
          backgroundContinuationSources: launchers.map((runId) => ({ runId })),
        });
        yield* Fiber.join(started);
      }),
    ),
  );

const runOfReply = Effect.fnUntraced(function* (bot: ThreadId, reply: string) {
  const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(bot);
  const written = projection.messages.find(
    (message) => message.role === "assistant" && message.text === reply,
  );
  const run = projection.runs.find((candidate) => candidate.id === written?.runId);
  if (run === undefined) return yield* Effect.die(`${bot} never wrote "${reply}"`);
  return { projection, run };
});

export const workflowEnds = (bot: ThreadId, launchedBy: string, name: string): Steps =>
  Story.perform(
    `workflow ${name} of ${bot} ends`,
    Effect.gen(function* () {
      const { run } = yield* runOfReply(bot, launchedBy);
      const bots = yield* BotService.BotService;
      yield* bots.wakeLinkedLaunch({
        botThreadId: bot,
        key: `workflow.run_ended:${name}:${bot}`,
        text: `Watch update. Workflow ${name}: completed.`,
        notification: { source: { kind: "system" }, outcome: "completed", summary: name },
        ends: [{ workflowRunId: name, originRunId: run.id }],
      });
    }).pipe(
      Effect.provide(layerBots),
      Effect.provideService(BotWakeBatchWindowMs, 0),
      Effect.scoped,
    ),
  );

const searchNeedsProjects = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql`
    INSERT OR IGNORE INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    SELECT project_id, project_id, '/unused', '[]', created_at, created_at
    FROM orchestration_v2_projection_threads
  `,
);

const placesOf = Effect.fn("OwnerChat.placesOf")(function* (bot: ThreadId, reply: string) {
  const { projection, run } = yield* runOfReply(bot, reply);
  const starter = projection.messages.find((message) => message.id === run.userMessageId);
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  yield* searchNeedsProjects;
  const messaged = yield* nukoMessaged(store, bot, run.id, starter);
  let preview: string | null = null;
  yield* makeNukoBotChatLine(
    {
      dispatch: (command: { readonly nukoBotChain: NukoBotChainUpdate }) =>
        Effect.sync(() => {
          preview = command.nukoBotChain.chatLine?.text ?? null;
        }),
    } as never,
    store,
  ).onRunSettled({ type: "thread.run_settled", threadId: bot, runId: run.id });
  const rows = projection.visibleTurnItems;
  const from = rows.findIndex(
    ({ item }) => item.type === "assistant_message" && item.runId === run.id && item.text === reply,
  );
  const recent = (yield* store.getThreadSnapshotWindow(bot, { rowLimit: rows.length - from }))
    .projection;
  return {
    server: (yield* readNukoChatRunIds(sql, bot, [run.id])).includes(run.id),
    apps: botChatRunIds(projection).has(run.id),
    window: botChatRunIds(recent).has(run.id),
    notification: (yield* nukoLoadRunHumanReplies(store, bot, run.id, starter)).some(
      ({ text }) => text === reply,
    ),
    priority: messaged.nukoBotChain.messagedPriority === "reply",
    preview: preview === reply,
    search:
      run.nukoVisibility === "owner_final_only" ||
      (yield* store.searchThread({ threadId: bot, query: reply })).totalMatches > 0,
  };
});

const PLACES = [
  "server",
  "apps",
  "window",
  "notification",
  "priority",
  "preview",
  "search",
] as const;

export const shown = (bot: ThreadId, reply: string) =>
  Effect.map(placesOf(bot, reply), (places) => {
    const found = PLACES.filter((place) => places[place]);
    return found.length === PLACES.length ? "yes" : found.length === 0 ? "no" : found.join(" ");
  });

export const assertOwnerSees = (bot: ThreadId, reply: string): Steps =>
  Story.perform(
    `the owner sees "${reply}"`,
    Effect.map(shown(bot, reply), (places) => assert.strictEqual(places, "yes", reply)),
  );

export const assertStaysPrivate = (bot: ThreadId, reply: string): Steps =>
  Story.perform(
    `"${reply}" stays private`,
    Effect.map(shown(bot, reply), (places) => assert.strictEqual(places, "no", reply)),
  );

export const assertSearchMisses = (bot: ThreadId, text: string): Steps =>
  Story.perform(
    `search does not find "${text}"`,
    Effect.andThen(searchNeedsProjects, ProjectionStore.ProjectionStoreV2).pipe(
      Effect.flatMap((store) => store.searchThread({ threadId: bot, query: text })),
      Effect.map(({ totalMatches }) => assert.strictEqual(totalMatches, 0)),
    ),
  );

export const savedBeforeTheUpdate = (bot: ThreadId): Steps =>
  Story.perform(
    `${bot}'s turns are from before the update`,
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = json_remove(payload_json, '$.nukoVisibility', '$.nukoOwnerJoinedItemId')
        WHERE thread_id = ${bot}
      `,
    ),
  );

export const assertNoOwnerAuthority = Effect.fn("OwnerChat.assertNoOwnerAuthority")(function* (
  bot: ThreadId,
) {
  yield* TestClock.adjust("1 second");
  const turn = yield* nukoCallerTurn(yield* ThreadManagementService.ThreadManagementService, bot);
  assert.isNotNull(turn.runId);
  assert.deepInclude(turn, {
    byOwner: false,
    startedByOwner: false,
    someByOwner: false,
    ownerMessageId: null,
  });
});
