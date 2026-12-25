import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  foldedWorkersSummary,
  groupBots,
  groupThreads,
  type GroupableThread,
  visibleWorkers,
  workerSurfaces,
} from "./threadGrouping.ts";

const environmentId = EnvironmentId.make("environment-1");

const thread = (
  id: string,
  o: {
    under?: string;
    working?: boolean;
    needsInput?: boolean;
    mutedBot?: boolean;
    environment?: string;
    settled?: boolean;
  } = {},
): GroupableThread => ({
  id: ThreadId.make(id),
  lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
  environmentId: o.environment === undefined ? environmentId : EnvironmentId.make(o.environment),
  groupedUnderThreadId: o.under === undefined ? null : ThreadId.make(o.under),
  botConfig: o.mutedBot === undefined ? null : { enabled: true, muteChildren: o.mutedBot },
  settledOverride: o.settled === true ? "settled" : null,
  hasPendingApprovals: false,
  hasPendingUserInput: o.needsInput === true,
  pendingSubagentRequest: null,
  runtime: o.working
    ? {
        status: "running",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: null,
        updatedAt: "2026-11-20T00:00:00.000Z",
      }
    : null,
});

const ids = (threads: ReadonlyArray<GroupableThread>) => threads.map((t) => t.id);

describe("groupThreads & folded workers", () => {
  it("nests workers under live leaders, keeps orphans/released/other-env listed, and tracks live state", () => {
    const grouped = groupThreads([
      thread("bot"),
      thread("a", { under: "bot" }),
      thread("orphan", { under: "archived-leader" }),
      thread("elsewhere", { under: "bot", environment: "environment-2" }),
      thread("nested", { under: "a" }),
      thread("settled-bot", { settled: true }),
      thread("released", { under: "settled-bot" }),
    ]);
    expect(ids(grouped.listed)).toEqual([
      "bot",
      "orphan",
      "elsewhere",
      "nested",
      "settled-bot",
      "released",
    ]);
    expect(ids(grouped.groupByLeaderKey.get("environment-1:bot")!.workers)).toEqual(["a"]);
    expect(grouped.groupByLeaderKey.get("environment-1:bot")!.live).toBe(false);
    expect(
      groupThreads([
        thread("bot"),
        thread("a", { under: "bot", working: true }),
      ]).groupByLeaderKey.get("environment-1:bot")!.live,
    ).toBe(true);
  });

  it("summarizes folded workers and keeps workers needing input visible", () => {
    const group = groupThreads([
      thread("bot", { mutedBot: true }),
      thread("idle", { under: "bot" }),
      thread("working", { under: "bot", working: true }),
      thread("asking", { under: "bot", needsInput: true }),
    ]).groupByLeaderKey.get("environment-1:bot")!;
    expect(foldedWorkersSummary(group)).toEqual({
      count: 3,
      statuses: ["needs-input", "working", "idle"],
      alwaysVisible: [group.workers[2]],
    });
    expect(ids(visibleWorkers(group, true))).toEqual(["asking"]);
    expect(ids(visibleWorkers(group, false))).toEqual(["idle", "working", "asking"]);
  });
});

describe("groupBots", () => {
  it("lists unarchived Bots oldest first and sorts their workers onto the board", () => {
    const at = (base: GroupableThread, createdAt: string, archived = false) => ({
      ...base,
      createdAt,
      archivedAt: archived ? createdAt : null,
    });
    const groups = groupBots([
      at(thread("newer-bot", { mutedBot: false }), "2026-11-02T00:00:00.000Z"),
      at(thread("bot", { mutedBot: false, settled: true }), "2026-11-01T00:00:00.000Z"),
      at(thread("archived-bot", { mutedBot: false }), "2026-11-01T00:00:00.000Z", true),
      at(thread("asking", { under: "bot", needsInput: true }), "2026-11-03T00:00:00.000Z"),
      at(
        { ...thread("approving", { under: "bot" }), hasPendingApprovals: true },
        "2026-11-03T00:00:00.000Z",
      ),
      at(thread("busy", { under: "bot", working: true }), "2026-11-03T00:00:00.000Z"),
      at(thread("finished", { under: "bot", settled: true }), "2026-11-03T00:00:00.000Z"),
      at(thread("gone", { under: "bot" }), "2026-11-03T00:00:00.000Z", true),
      at(thread("freed", { under: "archived-bot" }), "2026-11-03T00:00:00.000Z"),
      at(thread("plain"), "2026-11-03T00:00:00.000Z"),
    ]);
    expect(ids(groups.bots)).toEqual(["bot", "newer-bot"]);
    const board = groups.boardByBotKey.get("environment-1:bot")!;
    expect([ids(board.needsYou), ids(board.working), ids(board.done)]).toEqual([
      ["approving"],
      ["asking", "busy"],
      ["finished"],
    ]);
    expect([...groups.botAndWorkerKeys].toSorted()).toEqual(
      ["bot", "newer-bot", "asking", "approving", "busy", "finished", "gone"]
        .map((id) => `environment-1:${id}`)
        .toSorted(),
    );
    expect(workerSurfaces(thread("busy", { working: true }), { muted: true })).toBe(false);
    expect(workerSurfaces(thread("asking", { needsInput: true }), { muted: true })).toBe(true);
  });
});
