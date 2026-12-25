export type Dice = readonly [number, number, number];

export interface DayStep {
  readonly kind: StepKind;
  readonly dice: Dice;
  readonly choices?: ReadonlyArray<string>;
}

const EVERY_DAY = {
  owner: 3,
  routine: 1.5,
  ask: 3,
  finish: 8,
  delegate: 1,
  bgLaunch: 1.5,
  bgReport: 1.5,
  childFinish: 2,
  watch: 1,
  restart: 0.5,
  advance: 1.5,
  cardAsk: 2,
  cardAnswer: 2,
  workerWrite: 3,
  workerTask: 0.7,
  compact: 1.5,
  pullRequest: 0.7,
  command: 0.4,
  routineUpdate: 0.8,
  checkBack: 0.8,
  burst: 0.7,
};
const WITH_STOPS = { ...EVERY_DAY, ownerStop: 1.5, botStop: 2.5, openRestart: 1.2 };
const WORKERS = {
  owner: 3,
  routine: 0.8,
  ask: 1,
  finish: 7,
  delegate: 2,
  hire: 2.5,
  waitForAll: 2,
  jobTells: 1.5,
  jobEnds: 6,
  jobAgain: 2,
  turnFails: 1.2,
  slowStart: 1,
  bgLaunch: 1.5,
  bgReportBusy: 2,
  restart: 1,
  advance: 2.5,
  cardAsk: 0.5,
  cardAnswer: 0.5,
};
const LINKED = {
  ...WORKERS,
  linkedHire: 3.5,
  linkedEnds: 6,
  linkedAgain: 2.5,
  linkedAway: 1.2,
};

const APPROVALS = { ...WORKERS, approvalNeeded: 7, approvalAnswer: 9 };

export type StepKind = keyof typeof WITH_STOPS | keyof typeof LINKED | keyof typeof APPROVALS;

/** Each kind has its own steps, so a new kind leaves the days of the others as they were. */
export const DAYS = {
  normal: EVERY_DAY,
  stops: WITH_STOPS,
  workers: WORKERS,
  linked: LINKED,
  approvals: APPROVALS,
} satisfies Record<string, Partial<Record<StepKind, number>>>;
export type DayKind = keyof typeof DAYS;

const STEPS_PER_DAY = 32;

const seededRandom = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
};

export const planOf = (seed: number, days: DayKind): ReadonlyArray<DayStep> => {
  const random = seededRandom(seed * 7919 + 13);
  const weights = Object.entries(DAYS[days]) as ReadonlyArray<[StepKind, number]>;
  const total = weights.reduce((sum, [, weight]) => sum + weight, 0);
  return Array.from({ length: STEPS_PER_DAY }, () => {
    let left = random() * total;
    const kind = weights.find(([, weight]) => (left -= weight) <= 0)?.[0] ?? "owner";
    return { kind, dice: [random(), random(), random()] };
  });
};

export const pick = <A>(list: ReadonlyArray<A>, die: number): A | undefined =>
  list[Math.floor(die * list.length)];
