import type { NukoNeedsYouItem } from "@t3tools/client-runtime/nuko/bot-chain";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { heldApproval, heldInRow, holdDecision, keepOpenRow, openedInRow } from "./heldDecision";

type Item = NukoNeedsYouItem<EnvironmentThreadShell>;

const environmentId = EnvironmentId.make("home");
const older = RuntimeRequestId.make("request-older");
const newer = RuntimeRequestId.make("request-newer");
const migrate = { requestId: older, detail: "Migrate the staging database" };
const erase = { requestId: newer, detail: "Delete the old snapshots" };

const thread = (id: string, newest: RuntimeRequestId | null) =>
  ({
    id: ThreadId.make(id),
    environmentId,
    source: { pendingRuntimeRequest: newest === null ? null : { id: newest } },
  }) as unknown as EnvironmentThreadShell;

const waiting = (newest: RuntimeRequestId, over: Partial<Item> = {}): Item => ({
  key: "worker",
  bot: thread("bot", null),
  worker: thread("worker", newest),
  kind: "approval",
  since: "2026-12-22T08:00:00.000Z",
  ...over,
});

describe("a decision held in its row", () => {
  it("is the request the notification named, not the thread's newest one", () => {
    const { request } = holdDecision(waiting(newer, { requestId: older }));
    expect(request).toEqual({
      thread: { environmentId, threadId: ThreadId.make("worker") },
      requestId: older,
    });
    expect(heldApproval(request!, { approvals: [erase, migrate], userInputs: [] })).toBe(migrate);
  });

  it("is not answered here when this phone does not hold the thread that waits", () => {
    const work = {
      id: "work",
      title: "Release",
      thread: { environmentId: EnvironmentId.make("mac"), threadId: ThreadId.make("worker") },
    };
    const unreached = waiting(newer, { requestId: older, worker: null, work });
    expect(holdDecision(unreached).request).toBeNull();
  });

  it("is gone once answered, and never becomes the next request", () => {
    const { request } = holdDecision(waiting(newer, { requestId: older }));
    expect(heldApproval(request!, { approvals: [erase], userInputs: [] })).toBe("gone");
    expect(heldApproval(request!, { approvals: [erase], userInputs: [migrate] })).toBe("prompt");
    expect(heldApproval(request!, null)).toBe("loading");
  });

  it("stays when a newer request takes the row, which is offered apart", () => {
    const opened = holdDecision(waiting(older));
    const row = heldInRow(opened, waiting(newer));
    expect(row.shown).toBe(opened);
    expect(row.newer?.request?.requestId).toBe(newer);
    expect(heldInRow(opened, waiting(older)).newer).toBeNull();
  });

  it("stays when a newer question of the same Bot takes the row", () => {
    const question = (questionId: string) =>
      waiting(older, { kind: "question", worker: null, questionId });
    const opened = holdDecision(question("draft-being-edited"));
    const row = heldInRow(opened, question("asked-later"));
    expect(row.shown.item.questionId).toBe("draft-being-edited");
    expect(row.newer?.item.questionId).toBe("asked-later");
  });

  it("lets go when the row comes to stand for something answered elsewhere", () => {
    const opened = holdDecision(waiting(older));
    const step = waiting(older, { kind: "action", waitingOn: "Sign in to the bank" });
    expect(openedInRow(opened, step, false)).toBeNull();
  });

  it("settles after one step, also for a question opened from its notification", () => {
    const fromNotification = waiting(older, { kind: "question" });
    expect(openedInRow(null, fromNotification, true)).toBeNull();
    const opened = openedInRow(null, waiting(older), true);
    expect(openedInRow(opened, waiting(older), true)).toBe(opened);
    expect(openedInRow(opened, waiting(newer), false)).toBe(opened);
  });
});

describe("the open row", () => {
  it("never becomes the next request once its own is answered", () => {
    const first = keepOpenRow("first", ["migrate", "refund"]);
    expect(first).toEqual({ key: "migrate" });
    expect(keepOpenRow(first, ["refund"])).toBe("none");
    expect(keepOpenRow("none", ["refund", "newer"])).toBe("none");
  });

  it("stays on its own row when a newer request comes in above it", () => {
    const open = { key: "migrate" };
    expect(keepOpenRow(open, ["newer", "migrate"])).toBe(open);
    expect(keepOpenRow("first", [])).toBe("first");
  });
});
