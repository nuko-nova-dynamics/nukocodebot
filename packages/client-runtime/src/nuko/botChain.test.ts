import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "../state/models.ts";
import { groupBots } from "../state/threadGrouping.ts";
import { nukoBotTreeOf, nukoNeedsYou } from "./botChain.ts";

function shell(
  id: string,
  options: {
    readonly environment?: string;
    readonly bot?: { readonly reportsTo?: string; readonly chief?: true };
    readonly under?: string;
    readonly approval?: boolean;
    readonly question?: boolean;
    readonly guests?: number;
    /** When its pending request arrived. */
    readonly requestedAt?: string;
    readonly updatedAt?: string;
    readonly messagedAt?: string;
    readonly lastVisitedAt?: string | null;
  } = {},
): EnvironmentThreadShell {
  const pending = options.approval === true || options.question === true;
  return {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make(options.environment ?? "home"),
    title: id,
    groupedUnderThreadId: options.under === undefined ? null : ThreadId.make(options.under),
    botConfig:
      options.bot === undefined
        ? null
        : {
            enabled: true,
            muteChildren: false,
            ...(options.messagedAt === undefined ? {} : { messagedAt: options.messagedAt }),
            ...(options.bot.chief === true ? { chief: true } : {}),
            ...(options.bot.reportsTo === undefined
              ? {}
              : { reportsTo: ThreadId.make(options.bot.reportsTo) }),
          },
    settledOverride: null,
    archivedAt: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: options.updatedAt ?? "2026-11-01T00:00:00.000Z",
    hasPendingApprovals: options.approval === true,
    hasPendingUserInput: options.question === true,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: options.guests ?? 0,
    lastVisitedAt:
      options.lastVisitedAt === undefined ? "2026-11-01T12:00:00.000Z" : options.lastVisitedAt,
    runtime: null,
    source: {
      pendingRuntimeRequest: pending
        ? {
            kind: options.approval === true ? "command" : "user_input",
            createdAt: DateTime.makeUnsafe(options.requestedAt ?? "2026-11-01T00:00:00.000Z"),
          }
        : null,
    },
  } as unknown as EnvironmentThreadShell;
}

const order = (bots: ReadonlyArray<EnvironmentThreadShell>) =>
  nukoBotTreeOf(bots).map(({ bot, depth }) => [bot.id, depth]);

describe("nukoBotTreeOf", () => {
  it("keeps the given order when no Bot reports to another", () => {
    expect(
      order([
        shell("b", { bot: {} }),
        shell("v", { bot: {}, environment: "vps" }),
        shell("a", { bot: {} }),
      ]),
    ).toEqual([
      ["b", 0],
      ["v", 0],
      ["a", 0],
    ]);
  });

  it("nests each Bot under its manager on its own machine", () => {
    expect(
      order([
        shell("ada", { bot: { reportsTo: "nico" } }),
        shell("far", { bot: {}, environment: "vps" }),
        shell("nico", { bot: { chief: true } }),
      ]),
    ).toEqual([
      ["far", 0],
      ["nico", 0],
      ["ada", 1],
    ]);
  });
});

describe("nukoNeedsYou", () => {
  it("lists what waits on the user across Bots, by when it arrived, naming each Bot", () => {
    const groups = groupBots([
      shell("nico", {
        bot: { chief: true },
        question: true,
        requestedAt: "2026-11-02T00:00:00.000Z",
        updatedAt: "2026-11-09T00:00:00.000Z",
      }),
      shell("ada", { bot: { reportsTo: "nico" } }),
      // Never opened: its first message is unread.
      shell("bea", { bot: {}, messagedAt: "2026-11-05T00:00:00.000Z", lastVisitedAt: null }),
      shell("old-news", { bot: {}, messagedAt: "2026-11-01T06:00:00.000Z" }),
      shell("fix-login", {
        under: "ada",
        approval: true,
        requestedAt: "2026-11-03T00:00:00.000Z",
        updatedAt: "2026-11-10T00:00:00.000Z",
      }),
      shell("guest-chat", { under: "ada", guests: 1, updatedAt: "2026-11-04T00:00:00.000Z" }),
      // A worker's question is its Bot's to answer.
      shell("pick-fixture", {
        under: "ada",
        question: true,
        requestedAt: "2026-11-06T00:00:00.000Z",
      }),
    ]);
    expect(
      nukoNeedsYou(groups).map((item) => [item.bot.id, item.worker?.id ?? null, item.kind]),
    ).toEqual([
      ["bea", null, "message"],
      ["ada", "guest-chat", "guest"],
      ["ada", "fix-login", "approval"],
      ["nico", null, "question"],
    ]);
  });
});
