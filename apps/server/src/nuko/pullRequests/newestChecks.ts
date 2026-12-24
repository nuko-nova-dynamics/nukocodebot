export interface ReportedCheck {
  readonly name: string;
  readonly outcome: string;
  readonly createdAt?: string;
  readonly completedAt?: string;
  readonly run?: {
    readonly workflow: string;
    readonly event: string;
    readonly number: number;
    readonly attempt: number;
  };
}

const NOT_A_RESULT = new Set(["skipped", "neutral"]);

const replaces = (newer: ReportedCheck, older: ReportedCheck): boolean =>
  newer.name === older.name &&
  newer.run !== undefined &&
  older.run !== undefined &&
  newer.run.event === "pull_request" &&
  older.run.event === "pull_request" &&
  newer.run.workflow === older.run.workflow &&
  newer.run.number > older.run.number &&
  !NOT_A_RESULT.has(newer.outcome.toLowerCase()) &&
  (older.run.attempt === 1 ||
    (older.completedAt !== undefined &&
      newer.createdAt !== undefined &&
      older.completedAt <= newer.createdAt));

export const newestChecks = <Check extends ReportedCheck>(
  checks: ReadonlyArray<Check>,
): ReadonlyArray<Check> =>
  checks.filter((older) => !checks.some((newer) => replaces(newer, older)));
