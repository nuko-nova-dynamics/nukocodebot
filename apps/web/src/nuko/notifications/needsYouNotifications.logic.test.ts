import { describe, expect, it } from "vite-plus/test";

import { nukoApprovalRowsToAnnounce } from "./needsYouNotifications.logic";

const startedAt = Date.parse("2026-11-28T17:00:00.000Z");
const row = (key: string, surfacedAt: number, extra: { routine?: boolean } = {}) => ({
  key,
  since: new Date(surfacedAt).toISOString(),
  surfacedAt,
  bot: { botConfig: {} },
  routine: extra.routine === true,
});
const announce = (rows: ReadonlyArray<ReturnType<typeof row>>, announced = new Set<string>()) =>
  nukoApprovalRowsToAnnounce(rows, {
    announced,
    startedAt,
    now: startedAt + 60_000,
    isRoutineRun: (candidate) => candidate.routine,
  }).map((candidate) => candidate.key);

describe("nukoApprovalRowsToAnnounce", () => {
  it("never alerts for a routine's run: its Bot tells Julio", () => {
    expect(announce([row("routine-run:req-1", startedAt + 1, { routine: true })])).toEqual([]);
  });

  it("alerts once per request, and not for one that surfaced before the app started", () => {
    const announced = new Set<string>();
    // An app's approval surfaced the moment it came, before this reload.
    expect(announce([row("worker:app-req", startedAt - 30_000)], announced)).toEqual([]);
    expect(announce([row("worker:req-2", startedAt + 1)], announced)).toEqual(["worker:req-2"]);
    // The row goes and comes back: no second alert.
    expect(announce([], announced)).toEqual([]);
    expect(announce([row("worker:req-2", startedAt + 1)], announced)).toEqual([]);
  });
});
