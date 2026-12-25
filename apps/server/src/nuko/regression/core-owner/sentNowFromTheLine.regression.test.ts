import { assert, describe, it } from "@effect/vitest";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import {
  assertWaits,
  bot,
  done,
  joins,
  ownerStory,
  ownerWorks,
  ownerWrites,
} from "./coreOwner.testkit.ts";

const POSTER = "And the poster?";
const poster = /And the poster/;
const waits = (text: string, messageId?: string) =>
  Story.when(
    Thread.queue(bot, text, {
      createdBy: "agent",
      creationSource: "server",
      ...(messageId === undefined ? {} : { messageId }),
    }),
  );
const agentTries = (what: "sends the last one now" | "moves the last one first") =>
  Story.perform(
    `an agent ${what}`,
    Effect.gen(function* () {
      const { dispatch, getThreadProjection } = yield* Orchestrator.OrchestratorV2;
      const { runs } = yield* getThreadProjection(bot);
      const line = runs.filter(({ status }) => status === "queued");
      const common = {
        threadId: bot,
        commandId: CommandId.make(`command:agent:${what}`),
        nukoBy: "agent" as const,
      };
      const refused = yield* Effect.flip(
        what === "moves the last one first"
          ? dispatch({
              ...common,
              type: "queued-run.reorder",
              runId: line.at(-1)!.id,
              beforeRunId: line[0]!.id,
            })
          : dispatch({
              ...common,
              type: "queued-message.promote-to-steer",
              queuedRunId: line.at(-1)!.id,
              targetRunId: runs.find(({ status }) => status === "running")!.id,
            }),
      );
      assert.match(String((refused as { readonly cause?: unknown }).cause), /keep their place/u);
      const after = yield* getThreadProjection(bot);
      assert.strictEqual(after.runs.filter(({ status }) => status === "running").length, 1);
      assert.isFalse(after.turnItems.some(({ type }) => type === "run_interrupt_request"));
    }),
  );

// Regression for c596b6fa5e3
describe.each(["codex", "claudeAgent"] as const)(
  "what the owner writes without a model, after a pick for later, on %s",
  (driver) => {
    const instanceId = ProviderInstanceId.make(driver);
    const starting = { instanceId, model: "the-turns-model" };
    const picked = { instanceId, model: "the-owners-pick" };
    it.effect.each([
      { how: "into the turn", sends: [Story.when(Thread.send(bot, POSTER))] },
      {
        how: "from the line",
        sends: [Story.when(Thread.queue(bot, POSTER)), Story.when(Thread.promoteQueued(bot))],
      },
    ])("c596b6fa5e3 joins the turn as it runs, and the pick stays, $how", ({ how, sends }) =>
      Story.make({
        name: `${driver} ${how}`,
        openEnded: true,
        continueThreadsAfterServerUpdate: true,
        defaultModel: starting,
        providers: { [driver]: { driver, reportsSteerAcceptance: true } },
      })(
        Story.when(Thread.create(bot, { title: bot, bot: true, modelSelection: starting })),
        Story.when(Thread.send(bot, "Check the deploy")),
        Story.turnStarts(bot, /Check the deploy/),
        Story.when(Thread.setModel(bot, picked)),
        Story.call(Provider.applyModelSelection, { threadId: bot }),
        Story.succeed(Provider.applyModelSelection),
        ...sends,
        ...(joins(poster) as ReadonlyArray<Step>),
        Story.projection(bot, ({ thread, runs, turnItems }) => {
          assert.strictEqual(thread.modelSelection.model, picked.model);
          assert.strictEqual(runs[0]!.status, "running");
          assert.strictEqual(runs[0]!.modelSelection.model, starting.model);
          assert.isFalse(turnItems.some(({ type }) => type === "run_interrupt_request"));
        }),
      ),
    );
  },
);

// Regression for c596b6fa5e3
describe("while the Bot compacts, an agent's waiting message", () => {
  const compacts = [
    ownerWorks,
    done,
    ownerWrites("/compact"),
    Story.call(Provider.compactThread, { threadId: bot }),
    Story.succeed(Provider.compactThread),
    Story.emit(Provider.turnRunning(bot)),
  ];
  it.effect.each([
    { first: "the owner's", steps: ownerWrites(POSTER), text: POSTER },
    {
      first: "a card for the chief",
      steps: waits("CARD", "nuko-chief-question:card-1"),
      text: "CARD",
    },
  ])("c596b6fa5e3 never goes before $first", ({ first, steps, text }) =>
    ownerStory(
      first,
      { openEnded: true },
      compacts,
      steps,
      waits("TWO"),
      agentTries("sends the last one now"),
      assertWaits(text, "TWO"),
    ),
  );

  it.effect("c596b6fa5e3 is not moved before a card for the chief", () =>
    ownerStory(
      "moved",
      { openEnded: true },
      compacts,
      waits("CARD", "nuko-chief-question:card-1"),
      waits("TWO"),
      agentTries("moves the last one first"),
      assertWaits("CARD", "TWO"),
    ),
  );
});

// Regression for c596b6fa5e3
describe("an agent's command that waits for a turn of its own", () => {
  it.effect("c596b6fa5e3 never goes before the owner's message", () =>
    ownerStory(
      "command",
      { openEnded: true },
      ownerWorks,
      Story.when(Thread.queue(bot, POSTER)),
      waits("/compact"),
      agentTries("sends the last one now"),
      assertWaits(POSTER, "/compact"),
    ),
  );
});
