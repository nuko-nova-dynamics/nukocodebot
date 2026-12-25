import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "../state/models.ts";
import { groupBots } from "../state/threadGrouping.ts";
import type { DeskItem } from "./desk.ts";
import {
  homeDecisions,
  homeFailures,
  homeFinished,
  nukoHandledApproval,
  nukoOptionLabel,
  userWroteSinceFailure,
} from "./homeBrief.ts";

const shell = (id: string, extra: Record<string, unknown> = {}) =>
  ({
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("home"),
    title: id,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    groupedUnderThreadId: null,
    botConfig: null,
    archivedAt: null,
    settledOverride: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    lastVisitedAt: null,
    latestRun: null,
    runtime: null,
    ...extra,
  }) as unknown as EnvironmentThreadShell;

const ended = (id: string, status: string, completedAt: string, lastError: string | null = null) =>
  shell(id, {
    groupedUnderThreadId: "scout",
    latestRun: { status, completedAt },
    runtime: { status, lastError },
  });

const item = (id: string, kind: string, worker: EnvironmentThreadShell | null = null) =>
  ({
    key: id,
    kind,
    bot: shell(id),
    worker,
    since: id,
  }) as unknown as DeskItem<EnvironmentThreadShell>;

describe("Home's brief", () => {
  const groups = groupBots([
    shell("scout", { botConfig: { enabled: true, muteChildren: true } }),
    ended("broken", "failed", "2026-11-02T09:00:00.000Z", "Timed out."),
    ended("fresh", "completed", "2026-11-02T10:00:00.000Z"),
    ended("old", "completed", "2026-10-30T10:00:00.000Z"),
    ended("stopped", "cancelled", "2026-11-02T10:00:00.000Z"),
  ]);

  it("keeps what failed apart from what finished in the last day", () => {
    expect(homeFailures(groups).map(({ worker, reason }) => [worker.id, reason])).toEqual([
      ["broken", "Timed out."],
    ]);
    expect(
      homeFinished(groups, Date.parse("2026-11-02T12:00:00.000Z")).map(({ worker }) => worker.id),
    ).toEqual(["fresh"]);
  });

  it("names the worker whose approval the Bot handles, but not one that asks a question", () => {
    const worker = (title: string, hasPendingApprovals: boolean, hasPendingUserInput: boolean) => ({
      title,
      hasPendingApprovals,
      hasPendingUserInput,
    });
    const asks = worker("Pick a style", true, true);
    expect(nukoHandledApproval({ needsYou: [asks, worker("Migrate", true, false)] })).toBe(
      "Migrate",
    );
    expect(nukoHandledApproval({ needsYou: [asks] })).toBeNull();
  });

  it("drops a failure's card once the user has written to the Bot after it", () => {
    const failure = (latestUserAuthoredMessageAt: string | null) => ({
      bot: shell("scout", { latestUserMessageAt: null, latestUserAuthoredMessageAt }),
      at: "2026-11-02T09:00:00.000Z",
    });
    expect(userWroteSinceFailure(failure(null))).toBe(false);
    expect(userWroteSinceFailure(failure("2026-11-02T08:59:00.000Z"))).toBe(false);
    expect(userWroteSinceFailure(failure("2026-11-02T09:01:00.000Z"))).toBe(true);
  });

  it("keeps a failure's card when only automated messages reached a Bot the user never wrote to", () => {
    const bot = shell("scout", { latestUserMessageAt: "2026-11-02T09:05:00.000Z" });
    const at = "2026-11-02T09:00:00.000Z";
    const never = { ...bot, latestUserAuthoredMessageAt: null };
    expect(userWroteSinceFailure({ bot: never, at })).toBe(false);
    expect(userWroteSinceFailure({ bot, at })).toBe(true);
  });

  it("asks what holds up a worker first, leaves out messages, and sends a skipped one last", () => {
    const queue = [
      item("question", "question"),
      item("news", "message"),
      item("approval", "approval", shell("w")),
    ];
    expect(homeDecisions(queue, []).map(({ key }) => key)).toEqual(["approval", "question"]);
    expect(homeDecisions(queue, ["item:approval"]).map(({ key }) => key)).toEqual([
      "question",
      "approval",
    ]);
  });

  it("reads a Bot's recommendation only when it says so", () => {
    expect(nukoOptionLabel("Send them in parts (Recommended)")).toEqual({
      text: "Send them in parts",
      recommended: true,
    });
    expect(nukoOptionLabel("Recommended plan")).toEqual({
      text: "Recommended plan",
      recommended: false,
    });
  });
});
