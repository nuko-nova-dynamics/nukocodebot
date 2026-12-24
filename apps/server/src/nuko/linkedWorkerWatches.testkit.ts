/** Shared fixtures for linkedWorkerWatches.test.ts and its moved regression tests. */
import { EnvironmentId, ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import { type BotWake } from "../bots/BotService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import {
  followLinkedWorker,
  makeLinkedRepairState,
  repairLinkedItems,
} from "./linkedWorkerWatches.ts";

export const botThreadId = ThreadId.make("bot");

export const target = {
  environmentId: EnvironmentId.make("remote"),
  threadId: ThreadId.make("worker"),
};

export const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("home"),
  requestNamespace: "linked-worker-test",
  client: undefined,
  thread: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

export const snapshot = (
  status: string,
  items: ReadonlyArray<object> = [],
  pendingRequestCount = 0,
) =>
  ({
    thread: { latestRunId: "run", pendingRequestCount },
    recentRuns: [{ runId: "run", status, ordinal: 2 }],
    items,
    hasMore: false,
    nextPosition: null,
  }) as unknown as OrchestratorMcpThreadReadResult;

const firstRun = RunId.make("run-1");

export const followed = { ...target, runId: firstRun };

export const run = (
  runId: string,
  ordinal: number,
  status: string,
  completedAt: string | null = null,
  startedAt?: string | null,
) => ({
  runId,
  ordinal,
  status,
  completedAt,
  ...(startedAt === undefined ? {} : { startedAt }),
});

export const worker = (
  runs: ReadonlyArray<ReturnType<typeof run>>,
  thread: Record<string, unknown>,
): OrchestratorMcpThreadReadResult =>
  ({
    thread: { title: "Audit", pendingRequestCount: 0, ...thread },
    recentRuns: runs,
    items: [],
    hasMore: false,
    nextPosition: null,
  }) as unknown as OrchestratorMcpThreadReadResult;

export const following = (watched: typeof followed = followed) => {
  const wakes: BotWake[] = [];
  const ended: string[] = [];
  const follow = (reply: OrchestratorMcpThreadReadResult) =>
    followLinkedWorker(
      { readThread: () => Effect.succeed(reply) },
      {
        wakeLinkedWorker: (wake) =>
          Effect.sync(() => {
            wakes.push(wake);
          }),
      },
      scope,
      botThreadId,
      watched,
      0,
      {
        linkedRead: () => Effect.void,
        linkedEnded: (input) =>
          Effect.sync(() => {
            ended.push(input.outcome);
          }),
      },
    );
  return { wakes, ended, follow };
};

export const endedItem = (environmentId: EnvironmentId, id = `item-${environmentId}`) => ({
  id,
  round: 1,
  botThreadId,
  environmentId,
  threadId: target.threadId,
  runId: firstRun,
  endedRunId: firstRun,
  endedAtMs: 0,
});

export const repairing = (
  items: ReadonlyArray<ReturnType<typeof endedItem>>,
  reply: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>,
) => {
  const reads: string[] = [];
  const resumed: string[] = [];
  const watched: unknown[] = [];
  const watches = new Map<ThreadId, ReadonlyArray<never>>();
  const watch = { result: Effect.succeed([]) as Effect.Effect<ReadonlyArray<never>> };
  const pass = (state = makeLinkedRepairState()) =>
    repairLinkedItems(
      {
        readThread: (_scope, environmentId) =>
          Effect.suspend(() => {
            reads.push(environmentId);
            return reply(environmentId);
          }),
      },
      {
        isBot: () => Effect.succeed(true),
        linkedWatches: Effect.succeed(watches),
        addWatch: (_bot, added) =>
          watch.result.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                watched.push(added);
                watches.set(botThreadId, [{ ...added, addedAt: "" }] as never);
              }),
            ),
          ),
      },
      {
        linkedEndedItems: Effect.sync(() => items.filter((item) => !resumed.includes(item.id))),
        linkedLiveItems: Effect.sync(() => items.filter((item) => resumed.includes(item.id))),
        linkedResumed: (input) =>
          Effect.sync(() => {
            resumed.push(input.id);
            return true;
          }),
      },
      () => Effect.succeed(scope),
      state,
    );
  return { reads, resumed, watched, watch, pass };
};
