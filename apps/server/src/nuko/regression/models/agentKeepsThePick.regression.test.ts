import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import type { ProviderEventBuilder } from "../../../../testkit/story/ProviderEvents.ts";
import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";

const thread = Thread.ref("film");
const pick = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };

const agentUses = (model: string): ProviderEventBuilder => ({
  _tag: "ProviderEventBuilder",
  label: `the agent uses ${model}`,
  threadId: thread,
  build: ({ driver, instanceId, threadId }) =>
    Effect.succeed({
      events: [
        {
          type: "thread_model_selection.updated",
          driver,
          threadId,
          instanceId,
          modelChange: { from: pick.model, to: model },
          changes: [],
        },
      ],
    }),
});

// Regression for #327
describe("a thread whose agent uses another model", () => {
  it.effect("#327 keeps the owner's pick, also for the next turn", () =>
    Story.make({ name: "agent-keeps-the-pick" })(
      Story.when(Thread.create(thread, { modelSelection: pick })),
      Story.when(Thread.send(thread, "Cut the film")),
      Story.turnStarts(thread, "Cut the film"),
      Story.emit(agentUses("gpt-6-luna")),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.send(thread, "And the poster?")),
      Story.turnStarts(thread, "And the poster?"),
      Story.projection(thread, ({ thread: { modelSelection }, runs }) => {
        assert.deepEqual(modelSelection, pick);
        assert.deepEqual(
          runs.map((run) => run.modelSelection.model),
          [pick.model, pick.model],
        );
      }),
      Story.emit(Provider.turnCompleted(thread)),
    ),
  );
});
