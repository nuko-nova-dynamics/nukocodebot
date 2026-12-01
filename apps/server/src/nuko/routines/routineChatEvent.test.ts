import { ScheduledTaskId, ThreadId, type Routine } from "@t3tools/contracts";
import { assert, describe, it } from "vite-plus/test";

import { routineChatEvent } from "./handlers.ts";

const routine = (
  fields: { enabled?: boolean; pending?: boolean; created?: string } = {},
): Routine & { createdRequestId?: string } =>
  ({
    task: {
      id: ScheduledTaskId.make("task-1"),
      title: "Morning brief",
      enabled: fields.enabled ?? true,
    },
    botThreadId: ThreadId.make("bot-1"),
    pendingChange: fields.pending
      ? {
          title: "Morning brief, faster",
          prompt: "x",
          schedule: {},
          projectId: null,
          requestedAt: "2026-12-01T10:00:00.000Z",
          requestId: fields.created ?? "request-1",
        }
      : null,
    ...(fields.created === undefined ? {} : { createdRequestId: fields.created }),
  }) as unknown as Routine & { createdRequestId?: string };

describe("routineChatEvent", () => {
  it("names what the save did, as the Bot's chat shows it", () => {
    const action = (before: Routine | undefined, after: Routine) =>
      routineChatEvent(before, after).action;
    assert.strictEqual(action(undefined, routine()), "created");
    assert.strictEqual(action(routine(), routine({ enabled: false })), "paused");
    assert.strictEqual(action(routine({ enabled: false }), routine()), "resumed");
    assert.strictEqual(action(routine(), routine()), "changed");
    assert.strictEqual(
      action(routine(), routine({ pending: true, created: "request-1" })),
      "waiting",
    );
    assert.strictEqual(
      routineChatEvent(undefined, routine({ pending: true, created: "request-1" })).title,
      "Morning brief, faster",
    );
    // Only the save that made the request draws its card, even if it saw no request before.
    assert.strictEqual(action(undefined, routine({ pending: true })), "created");
    assert.strictEqual(action(routine(), routine({ pending: true })), "changed");
    const made = routineChatEvent(routine(), routine({ pending: true, created: "request-2" }));
    assert.strictEqual(made.action, "waiting");
    assert.strictEqual(made.requestId, "request-2");
  });
});
