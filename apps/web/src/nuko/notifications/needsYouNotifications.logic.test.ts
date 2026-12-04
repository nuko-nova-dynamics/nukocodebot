import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  nukoApprovalRowsToAnnounce,
  nukoNewQuestionCards,
  nukoQuestionCardNotifyLevel,
} from "./needsYouNotifications.logic";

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

describe("new question cards", () => {
  const card = (questionId: string, createdAt: string) => ({
    threadId: ThreadId.make("bot"),
    count: 1,
    failed: 0,
    since: createdAt,
    newest: { questionId, question: `Card ${questionId}?`, createdAt },
  });

  // Codex round 1 on the rework: answering the newest card announced an older one as new.
  it("announces only a card newer than the newest seen", () => {
    const seen = new Map<string, string>();
    expect(nukoNewQuestionCards([card("b", "2026-12-03T11:00:00.000Z")], seen, true)).toEqual([]);
    // B answered: A, older, becomes the newest open card.
    expect(nukoNewQuestionCards([card("a", "2026-12-03T10:00:00.000Z")], seen, false)).toEqual([]);
    expect(
      nukoNewQuestionCards([card("c", "2026-12-03T12:00:00.000Z")], seen, false).map(
        (news) => news.card.questionId,
      ),
    ).toEqual(["c"]);
  });

  // Codex round 21: a card a nightly dream's wake asked was announced like any other.
  it("lists a card asked in a list-only turn instead of announcing it", () => {
    const newest = { questionId: "q", question: "Save it?", createdAt: "2026-12-03T12:00:00.000Z" };
    const now = Date.parse("2026-12-03T12:00:01.000Z");
    expect(nukoQuestionCardNotifyLevel(undefined, newest, now)).toBe("notify");
    expect(nukoQuestionCardNotifyLevel(undefined, { ...newest, listOnly: true }, now)).toBe("list");
  });
});
