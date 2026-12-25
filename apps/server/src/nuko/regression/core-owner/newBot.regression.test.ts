import { assert, describe, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Story, Thread } from "../../../../testkit/story/Story.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import { assertAllRead, assertWaits, bot, done } from "./coreOwner.testkit.ts";

const SETUP = "Help plan the party.";
const helper = Thread.ref("helper");
const createsWithAMessage = (by: "user" | "agent", source: "web" | "server" | "mcp") =>
  Story.perform(
    `a Bot is created with its first message by ${by} from ${source}`,
    Effect.gen(function* () {
      const { dispatch, getThreadProjection } = yield* Orchestrator.OrchestratorV2;
      const { thread } = yield* getThreadProjection(helper);
      yield* dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:new-bot"),
        threadId: bot,
        projectId: ProjectId.make(thread.projectId),
        title: "Guide",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        botConfig: { enabled: true, muteChildren: false },
        initialMessage: {
          messageId: MessageId.make("message:setup"),
          text: SETUP,
          attachments: [],
        },
        createdBy: by,
        creationSource: source,
      });
    }),
  );

// Regression for c596b6fa5e3
describe("a Bot that is created together with its first message", () => {
  it.effect.each([
    { by: "user", source: "web" },
    { by: "user", source: "server" },
    { by: "agent", source: "mcp" },
  ] as const)(
    "c596b6fa5e3 starts with it, and the core places it: $by, $source",
    ({ by, source }) =>
      Story.make({
        name: `new-bot-${by}-${source}`,
        openEnded: true,
        continueThreadsAfterServerUpdate: true,
        providers: { codex: { reportsSteerAcceptance: true } },
      })(
        Story.when(Thread.create(helper, { title: "Helper" })),
        createsWithAMessage(by, source),
        Story.turnStarts(bot, /Help plan the party/),
        Story.projection(bot, ({ runs }) => assert.isTrue(runs[0]!.nukoInLine)),
        Story.when(Thread.queue(bot, "Is the hall free?")),
        assertWaits("Is the hall free?") as Step,
        ...(done as ReadonlyArray<Step>),
        Story.turnStarts(bot, /Is the hall free/),
        ...(done as ReadonlyArray<Step>),
        assertAllRead("Is the hall free?") as Step,
      ),
  );
});
