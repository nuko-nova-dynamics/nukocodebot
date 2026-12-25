export interface SettlementPullRequestInfo {
  readonly url: string;
  readonly state: "open" | "closed" | "merged" | "unknown";
  readonly mergedAt: string | null;
  readonly closedAt: string | null;
  readonly watched: boolean;
}

export type SettlementDeliveryKind = "open_work" | "routine" | "launch" | "none";

export interface BotWorkerSettlementCandidate {
  readonly machine: string;
  readonly environmentId: string | null;
  readonly threadId: string;
  readonly title: string;
  readonly isBot: boolean;
  readonly createdBy: string | null;
  readonly creationSource: string | null;
  readonly relationshipToParent: string | null;
  /** The Bot threadId that owns this worker or routine run (null if unknown or user-owned). */
  readonly ownerBotThreadId: string | null;
  readonly settled: boolean;
  readonly archived: boolean;
  readonly deleted: boolean;
  readonly pinned: boolean;
  readonly snoozedUntil: string | null;
  readonly autoSettleDisabled: boolean;
  readonly activeRunId: string | null;
  readonly latestRunId: string | null;
  readonly latestRunStatus: string | null;
  /** Completion time (ISO) of the latest run (including `/compact`). */
  readonly latestRunCompletedAt: string | null;
  /** Completion time (ISO) of the latest substantive (non-`/compact`, non-auto-reply-ack) run. */
  readonly substantiveCompletedAt: string | null;
  readonly pendingRequestCount: number;
  readonly pendingGuestMessageCount: number;
  readonly hasOpenBotQuestion: boolean;
  readonly hasPendingBackgroundTasks: boolean;
  readonly blockedOnThreadWait: boolean;
  readonly hasHeldEnd: boolean;
  readonly hasPendingBotWait: boolean;
  readonly hasPendingReminder: boolean;
  /** True if a human posted to this thread after launch or after the last report. */
  readonly hasHumanFollowUp: boolean;
  readonly pullRequests: ReadonlyArray<SettlementPullRequestInfo>;
  readonly deliveryKind: SettlementDeliveryKind;
  /** True once the final report was delivered to the owner Bot (openWork reported/closed, or routine settled+handled/nothing). */
  readonly reportDeliveredToBot: boolean;
  /** When the final report was delivered to the owner Bot (ISO), if known. */
  readonly deliveredAt: string | null;
  readonly routineResultKind: string | null;
  readonly routineHandedOff: boolean;
  /** Last substantive assistant message text (skipping `/compact` and auto-reply acks). */
  readonly finalReportText: string;
  readonly unclearFollowUp?: boolean | undefined;
  readonly updatedAt?: string | null | undefined;
  readonly messageCount?: number | undefined;
}

export interface SettlementTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
}

export type SettlementDecision =
  | {
      readonly action: "settle";
      readonly tier: 0 | 1;
      readonly reason: string;
      readonly modelUsed?: string | undefined;
      readonly usedFailover?: boolean | undefined;
      readonly tokens?: SettlementTokenUsage | undefined;
    }
  | {
      readonly action: "leave";
      readonly tier: 0 | 1;
      readonly reason: string;
      readonly modelUsed?: string | undefined;
      readonly usedFailover?: boolean | undefined;
      readonly tokens?: SettlementTokenUsage | undefined;
    }
  | {
      readonly action: "gray";
      readonly tier: 0;
      readonly reason: string;
      readonly matchedSignal: string;
    };
