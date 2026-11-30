import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vite-plus/test";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  NUKO_BOT_READ_MAX_CHARS,
  nukoBotThreadReadParams,
  nukoThreadReadDescription,
} from "./botThreadRead.ts";

const now = DateTime.makeUnsafe("2026-11-29T12:00:00.000Z");
const projectId = ProjectId.make("project-bot-read");
const botThreadId = ThreadId.make("thread-bot");
const workerThreadId = ThreadId.make("thread-worker");
const runId = RunId.make("run-worker");
const instanceId = ProviderInstanceId.make("claudeAgent");
const finalText = "w".repeat(15_000);

const botScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-bot-read"),
  requestNamespace: "provider-session-bot",
  thread: {
    threadId: botThreadId,
    providerSessionId: "provider-session-bot",
    providerInstanceId: instanceId,
    bot: true,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const inputId = MessageId.make("worker-input");
const messages = ["Started the upgrade.", "Tests are running.", finalText].map((text, index) => ({
  id: MessageId.make(`message-${index}`),
  threadId: workerThreadId,
  runId,
  role: "assistant" as const,
  text,
  attachments: [],
  streaming: false,
  createdBy: "agent" as const,
  creationSource: "provider" as const,
  createdAt: now,
  updatedAt: now,
}));
const rows = messages.map((message, position) => ({
  position,
  visibility: "visible",
  sourceThreadId: workerThreadId,
  sourceItemId: TurnItemId.make(`item-${position}`),
  item: {
    type: "assistant_message",
    messageId: message.id,
    runId,
    status: "completed",
    text: message.text,
    updatedAt: now,
  },
}));

const projection = {
  thread: {
    id: workerThreadId,
    projectId,
    title: "Upgrade the payments SDK",
    createdBy: "user",
    creationSource: "mcp",
    modelSelection: { instanceId, model: "claude-haiku-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: workerThreadId },
    archivedAt: null,
    deletedAt: null,
    providerInstanceId: instanceId,
    createdAt: now,
    updatedAt: now,
  },
  runs: [
    {
      id: runId,
      ordinal: 2,
      status: "completed",
      userMessageId: inputId,
      modelSelection: { instanceId, model: "claude-haiku-5-5" },
      providerInstanceId: instanceId,
      requestedAt: now,
      startedAt: now,
      completedAt: now,
    },
    {
      id: RunId.make("older-unsettled"),
      ordinal: 1,
      status: "waiting",
      userMessageId: MessageId.make("older-start"),
      modelSelection: { instanceId, model: "claude-haiku-5-5" },
      providerInstanceId: instanceId,
      requestedAt: now,
      startedAt: now,
      completedAt: null,
    },
  ],
  visibleTurnItems: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [
    ...messages,
    {
      id: inputId,
      runId,
      threadId: workerThreadId,
      role: "user",
      linkedSender: { threadId: botThreadId, environmentId: botScope.environmentId },
    },
  ],
  contextTransfers: [],
  subagents: [],
  updatedAt: now,
} as unknown as OrchestrationV2ThreadProjection;

const layer = OrchestratorMcpService.layer.pipe(
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getTimelinePage: (_threadId, options) => {
          const matching = rows.filter(
            (row) => options.itemId === undefined || row.sourceItemId === options.itemId,
          );
          const before = options.beforePosition;
          const page =
            before !== undefined
              ? matching.filter((row) => row.position < before).slice(-options.limit)
              : matching
                  .filter((row) => row.position > (options.afterPosition ?? -1))
                  .slice(0, options.limit);
          const first = page[0]?.position ?? 0;
          const last = page.at(-1)?.position ?? -1;
          return Effect.succeed({
            items: page as unknown as OrchestrationV2ThreadProjection["visibleTurnItems"],
            totalItems: rows.length,
            hasMore: matching.some((row) => row.position > last),
            hasEarlier: matching.some((row) => row.position < first),
          });
        },
        getThreadRecords: () => Effect.succeed(projection),
        getProjectThreadRecords: () => Effect.succeed(projection),
        getRunCount: () => Effect.succeed(projection.runs.length),
        getThreadShell: () =>
          Effect.succeed(projection.thread as unknown as OrchestrationV2ThreadShell),
      } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
      ServerSettings.layerTest(),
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
      NodeCrypto.layer,
    ),
  ),
);

it("a Bot's first read is the last message cut at 6,000, and its continued reads page normally", async () => {
  await Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    // The params the routed tool hands the service for this Bot.
    const read = (args: Omit<Parameters<typeof service.readThread>[1], "threadId">) =>
      service.readThread(
        botScope,
        nukoBotThreadReadParams(botScope, "t3_thread_read", { threadId: workerThreadId, ...args }),
      );

    const first = yield* read({});
    expect(first.items).toHaveLength(1);
    expect(first.items[0]).toMatchObject({
      position: 2,
      textTruncated: true,
      nextTextOffset: NUKO_BOT_READ_MAX_CHARS,
    });
    expect(first.items[0]?.text).toHaveLength(NUKO_BOT_READ_MAX_CHARS);
    expect(first.earlierPosition).toBe(2);

    // Following nextTextOffset reads on at the tool's normal size, from where the first read stopped.
    const rest = yield* read({
      itemId: first.items[0]!.itemId!,
      textOffset: first.items[0]!.nextTextOffset!,
    });
    expect(rest.items).toHaveLength(1);
    expect(rest.items[0]?.text).toBe(
      finalText.slice(NUKO_BOT_READ_MAX_CHARS, NUKO_BOT_READ_MAX_CHARS + 500),
    );

    // Following earlierPosition returns every earlier message, not one.
    const earlier = yield* read({ beforePosition: first.earlierPosition! });
    expect(earlier.items.map((item) => item.position)).toEqual([0, 1]);

    // Reading from the start pages forward through all of them.
    const fromStart = yield* read({ afterPosition: -1 });
    expect(fromStart.items.map((item) => item.position)).toEqual([0, 1, 2]);
  }).pipe(Effect.provide(layer), Effect.runPromise);
});

it("a linked watch reuses reply classification behind an unsettled older run", async () => {
  await Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const sql = yield* SqlClient.SqlClient;
    const at = DateTime.formatIso(now);
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES (${runId}, ${workerThreadId}, 2, 'claude', 'completed', ${at}, ${at}, json_object('userMessageId',${inputId}))
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES
        (${inputId}, ${workerThreadId}, ${runId}, 'user', 0, ${at}, ${at},
          json_object('linkedSender',json_object('threadId',${botThreadId},'environmentId',${botScope.environmentId}))),
        ('worker-answer', ${workerThreadId}, ${runId}, 'assistant', 0, ${at}, ${at},
          json_object('text','The fix is ready for review.'))
    `;
    const peer = {
      ...botScope,
      thread: undefined,
      client: {
        sessionId: "peer",
        label: "Peer",
        access: "read-only" as const,
        linked: true,
        senderThread: {
          threadId: botThreadId,
          environmentId: botScope.environmentId,
          title: "Bot",
        },
      },
    };
    const read = {
      threadId: workerThreadId,
      view: "activity",
      maxCharsPerItem: 1,
      afterPosition: 2,
    } as const;
    const watched = yield* service.readThread(peer, { ...read, nukoWatchAfter: 0 });
    expect(watched.items).toEqual([]);
    expect(watched.recentRuns[0]?.nukoReplyOrigin).toBe("watcher");
    const regular = yield* service.readThread(peer, read);
    expect(regular.recentRuns[0]?.nukoReplyOrigin).toBeUndefined();
    // If the peer queried this message again with the same cursor, it would now find no reply.
    yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = '{"text":""}'
      WHERE message_id = 'worker-answer'`;
    const repeated = yield* service.readThread(peer, { ...read, nukoWatchAfter: 0 });
    expect(repeated.recentRuns[0]?.nukoReplyOrigin).toBe("watcher");
    const seen = yield* service.readThread(peer, { ...read, nukoWatchAfter: 2 });
    expect(seen.recentRuns[0]?.nukoReplyOrigin).toBeUndefined();
  }).pipe(
    Effect.provide(layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
    Effect.runPromise,
  );
});

it("keeps new upstream thread-read description text", () => {
  expect(
    nukoThreadReadDescription("Read any thread by id. Upstream added a new read option."),
  ).toBe("Read a thread. Upstream added a new read option.");
});
