import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  createDesktopPresenceTracker,
  NUKO_DESKTOP_PRESENCE_TTL_MS,
  shouldSuppressForDesktopActive,
} from "./desktopPresence.ts";

describe("desktopPresence", () => {
  const botA = ThreadId.make("bot-a");
  const botB = ThreadId.make("bot-b");

  it("tracks active viewers per connection with TTL expiry, refresh, and explicit clear", () => {
    const tracker = createDesktopPresenceTracker(10_000);
    expect(NUKO_DESKTOP_PRESENCE_TTL_MS).toBe(90_000);
    expect(tracker.isActive(botA, 1_000)).toBe(false);

    tracker.set("session-1:1", { threadId: botA, client: "desktop" }, 1_000);
    expect(tracker.isActive(botA, 1_000)).toBe(true);
    expect(tracker.isActive(botB, 1_000)).toBe(false);
    expect(tracker.isActive(botA, 10_999)).toBe(true);

    // Refresh extends the deadline.
    tracker.set("session-1:1", { threadId: botA, client: "desktop" }, 9_000);
    expect(tracker.isActive(botA, 15_000)).toBe(true);
    expect(tracker.isActive(botA, 19_000)).toBe(false);

    // Explicit null clears immediately.
    tracker.set("session-1:1", { threadId: botA, client: "web" }, 20_000);
    expect(tracker.isActive(botA, 20_000)).toBe(true);
    tracker.set("session-1:1", { threadId: null, client: "web" }, 20_500);
    expect(tracker.isActive(botA, 20_500)).toBe(false);
  });

  it("isolates multiple tabs sharing one auth session and bounds viewer count", () => {
    const tracker = createDesktopPresenceTracker(10_000);
    tracker.set("session-1:1", { threadId: botA, client: "web" }, 1_000);
    tracker.set("session-1:2", { threadId: botB, client: "web" }, 1_000);

    // Closing tab 2 must not drop tab 1's active Bot.
    tracker.clear("session-1:2");
    expect(tracker.isActive(botA, 1_500)).toBe(true);
    expect(tracker.isActive(botB, 1_500)).toBe(false);

    // Viewer map stays bounded by evicting the oldest entries past 256 viewers.
    for (let i = 0; i < 300; i += 1) {
      tracker.set(`viewer-${i}`, { threadId: ThreadId.make(`bot-${i}`), client: "web" }, 2_000 + i);
    }
    expect(tracker.isActive(ThreadId.make("bot-0"), 2_500)).toBe(false);
    expect(tracker.isActive(ThreadId.make("bot-299"), 2_500)).toBe(true);
  });

  it("downgrades only non-urgent ordinary messages when desktop is active", () => {
    expect(shouldSuppressForDesktopActive({ kind: "message" })).toBe(true);
    expect(shouldSuppressForDesktopActive({ kind: "message", priority: "reply" })).toBe(true);
    expect(shouldSuppressForDesktopActive({ kind: "message", priority: "urgent" })).toBe(false);
    expect(shouldSuppressForDesktopActive({ kind: "failedNight" })).toBe(false);
    expect(shouldSuppressForDesktopActive({ kind: "approval" })).toBe(false);
    expect(shouldSuppressForDesktopActive({ kind: "question" })).toBe(false);
    expect(shouldSuppressForDesktopActive({ kind: "routine" })).toBe(false);
  });
});
