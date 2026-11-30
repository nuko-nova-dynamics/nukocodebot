import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { nukoBotMarkUnreadAfter } from "./botMarkUnread.ts";

describe("nukoBotMarkUnreadAfter", () => {
  it("marks a Bot unread against its last message, not its later silent runs", () => {
    const after = nukoBotMarkUnreadAfter({
      lineage: { parentThreadId: null },
      botConfig: { messagedAt: "2026-11-29T08:00:00.000Z" },
    });
    expect(after === null ? null : DateTime.formatIso(after)).toBe("2026-11-29T08:00:00.000Z");
    expect(nukoBotMarkUnreadAfter({ lineage: { parentThreadId: null }, botConfig: {} })).toBeNull();
    expect(
      nukoBotMarkUnreadAfter({ lineage: { parentThreadId: null }, botConfig: null }),
    ).toBeNull();
  });
});
