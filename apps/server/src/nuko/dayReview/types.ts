/** Shapes shared by the nightly day review's collector, findings, model pass and store. */

export type DayReviewSeverity = 1 | 2 | 3;

export interface DayReviewPullRequest {
  readonly url: string;
  readonly number: number | null;
  readonly state: "open" | "closed" | "merged" | "unknown";
  readonly watched: boolean;
  /** nuko: When it merged or closed, from its synced snapshot; absent when unknown. */
  readonly resolvedAt?: string | null | undefined;
}

/** One routine or heartbeat run that started in the window. */
export interface DayReviewRoutineRun {
  readonly taskId: string;
  readonly title: string;
  readonly kind: string;
  readonly state: string;
  readonly resultKind: string | null;
  readonly skipReason: string | null;
  readonly startedAt: string;
  readonly threadId: string | null;
}

/** One thread that finished or changed in the window, already masked and truncated. */
export interface DayReviewThread {
  readonly machine: string;
  readonly environmentId: string | null;
  readonly threadId: string;
  readonly title: string;
  readonly isBot: boolean;
  /** "bot" when a Bot started it, "user" when a person did, "routine" for a scheduled run. */
  readonly launchedBy: "bot" | "user" | "routine" | "unknown";
  readonly launcherBotThreadId: string | null;
  readonly launcherBotName: string | null;
  readonly instanceId: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  /** Status of the thread's latest run; null when it has none. */
  readonly runStatus: string | null;
  readonly settled: boolean;
  readonly archived: boolean;
  readonly pullRequests: ReadonlyArray<DayReviewPullRequest>;
  /** First user message, masked and truncated. */
  readonly brief: string;
  /** Last answer, masked and truncated. */
  readonly finalReport: string;
  /** the owner's own attested messages inside the thread after its brief, masked and truncated. */
  readonly ownerMessages: ReadonlyArray<string>;
  readonly isCodexReview: boolean;
  /** Raw (unmasked) texts never leave the collector; this flags that one held a secret. */
  readonly secretsMasked: boolean;
}

/** A resource kind the review looked for after a worker ended, or could not. */
export interface DayReviewLeftoverCheck {
  readonly source: string;
  readonly checked: boolean;
  readonly reason?: string | undefined;
  readonly deadlineReached?: true | undefined;
}

export interface DayReviewLeftover {
  readonly source: string;
  readonly threadId: string;
  readonly detail: string;
}

export interface DayReviewMachine {
  readonly machine: string;
  readonly environmentId: string | null;
  readonly reachable: boolean;
  readonly error: string | null;
  readonly threads: ReadonlyArray<DayReviewThread>;
  readonly routineRuns: ReadonlyArray<DayReviewRoutineRun>;
  readonly leftovers: ReadonlyArray<DayReviewLeftover>;
  readonly leftoverChecks: ReadonlyArray<DayReviewLeftoverCheck>;
}

export interface DayReviewCollection {
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly machines: ReadonlyArray<DayReviewMachine>;
  /** The previous day review's failure, reported by this one. */
  readonly previousFailure: string | null;
}

export interface DayReviewWorkerThread {
  readonly machine: string;
  readonly threadId: string;
  readonly title: string;
  readonly isBot: boolean;
  readonly launchedBy: DayReviewThread["launchedBy"];
  readonly instanceId: string | null;
  readonly model: string | null;
  readonly effort: string | null;
}

export interface DayReviewFinding {
  readonly kind: string;
  readonly severity: DayReviewSeverity;
  readonly machine: string;
  readonly threadId: string | null;
  readonly threadTitle: string | null;
  readonly evidence: string;
  readonly suggestedAction: string;
  readonly source: "mechanical" | "model";
  /** Stable per (kind, machine, thread): the RSI dedupe key within one occurrence. */
  readonly fingerprint: string;
  readonly threadIds?: ReadonlyArray<string | null> | undefined;
  readonly threadTitles?: ReadonlyArray<string | null> | undefined;
  readonly ownerBotThreadId?: string | undefined;
}

export interface DayReviewCall {
  readonly chunk: number;
  readonly machine: string;
  readonly instanceId: string;
  readonly model: string;
  readonly variant: string | null;
  readonly fallback: boolean;
  readonly inputChars: number;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly costUsd: number | null;
  readonly durationMs: number;
  readonly findings: number;
  readonly error: string | null;
}

export type DayReviewStatus = "completed" | "partial" | "failed" | "timed_out";

export interface DayReviewMachineCount {
  readonly machine: string;
  readonly reachable: boolean;
  readonly threads: number;
  readonly findings: number;
}

/**
 * nuko: A pull request the review saw merge or close in its window. The nightly memory cleanup
 * reads these to remove pending status lines that name the PR canonically (`owner/repo#N` or its
 * URL) and were saved before it settled.
 */
export interface DayReviewResolved {
  readonly kind: "pr_merged" | "pr_closed";
  readonly machine: string;
  readonly threadId: string | null;
  /** The thread's title, already masked. */
  readonly title: string | null;
  readonly number: number | null;
  /** `owner/repo` of a GitHub PR. */
  readonly repo: string | null;
  readonly url: string | null;
  /** When it merged or closed, ISO; null when the snapshot did not say. */
  readonly resolvedAt: string | null;
}

export interface DayReviewRecord {
  readonly occurrenceId: string;
  readonly taskId: string;
  readonly botThreadId: string;
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly status: DayReviewStatus;
  readonly error: string | null;
  readonly findings: ReadonlyArray<DayReviewFinding>;
  readonly calls: ReadonlyArray<DayReviewCall>;
  readonly machines: ReadonlyArray<DayReviewMachineCount>;
  readonly notChecked: ReadonlyArray<string>;
  /** Absent on records saved before the nightly memory cleanup. */
  readonly resolved?: ReadonlyArray<DayReviewResolved>;
  readonly workers?: ReadonlyArray<DayReviewWorkerThread>;
}
