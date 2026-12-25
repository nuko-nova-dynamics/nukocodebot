import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NukoNotifyKind } from "@t3tools/contracts/nuko/notifications";
import type {
  NukoDesktopPresenceClient,
  NukoDesktopPresenceInput,
} from "@t3tools/contracts/nuko/push";

/** How long a desktop/web presence heartbeat stays active before auto-expiring on silence. */
export const NUKO_DESKTOP_PRESENCE_TTL_MS = 90_000;

/** Cap tracked viewers so stale or misbehaving clients cannot grow memory unboundedly. */
const MAX_DESKTOP_PRESENCE_VIEWERS = 256;

interface ViewerEntry {
  readonly botThreadId: ThreadId;
  readonly client: NukoDesktopPresenceClient;
  readonly expiresAtMs: number;
}

export interface DesktopPresenceTracker {
  readonly set: (viewerId: string, input: NukoDesktopPresenceInput, nowMs: number) => void;
  readonly clear: (viewerId: string) => void;
  readonly isActive: (botThreadId: ThreadId, nowMs: number) => boolean;
}

/**
 * Tracks which Bot chat each connected desktop/web viewer is actively looking at.
 * Keyed per WebSocket connection (`viewerId`) so multiple tabs sharing one auth session do not
 * clobber each other, and bounded by both TTL and viewer count.
 */
export function createDesktopPresenceTracker(
  ttlMs: number = NUKO_DESKTOP_PRESENCE_TTL_MS,
): DesktopPresenceTracker {
  const entries = new Map<string, ViewerEntry>();

  const prune = (nowMs: number) => {
    for (const [viewerId, entry] of entries) {
      if (entry.expiresAtMs <= nowMs) entries.delete(viewerId);
    }
  };

  return {
    set(viewerId, input, nowMs) {
      prune(nowMs);
      entries.delete(viewerId);
      if (input.threadId === null) return;
      if (entries.size >= MAX_DESKTOP_PRESENCE_VIEWERS) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.set(viewerId, {
        botThreadId: input.threadId,
        client: input.client,
        expiresAtMs: nowMs + ttlMs,
      });
    },
    clear(viewerId) {
      entries.delete(viewerId);
    },
    isActive(botThreadId, nowMs) {
      prune(nowMs);
      for (const entry of entries.values()) {
        if (entry.botThreadId === botThreadId) return true;
      }
      return false;
    },
  };
}

/**
 * Only non-urgent ordinary Bot messages downgrade to silent background pushes while the owner is
 * actively viewing that Bot on desktop/web. Urgent messages, failed-night alerts, and pending
 * approvals/questions/routine decisions still alert normally.
 */
export function shouldSuppressForDesktopActive(item: {
  readonly kind: NukoNotifyKind;
  readonly priority?: "reply" | "urgent" | undefined;
}): boolean {
  return item.kind === "message" && item.priority !== "urgent";
}
