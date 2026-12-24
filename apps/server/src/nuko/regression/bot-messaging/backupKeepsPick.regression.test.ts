import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { NukoChainConfig } from "@t3tools/contracts/nuko";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import { createsBots } from "./ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const codex = ProviderInstanceId.make("codex");
const pick = { modelSelection: { instanceId: codex, model: "gpt-5-owner" } };

const isOnItsBackup = Story.perform(
  "the Bot is on its backup",
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("command:on-backup"),
      threadId: bot,
      nukoBotChain: {
        onBackup: {
          main: { instanceId: codex, model: "gpt-5-main" },
          backup: { instanceId: codex, model: "test-model" },
          reason: "provider_down",
          since: "2026-12-01T00:00:00.000Z",
        },
      },
    }),
  ),
);

// Regression for #287
describe("a model the owner sends with a message while the Bot is on its backup", () => {
  it.effect.each([
    { how: "joins the turn", steps: [Story.when(Thread.steer(bot, "Go on", pick))] },
    {
      how: "restarts the turn",
      steps: [Story.when(Thread.restart(bot, "Go on", pick)), Story.turnInterrupts(bot)],
    },
    {
      how: "waits for the next turn",
      steps: [
        Story.when(Thread.queue(bot, "Go on", pick)),
        Story.emit(Provider.turnCompleted(bot)),
        Story.turnStarts(bot, /Go on/),
      ],
    },
  ])("#287 ends the wait for the main model when the message $how", ({ steps }) =>
    Story.make({ name: "backup-pick", openEnded: true })(
      ...createsBots(bot),
      Story.when(Thread.send(bot, "Check the deploy")),
      Story.turnStarts(bot, /Check the deploy/),
      isOnItsBackup,
      ...steps,
      Story.projection(bot, ({ thread }) => {
        assert.equal(thread.modelSelection.model, "gpt-5-owner");
        assert.isUndefined((thread.botConfig as NukoChainConfig | null)?.onBackup);
      }),
    ),
  );
});
