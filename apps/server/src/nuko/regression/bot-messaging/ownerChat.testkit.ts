// oxlint-disable t3code/no-mock-soup-in-tests -- The real Bot tools also need git, secrets, launch and schedule services that no story reaches.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert } from "@effect/vitest";
import {
  botChatRunIds,
  EnvironmentId,
  type NukoBotChainUpdate,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  type OrchestrationV2Notification,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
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
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import { nukoRunLive } from "../../botCallsInFlight.ts";
import { nukoMarkLinkedHandoff } from "../../botChat/handoff.ts";
import { makeLinkedAsks } from "../../botChat/linkedAsks.ts";
import { NukoLinkedBotReplyHolder } from "../../botChat/linkedReply.ts";
import { makeNukoBotChatLine } from "../../botChatLine.ts";
import { nukoSendToBot } from "../../botMessage.ts";
import { nukoCaptureWithThreads } from "../../botTurnNote.ts";
import { BotWakeBatchWindowMs } from "../../botWakeBatch.ts";
import { nukoCallerTurn } from "../../callerTurn.ts";
import { nukoLoadRunHumanReplies, nukoMessaged } from "../../notifications/messagedKind.ts";
import { readNukoChatRunIds } from "../../nukoChatRunIds.ts";

export type SendMode = Parameters<typeof nukoSendToBot>[0]["mode"];
export const SEND_NOW = "steer" satisfies SendMode;
export const QUEUE = "queue" satisfies SendMode;

const home = EnvironmentId.make("env:owner-chat");

const layerMcpService = OrchestratorMcpService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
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
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* threads.getThreadShell(bot);
  if (shell?.activeRunId != null) yield* nukoRunLive(bot, shell.activeRunId);
  return yield* nukoCaptureWithThreads(threads)(
    "t3_bot_message",
    nukoSendToBot({ bot: to, message, ...(mode === undefined ? {} : { mode }) }),
  ).pipe(
    Effect.provideService(BotService.BotService, {
      otherBots: () => Effect.succeed([{ threadId: to, name: to }]),
    } as never),
    asBot(bot),
    Effect.provide(layerMcpService),
  );
});

const mac = EnvironmentId.make("env:linked-mac");
const linkedBot = (bot: ThreadId) => ThreadId.make(`${bot}-on-the-mac`);
const withLinkedAsks = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* effect.pipe(
      Effect.provideService(NukoLinkedBotReplyHolder, {
        environmentId: home,
        asks: makeLinkedAsks(sql),
      }),
    );
  });

export const messagesLinkedBot = (bot: ThreadId, there: string): ReadonlyArray<Steps> => [
  Story.emit(
    Provider.toolCompleted(bot, {
      toolName: "mcp__t3-code__t3_bot_message",
      input: {},
      output: {
        threadId: linkedBot(bot),
        runId: there,
        environmentId: mac,
        nukoChat: { kind: "handoff" },
      },
    }),
  ),
  Story.advance("1 second"),
  Story.perform(
    `${bot} messages a linked Bot`,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const shell = yield* threads.getThreadShell(bot);
      if (shell?.activeRunId != null) yield* nukoRunLive(bot, shell.activeRunId);
      yield* nukoCaptureWithThreads(threads)(
        "t3_bot_message",
        nukoMarkLinkedHandoff(
          { message: "Which day works?", name: "Studio", environmentId: mac },
          { threadId: linkedBot(bot), runId: RunId.make(there) },
        ),
      ).pipe(asBot(bot));
    }).pipe(withLinkedAsks),
  ),
];

const layerBots = BotService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: Effect.succeed("/unused"),
      } as never),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(home),
      }),
      ServerConfig.layerTest(process.cwd(), { prefix: "nuko-owner-chat-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
      NodeServices.layer,
      NodeCrypto.layer,
    ),
  ),
);

export const linkedTurnEnds = (bot: ThreadId, there: string, thread = linkedBot(bot)): Steps =>
  Story.perform(
    `linked turn ${there} ends`,
    Effect.flatMap(BotService.BotService, (bots) =>
      bots.wakeLinkedLaunch({
        botThreadId: bot,
        key: `["${mac}","${thread}","${bot}","run:${there}"]`,
        text: `Watch update. ${there} completed.`,
        notification: { source: { kind: "system" }, outcome: "completed", summary: there },
        ends: [],
        worker: {
          environmentId: mac,
          threadId: thread,
          phase: "end",
          ended: { runId: RunId.make(there), startedAt: null, completedAt: null },
        },
      }),
    ).pipe(
      Effect.provide(layerBots),
      Effect.provideService(BotWakeBatchWindowMs, 0),
      Effect.scoped,
    ),
  );

export const linkedBotMessages = (bot: ThreadId, message: string): Steps =>
  Story.perform(
    `a linked Bot messages ${bot}: ${message}`,
    Effect.flatMap(OrchestratorMcpService.OrchestratorMcpService, (service) => {
      const senderThread = {
        environmentId: mac,
        threadId: linkedBot(bot),
        title: "Studio",
        nukoBot: {},
        nukoBotTurn: { bot: "Studio" },
      };
      return service.sendToThread(
        {
          environmentId: home,
          requestNamespace: "link:mac",
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 1,
          thread: undefined,
          client: {
            linked: true,
            sessionId: "link-session",
            peerEnvironmentId: mac,
            access: "full-access",
            senderThread,
          },
        } as never,
        { threadId: bot, message, mode: QUEUE },
      );
    }).pipe(Effect.provide(layerMcpService), withLinkedAsks),
  );

export const messagesBot = (
  bot: ThreadId,
  to: ThreadId,
  message: string,
  mode: SendMode,
): ReadonlyArray<Steps> => [
  Story.advance("1 second"),
  Story.perform(`${bot} messages ${to}: ${message}`, sendToBot(bot, to, message, mode)),
];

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

export const backgroundWorkReports = (
  bot: ThreadId,
  launchedBy: string,
  summary: string,
  outcome: OrchestrationV2Notification["outcome"] = "completed",
): Steps =>
  Story.perform(
    `background work of ${bot}: ${summary}`,
    Effect.scoped(
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { messages, thread } = yield* orchestrator.getThreadProjection(bot);
        const launcher = messages.find((message) => message.text === launchedBy)!.runId!;
        const started = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter((event) => event.type === "run.created" && event.threadId === bot),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId: bot,
          providerThreadId: thread.activeProviderThreadId ?? ProviderThreadId.make("unknown"),
          driver: ProviderDriverKind.make("codex"),
          detail: summary,
          notification: { source: { kind: "command" }, outcome, summary },
          backgroundContinuationSources: [{ runId: launcher }],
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

const placesOf = Effect.fn("OwnerChat.placesOf")(function* (bot: ThreadId, reply: string) {
  const { projection, run } = yield* runOfReply(bot, reply);
  const starter = projection.messages.find((message) => message.id === run.userMessageId);
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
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
  };
});

const PLACES = ["server", "apps", "window", "notification", "priority", "preview"] as const;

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
