import * as SlowClock from "../../testkit/slowClock.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { NukoRestartPause, readRestartPause } from "./restartPause.ts";
import { nukoUpdateOutcome, planNukoStart } from "./serverUpdate.ts";

afterEach(() => vi.unstubAllEnvs());

it.effect("a pause the update stopped renewing ends by itself", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-restart-pause-" });
    yield* fs.makeDirectory(path.join(home, "update"));
    const file = path.join(home, "update", "restart-pending.json");
    const paused = readRestartPause().pipe(Effect.provide(ServerConfig.layerTest(home, home)));
    yield* TestClock.setTime(1_000_000);

    expect(yield* paused).toBe(false);
    yield* fs.writeFileString(file, JSON.stringify({ until: 1_000_000 + 120_000 }));
    expect(yield* paused).toBe(true);
    yield* SlowClock.adjust("2 minutes");
    expect(yield* paused).toBe(false);
    yield* fs.writeFileString(file, "{");
    expect(yield* paused).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const decodeInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const task = (id: string, schedule: unknown) =>
  decodeInput({
    id,
    title: id,
    prompt: "Check the open pull requests.",
    enabled: true,
    schedule,
    projectId: "project-restart-pause",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
  });

it.effect("a routine run due while an update waits to restart starts once the wait ends", () =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", "UTC");
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const paused = yield* Ref.make(true);
    const launches = yield* Ref.make<ReadonlyArray<string>>([]);
    const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const dependencies = Layer.mergeAll(
      NodeCrypto.layer,
      ManagedPolicy.layerTest(),
      Layer.mock(Scheduler.Scheduler)({
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                ),
              ),
      }),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: (input) =>
          Ref.update(launches, (all) => [...all, input.initialMessage?.text ?? ""]).pipe(
            Effect.andThen(Effect.die("no provider in this test")),
          ),
        isNonGitProject: () => Effect.succeed(false),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.succeed(NukoRestartPause)(Ref.get(paused)),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(
        yield* task("scheduled-task:hourly", { type: "interval", everyMs: 60_000 }),
      );
      yield* service.upsert(
        yield* task("scheduled-task:clock", { type: "fixed_time", timeOfDay: "09:01" }),
      );
      const runCount = (id: string) =>
        service
          .list()
          .pipe(Effect.map(({ tasks }) => tasks.find((each) => each.id === id)?.runCount));

      yield* SlowClock.adjust("61 seconds");
      yield* Effect.flatten(Ref.get(runDueWork));
      expect(yield* runCount("scheduled-task:clock")).toBe(0);
      expect(yield* runCount("scheduled-task:hourly")).toBe(0);

      // A clock-time run starts before it would count as missed; the hourly one waits on.
      yield* SlowClock.adjust("8 minutes");
      yield* Effect.flatten(Ref.get(runDueWork));
      expect(yield* runCount("scheduled-task:clock")).toBe(1);
      expect(yield* runCount("scheduled-task:hourly")).toBe(0);

      yield* Ref.set(paused, false);
      yield* Effect.flatten(Ref.get(runDueWork));
      expect(yield* runCount("scheduled-task:hourly")).toBe(1);
      expect((yield* Ref.get(launches)).length).toBe(2);
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(dependencies))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("validates server update outcomes and target commit planning", () => {
  const id = "nuko-00000000-0000-4000-8000-000000000001";
  const installed = "a".repeat(40);
  const target = "b".repeat(40);
  const moved = "c".repeat(40);
  const ok = {
    status: "ok",
    commit: target,
    reason: null,
    step: null,
    at: "2026-12-02T05:00:00.000Z",
  } as const;
  expect(nukoUpdateOutcome(id, target, installed, ok)).toBeUndefined();
  expect(nukoUpdateOutcome(id, target, target, ok)).toMatchObject({ id, status: "committed" });
  expect(
    nukoUpdateOutcome(id, target, moved, ok, Date.parse("2026-12-02T05:30:00Z")),
  ).toMatchObject({
    status: "committed",
  });
  expect(
    nukoUpdateOutcome(id, target, installed, {
      status: "skipped",
      commit: target,
      reason: "A thread is running.",
      step: "Check idle",
    }),
  ).toMatchObject({ status: "skipped", reason: "Update skipped. A thread is running." });
  expect(
    nukoUpdateOutcome(id, target, installed, {
      status: "failed",
      commit: null,
      reason: "Refused.",
      step: null,
    }),
  ).toMatchObject({ status: "failed", reason: "Refused." });

  expect(planNukoStart("0.1.21", installed, installed, installed)).toEqual({ kind: "current" });
  expect(planNukoStart("0.1.21", installed, target, target)).toEqual({
    kind: "start",
    commit: target,
  });
  expect(planNukoStart(target, installed, target, moved)).toEqual({ kind: "start", commit: moved });
  expect(planNukoStart("0.1.21", installed, target, undefined)).toEqual({ kind: "unreachable" });
  expect(planNukoStart("latest", installed, target, target)).toEqual({ kind: "refuse" });
  expect(planNukoStart("d".repeat(40), installed, target, moved)).toEqual({ kind: "refuse" });
  expect(planNukoStart("0.1.22-nightly.3", installed, target, target)).toEqual({
    kind: "start",
    commit: target,
  });
});
