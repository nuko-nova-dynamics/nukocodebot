// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- A command-line tool that starts processes, prints and writes a file.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as Effect from "effect/Effect";

import { compareDays, savedDaysIn, whyNotComparable } from "./compare.ts";
import type { PlayedDay, PlayedStep } from "./day.ts";
import type { Failure } from "./judge.ts";
import { type DayKind, DAYS, planOf } from "./plan.ts";
import { shorten } from "./shorten.ts";

const USAGE = `Plays invented days of Bots, their owner and workers through the real server code.

  vp run nuko:days --seeds 1001-1300 --out days.jsonl     plays the days and prints the failing ones
  vp run nuko:days --compare before.jsonl after.jsonl     prints the days that fail only in the second file
                                                          (exit 1: some do, 2: some days are not in both)

  --days <kind>   another kind of day, with its own days per seed:
    stops         also turns that the owner or a Bot stops, and restarts while a turn opens (or: --stops)
    workers       Bots give jobs to workers and delegates, which finish, ask, fail or are stopped
    linked        also workers on another machine, which can go away for a while and come back
    approvals     also workers that need an approval, which their Bot answers`;

type Job =
  | { readonly seed: number; readonly days: DayKind }
  | {
      readonly seed: number;
      readonly failure: Failure;
      readonly days: DayKind;
      readonly steps: ReadonlyArray<PlayedStep>;
    };

interface Shortest {
  readonly failure: Failure;
  readonly steps: ReadonlyArray<PlayedStep>;
  readonly log: ReadonlyArray<string>;
}

type Day = PlayedDay & {
  readonly seed: number;
  readonly days: DayKind;
  readonly shortest: ReadonlyArray<Shortest>;
};

const playJobs = async () => {
  const { playDay } = await import("./day.ts");
  const shortestThatFails = Effect.fnUntraced(function* (job: Extract<Job, { failure: Failure }>) {
    let shortest: Shortest = { failure: job.failure, steps: job.steps, log: [] };
    yield* shorten(job.steps, (steps) =>
      Effect.map(playDay(`day-${job.seed}`, steps, job.days), ({ found, log, ...day }) => {
        const failure = found.find(({ check }) => check === job.failure.check);
        if (failure !== undefined) shortest = { failure, steps: day.steps, log };
        return failure !== undefined;
      }),
    );
    return shortest;
  });
  process.on("message", (job: Job) => {
    const work: Effect.Effect<PlayedDay | Shortest> =
      "failure" in job
        ? shortestThatFails(job)
        : playDay(`day-${job.seed}`, planOf(job.seed, job.days), job.days);
    void Effect.runPromise(work).then((done) => process.send!(done));
  });
  process.send!("ready");
};

const playAll = async (seeds: ReadonlyArray<number>, kind: DayKind) => {
  const memory = "/dev/shm";
  const scratch = NodeFS.mkdtempSync(
    NodePath.join(NodeFS.existsSync(memory) ? memory : NodeOS.tmpdir(), "nuko-days-"),
  );
  const days = new Map<number, Day>();
  const waiting: Array<Job> = seeds.map((seed) => ({ seed, days: kind }));
  let playing = 0;
  const players: Array<NodeChildProcess.ChildProcess> = [];
  const idle = new Set<NodeChildProcess.ChildProcess>();
  let stop = () => {};
  await new Promise<void>((resolve, reject) => {
    stop = () => reject(new Error("Stopped. Nothing was saved."));
    process.once("SIGINT", stop).once("SIGTERM", stop);
    const handOut = () => {
      for (const player of idle) {
        const job = waiting.shift();
        if (job === undefined) break;
        idle.delete(player);
        playing += 1;
        player.once("message", (done: PlayedDay | Shortest) => {
          playing -= 1;
          idle.add(player);
          if ("failure" in done) {
            const day = days.get(job.seed)!;
            days.set(job.seed, { ...day, shortest: [...day.shortest, done] });
          } else {
            days.set(job.seed, { ...done, seed: job.seed, days: kind, shortest: [] });
            const kinds = done.found.filter(
              ({ check }, index) =>
                done.found.findIndex((other) => other.check === check) === index,
            );
            waiting.unshift(...kinds.map((failure) => ({ ...job, failure, steps: done.steps })));
          }
          handOut();
        });
        player.send(job);
      }
      if (waiting.length === 0 && playing === 0) resolve();
    };
    for (let n = 0; n < Math.min(NodeOS.availableParallelism(), seeds.length); n += 1) {
      const player = NodeChildProcess.fork(import.meta.filename, ["--player"], {
        env: {
          PATH: process.env.PATH,
          HOME: scratch,
          TMPDIR: scratch,
          GIT_CONFIG_NOSYSTEM: "1",
        },
      });
      players.push(player);
      player.once("message", () => {
        idle.add(player);
        handOut();
      });
      player.once("exit", (code) => reject(new Error(`A player process ended with ${code}.`)));
    }
  }).finally(async () => {
    process.off("SIGINT", stop).off("SIGTERM", stop);
    await Promise.all(
      players.map((player) => {
        player.removeAllListeners("exit");
        if (player.exitCode !== null || player.signalCode !== null) return undefined;
        const ended = new Promise((done) => player.once("exit", done));
        player.kill("SIGKILL");
        return ended;
      }),
    );
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  });
  return seeds.map((seed) => days.get(seed)!);
};

const print = (day: Day) => {
  if (day.unplayed !== undefined) console.log(`\nday ${day.seed}: not played: ${day.unplayed}`);
  for (const { failure, steps } of day.shortest) {
    console.log(`\nday ${day.seed}: ${failure.check}, ${failure.way}`);
    console.log(`  ${failure.detail}`);
    steps.forEach(({ did }, index) => console.log(`  ${index + 1}. ${did}`));
  }
};

const isDayKind = (kind: string): kind is DayKind => Object.hasOwn(DAYS, kind);

const main = async () => {
  const { positionals, values } = NodeUtil.parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    allowPositionals: true,
    options: {
      seeds: { type: "string" },
      out: { type: "string" },
      days: { type: "string", default: "normal" },
      stops: { type: "boolean", default: false },
      compare: { type: "boolean", default: false },
    },
  });
  const [before, after] = positionals;
  if (values.compare && before !== undefined && after !== undefined) {
    const [earlier, later] = [before, after].map((file) =>
      savedDaysIn(NodeFS.readFileSync(file, "utf8")),
    );
    const why =
      earlier === undefined || later === undefined
        ? "a line is not a saved day"
        : whyNotComparable([earlier, later]);
    if (earlier === undefined || later === undefined || why !== undefined) {
      console.log(`Not comparable: ${why}.`);
      return 2;
    }
    const { compared, newlyFailing, noLongerFailing, notCompared } = compareDays(earlier, later);
    for (const { seed, found } of newlyFailing)
      for (const { check, way } of found) console.log(`day ${seed}: ${check}, ${way}`);
    console.log(
      `${compared} days compared: ${newlyFailing.length} newly failing, ${noLongerFailing.length} no longer failing`,
    );
    if (notCompared.length > 0) console.log(`not played in both files: ${notCompared.join(", ")}`);
    if (newlyFailing.length > 0) return 1;
    return compared === 0 || notCompared.length > 0 ? 2 : 0;
  }
  const range = /^(\d+)(?:-(\d+))?$/.exec(values.seeds ?? "");
  const from = Number(range?.[1]);
  const to = Number(range?.[2] ?? from);
  const count = Number.isSafeInteger(from) && Number.isSafeInteger(to) ? to - from + 1 : 0;
  const kind = values.stops ? "stops" : values.days;
  if (count < 1 || values.out === undefined || !isDayKind(kind)) {
    console.log(USAGE);
    return 2;
  }
  NodeFS.writeFileSync(values.out, "");
  const started = Date.now();
  const days = await playAll(
    Array.from({ length: count }, (_, index) => from + index),
    kind,
  );
  NodeFS.writeFileSync(values.out, days.map((day) => `${JSON.stringify(day)}\n`).join(""));
  days.forEach(print);
  const failing = days.filter(({ found }) => found.length > 0).length;
  const unplayed = days.filter((day) => day.unplayed !== undefined).length;
  console.log(
    `\n${days.length} days in ${Math.round((Date.now() - started) / 1000)} s: ${failing} failing, ${unplayed} not played, ${days.reduce((sum, day) => sum + day.owed, 0)} answers owed`,
  );
  return unplayed === 0 ? 0 : 1;
};

if (process.argv[2] === "--player") await playJobs();
else
  process.exitCode = await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    return 2;
  });
