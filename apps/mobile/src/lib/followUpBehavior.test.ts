import { describe, expect, it } from "vite-plus/test";

import { nukoFollowUpDispatchMode } from "./followUpBehavior";

describe("nukoFollowUpDispatchMode", () => {
  it("queues only what the user queued, also while a turn is starting", () => {
    expect(nukoFollowUpDispatchMode("steer", true)).toBe("auto");
    expect(nukoFollowUpDispatchMode("auto", true)).toBe("auto");
    expect(nukoFollowUpDispatchMode("queue", true)).toBe("queue");
    expect(nukoFollowUpDispatchMode("steer", false)).toBe("steer");
    expect(nukoFollowUpDispatchMode("auto", false)).toBeNull();
  });
});
