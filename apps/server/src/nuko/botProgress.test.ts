import { assert, it } from "@effect/vitest";
import { MessageId, type OrchestrationV2DomainEvent, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { makeNukoBotProgress } from "./botProgress.ts";

const botId = ThreadId.make("bot-ada");
const workerId = ThreadId.make("worker-1");
const runId = RunId.make("run-1");

let count = 0;
const assistantSays = (
  threadId: ThreadId,
  text: string,
  streaming = false,
): OrchestrationV2DomainEvent => {
  count += 1;
  return {
    type: "message.updated",
    threadId,
    payload: {
      id: MessageId.make(`message-${count}`),
      threadId,
      runId,
      nodeId: null,
      role: "assistant",
      text,
      attachments: [],
      streaming,
      createdAt: DateTime.makeUnsafe(count),
      updatedAt: DateTime.makeUnsafe(count),
    },
  } as unknown as OrchestrationV2DomainEvent;
};

const world = () => {
  const dispatched: Array<{ readonly nukoBotChain: unknown }> = [];
  let progress: { runId: RunId; text: string } | undefined;
  const progressOf = makeNukoBotProgress(
    {
      dispatch: (command: { nukoBotChain: { progress: typeof progress | null } }) =>
        Effect.sync(() => {
          dispatched.push(command);
          progress = command.nukoBotChain.progress ?? undefined;
        }),
    } as never,
    {
      findThread: (threadId: ThreadId) =>
        Effect.sync(() => ({
          botConfig:
            threadId === botId
              ? { enabled: true, muteChildren: false, ...(progress ? { progress } : {}) }
              : null,
          lineage: { parentThreadId: null },
        })),
    } as never,
  );
  return { dispatched, progress: progressOf };
};

it.effect("puts a Bot's latest finished progress line on its config, once per line", () =>
  Effect.gen(function* () {
    const { dispatched, progress } = world();
    yield* progress.onEvent(
      assistantSays(botId, "Reading the logs.\n\nChecking the **build**", true),
    );
    yield* progress.onEvent(assistantSays(workerId, "Running the tests."));
    yield* progress.onEvent(assistantSays(botId, "Reading the logs.\n\nChecking the **build**"));
    yield* progress.onEvent(assistantSays(botId, "Checking the build"));
    // A line that looks like a secret never reaches the config every client receives.
    yield* progress.onEvent(assistantSays(botId, "Using token ghp_abcdefghijklmnopqrstuvwx"));
    assert.deepStrictEqual(
      dispatched.map((command) => command.nukoBotChain),
      [{ progress: { runId, text: "Checking the build" } }],
    );
  }),
);

it.effect("takes the line off when the run settles", () =>
  Effect.gen(function* () {
    const { dispatched, progress } = world();
    yield* progress.onEvent(assistantSays(botId, "Checking the build"));
    yield* progress.onRunSettled({ type: "thread.run_settled", threadId: botId, runId });
    yield* progress.onRunSettled({ type: "thread.run_settled", threadId: botId, runId });
    assert.deepStrictEqual(
      dispatched.map((command) => command.nukoBotChain),
      [{ progress: { runId, text: "Checking the build" } }, { progress: null }],
    );
  }),
);
