import { ScheduledTaskId, ThreadId, type Routine } from "@t3tools/contracts";
import { assert, describe, it } from "vite-plus/test";

import { routineChatEvent } from "./handlers.ts";

const routine = (fields: { enabled?: boolean; pending?: boolean } = {}): Routine =>
  ({
    task: {
      id: ScheduledTaskId.make("task-1"),
      title: "Morning brief",
      enabled: fields.enabled ?? true,
    },
    botThreadId: ThreadId.make("bot-1"),
    pendingChange: fields.pending
      ? { title: "Morning brief, faster", prompt: "x", schedule: {}, projectId: null }
      : null,
  }) as unknown as Routine;

describe("routineChatEvent", () => {
  it("names what the save did, as the Bot's chat shows it", () => {
    const action = (before: Routine | undefined, after: Routine) =>
      routineChatEvent(before, after).action;
    assert.strictEqual(action(undefined, routine()), "created");
    assert.strictEqual(action(routine(), routine({ enabled: false })), "paused");
    assert.strictEqual(action(routine({ enabled: false }), routine()), "resumed");
    assert.strictEqual(action(routine(), routine()), "changed");
    assert.strictEqual(action(routine(), routine({ pending: true })), "waiting");
    assert.strictEqual(
      routineChatEvent(undefined, routine({ pending: true })).title,
      "Morning brief, faster",
    );
  });
});
