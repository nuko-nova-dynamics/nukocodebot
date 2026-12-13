import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { NukoBotQuestion } from "./botChat.ts";
import { NukoBotGoal } from "./botGoals.ts";
import { NukoOpenWorkItem } from "./openWork.ts";
import { nukoWorkerReplyFields } from "./workerReplies.ts";

const decodeGoal = Schema.decodeUnknownSync(NukoBotGoal);
const encodeGoal = Schema.encodeSync(NukoBotGoal);
const decodeClosed = Schema.decodeSync(NukoBotQuestion.fields.closed);
const decodeClosedBy = Schema.decodeSync(NukoOpenWorkItem.fields.closedBy);
const decodeReplyOrigin = Schema.decodeSync(nukoWorkerReplyFields.nukoReplyOrigin);

// Values saved before the owner setting (event log, state files) say "julio" for the owner.
describe("stored owner values", () => {
  it("reads a goal set by the owner under the old value as set by the owner", () => {
    const stored = {
      id: "g1",
      text: "Ship it",
      priority: "normal",
      state: "open",
      setBy: "julio",
      createdAt: "2026-11-30T10:00:00.000Z",
      changedAt: "2026-11-30T10:00:00.000Z",
    };
    const goal = decodeGoal(stored);
    expect(goal.setBy).toBe("owner");
    expect(encodeGoal(goal).setBy).toBe("owner");
    expect(decodeGoal({ ...stored, setBy: "bot" }).setBy).toBe("bot");
    expect(() => decodeGoal({ ...stored, setBy: "alex" })).toThrow();
  });

  it("reads a card closed by the owner under the old value", () => {
    const closed = decodeClosed({ by: "julio" });
    expect(closed?.by).toBe("owner");
  });

  it("reads open work closed by the owner under the old value", () => {
    const closedBy = decodeClosedBy("julio");
    expect(closedBy).toBe("owner");
  });

  it("reads a worker reply the owner started under the old value", () => {
    const origin = decodeReplyOrigin("julio");
    expect(origin).toBe("owner");
  });
});
