import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildHomeFeed } from "./homeFeed.logic";

const HOME = EnvironmentId.make("home");

function shell(
  id: string,
  options: {
    readonly bot?: { readonly said?: string; readonly at?: string; readonly byUser?: boolean };
    readonly under?: string;
    readonly running?: string;
    readonly finishedAt?: string;
    readonly failed?: string;
    readonly createdAt?: string;
  } = {},
): EnvironmentThreadShell {
  const bot = options.bot;
  return {
    id: ThreadId.make(id),
    environmentId: HOME,
    title: `Title ${id}`,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    groupedUnderThreadId: options.under === undefined ? null : ThreadId.make(options.under),
    botConfig:
      bot === undefined
        ? null
        : {
            enabled: true,
            muteChildren: false,
            ...(bot.said === undefined
              ? {}
              : {
                  chatLine: {
                    at: bot.at ?? "2026-11-01T08:00:00.000Z",
                    text: bot.said,
                    byUser: bot.byUser ?? false,
                  },
                }),
          },
    settledOverride: null,
    archivedAt: null,
    createdAt: options.createdAt ?? "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingUserInputAt: null,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    latestRun:
      options.finishedAt === undefined && options.running === undefined
        ? null
        : {
            runId: `run-${id}`,
            status:
              options.failed !== undefined
                ? "failed"
                : options.running === undefined
                  ? "completed"
                  : "running",
            requestedAt: null,
            startedAt: options.running ?? null,
            completedAt: options.finishedAt ?? null,
            assistantMessageId: null,
          },
    runtime:
      options.failed !== undefined
        ? { status: "failed", lastError: options.failed }
        : options.running === undefined
          ? null
          : { status: "running", activeRunId: `run-${id}`, activityStartedAt: options.running },
    source: { pendingRuntimeRequest: null },
  } as unknown as EnvironmentThreadShell;
}

describe("Bot home's feed", () => {
  it("lists what the Bots said and what their workers did, newest first", () => {
    const groups = groupBots([
      shell("scout", { bot: { said: "The deploy is green.", at: "2026-11-01T10:00:00.000Z" } }),
      shell("done", { under: "scout", finishedAt: "2026-11-01T09:00:00.000Z" }),
      shell("busy", { under: "scout", running: "2026-11-01T11:00:00.000Z" }),
    ]);
    expect(buildHomeFeed(groups).map((event) => [event.kind, event.text])).toEqual([
      ["started", "Title busy"],
      ["message", "The deploy is green."],
      ["finished", "Title done"],
    ]);
  });

  it("says a worker failed, and why, instead of calling it finished", () => {
    const groups = groupBots([
      shell("scout", { bot: {} }),
      shell("broken", {
        under: "scout",
        finishedAt: "2026-11-01T09:00:00.000Z",
        failed: "The upload timed out.",
      }),
    ]);
    expect(
      buildHomeFeed(groups).map((event) => [event.kind, "reason" in event && event.reason]),
    ).toEqual([["failed", "The upload timed out."]]);
  });

  it("leaves out the user's own last line and caps the list", () => {
    const groups = groupBots([
      shell("scout", { bot: { said: "Ship it", byUser: true } }),
      ...Array.from({ length: 12 }, (_, index) =>
        shell(`w${index}`, {
          under: "scout",
          finishedAt: `2026-11-01T${String(10 + index).padStart(2, "0")}:00:00.000Z`,
        }),
      ),
    ]);
    const feed = buildHomeFeed(groups, 5);
    expect(feed.some((event) => event.kind === "message")).toBe(false);
    expect(feed.map((event) => event.text)).toEqual([
      "Title w11",
      "Title w10",
      "Title w9",
      "Title w8",
      "Title w7",
    ]);
  });
});
