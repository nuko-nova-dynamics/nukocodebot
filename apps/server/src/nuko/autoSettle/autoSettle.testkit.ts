import type { BotWorkerSettlementCandidate } from "./types.ts";

/** A Bot worker that finished, reported to its Bot and went quiet, with its pull request merged. */
export const BOT_A = "bot-nico";
export const BOT_B = "bot-church";
export const NOW_MS = Date.parse("2026-12-11T01:30:00.000Z");

export const baseCandidate = (
  overrides: Partial<BotWorkerSettlementCandidate> = {},
): BotWorkerSettlementCandidate => ({
  machine: "home-server",
  environmentId: "env-home",
  threadId: "mcp:launch:worker-1",
  title: "Fix feature",
  isBot: false,
  createdBy: "agent",
  creationSource: "mcp",
  relationshipToParent: null,
  ownerBotThreadId: BOT_A,
  settled: false,
  archived: false,
  deleted: false,
  pinned: false,
  snoozedUntil: null,
  autoSettleDisabled: false,
  activeRunId: null,
  latestRunId: "run-1",
  latestRunStatus: "completed",
  latestRunCompletedAt: "2026-12-11T01:00:00.000Z",
  substantiveCompletedAt: "2026-12-11T01:00:00.000Z",
  pendingRequestCount: 0,
  pendingGuestMessageCount: 0,
  hasOpenBotQuestion: false,
  hasPendingBackgroundTasks: false,
  blockedOnThreadWait: false,
  hasHeldEnd: false,
  hasPendingBotWait: false,
  hasPendingReminder: false,
  hasHumanFollowUp: false,
  pullRequests: [
    {
      url: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/701",
      state: "merged",
      mergedAt: "2026-12-11T00:55:00.000Z",
      closedAt: "2026-12-11T00:55:00.000Z",
      watched: false,
    },
  ],
  deliveryKind: "open_work",
  reportDeliveredToBot: true,
  deliveredAt: "2026-12-11T01:01:00.000Z",
  routineResultKind: null,
  routineHandedOff: false,
  finalReportText: "PR #701 is merged and all checks passed.",
  ...overrides,
});
