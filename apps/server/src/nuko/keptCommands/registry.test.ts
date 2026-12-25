import { assert, it } from "@effect/vitest";
import { ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { keptCommands, nukoStopKeptCommands } from "./registry.ts";

const threadId = ThreadId.make("thread:worker");
const happened = { storedEvents: [{}] };

it("only what ends the thread's own work stops its kept commands", () => {
  const stops = (...args: Parameters<typeof nukoStopKeptCommands>) => {
    keptCommands.clear();
    keptCommands.add({
      unit: "t3code-command-1.scope",
      threadId,
      providerThreadId: ProviderThreadId.make("provider-thread:worker"),
      task: { taskId: "1", kind: "command" },
      output: "/tmp/1.output",
    });
    nukoStopKeptCommands(...args);
    return keptCommands.running().length === 0;
  };
  assert.isTrue(stops({ type: "thread.stop", threadId }, { storedEvents: [] }));
  assert.isTrue(stops({ type: "run.interrupt", threadId }, happened));
  assert.isTrue(stops({ type: "thread.archive", threadId }, happened));
  assert.isFalse(stops({ type: "thread.delete", threadId }, { storedEvents: [] }));
  assert.isFalse(stops({ type: "thread.stop", threadId }, { ...happened, replayed: true }));
  assert.isFalse(
    stops({ type: "thread.background-work.settle", threadId, subagent: { id: "one" } }, happened),
  );
  assert.isTrue(stops({ type: "thread.background-work.settle", threadId }, happened));
  assert.isFalse(
    stops({ type: "thread.background-work.settle", threadId }, { storedEvents: [] }),
    "a newer turn runs, so the late settle changed nothing",
  );
  assert.isFalse(stops({ type: "message.dispatch", threadId }, happened));
  assert.isFalse(stops({ type: "thread.stop", threadId: ThreadId.make("other") }, happened));
  keptCommands.clear();
});
