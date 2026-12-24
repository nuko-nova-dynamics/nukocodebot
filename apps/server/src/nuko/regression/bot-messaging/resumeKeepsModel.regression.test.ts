import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import { limitRecoveryCommand } from "../../../orchestration-v2/usageLimitRecovery.ts";

const worker = Thread.ref("worker");
const owners = "gpt-5-owner";
const ownerPicks = Story.when(
  Thread.setModel(worker, { instanceId: ProviderInstanceId.make("codex"), model: owners }),
);
const picks = [
  ownerPicks,
  Story.call(Provider.applyModelSelection, { threadId: worker }),
  Story.succeed(Provider.applyModelSelection),
];
const assertModel = (expected: string) =>
  Story.projection(worker, ({ thread, runs }) =>
    assert.deepEqual(
      [thread.modelSelection.model, runs.at(-1)?.modelSelection.model],
      [expected, expected],
    ),
  );
const resumes = Story.turnStarts(worker, /Continue where you left off/);
const limitStep = Story.perform(
  "usage-limit recovery sweep",
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const shell = (yield* orchestrator.getShellSnapshot()).threads.find(({ id }) => id === worker)!;
    const command = limitRecoveryCommand(shell, true, DateTime.toEpochMillis(yield* DateTime.now));
    if (command?.type === "thread.metadata.update" && command.limitRecovery != null)
      yield* orchestrator.autoArmLimitRecovery({
        commandId: command.commandId,
        threadId: worker,
        limitRecovery: command.limitRecovery,
      });
    else if (command !== null) yield* orchestrator.dispatch(command);
  }),
);

// Regression for #283
describe("a turn the server resumes by itself runs on the thread's model", () => {
  it.effect.each([
    { picked: true, expected: owners },
    { picked: false, expected: "test-model" },
  ])("#283 after a server restart, model picked in the turn: $picked", ({ picked, expected }) =>
    Story.make({
      name: `resume-restart-${picked}`,
      openEnded: true,
      continueThreadsAfterServerUpdate: true,
    })(
      ...Story.runningTurn(worker, "Build the page"),
      ...(picked ? picks : []),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.advance("5 seconds"),
      ...resumes,
      assertModel(expected),
    ),
  );

  it.effect("#283 after the provider's process exits", () =>
    Story.make({
      name: "resume-provider-exit",
      openEnded: true,
      continueThreadsAfterServerUpdate: true,
      providers: { codex: { backgroundTasksEndWithProcess: true } },
    })(
      ...Story.runningTurn(worker, "Build the page"),
      Story.emit(
        Provider.backgroundTasks(worker, [{ taskId: "build", kind: "command", awaited: true }]),
      ),
      Story.emit(Provider.turnCompleted(worker)),
      ownerPicks,
      Story.emit(Provider.streamFailed(worker, { cause: "provider process exited" })),
      Story.advance("5 seconds"),
      ...Story.turnStarts(worker, /agent runtime process exited/),
      assertModel(owners),
    ),
  );

  it.effect("#283 after the thread moves to a worktree", () =>
    Story.make({ name: "resume-worktree", openEnded: true })(
      ...Story.runningTurn(worker, "Build the page"),
      ...picks,
      Story.when(
        Thread.updateMetadata(worker, {
          worktreePath: process.cwd(),
          continuation: "resume",
        }),
      ),
      Story.call(Provider.interruptTurn, { threadId: worker }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.noWait(Provider.turnInterrupted(worker))),
      Story.call(Provider.unloadThread, { threadId: worker }),
      Story.succeed(Provider.unloadThread),
      ...Story.turnStarts(worker, /Handoff succeeded/),
      assertModel(owners),
    ),
  );

  it.effect("#283 after a usage limit resets", () =>
    Story.make({ name: "resume-usage-limit", openEnded: true })(
      ...Story.runningTurn(worker, "Build the page"),
      ...picks,
      Story.emit(
        Provider.turnFailed(worker, {
          message: "You've hit your usage limit.",
          class: "usage_limit",
          resetInMs: 60_000,
        }),
      ),
      limitStep,
      Story.advance("2 minutes"),
      limitStep,
      ...resumes,
      assertModel(owners),
    ),
  );
});
