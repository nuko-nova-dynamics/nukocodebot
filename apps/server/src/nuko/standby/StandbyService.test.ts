import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { BotService } from "../../bots/BotService.ts";
import { ServerConfig } from "../../config.ts";
import {
  ServerEnvironment,
  ServerEnvironmentIdentity,
} from "../../environment/ServerEnvironment.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import { PeerLinks } from "../../peer/PeerLinks.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import { RoutineService } from "../routines/RoutineService.ts";
import type { HomeCopyRow, StandbyCopyRow } from "./copyStore.ts";
import { type CopyRequest, standbyError } from "./peerCopy.ts";
import type { StandbySnapshot } from "./snapshot.ts";
import { StandbyService, layer } from "./StandbyService.ts";
import { updateStandbySummary } from "./summary.ts";

const model = { instanceId: ProviderInstanceId.make("fixture"), model: "fixture" };
const home = EnvironmentId.make("home");
const peer = EnvironmentId.make("peer");
const bot = ThreadId.make("bot");
type Dispatch = (
  target: EnvironmentId,
  request: CopyRequest,
) => ReturnType<StandbyService["Service"]["receive"]>;
const transport = vi.hoisted(() => ({ send: undefined as Dispatch | undefined }));
const send: Dispatch = (target, request) =>
  Effect.suspend(
    () => transport.send?.(target, request) ?? Effect.die("No fixture peer registered"),
  );

vi.mock("./peerCopy.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./peerCopy.ts")>()),
  sendCopyRequest: (...args: Parameters<Dispatch>) => send(...args),
  openCopyConnection: (target: EnvironmentId) =>
    Effect.succeed((request: CopyRequest) => send(target, request)),
  probeHome: () => Effect.die("The fixture does not open standby chat"),
}));
vi.mock("./readiness.ts", () => ({ checkStandbyReadiness: () => Effect.void }));
vi.mock("./snapshot.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./snapshot.ts")>()),
  buildStandbySnapshot: (id: ThreadId, previous: StandbySnapshot["summary"] | null) =>
    Effect.map(updateStandbySummary(id, model, true, previous), (summary): StandbySnapshot => ({
      homeEnvironmentId: home,
      botThreadId: id,
      name: "Fixture",
      botConfig: { enabled: true, muteChildren: false },
      archivedAt: null,
      chain: { chief: null, reportsTo: null, reports: [] },
      preferences: "",
      notes: [],
      watches: [],
      workers: [],
      routines: [],
      banks: {
        url: "https://memory.invalid/",
        own: "bot",
        shared: "all",
        archives: [],
        chiefOwnBanks: [],
      },
      modelSelection: model,
      providerDriver: ProviderDriverKind.make("claudeAgent"),
      summary,
    })),
}));

// Fail closed if this copy-only characterization reaches a real Bot tool, disk or network.
const unused = Layer.mergeAll(
  Layer.mock(BotService)({}),
  FileSystem.layerNoop({}),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("No fixture network")),
  ),
  Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "/fixture-only" }),
  Path.layer,
  Layer.mock(ProjectionStoreV2)({}),
  Layer.mock(RoutineService)({}),
  Layer.succeed(
    ServerConfig,
    new Proxy({} as ServerConfig["Service"], {
      get: () => {
        throw new Error("No fixture server configuration");
      },
    }),
  ),
  Layer.mock(ServerEnvironmentIdentity)({}),
  Layer.mock(ThreadLaunchService)({}),
);

it.effect(
  "catches up settled chat on idle ticks and marks only applied copies as acknowledged",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-01-01T00:00:00.000Z"));
      const generated: string[][] = [];
      const instance = {
        enabled: true,
        textGeneration: fromRunner("Fixture", () => Effect.die("capability only"), {
          toolFree: true,
        }),
      } as ProviderInstance;
      const make = (id: EnvironmentId) =>
        Layer.build(
          Layer.provideMerge(
            layer,
            Layer.mergeAll(
              unused,
              Layer.fresh(NodeSqliteClient.layer({ filename: ":memory:" })),
              SecureRandom.layerWebCrypto,
              ServerSettings.layerTest({ linkedEnvironmentsEnabled: true }),
              Layer.mock(ServerEnvironment)({ getEnvironmentId: Effect.succeed(id) }),
              Layer.mock(PeerLinks)({ names: Effect.succeed([]) }),
              Layer.mock(ProviderInstanceRegistry)({ getInstance: () => Effect.succeed(instance) }),
              Layer.mock(TextGeneration)({
                generateStandbySummary: ({ prompt }) =>
                  Effect.sync(() => {
                    const { previousSummary, newMessages } = JSON.parse(
                      prompt.split("\n\n").at(-1)!,
                    ) as {
                      previousSummary: string;
                      newMessages: ReadonlyArray<{ text: string }>;
                    };
                    const batch = newMessages.map(({ text }) => text);
                    generated.push(batch);
                    return { summary: [previousSummary, ...batch].filter(Boolean).join(",") };
                  }),
              }),
            ),
          ),
        );
      const homeContext = yield* make(home);
      const peerContext = yield* make(peer);
      const owner = Context.get(homeContext, StandbyService);
      const receiver = Context.get(peerContext, StandbyService);
      const homeSql = Context.get(homeContext, SqlClient.SqlClient);
      const peerSql = Context.get(peerContext, SqlClient.SqlClient);
      const attempted: number[] = [];
      const applied: number[] = [];
      transport.send = (target, input) => {
        const request = { ...input, chatProtocol: 1 } as const;
        if (target === home) return owner.receive(request, "peer-session", "");
        if (target !== peer) return Effect.die("Unexpected fixture peer");
        const receive = receiver.receive(request, "home-session", "");
        if (request.op === "apply") {
          attempted.push(request.revision);
          if (request.revision === 2) return Effect.fail(standbyError("Fixture peer unavailable."));
          return receive.pipe(Effect.tap(() => Effect.sync(() => applied.push(request.revision))));
        }
        return receive;
      };
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          transport.send = undefined;
        }),
      );
      yield* runMigrations({}).pipe(Effect.provideContext(homeContext));
      const chats = Array.from({ length: 34 }, (_, ordinal) => `turn-${ordinal + 1}`);
      for (const [offset, line] of chats.entries()) {
        const at = DateTime.formatIso(
          DateTime.makeUnsafe(Date.parse("2025-12-31T23:59:59.000Z") + offset),
        );
        yield* homeSql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
        VALUES(${line},${bot},${offset + 1},'replay','completed',${at},${at},'{}')`;
        yield* homeSql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
        VALUES(${line},${bot},${line},'user',0,${at},${at},${JSON.stringify({ createdBy: "user", text: line })})`;
      }
      const readHome = homeSql<HomeCopyRow>`SELECT * FROM nuko_standby_home WHERE bot = ${bot}`;
      const readPeer = peerSql<StandbyCopyRow>`SELECT * FROM nuko_standby_copy WHERE bot = ${bot}`;
      const readStatus = owner.get({ botThreadId: bot });
      yield* TestClock.adjust(0);
      yield* owner.set({ botThreadId: bot, standbyEnvironmentId: peer, serviceInstalled: true });
      const [first] = yield* readHome;
      assert.equal(first?.acknowledged_revision, 1);
      assert.equal((yield* readPeer)[0]?.revision, 1);
      yield* TestClock.adjust("59 seconds");
      assert.deepEqual(attempted, [1]);
      yield* TestClock.adjust("1 second");
      const [notApplied] = yield* readHome;
      assert.equal(notApplied?.revision, 2);
      assert.equal(notApplied?.acknowledged_revision, 1);
      assert.equal((yield* readStatus).lastCopiedAt, first?.last_copied_at);
      assert.equal((yield* readStatus).copyReady, false);
      assert.equal((yield* readPeer)[0]?.revision, 1);
      yield* TestClock.adjust("1 minute");
      const [settled] = yield* readHome;
      const [received] = yield* readPeer;
      assert.deepEqual(generated, [chats.slice(0, 16), chats.slice(16, 32), chats.slice(32)]);
      assert.deepEqual(attempted, [1, 2, 3]);
      assert.deepEqual(applied, [1, 3]);
      assert.equal(settled?.acknowledged_revision, 3);
      assert.equal(settled?.last_copied_at, "2026-01-01T00:02:00.000Z");
      assert.equal(received?.revision, 3);
      assert.equal(received?.snapshot_json, settled?.snapshot_json);
      assert.equal(
        (JSON.parse(received!.snapshot_json!) as StandbySnapshot).summary.text,
        chats.join(","),
      );
      assert.equal((yield* readStatus).copyReady, true);
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(attempted, [1, 2, 3]);
      assert.lengthOf(generated, 3);
      assert.equal((yield* readStatus).lastCopiedAt, settled?.last_copied_at);
    }),
);
