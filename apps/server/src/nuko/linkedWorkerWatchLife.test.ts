import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import { PeerLinkError, type PeerLink } from "@t3tools/contracts/peerLink";
import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { BotService } from "../bots/BotService.ts";
import { botLayer, makeOrchestration } from "../bots/BotTestkit.ts";
import * as ServerConfig from "../config.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { awakeBoxWasRead, managedBoxes } from "./boxes/registry.ts";
import { boxStore } from "./boxes/store.ts";
import { BoxReaderCall } from "./boxes/wake.ts";
import * as LinkedWorkers from "./linkedWorkerWatches.ts";
import { botThreadId, run, target, worker } from "./linkedWorkerWatches.testkit.ts";
import * as OpenWork from "./openWork/OpenWorkService.ts";
import { swapNukoOwner } from "./owner.ts";
import { makeNukoDownPeerGate, NukoPeerCoalescedProbe } from "./peerDownGate.ts";
import { TEST_OWNER } from "./testOwner.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));
afterEach(() => managedBoxes.clear());

const START = Date.parse("2026-12-24T09:00:00.000Z");
const AT = "2026-12-24T09:00:00.000Z";
const DAY = 86_400_000;
const watched = { ...target, runId: RunId.make("run-1") };
const secondTarget = {
  environmentId: EnvironmentId.make("peer-desktop"),
  threadId: ThreadId.make("worker-desktop"),
};
const secondWatched = { ...secondTarget, runId: RunId.make("run-b-1") };

const diskTheTestClockWaitsFor = () => {
  const files = new Map<string, string>();
  const empty = FileSystem.makeNoop({});
  return FileSystem.makeNoop({
    makeDirectory: () => Effect.void,
    writeFileString: (path, text) => Effect.sync(() => void files.set(path, text)),
    rename: (from, to) =>
      Effect.sync(() => {
        files.set(to, files.get(from) ?? "");
        files.delete(from);
      }),
    readFileString: (path, encoding) => {
      const text = files.get(path);
      return text === undefined ? empty.readFileString(path, encoding) : Effect.succeed(text);
    },
  });
};

const world = (options?: {
  readonly useRouteCache?: boolean;
  readonly preProbeDelaysMs?: ReadonlyArray<number>;
  readonly secondPeerDelaysMs?: ReadonlyArray<number>;
  readonly readDelayMs?: number;
}) => {
  const peer = {
    wire: "up" as "up" | "forgotten" | "asleep" | "deleted",
    runs: ["running"],
    asks: false,
    settled: false,
    reads: [] as Array<{ countsAsUse: boolean }>,
    probes: 0,
    offlineAttempts: 0,
    probeTimes: [] as Array<number>,
    inFlightReads: 0,
    maxConcurrentReads: 0,
  };
  const peerB = {
    wire: "up" as "up" | "forgotten" | "asleep" | "deleted",
    runs: ["running"],
    probes: 0,
    offlineAttempts: 0,
    probeTimes: [] as Array<number>,
  };
  const routeCache = options?.useRouteCache ? makeNukoDownPeerGate() : undefined;
  let preProbeIndex = 0;
  let preProbeIndexB = 0;
  const link: PeerLink = {
    environmentId: target.environmentId,
    label: "Laptop",
    urls: ["https://laptop.example"],
    access: "full-access",
    linkedAt: DateTime.makeUnsafe(START),
    expiresAt: DateTime.makeUnsafe(START + 30 * DAY),
    lastReachedAt: null,
    lastError: null,
  };
  const linkB: PeerLink = {
    environmentId: secondTarget.environmentId,
    label: "Desktop",
    urls: ["https://desktop.example"],
    access: "full-access",
    linkedAt: DateTime.makeUnsafe(START),
    expiresAt: DateTime.makeUnsafe(START + 30 * DAY),
    lastReachedAt: null,
    lastError: null,
  };
  const reply = () => {
    const running = peer.runs.at(-1) === "running";
    const latest = `run-${peer.runs.length}`;
    const read = worker(
      peer.runs
        .map((status, index) => ({
          ...run(
            `run-${index + 1}`,
            index + 1,
            status === "failed to start" ? "failed" : status,
            status === "running" ? null : AT,
            status === "failed to start" ? null : AT,
          ),
          requestedAt: AT,
        }))
        .toReversed(),
      {
        latestRunId: latest,
        activeRunId: running ? latest : null,
        pendingRequestCount: peer.asks ? 1 : 0,
        settled: peer.settled,
        archived: false,
        ...(running ? { nukoAwaitingBackgroundWork: true } : {}),
      },
    );
    const question = {
      itemId: `question-${peer.runs.length}`,
      type: "user_input_request",
      status: "waiting",
      visibility: "local",
      updatedAt: AT,
    };
    return {
      ...read,
      items: peer.asks ? [question] : [],
    } as unknown as OrchestratorMcpThreadReadResult;
  };
  const failure = (code: "invalid_request" | "thread_not_found", message: string) =>
    Effect.fail(new OrchestratorMcpFailure({ code, message }));
  const routeLinks: Pick<PeerLinks.PeerLinks["Service"], "resolve" | "generation"> = {
    generation: () => Effect.succeedSome("gen-1"),
    resolve: (envId) =>
      Effect.gen(function* () {
        const isSecond = envId === secondTarget.environmentId;
        const activePeer = isSecond ? peerB : peer;
        const activeLink = isSecond ? linkB : link;
        activePeer.probes += 1;
        activePeer.probeTimes.push(yield* Clock.currentTimeMillis);
        if (activePeer.wire === "asleep") {
          const offlineAttempt = activePeer.offlineAttempts + 1;
          activePeer.offlineAttempts = offlineAttempt;
          const failDelay =
            offlineAttempt === 1
              ? "10 seconds"
              : offlineAttempt % 4 === 0
                ? "3 seconds"
                : "1 second";
          yield* Effect.sleep(failDelay);
          return yield* new PeerLinkError({ reason: "unreachable", message: "No answer." });
        }
        return {
          link: activeLink,
          url: activeLink.urls[0]!,
          token: "tok-1",
          generation: "gen-1",
          capabilities: descriptorOf(activeLink.environmentId, activeLink.label).capabilities,
        };
      }),
  };
  const call = (input: { readonly environmentId?: EnvironmentId; readonly tool: string }) =>
    Effect.gen(function* () {
      const isSecond = input.environmentId === secondTarget.environmentId;
      const activePeer = isSecond ? peerB : peer;
      const envId = isSecond ? secondTarget.environmentId : target.environmentId;
      if (activePeer.wire === "forgotten")
        return yield* failure("invalid_request", "This environment is not linked to remote.");
      if (routeCache !== undefined && activePeer.wire !== "deleted") {
        const delays = isSecond ? options?.secondPeerDelaysMs : options?.preProbeDelaysMs;
        if (delays !== undefined && delays.length > 0) {
          const idx = isSecond ? preProbeIndexB++ : preProbeIndex++;
          const delayMs = delays[idx % delays.length]!;
          if (delayMs > 0) {
            yield* Effect.sleep(`${delayMs} millis`);
          }
        }
        yield* routeCache.resolve(routeLinks, envId).pipe(
          Effect.provideService(NukoPeerCoalescedProbe, true),
          Effect.mapError((err) => PeerMcpClient.transportFailure.unreachable(err.message)),
        );
      }
      if (activePeer.wire === "asleep")
        return yield* PeerMcpClient.transportFailure.unreachable("No answer.");
      if (activePeer.wire === "deleted")
        return yield* failure("thread_not_found", "No such thread.");
      if (input.tool !== "t3_thread_read") return yield* failure("invalid_request", "unused");
      if (isSecond) {
        const running = peerB.runs.at(-1) === "running";
        const latest = `run-b-${peerB.runs.length}`;
        return {
          ...worker(
            peerB.runs
              .map((status, index) => ({
                ...run(
                  `run-b-${index + 1}`,
                  index + 1,
                  status === "failed to start" ? "failed" : status,
                  status === "running" ? null : AT,
                  status === "failed to start" ? null : AT,
                ),
                requestedAt: AT,
              }))
              .toReversed(),
            {
              latestRunId: latest,
              activeRunId: running ? latest : null,
              pendingRequestCount: 0,
              settled: false,
              archived: false,
              ...(running ? { nukoAwaitingBackgroundWork: true } : {}),
            },
          ),
          items: [],
        } as unknown as OrchestratorMcpThreadReadResult;
      }
      peer.reads.push({ countsAsUse: !(yield* BoxReaderCall) });
      peer.inFlightReads += 1;
      peer.maxConcurrentReads = Math.max(peer.maxConcurrentReads, peer.inFlightReads);
      const snapshot = reply();
      return yield* Effect.gen(function* () {
        if (options?.readDelayMs !== undefined && options.readDelayMs > 0) {
          yield* Effect.sleep(`${options.readDelayMs} millis`);
        }
        return snapshot;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            peer.inFlightReads -= 1;
          }),
        ),
      );
    });
  const orchestration = makeOrchestration();
  orchestration.addThread(botThreadId, { botConfig: { enabled: true, muteChildren: false } });
  const machine = botLayer(orchestration).pipe(
    Layer.provideMerge(ServerConfig.layerTest("/home", "/home/base")),
    Layer.provideMerge(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        SqlitePersistence.layerMemory,
        Layer.succeed(FileSystem.FileSystem, diskTheTestClockWaitsFor()),
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(PeerMcpClient.PeerMcpClient, { call } as never),
        Layer.succeed(PeerLinks.PeerLinks, {
          disabled: undefined,
          get: (envId: EnvironmentId) =>
            Effect.sync(() => {
              if (envId === secondTarget.environmentId) {
                return peerB.wire === "forgotten" ? Option.none() : Option.some(linkB);
              }
              return peer.wire === "forgotten" ? Option.none() : Option.some(link);
            }),
        } as never),
      ),
    ),
  );
  const server = <A, E, R>(use: Effect.Effect<A, E, R>) =>
    PeerForwarding.PeerForwarding.pipe(
      Effect.andThen(use),
      Effect.provide(LinkedWorkers.layer.pipe(Layer.provideMerge(OpenWork.layer))),
      Effect.scoped,
    );
  const launched = Effect.gen(function* () {
    yield* (yield* OpenWork.OpenWork).linkedOpened({
      botThreadId,
      ...watched,
      title: "Audit",
      machine: "Laptop",
      kind: "assignment",
      callerRun: null,
    });
    yield* (yield* BotService).addWatch(botThreadId, { ...watched, reason: "launched" });
    yield* TestClock.adjust("10 seconds");
  });
  const watches = Effect.flatMap(BotService, (bots) => bots.watches(botThreadId));
  const heard = () =>
    orchestration.sent.map(({ text }) => {
      const line = text.split("\n")[1]!;
      return / has not heard from you since\.$/u.test(line) ? REMINDED : line;
    });
  const start = TestClock.setTime(START);
  const launchedSecond = Effect.gen(function* () {
    yield* (yield* OpenWork.OpenWork).linkedOpened({
      botThreadId,
      ...secondWatched,
      title: "Audit B",
      machine: "Desktop",
      kind: "assignment",
      callerRun: null,
    });
    yield* (yield* BotService).addWatch(botThreadId, { ...secondWatched, reason: "launched" });
    yield* TestClock.adjust("10 seconds");
  });
  return { peer, peerB, machine, server, launched, launchedSecond, watches, heard, start };
};

const ENDED = "Linked worker's turn completed.";
const ASKED = "Linked worker requested an answer.";
const REMINDED = "reminded";

it.effect(
  "tells every end and question of a linked worker once, until its thread is settled",
  () => {
    const w = world();
    return Effect.gen(function* () {
      yield* w.start;
      yield* w.server(
        Effect.gen(function* () {
          yield* w.launched;
          w.peer.runs = ["completed"];
          yield* TestClock.adjust("20 minutes");
          expect(w.heard()).toEqual([ENDED, REMINDED]);
          w.peer.runs = ["completed", "completed"];
          yield* TestClock.adjust("20 minutes");
          expect(w.heard()).toEqual([ENDED, REMINDED, ENDED, REMINDED]);
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE nuko_open_work SET state = 'reported'`;
          w.peer.runs = ["completed", "completed", "running"];
          w.peer.asks = true;
          yield* TestClock.adjust("2 minutes");
          expect(w.heard().slice(4)).toEqual([ASKED]);
          w.peer.asks = false;
          w.peer.runs = ["completed", "completed", "completed"];
          yield* TestClock.adjust("2 minutes");
          expect(w.heard().slice(4)).toEqual([ASKED, ENDED]);

          w.peer.settled = true;
          yield* TestClock.adjust("2 minutes");
          expect(yield* w.watches).toEqual([]);
        }),
      );
    }).pipe(Effect.provide(w.machine), Effect.scoped);
  },
);

it.effect("puts open work back to running while its linked worker works again", () => {
  const w = world();
  return Effect.gen(function* () {
    yield* w.start;
    yield* w.server(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const item = sql<{ state: string; outcome: string | null }>`
          SELECT state, outcome FROM nuko_open_work
        `.pipe(Effect.map((rows) => rows[0]));
        yield* w.launched;
        w.peer.runs = ["failed"];
        yield* TestClock.adjust("1 minute");
        expect(yield* item).toEqual({ state: "ended", outcome: "failed" });
        w.peer.runs = ["failed", "running"];
        yield* TestClock.adjust("90 seconds");
        expect(yield* item).toEqual({ state: "running", outcome: null });
        w.peer.runs = ["failed", "completed"];
        yield* TestClock.adjust("1 minute");
        expect(yield* item).toEqual({ state: "ended", outcome: "completed" });
      }),
    );
  }).pipe(Effect.provide(w.machine), Effect.scoped);
});

it.effect("tells a later turn that failed before it started", () => {
  const w = world();
  return Effect.gen(function* () {
    yield* w.start;
    yield* w.server(
      Effect.gen(function* () {
        yield* w.launched;
        w.peer.runs = ["completed"];
        yield* TestClock.adjust("1 minute");
        w.peer.runs = ["completed", "failed to start"];
        yield* TestClock.adjust("2 minutes");
        expect(w.heard()).toEqual([ENDED, "Linked worker's turn failed."]);
      }),
    );
  }).pipe(Effect.provide(w.machine), Effect.scoped);
});

it.effect("ends a follow-up's open work when a crash kept its watch from moving on", () => {
  const w = world();
  return Effect.gen(function* () {
    yield* w.start;
    yield* w.server(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* w.launched;
        w.peer.runs = ["completed"];
        yield* TestClock.adjust("1 minute");
        expect(w.heard()).toEqual([ENDED]);
        expect(yield* w.watches).toMatchObject([{ endedRunId: "run-1" }]);
        w.peer.runs = ["completed", "completed", "completed"];
        yield* (yield* OpenWork.OpenWork).linkedOpened({
          botThreadId,
          ...target,
          runId: RunId.make("run-3"),
          title: "One more thing",
          machine: "Laptop",
          kind: "followUp",
          callerRun: null,
        });
        yield* TestClock.adjust("3 minutes");
        expect(w.heard()).toEqual([ENDED, ENDED]);
        expect(yield* sql`SELECT state, run_id FROM nuko_open_work`).toEqual([
          { state: "ended", run_id: "run-3" },
        ]);
      }),
    );
  }).pipe(Effect.provide(w.machine), Effect.scoped);
});

it.effect("ends the work of a linked worker someone stopped, with no stalled alarm", () => {
  const w = world();
  return Effect.gen(function* () {
    yield* w.start;
    yield* w.server(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* w.launched;
        w.peer.runs = ["interrupted"];
        yield* TestClock.adjust("2 hours");
        expect(w.heard()).toEqual(["Linked worker's turn interrupted.", REMINDED]);
        expect(yield* sql`SELECT state, outcome FROM nuko_open_work`).toEqual([
          { state: "ended", outcome: "interrupted" },
        ]);
      }),
    );
  }).pipe(Effect.provide(w.machine), Effect.scoped);
});

it.effect.each([
  { gone: "asleep", news: "ends" },
  { gone: "forgotten", news: "ends" },
  { gone: "forgotten", news: "asks" },
] as const)(
  "hears a worker that $news after its machine was $gone for a while",
  ({ gone, news }) => {
    const w = world();
    return Effect.gen(function* () {
      yield* w.start;
      yield* w.server(
        Effect.gen(function* () {
          yield* w.launched;
          w.peer.wire = gone;
          yield* TestClock.adjust("10 minutes");
          w.peer.wire = "up";
          if (news === "ends") w.peer.runs = ["completed"];
          else w.peer.asks = true;
          yield* TestClock.adjust("6 minutes");
          expect(w.heard()).toEqual([news === "ends" ? ENDED : ASKED]);
        }),
      );
    }).pipe(Effect.provide(w.machine), Effect.scoped);
  },
);

it.effect("tells an outage of three days once, then the result", () => {
  const w = world();
  return Effect.gen(function* () {
    yield* w.start;
    yield* w.server(
      Effect.gen(function* () {
        yield* w.launched;
        w.peer.wire = "asleep";
        yield* TestClock.adjust("1 hour");
      }),
    );
    yield* TestClock.setTime(START + 3 * DAY);
    yield* w.server(
      Effect.gen(function* () {
        yield* TestClock.adjust("1 hour");
        expect(w.heard()).toHaveLength(1);
        expect(w.heard()[0]).toContain("its machine does not answer");
        w.peer.wire = "up";
        w.peer.runs = ["completed"];
        yield* TestClock.adjust("6 minutes");
        expect(w.heard().slice(1)).toEqual([ENDED]);
      }),
    );
  }).pipe(Effect.provide(w.machine), Effect.scoped);
});

it.effect("tells once that a linked worker's thread is deleted", () => {
  const w = world();
  return Effect.gen(function* () {
    yield* w.start;
    yield* w.server(
      Effect.gen(function* () {
        yield* w.launched;
        w.peer.wire = "deleted";
        yield* TestClock.adjust("30 minutes");
        expect(w.heard()).toEqual([
          "Linked thread on Laptop can no longer be read. No such thread.",
          REMINDED,
        ]);
        expect(yield* w.watches).toEqual([]);
      }),
    );
  }).pipe(Effect.provide(w.machine), Effect.scoped);
});

it.effect("reads a worker that ended about once a minute", () => {
  const w = world();
  return Effect.gen(function* () {
    yield* w.start;
    yield* w.server(
      Effect.gen(function* () {
        yield* w.launched;
        w.peer.runs = ["completed"];
        yield* TestClock.adjust("1 minute");
        const before = w.peer.reads.length;
        yield* TestClock.adjust("10 minutes");
        expect(w.peer.reads.length - before).toBe(10);
      }),
    );
  }).pipe(Effect.provide(w.machine), Effect.scoped);
});

it.effect(
  "reads an ended worker's box only when its reader just did, and forgets a deleted box",
  () => {
    const w = world();
    return Effect.gen(function* () {
      yield* w.start;
      managedBoxes.set(target.environmentId, "https://box.example");
      yield* w.server(
        Effect.gen(function* () {
          yield* w.launched;
          w.peer.runs = ["completed"];
          yield* TestClock.adjust("1 minute");
          const before = w.peer.reads.length;
          yield* TestClock.adjust("30 minutes");
          expect(w.peer.reads).toHaveLength(before);

          w.peer.runs = ["completed", "completed"];
          yield* awakeBoxWasRead(target.environmentId);
          expect(w.peer.reads.slice(before)).toEqual([{ countsAsUse: false }]);
          yield* TestClock.adjust("1 minute");
          expect(w.heard()).toEqual([ENDED, REMINDED, ENDED]);
          const sql = yield* boxStore;
          yield* sql`
          INSERT INTO nuko_boxes (id, box_name, size, owner_environment, caller_thread_id,
            environment_id, state, step, expires_at, created_at, ended_at)
          VALUES ('box', 'box', 4, 'home', ${botThreadId}, ${target.environmentId}, 'deleted',
            'deleted', ${AT}, ${AT}, ${AT})
        `;
          managedBoxes.delete(target.environmentId);
          w.peer.wire = "forgotten";
          yield* TestClock.adjust("2 hours");
          expect(w.heard()).toEqual([ENDED, REMINDED, ENDED, REMINDED]);
          expect(yield* w.watches).toEqual([]);
        }),
      );
    }).pipe(Effect.provide(w.machine), Effect.scoped);
  },
);

it.effect(
  "drops the watch of a worker its Bot unwatched once the answer it asked for is told",
  () => {
    const w = world();
    return Effect.gen(function* () {
      yield* w.start;
      yield* w.server(
        Effect.gen(function* () {
          const bots = yield* BotService;
          yield* w.launched;
          yield* bots.removeWatch(botThreadId, watched);
          yield* bots.addWatch(botThreadId, { ...watched, reason: "launched" }, "asked");
          w.peer.runs = ["completed"];
          yield* TestClock.adjust("1 minute");
          expect(w.heard()).toEqual([ENDED]);
          expect(yield* w.watches).toEqual([]);
        }),
      );
    }).pipe(Effect.provide(w.machine), Effect.scoped);
  },
);

it.effect(
  "delivers a waiting worker result within 5 s when a peer returns after 10 minutes offline, even with variable pre-probe latency and a 3 s probe",
  () => {
    const w = world({ useRouteCache: true, preProbeDelaysMs: [10, 5] });
    return Effect.gen(function* () {
      yield* w.start;
      yield* w.server(
        Effect.gen(function* () {
          yield* w.launched;
          w.peer.wire = "asleep";
          const firstOfflineProbe = w.peer.probeTimes.length;
          yield* TestClock.adjust("10 minutes");
          expect(w.peer.probes).toBeGreaterThanOrEqual(110);
          const steadyOfflineTimes = w.peer.probeTimes.slice(firstOfflineProbe + 1);
          expect(steadyOfflineTimes.length).toBeGreaterThanOrEqual(110);
          const gapsAfterInitial = steadyOfflineTimes
            .slice(1)
            .map((time, index) => time - steadyOfflineTimes[index]!);
          expect(Math.max(...gapsAfterInitial)).toBeLessThanOrEqual(5_050);
          while ((w.peer.probes - firstOfflineProbe) % 4 !== 3) {
            yield* TestClock.adjust("5 seconds");
          }
          const beforeSlowProbe = w.peer.probes;
          let steppedMs = 0;
          while (w.peer.probes === beforeSlowProbe && steppedMs < 10_000) {
            yield* TestClock.adjust("100 millis");
            steppedMs += 100;
          }
          expect(w.peer.probes).toBe(beforeSlowProbe + 1);
          expect((w.peer.probes - firstOfflineProbe) % 4).toBe(0);
          w.peer.runs = ["completed"];
          w.peer.wire = "up";
          yield* TestClock.adjust("2900 millis");
          expect(w.peer.probes).toBe(beforeSlowProbe + 1);
          expect(w.heard()).toEqual([]);
          yield* TestClock.adjust("2100 millis");
          expect(w.heard()).toEqual([ENDED]);
        }),
      );
    }).pipe(Effect.provide(w.machine), Effect.scoped);
  },
);

it.effect(
  "retries an offline peer at its cooldown deadline independently while a second offline peer runs a 3 s probe",
  () => {
    const w = world({
      useRouteCache: true,
      preProbeDelaysMs: [10, 5],
      secondPeerDelaysMs: [5, 10],
    });
    return Effect.gen(function* () {
      yield* w.start;
      yield* w.server(
        Effect.gen(function* () {
          yield* w.launched;
          yield* w.launchedSecond;
          w.peer.wire = "asleep";
          w.peerB.wire = "asleep";
          const firstOfflineA = w.peer.probeTimes.length;
          const firstOfflineB = w.peerB.probeTimes.length;
          yield* TestClock.adjust("10 minutes");
          const steadyA = w.peer.probeTimes.slice(firstOfflineA + 1);
          const steadyB = w.peerB.probeTimes.slice(firstOfflineB + 1);
          expect(steadyA.length).toBeGreaterThanOrEqual(110);
          expect(steadyB.length).toBeGreaterThanOrEqual(110);
          const gapsA = steadyA.slice(1).map((time, index) => time - steadyA[index]!);
          const gapsB = steadyB.slice(1).map((time, index) => time - steadyB[index]!);
          expect(Math.max(...gapsA)).toBeLessThanOrEqual(5_050);
          expect(Math.max(...gapsB)).toBeLessThanOrEqual(5_050);
          while ((w.peerB.probes - firstOfflineB) % 4 !== 3) {
            yield* TestClock.adjust("5 seconds");
          }
          const beforeSlowB = w.peerB.probes;
          let steppedMs = 0;
          while (w.peerB.probes === beforeSlowB && steppedMs < 10_000) {
            yield* TestClock.adjust("100 millis");
            steppedMs += 100;
          }
          expect(w.peerB.probes).toBe(beforeSlowB + 1);
          expect((w.peerB.probes - firstOfflineB) % 4).toBe(0);
          w.peer.runs = ["completed"];
          w.peer.wire = "up";
          yield* TestClock.adjust("5 seconds");
          expect(w.heard()).toEqual([ENDED]);
        }),
      );
    }).pipe(Effect.provide(w.machine), Effect.scoped);
  },
);

it.effect(
  "serializes overlapping 5 s sweeps and scheduled cooldown retries so a finished worker wakes the Bot once",
  () => {
    const w = world({
      useRouteCache: true,
      preProbeDelaysMs: [10, 5],
      readDelayMs: 6_000,
    });
    return Effect.gen(function* () {
      yield* w.start;
      yield* w.server(
        Effect.gen(function* () {
          yield* w.launched;
          w.peer.wire = "asleep";
          yield* TestClock.adjust("2 minutes");
          expect(w.peer.probes).toBeGreaterThanOrEqual(15);
          const readsBeforeRecovery = w.peer.reads.length;
          w.peer.runs = ["completed"];
          w.peer.wire = "up";
          yield* TestClock.adjust("15 seconds");
          expect(w.peer.maxConcurrentReads).toBe(1);
          expect(w.peer.reads.length - readsBeforeRecovery).toBe(1);
          expect(w.heard()).toEqual([ENDED]);
        }),
      );
    }).pipe(Effect.provide(w.machine), Effect.scoped);
  },
);

it.effect(
  "queues a second awake-box check behind an in-flight ended-worker read so a new run is not missed",
  () => {
    const w = world({ readDelayMs: 500 });
    return Effect.gen(function* () {
      yield* w.start;
      managedBoxes.set(target.environmentId, "https://box.example");
      yield* w.server(
        Effect.gen(function* () {
          yield* w.launched;
          w.peer.runs = ["completed"];
          yield* TestClock.adjust("1 minute");
          expect(w.heard()).toEqual([ENDED]);
          const readsBeforeChecks = w.peer.reads.length;
          const firstCheck = yield* Effect.forkChild(awakeBoxWasRead(target.environmentId));
          yield* TestClock.adjust("100 millis");
          w.peer.runs = ["completed", "completed"];
          const secondCheck = yield* Effect.forkChild(awakeBoxWasRead(target.environmentId));
          yield* TestClock.adjust("1500 millis");
          yield* Fiber.join(firstCheck);
          yield* Fiber.join(secondCheck);
          expect(w.peer.reads.length - readsBeforeChecks).toBe(2);
          expect(w.peer.maxConcurrentReads).toBe(1);
          yield* TestClock.adjust("10 seconds");
          expect(w.heard()).toEqual([ENDED, ENDED]);
        }),
      );
    }).pipe(Effect.provide(w.machine), Effect.scoped);
  },
);
