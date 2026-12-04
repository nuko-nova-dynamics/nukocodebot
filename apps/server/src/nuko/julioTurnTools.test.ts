import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type ThreadBotConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe } from "vite-plus/test";

import { makeOrchestration, provideBots } from "../bots/BotTestkit.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { nukoBotGoalsUpdateAction } from "./botGoalsTool.ts";
import { nukoBotProjectsUpdateAction } from "./botProjectsTool.ts";
import { nukoBotNotificationsAction } from "./notifications/tools.ts";
import { nukoTestBotRun } from "./testing/botRun.ts";

const here = EnvironmentId.make("env-here");
const botId = ThreadId.make("bot-nico");
const runId = RunId.make("run-1");
const at = "2026-12-01T00:00:00.000Z";

/**
 * A chief Bot in a run that Julio's own message started, one he only steered (nothing of his
 * started it), or a wake the server dispatched that he steered. The tools act only in the first.
 */
const world = (start: "julio" | "onlySteered" | "notification") => {
  const orchestration = makeOrchestration();
  const bot = orchestration.addThread(botId, {
    botConfig: {
      enabled: true,
      muteChildren: false,
      chief: true,
      goals: [
        {
          id: "g1",
          text: "Ship v2",
          priority: "normal",
          state: "open",
          setBy: "julio",
          createdAt: at,
          changedAt: at,
        },
      ],
      projects: [{ environmentId: here, projectId: ProjectId.make("project:web") }],
    } as ThreadBotConfig,
    activeRunId: runId,
  });
  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId) => Effect.succeed((threadId === botId ? { ...bot } : null) as never),
    getThreadRecords: () =>
      Effect.succeed(
        start === "julio"
          ? nukoTestBotRun({ threadId: botId, runId })
          : nukoTestBotRun({
              threadId: botId,
              runId,
              start: start === "onlySteered" ? null : "notification",
              steer: {},
            }),
      ),
    dispatch: (command) =>
      Effect.sync(() => {
        orchestration.dispatched.push(command as never);
        return { sequence: orchestration.dispatched.length, storedEvents: [] };
      }),
  });
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: here,
        capabilities: new Set(["orchestration"] as const),
        issuedAt: 1,
        requestNamespace: "julio-turn-test",
        client: undefined,
        thread: {
          threadId: botId,
          providerSessionId: "provider-bot",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          bot: true,
        },
      }),
      Effect.provide(SecureRandom.layerWebCrypto),
      provideBots({ ...orchestration, layer: Layer.merge(orchestration.layer, threads) }),
    );
  return { orchestration, run };
};

// nuko: regression: every message in the run was Julio's, so a run he only steered passed as his
// turn for the tools that act only in it, though his message did not start it.
describe("tools that act only in a turn Julio's own message started", () => {
  it.effect("goals: Julio's goal changes in his turn, not in a run he only steered", () =>
    Effect.gen(function* () {
      const reword = nukoBotGoalsUpdateAction({ action: "update", goalId: "g1", text: "Ship v3" });
      const julio = world("julio");
      yield* julio.run(reword);
      assert.lengthOf(julio.orchestration.dispatched, 1);
      const steered = world("onlySteered");
      const refused = yield* Effect.flip(steered.run(reword));
      assert.include(refused.message, "only a turn his own message started");
      assert.lengthOf(steered.orchestration.dispatched, 0);
    }),
  );

  it.effect("projects: change in Julio's turn, not in a run he only steered", () =>
    Effect.gen(function* () {
      const remove = nukoBotProjectsUpdateAction({
        action: "remove",
        projectId: ProjectId.make("project:web"),
      });
      const julio = world("julio");
      yield* julio.run(remove);
      assert.lengthOf(julio.orchestration.dispatched, 1);
      const steered = world("onlySteered");
      const refused = yield* Effect.flip(steered.run(remove));
      assert.include(refused.message, "Only a turn Julio's own message started");
      assert.lengthOf(steered.orchestration.dispatched, 0);
    }),
  );

  it.effect("notifications: change in Julio's turn, not in a run he only steered", () =>
    Effect.gen(function* () {
      const quieter = nukoBotNotificationsAction({ message: "list" });
      const julio = world("julio");
      yield* julio.run(quieter);
      assert.lengthOf(julio.orchestration.dispatched, 1);
      const steered = world("onlySteered");
      const refused = yield* Effect.flip(steered.run(quieter));
      assert.include(refused.message, "Only a turn Julio's own message started");
      assert.lengthOf(steered.orchestration.dispatched, 0);
    }),
  );

  // A wake the server dispatched is the agent's message, so Julio's steer into it is not his turn.
  it.effect("refuses each of them in a wake Julio steered", () => {
    const refusedInWake = <A, E, R>(change: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const steered = world("notification");
        yield* Effect.flip(steered.run(change));
        assert.lengthOf(steered.orchestration.dispatched, 0);
      });
    return Effect.gen(function* () {
      yield* refusedInWake(
        nukoBotGoalsUpdateAction({ action: "update", goalId: "g1", text: "Ship v3" }),
      );
      yield* refusedInWake(
        nukoBotProjectsUpdateAction({ action: "remove", projectId: ProjectId.make("project:web") }),
      );
      yield* refusedInWake(nukoBotNotificationsAction({ message: "list" }));
    });
  });
});
