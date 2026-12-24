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

const resultsInRun = (check: ReportedCheck, checks: ReadonlyArray<ReportedCheck>): number =>
  checks.filter(
    ({ name, outcome, run }) =>
      name === check.name &&
      run?.workflow === check.run?.workflow &&
      run?.event === check.run?.event &&
      run?.number === check.run?.number &&
      !NOT_A_RESULT.has(outcome.toLowerCase()),
  ).length;

const startedAfter = (newer: ReportedCheck, older: ReportedCheck): boolean =>
  older.run?.attempt === 1 ||
  (older.completedAt !== undefined &&
    newer.createdAt !== undefined &&
    older.completedAt <= newer.createdAt);

const replaces = (newer: ReportedCheck, older: ReportedCheck): boolean =>
  newer.name === older.name &&
  newer.run !== undefined &&
  older.run !== undefined &&
  newer.run.event === "pull_request" &&
  older.run.event === "pull_request" &&
  newer.run.workflow === older.run.workflow &&
  newer.run.number > older.run.number &&
  !NOT_A_RESULT.has(newer.outcome.toLowerCase()) &&
  startedAfter(newer, older);

const isCancelled = ({ outcome }: ReportedCheck) => outcome.toLowerCase() === "cancelled";
const isResult = ({ outcome }: ReportedCheck) => !NOT_A_RESULT.has(outcome.toLowerCase());

const isOfReplacedRun = (older: ReportedCheck, checks: ReadonlyArray<ReportedCheck>): boolean => {
  const olderRun = older.run;
  if (olderRun === undefined || olderRun.event !== "pull_request" || !isCancelled(older))
    return false;
  const ofWorkflow = checks.filter(
    ({ run }) => run?.workflow === olderRun.workflow && run.event === olderRun.event,
  );
  const jobsOf = (number: number) => ofWorkflow.filter(({ run }) => run?.number === number);
  const finished = jobsOf(olderRun.number).filter((job) => isResult(job) && !isCancelled(job));
  const newerRuns = new Set(
    ofWorkflow.flatMap(({ run }) =>
      run !== undefined && run.number > olderRun.number ? [run.number] : [],
    ),
  );
  const resultsNamed = (jobs: ReadonlyArray<ReportedCheck>, name: string) =>
    jobs.filter((job) => job.name === name && isResult(job)).length;
  return [...newerRuns].some((number) => {
    const jobs = jobsOf(number);
    const results = jobs.filter(isResult);
    return (
      results.length > 0 &&
      !jobs.some(isCancelled) &&
      results.every((newer) => startedAfter(newer, older)) &&
      finished.every(
        ({ name }) => resultsNamed(jobs, name) >= resultsNamed(jobsOf(olderRun.number), name),
      )
    );
  });
};

export const newestChecks = <Check extends ReportedCheck>(
  checks: ReadonlyArray<Check>,
): ReadonlyArray<Check> =>
  checks.filter(
    (older) =>
      !isOfReplacedRun(older, checks) &&
      (resultsInRun(older, checks) > 1 ||
        !checks.some((newer) => replaces(newer, older) && resultsInRun(newer, checks) === 1)),
  );
