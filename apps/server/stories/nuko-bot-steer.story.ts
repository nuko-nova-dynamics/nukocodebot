import { describe, it } from "@effect/vitest";
import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

/** t3_bot_message `steer`: one Bot's message read inside another Bot's running turn. */
describe("Regressions: a Bot's steer", () => {
  const story = Story.make({ name: "nuko-bot-steer" });
  const restartOnly = Story.make({
    name: "nuko-bot-steer-restart-only",
    providers: {
      codex: {
        driver: "codex",
        capabilities: {
          turns: { supportsActiveSteering: false, supportsSteeringByInterruptRestart: true },
        },
      },
    },
  });
  const fromNico = {
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId: Thread.ref("bot-nico"),
    nukoBotTurn: { bot: "Nico" },
  } as const;

  it.effect("reaches the provider with the Bot's sender line, not as the owner", () => {
    const t1 = Thread.ref("steered-bot");
    return story(
      Story.runningTurn(t1, "render the launch film"),
      Story.when(Thread.steer(t1, "Stop: the render target changed.", fromNico)),
      Story.call(Provider.steerTurn, {
        threadId: t1,
        text: /^\[T3 Code: Bot "Nico" in T3 thread "thread:bot-nico" sent this message \(verified by Nuko\)\.\]\n\nStop: the render target changed\.$/u,
      }),
      Story.succeed(Provider.steerTurn),
      Story.runs(t1, ["running"]),
    );
  });

  it.effect("leaves an approval the turn waits on pending for its owner to answer", () => {
    const t1 = Thread.ref("bot-waiting-on-approval");
    return story(
      Story.runningTurn(t1, "deploy"),
      Story.emit(Provider.approvalRequest(t1, { id: "req-deploy" })),
      Story.when(Thread.steer(t1, "Use the staging target.", fromNico)),
      Story.call(Provider.steerTurn, { threadId: t1, text: /Use the staging target\.$/u }),
      Story.succeed(Provider.steerTurn),

      // The steer answered nothing: the owner's decision still reaches the provider.
      Story.when(Thread.respond(t1, "req-deploy", { decision: "accept" })),
      Story.call(Provider.respondToRuntimeRequest, {
        threadId: t1,
        requestId: RuntimeRequestId.make("req-deploy"),
        decision: "accept",
      }),
      Story.succeed(Provider.respondToRuntimeRequest),
    );
  });

  it.effect("waits for the turn when steering would restart it over a pending approval", () => {
    const t1 = Thread.ref("restart-only-bot-waiting-on-approval");
    return restartOnly(
      Story.runningTurn(t1, "deploy"),
      Story.emit(Provider.approvalRequest(t1, { id: "req-deploy" })),

      // No interrupt: the steer queues behind the turn and the approval stays answerable.
      Story.when(Thread.steer(t1, "Use the staging target.", fromNico)),
      Story.runs(t1, ["running", "queued"]),
      Story.when(Thread.respond(t1, "req-deploy", { decision: "accept" })),
      Story.call(Provider.respondToRuntimeRequest, {
        threadId: t1,
        requestId: RuntimeRequestId.make("req-deploy"),
        decision: "accept",
      }),
      Story.succeed(Provider.respondToRuntimeRequest),
    );
  });

  it.effect("is refused when steering would restart a turn over a live question", () => {
    const t1 = Thread.ref("restart-only-bot-asking");
    return restartOnly(
      Story.runningTurn(t1, "plan the launch"),
      Story.emit(Provider.userInputRequest(t1, { id: "q-live" })),
      Story.when(Thread.steer(t1, "Use the staging target.", fromNico)),
      Story.rejected("OrchestratorSteerBlockedByQuestionError"),
      Story.runs(t1, ["running"]),
    );
  });

  it.effect(
    "never interrupts a turn a restart-only provider runs, even with no request open",
    () => {
      const t1 = Thread.ref("restart-only-bot-busy");
      return restartOnly(
        Story.runningTurn(t1, "deploy"),
        // An approval the provider opens after dispatch would die with an interrupt, so none is sent.
        Story.when(Thread.steer(t1, "Use the staging target.", fromNico)),
        Story.runs(t1, ["running", "queued"]),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, /Use the staging target\.$/u),
      );
    },
  );

  it.effect("queues a /goal steer instead of stopping a turn that waits on a question", () => {
    const t1 = Thread.ref("bot-asking-gets-goal");
    return story(
      Story.runningTurn(t1, "plan the launch"),
      Story.emit(Provider.userInputRequest(t1, { id: "q-live" })),
      Story.when(Thread.steer(t1, "/goal Plan the staging launch", fromNico)),
      Story.runs(t1, ["running", "queued"]),
    );
  });

  it.effect("queues behind a turn that is still starting instead of steering it later", () => {
    const t1 = Thread.ref("bot-starting");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "deploy")),
      Story.call(Provider.startTurn, { threadId: t1, text: "deploy" }),
      Story.when(Thread.steer(t1, "Use the staging target.", fromNico)),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      // A follow-up turn, not a steer into the turn that just started.
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /Use the staging target\.$/u),
    );
  });
});
