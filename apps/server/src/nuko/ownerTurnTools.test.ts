import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { beforeEach, describe } from "vite-plus/test";

import { makeOrchestration, provideBots } from "../bots/BotTestkit.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { nukoBotGoalsUpdateAction } from "./botGoalsTool.ts";
import { nukoBotProjectsUpdateAction } from "./botProjectsTool.ts";
import { nukoBotNotificationsAction } from "./notifications/tools.ts";
import { nukoTestBotRun } from "./testing/botRun.ts";
import { setNukoOwner, swapNukoOwner } from "./owner.ts";
import { TEST_OWNER } from "./testOwner.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

const here = EnvironmentId.make("env-here");
const botId = ThreadId.make("bot-nico");
const runId = RunId.make("run-1");
const at = "2026-12-01T00:00:00.000Z";

/**
 * A chief Bot in a run that Alex's own message started, one he only steered (nothing of his
 * started it), or a wake the server dispatched that he steered. The tools act only in the first.
 */
const world = (start: "owner" | "onlySteered" | "notification") => {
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
          setBy: "owner",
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
        start === "owner"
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
        requestNamespace: "alex-turn-test",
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

// nuko: regression: every message in the run was Alex's, so a run he only steered passed as his
// turn for the tools that act only in it, though his message did not start it.
describe("tools that act only in a turn Alex's own message started", () => {
  it.effect.each([
    {
      name: "goals",
      action: () =>
        Effect.asVoid(
          nukoBotGoalsUpdateAction({ action: "update", goalId: "g1", text: "Ship v3" }),
        ),
      refusal: "only a turn his own message started",
    },
    {
      name: "projects",
      action: () =>
        Effect.asVoid(
          nukoBotProjectsUpdateAction({
            action: "remove",
            projectId: ProjectId.make("project:web"),
          }),
        ),
      refusal: "Only a turn Alex's own message started",
    },
    {
      name: "notifications",
      action: () => Effect.asVoid(nukoBotNotificationsAction({ message: "list" })),
      refusal: "Only a turn Alex's own message started",
    },
  ])(
    "$name: acts in Alex's turn, refused in runs he only steered or wakes he steered",
    ({ action, refusal }) =>
      Effect.gen(function* () {
        const alex = world("owner");
        yield* alex.run(action());
        assert.lengthOf(alex.orchestration.dispatched, 1);

        for (const mode of ["onlySteered", "notification"] as const) {
          const steered = world(mode);
          const refused = yield* Effect.flip(steered.run(action()));
          assert.include(refused.message, refusal);
          assert.lengthOf(steered.orchestration.dispatched, 0);
        }
      }),
  );
});

it.effect("names another owner when it refuses a notification change", () =>
  Effect.gen(function* () {
    setNukoOwner({ name: "Sam", pronouns: "they" });
    const refused = yield* Effect.flip(
      world("onlySteered").run(Effect.asVoid(nukoBotNotificationsAction({ message: "list" }))),
    );
    assert.strictEqual(
      refused.message,
      "Only a turn Sam's own message started can change notification settings. Tell them what you would change and change it when they ask.",
    );
  }),
);
