import * as SlowClock from "../../testkit/slowClock.ts";
import * as SqlClient from "effect/sql/SqlClient";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { deliverLaunchClaims, launchNoticeClaimed } from "./autoSettle/launchClaims.ts";
import { hasLaunchClaim } from "./autoSettle/dbGuards.ts";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { BotService, type BotWake } from "../bots/BotService.ts";
import { makeOrchestration, provideBots } from "../bots/BotTestkit.ts";
import { ServerConfig } from "../config.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import type { PeerForwarding } from "../peer/PeerForwarding.ts";
import type * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { boxStore } from "./boxes/store.ts";
import { linkedWorkerLaunches, linkedWorkerScope } from "./linkedWorkerLaunches.ts";
import { workerLaunchClaims } from "./openWork/openWorkStore.ts";
import { linkNeedsRenewal, linkWarning, renewIdleLinks } from "./linkHealth.ts";

const home = EnvironmentId.make("home");
const remote = EnvironmentId.make("remote");
const worker = ThreadId.make("worker");
const runId = RunId.make("run");
const launch = ProjectToolkit.tools.t3_thread_launch;
const params = { title: "Build reports" };
const lost = new OrchestratorMcpFailure({ code: "orchestration_error", message: "Lost reply" });

const fixture = () => {
  const orchestration = makeOrchestration();
  const bot = orchestration.addThread("bot", { botConfig: { enabled: true, muteChildren: false } });
  return {
    provide: provideBots(orchestration),
    id: bot.id,
    caller: linkedWorkerScope(home, bot.id, ProviderInstanceId.make("provider")),
  };
};

const testLink = Effect.gen(function* () {
  const linkedAt = yield* DateTime.now;
  const link = {
    label: "Builder",
    linkedAt,
    expiresAt: DateTime.add(linkedAt, { days: 30 }),
  } as PeerLink;
  return { get: () => Effect.succeedSome(link) };
});

it.effect(
  "recovers a process loss before saving the watch without duplicating the remote thread",
  () => {
    const { provide, id, caller } = fixture();
    return Effect.gen(function* () {
      const bots = yield* BotService;
      const links = yield* testLink;
      const stopped = yield* Deferred.make<void>();
      const requests: string[] = [];
      const receipts = new Map<string, typeof worker>();
      const wakes: BotWake[] = [];
      const simulatedBots = {
        ...bots,
        wakeLinkedLaunch: (wake: BotWake) =>
          Effect.sync(() => {
            wakes.push(wake);
            return true;
          }),
      };
      const call: PeerForwarding["Service"]["call"] = (received, _tool, _remote, input) =>
        Effect.gen(function* () {
          const requestId = (input as { clientRequestId: string }).clientRequestId;
          const key = `${received.requestNamespace}:${requestId}`;
          requests.push(key);
          if (!receipts.has(key)) receipts.set(key, worker);
          if (requests.length === 1) {
            yield* Deferred.succeed(stopped, undefined);
            return yield* Effect.never;
          }
          return { threadId: receipts.get(key), runId } as never;
        });
      const initial = yield* linkedWorkerLaunches({ call }, simulatedBots, links);
      const fiber = yield* initial
        .call({ ...caller, requestNamespace: "old provider session" }, launch, remote, params)
        .pipe(Effect.forkScoped);
      yield* Deferred.await(stopped);
      yield* Fiber.interrupt(fiber);
      expect((yield* bots.watches(id)).length).toBe(0);

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig;
      const directory = path.join(config.baseDir, "bots", "linked-launches");
      const files = yield* fs.readDirectory(directory);
      expect(files).toHaveLength(1);
      yield* fs.writeFileString(path.join(directory, `${files[0]}.tmp`), "unfinished write");

      const restarted = yield* linkedWorkerLaunches({ call }, simulatedBots, links);
      yield* SlowClock.adjust("5 seconds");
      yield* restarted.refresh(home);
      yield* restarted.refresh(home);
      expect(requests).toHaveLength(2);
      expect(requests[0]).toBe(requests[1]);
      expect(receipts.size).toBe(1);
      expect(yield* bots.watches(id)).toMatchObject([
        { threadId: worker, environmentId: remote, runId },
      ]);
      expect(wakes.map((wake) => wake.notification.summary)).toEqual(["Linked launch confirmed"]);
      expect(yield* fs.readDirectory(directory)).toEqual([]);
    }).pipe(provide);
  },
);

it.effect("persists the retry delay across restart and warns once at the deadline", () => {
  const { provide, id, caller } = fixture();
  return Effect.gen(function* () {
    const bots = yield* BotService;
    const links = yield* testLink;
    const wakes: BotWake[] = [];
    let attempts = 0;
    const call: PeerForwarding["Service"]["call"] = () =>
      Effect.sync(() => {
        attempts += 1;
      }).pipe(Effect.andThen(Effect.fail(lost)));
    const simulatedBots = {
      ...bots,
      wakeLinkedLaunch: (wake: BotWake) =>
        Effect.sync(() => {
          wakes.push(wake);
          return true;
        }),
    };
    const first = yield* linkedWorkerLaunches({ call }, simulatedBots, links);
    yield* first.call(caller, launch, remote, params).pipe(Effect.flip);
    const restarted = yield* linkedWorkerLaunches({ call }, simulatedBots, links);
    yield* restarted.refresh(home);
    expect(attempts).toBe(1);
    yield* SlowClock.adjust("5 seconds");
    yield* restarted.refresh(home);
    expect(attempts).toBe(2);
    yield* SlowClock.adjust("24 hours");
    yield* restarted.refresh(home);
    yield* restarted.refresh(home);
    expect(wakes.map((wake) => wake.notification.summary)).toEqual([
      "A launch on Builder may have started",
    ]);
    expect(yield* bots.watches(id)).toEqual([]);
  }).pipe(provide);
});

it.effect.each(["confirmed", "never confirmed"] as const)(
  "a box's own launch that is %s later adds no message to the box's",
  (outcome) => {
    const { provide, id, caller } = fixture();
    return Effect.gen(function* () {
      const bots = yield* BotService;
      const links = yield* testLink;
      const wakes: BotWake[] = [];
      let attempts = 0;
      const call: PeerForwarding["Service"]["call"] = () =>
        Effect.suspend(() => {
          attempts += 1;
          return attempts === 1 || outcome === "never confirmed"
            ? Effect.fail(lost)
            : Effect.succeed({ threadId: worker, runId } as never);
        });
      const launches = yield* linkedWorkerLaunches(
        { call },
        {
          ...bots,
          wakeLinkedLaunch: (wake: BotWake) => Effect.sync(() => (wakes.push(wake), true)),
        },
        links,
      );
      const refused = yield* launches
        .call(caller, launch, remote, { ...params, clientRequestId: "nuko-box:box-1" })
        .pipe(Effect.flip);
      expect(refused.message).toBe("Lost reply");
      yield* SlowClock.adjust(outcome === "confirmed" ? "5 seconds" : "24 hours");
      yield* launches.refresh(home);
      yield* launches.refresh(home);
      expect(wakes).toEqual([]);
      expect((yield* bots.watches(id)).length).toBe(outcome === "confirmed" ? 1 : 0);
    }).pipe(provide);
  },
);

it.effect("evaluates link health warnings, renewal thresholds, and idle renewal gating", () =>
  Effect.gen(function* () {
    const DAY = 86_400_000;
    const now = Date.UTC(2026, 10, 29, 12);
    const at = (epochMs: number) => DateTime.formatIso(DateTime.makeUnsafe(epochMs));
    const healthy = {
      environmentId: "env-builder",
      name: "builder",
      reachable: true,
      expiresAt: at(now + 20 * DAY),
    };
    expect(linkWarning(healthy, now)).toBeNull();
    const soon = { ...healthy, expiresAt: at(now + 2 * DAY) };
    expect(linkWarning(soon, now)?.key).toBe(`nuko-link-expiry:env-builder:${soon.expiresAt}`);
    const since = at(now - DAY);
    expect(linkWarning({ ...healthy, reachable: false, unreachableSince: since }, now)?.key).toBe(
      `nuko-link-down:env-builder:${since}`,
    );
    expect(
      linkWarning({ ...healthy, reachable: false, unreachableSince: at(now - DAY / 2) }, now),
    ).toBeNull();

    expect(linkNeedsRenewal(DateTime.makeUnsafe(now + 29 * DAY), now)).toBe(true);
    expect(linkNeedsRenewal(DateTime.makeUnsafe(now + 29.5 * DAY), now)).toBe(false);
    expect(linkNeedsRenewal(DateTime.makeUnsafe(now - DAY), now)).toBe(false);

    const calls: Array<string> = [];
    const stored = {
      environmentId: EnvironmentId.make("env-builder"),
      label: "builder",
      urls: ["https://builder.example"],
      access: "read-only" as const,
      linkedAt: DateTime.makeUnsafe(0),
      expiresAt: DateTime.makeUnsafe(20 * DAY),
      lastReachedAt: null,
      lastError: null,
    };
    const links = (enabled: boolean) => ({
      disabled: enabled ? undefined : "Linked environments are off.",
      names: Effect.succeed([{ environmentId: stored.environmentId, label: stored.label }]),
      get: () => Effect.succeedSome(stored),
    });
    const peers = {
      call: (input: { readonly environmentId: string }) =>
        Effect.sync(() => calls.push(input.environmentId)),
    } as Pick<PeerMcpClient.PeerMcpClient["Service"], "call">;
    yield* renewIdleLinks(links(false), peers);
    expect(calls).toEqual([]);
    yield* renewIdleLinks(links(true), peers);
    expect(calls).toEqual(["env-builder"]);
  }),
);

it.effect("a worker's linked launch survives a lost reply and wakes its launcher once", () => {
  const orchestration = makeOrchestration();
  const owner = orchestration.addThread("lead");
  const origin = RunId.make("launching-run");
  Object.assign(owner, { createdBy: "agent", activeRunId: origin });
  const scope = linkedWorkerScope(home, owner.id, ProviderInstanceId.make("provider"));
  return Effect.gen(function* () {
    const bots = yield* BotService;
    const links = yield* testLink;
    const sql = yield* SqlClient.SqlClient;
    const threads = yield* ThreadManagementService;
    const attempts: string[] = [];
    const call: PeerForwarding["Service"]["call"] = (received, _tool, _env, input) =>
      Effect.gen(function* () {
        attempts.push(
          `${received.requestNamespace}:${(input as { clientRequestId: string }).clientRequestId}`,
        );
        if (attempts.length === 1) return yield* lost;
        return { threadId: worker, runId } as never;
      });
    const first = yield* linkedWorkerLaunches({ call }, bots, links);
    const request = {
      ...params,
      message: "Run tests",
      clientRequestId: "worker-retry",
      notifyOnCompletion: true,
    };
    yield* first.call(scope, launch, remote, request).pipe(Effect.flip);
    expect(yield* hasLaunchClaim(sql, owner.id)).toBe(true);
    Object.assign(owner, { activeRunId: RunId.make("later-run") });
    const restarted = yield* linkedWorkerLaunches({ call }, bots, links);
    yield* SlowClock.adjust("5 seconds");
    yield* restarted.refresh(home);
    expect(attempts).toEqual([attempts[0], attempts[0]]);
    const replay = yield* restarted.call(scope, launch, remote, request);
    expect(launchNoticeClaimed in replay).toBe(true);
    expect(yield* hasLaunchClaim(sql, owner.id)).toBe(true);
    expect(yield* hasLaunchClaim(sql, owner.id, ["later-run"])).toBe(false);
    expect(yield* hasLaunchClaim(sql, owner.id, [origin])).toBe(true);
    let done = false;
    const deliver = deliverLaunchClaims(
      sql,
      threads,
      {
        waitForThread: (_scope, environmentId, input) => {
          expect(environmentId).toBe(remote);
          expect(input).toMatchObject({ threadId: worker, runId, untilDelegatedWorkSettled: true });
          return Effect.succeed({
            threadId: worker,
            runId,
            status: done ? "completed" : "running",
            timedOut: !done,
          });
        },
      },
      links,
      () => scope,
    );
    yield* deliver;
    expect(orchestration.dispatched).toHaveLength(0);
    done = true;
    yield* deliver;
    yield* deliver;
    expect(orchestration.dispatched).toMatchObject([
      {
        type: "message.dispatch",
        threadId: owner.id,
        commandId: "server:launch-notice:remote:worker:run",
        notification: { sourceRunId: origin },
        dispatchMode: { type: "queue_after_active" },
      },
    ]);
    expect(yield* hasLaunchClaim(sql, owner.id)).toBe(false);
  }).pipe(provideBots(orchestration));
});

const launchedAway = () => {
  const orchestration = makeOrchestration();
  const owner = orchestration.addThread("lead");
  Object.assign(owner, { createdBy: "agent" });
  const scope = linkedWorkerScope(home, owner.id, ProviderInstanceId.make("provider"));
  const machine = {
    answer: "running" as "running" | "completed" | "silent" | "deleted",
    link: "first" as "first" | "forgotten" | "expired" | "again",
    stopsAfterNotice: false,
  };
  const linkNow = Effect.gen(function* () {
    if (machine.link === "forgotten") return Option.none<PeerLink>();
    const now = yield* DateTime.now;
    const days = machine.link === "expired" ? -1 : 30;
    const linkedAt = machine.link === "first" ? DateTime.makeUnsafe(0) : now;
    return Option.some({
      label: "Builder",
      linkedAt,
      expiresAt: DateTime.add(now, { days }),
    } as PeerLink);
  });
  const failed = (code: "orchestration_error" | "thread_not_found") =>
    Effect.fail(new OrchestratorMcpFailure({ code, message: code }));
  const launched = Effect.gen(function* () {
    const { call } = yield* linkedWorkerLaunches(
      { call: () => Effect.succeed({ threadId: worker, runId } as never) },
      yield* BotService,
      { get: () => linkNow },
    );
    yield* call(scope, launch, remote, { ...params, message: "Run tests" });
  });
  const sweepFor = Effect.fn("sweepFor")(function* (minutes: number) {
    const sql = yield* SqlClient.SqlClient;
    const threads = yield* ThreadManagementService;
    for (let passed = 0; passed < minutes; passed += 2) {
      yield* SlowClock.adjust("2 minutes");
      yield* deliverLaunchClaims(
        sql,
        {
          ...threads,
          dispatch: (command) =>
            threads
              .dispatch(command)
              .pipe(
                Effect.tap(() => (machine.stopsAfterNotice ? Effect.die("stopped") : Effect.void)),
              ),
        },
        {
          waitForThread: () =>
            machine.answer === "silent"
              ? failed("orchestration_error")
              : machine.answer === "deleted"
                ? failed("thread_not_found")
                : Effect.succeed({
                    threadId: worker,
                    runId,
                    status: machine.answer,
                    timedOut: machine.answer === "running",
                  }),
        },
        { get: () => linkNow },
        () => scope,
      );
    }
  });
  const sent = () =>
    orchestration.dispatched.map((command) => {
      const { commandId, notification } = command as {
        readonly commandId: string;
        readonly notification: { readonly summary: string };
      };
      return { commandId, summary: notification.summary };
    });
  const launcherIsHeld = Effect.flatMap(SqlClient.SqlClient, (sql) =>
    hasLaunchClaim(sql, owner.id),
  );
  return {
    machine,
    launched,
    sweepFor,
    sent,
    heard: () => sent().map(({ summary }) => summary),
    launcherIsHeld,
    provide: provideBots(orchestration),
  };
};

it.effect.each([
  { ends: "completed", told: "Launched thread completed" },
  { ends: "deleted", told: "Launched thread unreachable" },
] as const)(
  "tells once that a linked job is $ends after its machine was away for 20 minutes",
  ({ ends, told }) => {
    const w = launchedAway();
    return Effect.gen(function* () {
      yield* w.launched;
      yield* w.sweepFor(2);
      w.machine.answer = "silent";
      yield* w.sweepFor(20);
      expect(w.heard()).toEqual([]);
      expect(yield* w.launcherIsHeld).toBe(true);
      w.machine.answer = ends;
      yield* w.sweepFor(6);
      expect(w.heard()).toEqual([told]);
      expect(yield* w.launcherIsHeld).toBe(false);
    }).pipe(w.provide);
  },
);

it.effect.each([{ gone: "forgotten" }, { gone: "expired" }] as const)(
  "tells once that a machine's link is $gone, then the result when it is linked again",
  ({ gone }) => {
    const w = launchedAway();
    return Effect.gen(function* () {
      yield* w.launched;
      w.machine.link = gone;
      yield* w.sweepFor(20);
      expect(w.heard()).toEqual(["Launched thread unlinked"]);
      expect(yield* w.launcherIsHeld).toBe(false);
      w.machine.link = "again";
      w.machine.answer = "silent";
      yield* w.sweepFor(4);
      expect(yield* w.launcherIsHeld).toBe(true);
      w.machine.answer = "completed";
      yield* w.sweepFor(6);
      expect(w.heard()).toEqual(["Launched thread unlinked", "Launched thread completed"]);
    }).pipe(w.provide);
  },
);

it.effect.each([{ toldFirst: false }, { toldFirst: true }])(
  "ends a job once its box is deleted, told once (lost link told first: $toldFirst)",
  ({ toldFirst }) => {
    const w = launchedAway();
    return Effect.gen(function* () {
      yield* w.launched;
      w.machine.link = "forgotten";
      if (toldFirst) yield* w.sweepFor(2);
      const sql = yield* boxStore;
      const at = "2026-12-24T09:00:00.000Z";
      yield* sql`
        INSERT INTO nuko_boxes (id, box_name, size, owner_environment, caller_thread_id,
          environment_id, state, step, expires_at, created_at, ended_at)
        VALUES ('box', 'box', 4, ${home}, 'lead', ${remote}, 'deleted', 'deleted', ${at}, ${at}, ${at})
      `;
      yield* w.sweepFor(6);
      expect(w.heard()).toEqual([
        toldFirst ? "Launched thread unlinked" : "Launched thread unreachable",
      ]);
      expect(yield* workerLaunchClaims(sql).pending).toEqual([]);
    }).pipe(w.provide);
  },
);

it.effect("repeats the same notice, not a second one, when the server stops right after it", () => {
  const w = launchedAway();
  return Effect.gen(function* () {
    yield* w.launched;
    for (const lose of [
      () => (w.machine.link = "forgotten"),
      () => Object.assign(w.machine, { link: "again", answer: "completed" }),
    ]) {
      lose();
      w.machine.stopsAfterNotice = true;
      yield* w.sweepFor(2);
      w.machine.stopsAfterNotice = false;
      yield* w.sweepFor(6);
    }
    const commandIds = w.sent().map(({ commandId }) => commandId);
    expect(commandIds).toHaveLength(4);
    expect([...new Set(commandIds)]).toEqual([commandIds[0], commandIds[2]]);
  }).pipe(w.provide);
});
