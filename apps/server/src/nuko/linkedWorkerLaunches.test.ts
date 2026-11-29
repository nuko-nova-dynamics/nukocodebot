import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  type PeerLink,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as TestClock from "effect/testing/TestClock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { BotService, type BotWake } from "../bots/BotService.ts";
import { makeOrchestration, provideBots } from "../bots/BotTestkit.ts";
import { ServerConfig } from "../config.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import type { PeerForwarding } from "../peer/PeerForwarding.ts";
import { linkedWorkerLaunches, linkedWorkerScope } from "./linkedWorkerLaunches.ts";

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

it.effect.each(["before forwarding", "before saving the watch", "after saving the watch"] as const)(
  "recovers a process loss %s",
  (cut: string) => {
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
          if (cut === "before forwarding" && requests.length === 1) {
            yield* Deferred.succeed(stopped, undefined);
            return yield* Effect.never;
          }
          if (!receipts.has(key)) receipts.set(key, worker);
          if (cut === "before saving the watch" && requests.length === 1) {
            yield* Deferred.succeed(stopped, undefined);
            return yield* Effect.never;
          }
          return { threadId: receipts.get(key), runId } as never;
        });
      const initial = yield* linkedWorkerLaunches(
        { call },
        {
          ...simulatedBots,
          addWatch: (owner, watch) =>
            bots
              .addWatch(owner, watch)
              .pipe(
                Effect.tap(() =>
                  cut === "after saving the watch"
                    ? Effect.andThen(Deferred.succeed(stopped, undefined), Effect.never)
                    : Effect.void,
                ),
              ),
        },
        links,
      );
      const fiber = yield* initial
        .call({ ...caller, requestNamespace: "old provider session" }, launch, remote, params)
        .pipe(Effect.forkScoped);
      yield* Deferred.await(stopped);
      yield* Fiber.interrupt(fiber);
      expect((yield* bots.watches(id)).length).toBe(cut === "after saving the watch" ? 1 : 0);

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig;
      const directory = path.join(config.baseDir, "bots", "linked-launches");
      const files = yield* fs.readDirectory(directory);
      expect(files).toHaveLength(1);
      yield* fs.writeFileString(path.join(directory, `${files[0]}.tmp`), "unfinished write");

      const restarted = yield* linkedWorkerLaunches({ call }, simulatedBots, links);
      yield* TestClock.adjust("5 seconds");
      yield* restarted.refresh(home);
      yield* restarted.refresh(home);
      expect(requests).toHaveLength(2);
      expect(requests[0]).toBe(requests[1]);
      expect(requests[0]).toMatch(/^linked-worker:bot:.+/u);
      expect(receipts.size).toBe(1);
      expect(yield* bots.watches(id)).toMatchObject([
        { threadId: worker, environmentId: remote, runId },
      ]);
      expect(wakes.map((wake) => wake.notification.summary)).toEqual(["Linked launch confirmed"]);
      expect(wakes[0]?.text).toContain('Read thread "worker" with environmentId "remote"');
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
    yield* TestClock.adjust("5 seconds");
    yield* restarted.refresh(home);
    expect(attempts).toBe(2);
    yield* TestClock.adjust("5 seconds");
    yield* restarted.refresh(home);
    yield* restarted.call(caller, launch, remote, params).pipe(Effect.flip);
    expect(attempts).toBe(2);
    yield* TestClock.adjust("5 seconds");
    yield* restarted.refresh(home);
    expect(attempts).toBe(3);
    yield* TestClock.adjust("24 hours");
    yield* restarted.refresh(home);
    yield* restarted.refresh(home);
    expect(attempts).toBe(3);
    expect(wakes.map((wake) => wake.notification.summary)).toEqual([
      "A launch on Builder may have started",
    ]);
    expect(yield* bots.watches(id)).toEqual([]);
  }).pipe(provide);
});

it.effect("records a linked launch or follow-up as open work before its watch exists", () => {
  const { provide, id, caller } = fixture();
  return Effect.gen(function* () {
    const bots = yield* BotService;
    const links = yield* testLink;
    const order: string[] = [];
    const call: PeerForwarding["Service"]["call"] = () =>
      Effect.succeed({ threadId: worker, runId } as never);
    const openWork = {
      linkedOpened: (input: { readonly kind: string }) =>
        Effect.gen(function* () {
          // A worker that ends now must find its round, so no watch may exist yet.
          const watched = (yield* bots.watches(id)).length;
          order.push(`${input.kind} with ${watched} watch(es)`);
        }),
    };
    const launches = yield* linkedWorkerLaunches({ call }, bots, links, openWork);
    yield* launches.call(caller, launch, remote, params);
    yield* bots.removeWatch(id, { environmentId: remote, threadId: worker });
    // The send path reads only the tool's name.
    yield* launches.call(caller, { name: "t3_thread_send" } as unknown as typeof launch, remote, {
      threadId: worker,
      message: "Finish it.",
    } as never);
    expect(order).toEqual(["assignment with 0 watch(es)", "followUp with 0 watch(es)"]);
  }).pipe(provide);
});
