import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "../state/models.ts";
import type { DeskItem } from "./desk.ts";
import { homeDecisions, nukoHandledApproval, nukoOptionLabel } from "./homeBrief.ts";

const shell = (id: string) =>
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
  }) as unknown as EnvironmentThreadShell;

const item = (id: string, kind: string, worker: EnvironmentThreadShell | null = null) =>
  ({
    key: id,
    kind,
    bot: shell(id),
    worker,
    since: id,
  }) as unknown as DeskItem<EnvironmentThreadShell>;

describe("Home's brief", () => {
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
