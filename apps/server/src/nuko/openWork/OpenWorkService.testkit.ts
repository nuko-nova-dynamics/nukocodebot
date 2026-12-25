/** Shared fixtures for OpenWorkService.test.ts and its moved regression tests. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MilestoneEvent } from "@t3tools/contracts/milestones";
import {
  NUKO_BOT_CHAT_WS_METHODS,
  NukoListedOpenWorkDismissInput,
} from "@t3tools/contracts/nuko/botChat";
import type { NukoOpenWorkItem } from "@t3tools/contracts/nuko/openWork";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadReadResult } from "@t3tools/contracts/orchestratorMcp";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import type * as BotService from "../../bots/BotService.ts";
import { type McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { nukoBotChatRpcHandlers } from "../botChat/rpc.ts";
import * as OpenWork from "./OpenWorkService.ts";
import { makeOpenWorkStarter, type WorldRun, type WorldState } from "./openWorkWorld.testkit.ts";

export const bot = ThreadId.make("thread-bot");

export const other = ThreadId.make("thread-other-bot");

export const worker = ThreadId.make("thread-worker");

export const botRun = RunId.make("run-bot-1");

export const workerRun = RunId.make("run-worker-1");

export const remote = EnvironmentId.make("env-remote");

export const MINUTE = 60_000;

export const START = Date.UTC(2026, 10, 29, 14);

export const iso = (epochMs: number) => DateTime.formatIso(DateTime.makeUnsafe(epochMs));

export interface Shell {
  id: ThreadId;
  title: string;
  createdBy?: "user" | "agent";
  lineage: { parentThreadId: null };
  botConfig: {
    enabled: true;
    reportsTo?: ThreadId;
    chief?: true;
    openWork?: ReadonlyArray<NukoOpenWorkItem>;
    openWorkHidden?: number;
    messagedAt?: string;
    chatLine?: { at: string; text?: string };
  } | null;
  pullRequests?: OrchestrationV2ThreadShell["pullRequests"];
  archivedAt: string | null;
  deletedAt: string | null;
  activeRunId: RunId | null;
  pendingRuntimeRequest?: { readonly id: string } | null;
  latestRunId?: RunId;
  pendingBackgroundTasks?: ReadonlyArray<{ readonly taskId: string; readonly kind: "subagent" }>;
}

export interface Start {
  text: string;
  createdBy: "user" | "agent";
  creationSource: "web" | "server";
  senderThreadId?: ThreadId;
}

export const world = (chats?: Layer.Layer<ThreadManagementService.ThreadManagementService>) => {
  const shells = new Map<ThreadId, Shell>([
    [
      bot,
      {
        lineage: { parentThreadId: null },
        id: bot,
        title: "Nico",
        botConfig: { enabled: true },
        archivedAt: null,
        deletedAt: null,
        activeRunId: botRun,
      },
    ],
    [
      other,
      {
        lineage: { parentThreadId: null },
        id: other,
        title: "Ana",
        botConfig: { enabled: true },
        archivedAt: null,
        deletedAt: null,
        activeRunId: null,
      },
    ],
    [
      worker,
      {
        lineage: { parentThreadId: null },
        id: worker,
        title: "Fix flaky login test",
        botConfig: null,
        archivedAt: null,
        deletedAt: null,
        activeRunId: workerRun,
      },
    ],
  ]);
  const runs = new Map<string, WorldRun>([
    [`${worker}:${workerRun}`, { ordinal: 1, status: "running" }],
  ]);
  const stops = new Set<RunId>();
  const starts = new Map<string, Start>([
    [
      `${bot}:${botRun}`,
      { text: "Fix the login test and tell me", createdBy: "user", creationSource: "web" },
    ],
  ]);
  const continuations = new Map<RunId, RunId>();
  const sent = new Map<string, Array<{ text: string; at: number }>>();
  const replies = new Map<string, Array<{ text: string; at: number }>>();
  const wakes: Array<BotService.BotWake> = [];
  const messaged: Array<ThreadId> = [];
  const refuseWakes = { now: false };
  const ownerRuns = new Set<string>();
  const wakeRuns = new Set<string>();
  /** Delegated tasks on each Bot thread, and the completion notices that carried their results. */
  const tasks = new Map<
    ThreadId,
    Array<{
      id: string;
      childThreadId: ThreadId;
      completionDelivery: { state: string; observedByRunId: RunId | null };
    }>
  >();
  const notices = new Map<
    ThreadId,
    Array<{ runId: RunId; delegatedCompletion: { taskIds: ReadonlyArray<string> } }>
  >();
  const runUserMessages = new Map<
    string,
    Array<{
      id: MessageId;
      role: "user";
      text: string;
      createdBy: "user" | "agent";
      creationSource: "web" | "server" | "mcp";
      senderThreadId?: ThreadId;
      at: number;
    }>
  >();
  const steeredOwnerRuns = new Set<RunId>();

  const state: WorldState = {
    shells,
    runs,
    continuations,
    stops,
    starts,
    sent,
    replies,
    runUserMessages,
    ownerRuns,
    wakeRuns,
    steeredOwnerRuns,
    tasks,
    notices,
  };
  const start = makeOpenWorkStarter(state, { lead: bot, wakes, messaged, refuseWakes, chats });
  return {
    shells,
    runs,
    continuations,
    stops,
    starts,
    sent,
    replies,
    wakes,
    messaged,
    refuseWakes,
    ownerRuns,
    wakeRuns,
    steeredOwnerRuns,
    runUserMessages,
    tasks,
    notices,
    start,
  };
};

export const endsTurn = (w: ReturnType<typeof world>, run = botRun) => {
  w.runs.set(`${bot}:${run}`, { ordinal: 1, status: "completed" });
  w.shells.get(bot)!.activeRunId = null;
};

export const sendMessage = (sender: ThreadId, target: ThreadId, runId: RunId, id = "message-1") =>
  ({
    type: "message.updated",
    threadId: target,
    payload: {
      id,
      threadId: target,
      runId,
      role: "user",
      text: "Fix the flaky login test.",
      senderThreadId: sender,
    },
  }) as unknown as OrchestrationV2DomainEvent;

export const settled = (threadId: ThreadId, runId: RunId, outcome = "completed") =>
  ({ type: "thread.run_settled", threadId, runId, outcome }) as unknown as MilestoneEvent;

export const openWorkOf = (shell: Shell | undefined) =>
  (shell?.botConfig?.openWork ?? []).filter((item) => item.state !== "closed");

export const provideSql = Effect.provide(SqlitePersistence.layerMemory);

export const prProjection = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
);

export const decodeListedDismiss = Schema.decodeUnknownSync(NukoListedOpenWorkDismissInput);

export const dismissTag = NUKO_BOT_CHAT_WS_METHODS.dismissListedOpenWork;

const dismissGroup = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (tag): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, typeof dismissTag> =>
      tag !== dismissTag,
  ),
);

export const dismissClient = (service: OpenWork.OpenWork["Service"], operate: boolean) =>
  Effect.gen(function* () {
    const handlers = yield* nukoBotChatRpcHandlers({} as AuthenticatedSession).pipe(
      Effect.provideService(OpenWork.OpenWork, service),
    );
    return yield* RpcTest.makeClient(dismissGroup).pipe(
      Effect.provide(
        Layer.mergeAll(
          dismissGroup.toLayerHandler(dismissTag, handlers[dismissTag]),
          RpcAuthorization.layer(
            operate
              ? [AuthOrchestrationReadScope, AuthOrchestrationOperateScope]
              : [AuthOrchestrationReadScope],
          ),
        ),
      ),
    );
  });

export const remoteRun = (n: number) => RunId.make(`run-remote-${n}`);

export const linkedAt = {
  botThreadId: bot,
  environmentId: remote,
  threadId: worker,
  runId: remoteRun(1),
};

export const linkedScope = { environmentId: remote } as unknown as McpInvocationScope;

export const peerRead = (latest: number, active: boolean) =>
  ({
    thread: {
      title: "Audit",
      pendingRequestCount: 0,
      latestRunId: remoteRun(latest),
      activeRunId: active ? remoteRun(latest) : null,
      pendingBackgroundTasks: [],
    },
    recentRuns: Array.from({ length: latest }, (_, i) => ({
      runId: remoteRun(latest - i),
      ordinal: latest - i,
      status: i === 0 && active ? "running" : "completed",
    })),
    items: [],
    hasMore: false,
  }) as unknown as OrchestratorMcpThreadReadResult;

// nuko: the Dec 7 duplicate notices. Two research delegates ended inside a turn Alex started,
// and that turn's reply gave him the combined answer; Nuko then woke the Bot once per delegate to
// tell him again, and refused the mark unless it did.
export const delegateA = ThreadId.make("thread-delegate-opus");

export const delegateB = ThreadId.make("thread-delegate-neon");

const delegateRunA = RunId.make("run-delegate-opus");

const delegateRunB = RunId.make("run-delegate-neon");

/**
 * Alex's turn starts both delegates, and both end five minutes later. A delegate's own settle
 * never reaches open work (its milestones skip delegate children), so unless `seen` the items
 * stay running until something reconciles them.
 */
export const startDelegates = (
  w: ReturnType<typeof world>,
  service: OpenWork.OpenWork["Service"],
  seen = true,
) =>
  Effect.gen(function* () {
    w.ownerRuns.add(botRun);
    for (const [thread, run, title] of [
      [delegateA, delegateRunA, "Research on Opus"],
      [delegateB, delegateRunB, "Research on Neon"],
    ] as const) {
      w.shells.set(thread, {
        lineage: { parentThreadId: null },
        id: thread,
        title,
        botConfig: null,
        archivedAt: null,
        deletedAt: null,
        activeRunId: run,
      });
      w.runs.set(`${thread}:${run}`, { ordinal: 1, status: "running" });
      yield* service.onDomainEvent(sendMessage(bot, thread, run, `message-${thread}`));
    }
    const ids = openWorkOf(w.shells.get(bot)).map((item) => item.id);
    assert.lengthOf(ids, 2);
    yield* TestClock.adjust(5 * MINUTE);
    for (const [thread, run] of [
      [delegateA, delegateRunA],
      [delegateB, delegateRunB],
    ] as const) {
      w.runs.set(`${thread}:${run}`, {
        ordinal: 1,
        status: "completed",
        completedAt: DateTime.makeUnsafe(START + 5 * MINUTE),
      });
      w.shells.get(thread)!.activeRunId = null;
      if (seen) yield* service.onMilestone(settled(thread, run));
    }
    assert.deepStrictEqual(
      openWorkOf(w.shells.get(bot)).map((item) => item.state),
      seen ? ["ended", "ended"] : ["running", "running"],
    );
    return ids;
  });
