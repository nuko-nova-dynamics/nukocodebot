// oxlint-disable t3code/no-mock-soup-in-tests -- The other machine is not there, so its client and link are stand-ins; everything that follows its workers is the real code.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as BotService from "../../src/bots/BotService.ts";
import * as ServerConfig from "../../src/config.ts";
import * as ServerEnvironment from "../../src/environment/ServerEnvironment.ts";
import * as LinkedWorkers from "../../src/nuko/linkedWorkerWatches.ts";
import { run, worker } from "../../src/nuko/linkedWorkerWatches.testkit.ts";
import * as OpenWork from "../../src/nuko/openWork/OpenWorkService.ts";
import * as OwnerChat from "../../src/nuko/regression/bot-messaging/ownerChat.testkit.ts";
import * as ThreadLaunchService from "../../src/orchestration-v2/ThreadLaunchService.ts";
import * as PeerForwarding from "../../src/peer/PeerForwarding.ts";
import * as PeerLinks from "../../src/peer/PeerLinks.ts";
import * as PeerMcpClient from "../../src/peer/PeerMcpClient.ts";
import * as ManagedProjectFolders from "../../src/project/ManagedProjectFolders.ts";
import { Story } from "../story/Story.ts";

interface LinkedRun {
  readonly id: RunId;
  readonly startedAt: string;
  status: "running" | "completed" | "failed" | "interrupted";
  completedAt: string | null;
}
interface LinkedThread {
  readonly runs: Array<LinkedRun>;
  asks: string | undefined;
  readAt: number;
}

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/** One look runs the follow loops once each: working workers every 5 s, ended ones every minute. */
export const LOOK_MS = 65_000;

/** A machine at the other end of a link, with workers of this server's Bots on it. */
export const makeLinkedMachine = (onAnswer: (worker: string) => void) => {
  const threads = new Map<string, LinkedThread>();
  const files = new Map<string, string>();
  const machine = {
    away: undefined as "asleep" | "forgotten" | undefined,
    lastRun: (thread: string) => threads.get(thread)!.runs.at(-1)!,
    /** When the server last read this worker. */
    readAt: (thread: string) => threads.get(thread)!.readAt,
    starts: (thread: ThreadId, now: number) => {
      const known = threads.get(thread) ?? { runs: [], asks: undefined, readAt: 0 };
      threads.set(thread, known);
      const id = RunId.make(`run:${thread}:${known.runs.length + 1}`);
      known.runs.push({ id, startedAt: iso(now), status: "running", completedAt: null });
      return id;
    },
    ends: (thread: ThreadId, status: "completed" | "failed" | "interrupted", now: number) => {
      threads.get(thread)!.asks = undefined;
      Object.assign(machine.lastRun(thread), { status, completedAt: iso(now) });
    },
    asks: (thread: ThreadId, question: string) => {
      threads.get(thread)!.asks = question;
    },
  };

  const reads = (threadId: string, now: number) => {
    const thread = threads.get(threadId)!;
    const { asks, runs } = thread;
    thread.readAt = now;
    const last = runs.at(-1)!;
    const read = worker(
      runs
        .map(({ completedAt, id, startedAt, status }, index) => ({
          ...run(id, index + 1, status, completedAt, startedAt),
          requestedAt: startedAt,
        }))
        .toReversed(),
      {
        latestRunId: last.id,
        activeRunId: last.status === "running" ? last.id : null,
        pendingRequestCount: asks === undefined ? 0 : 1,
        settled: false,
        archived: false,
        ...(last.status === "running" ? { nukoLastActivityAt: iso(now) } : {}),
      },
    );
    const question = {
      itemId: asks,
      type: "user_input_request",
      status: "waiting",
      visibility: "local",
      updatedAt: iso(now),
    };
    return { ...read, items: asks === undefined ? [] : [question] };
  };
  const call = Effect.fnUntraced(function* (input: {
    readonly tool: string;
    readonly arguments: Record<string, unknown>;
  }) {
    if (machine.away === "forgotten")
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "This environment is not linked to remote.",
      });
    if (machine.away === "asleep")
      return yield* PeerMcpClient.transportFailure.unreachable("No answer.");
    const threadId = String(input.arguments.threadId);
    if (input.tool === "t3_thread_read" && threads.has(threadId))
      return reads(threadId, yield* Clock.currentTimeMillis);
    if (input.tool === "t3_thread_send") {
      onAnswer(threadId);
      return { threadId, status: "running", delivery: "queued" };
    }
    return yield* new OrchestratorMcpFailure({
      code: input.tool === "t3_thread_read" ? "thread_not_found" : "invalid_request",
      message: `The other machine does not play ${input.tool}.`,
    });
  });

  const link = {
    environmentId: OwnerChat.mac,
    label: "Laptop",
    urls: ["https://laptop.example"],
    access: "full-access",
    linkedAt: DateTime.makeUnsafe(0),
    expiresAt: DateTime.makeUnsafe(365 * 86_400_000),
    lastReachedAt: null,
    lastError: null,
  };
  const empty = FileSystem.makeNoop({});
  const diskThatOutlivesTheServer = FileSystem.makeNoop({
    makeDirectory: () => Effect.void,
    writeFileString: (path, text) => Effect.sync(() => void files.set(path, text)),
    rename: (from, to) =>
      Effect.sync(() => {
        files.set(to, files.get(from) ?? "");
        files.delete(from);
      }),
    remove: (path) => Effect.sync(() => void files.delete(path)),
    readFileString: (path, encoding) => {
      const text = files.get(path);
      return text === undefined ? empty.readFileString(path, encoding) : Effect.succeed(text);
    },
  });
  const layerServerLife = LinkedWorkers.layer.pipe(
    Layer.provideMerge(OpenWork.layer),
    Layer.provideMerge(BotService.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: Effect.succeed("/unused"),
        } as never),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(OwnerChat.home),
        }),
        Layer.succeed(PeerMcpClient.PeerMcpClient, { call } as never),
        Layer.succeed(PeerLinks.PeerLinks, {
          disabled: undefined,
          get: () =>
            Effect.sync(() => (machine.away === "forgotten" ? Option.none() : Option.some(link))),
        } as never),
      ),
    ),
    Layer.provideMerge(ServerConfig.layerTest("/home", "/home/base")),
    Layer.provideMerge(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(FileSystem.FileSystem, diskThatOutlivesTheServer),
      ),
    ),
  );

  return {
    ...machine,
    goesAway: (how: "asleep" | "forgotten" | undefined) => void (machine.away = how),
    isAway: () => machine.away !== undefined,
    /** What the server saves when a Bot gives this worker a job. */
    jobIsSaved: (
      job: {
        readonly bot: ThreadId;
        readonly worker: ThreadId;
        readonly runId: RunId;
        readonly title: string;
        readonly givenIn: RunId;
        readonly kind: "assignment" | "followUp";
      },
      onMissing: () => void,
    ) =>
      Story.perform(
        `the job of ${job.worker} on the other machine is saved`,
        Effect.gen(function* () {
          const target = { environmentId: OwnerChat.mac, threadId: job.worker, runId: job.runId };
          yield* (yield* OpenWork.OpenWork).linkedOpened({
            botThreadId: job.bot,
            ...target,
            title: job.title,
            machine: link.label,
            kind: job.kind,
            callerRun: { id: job.givenIn, enteredAt: yield* Clock.currentTimeMillis },
          });
          yield* (yield* BotService.BotService).addWatch(
            job.bot,
            { ...target, reason: "launched" },
            job.kind === "followUp" ? "asked" : undefined,
          );
          const sql = yield* SqlClient.SqlClient;
          const listed = yield* sql`
            SELECT 1 FROM nuko_open_work
            WHERE bot_thread_id = ${job.bot} AND thread_id = ${job.worker}
              AND run_id = ${job.runId} AND state IN ('running', 'needsInput')
          `;
          if (listed.length === 0) onMissing();
        }).pipe(Effect.provide(layerServerLife), Effect.scoped),
      ),
    /** The server's loops look at the other machine once. Each look is a new server life. */
    look: Story.perform(
      "the server looks at the other machine",
      PeerForwarding.PeerForwarding.pipe(
        Effect.andThen(TestClock.adjust(LOOK_MS)),
        Effect.provide(layerServerLife),
        Effect.scoped,
      ),
    ),
  };
};

export type LinkedMachine = ReturnType<typeof makeLinkedMachine>;
