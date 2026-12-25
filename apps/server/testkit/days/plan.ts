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

export type StepKind = keyof typeof WITH_STOPS;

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

export const planOf = (seed: number, withStops: boolean): ReadonlyArray<DayStep> => {
  const random = seededRandom(seed * 7919 + 13);
  const weights = Object.entries(withStops ? WITH_STOPS : EVERY_DAY) as ReadonlyArray<
    [StepKind, number]
  >;
  const total = weights.reduce((sum, [, weight]) => sum + weight, 0);
  return Array.from({ length: STEPS_PER_DAY }, () => {
    let left = random() * total;
    const kind = weights.find(([, weight]) => (left -= weight) <= 0)?.[0] ?? "owner";
    return { kind, dice: [random(), random(), random()] };
  });
};

export const pick = <A>(list: ReadonlyArray<A>, die: number): A | undefined =>
  list[Math.floor(die * list.length)];
