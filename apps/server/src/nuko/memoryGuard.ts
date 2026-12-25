import * as PosixProcessTree from "@t3tools/provider-acp/server/posixProcessTree";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

const RANKS = ["worker", "bot", "unread worker", "owner"] as const;
export type MemoryGuardRank = (typeof RANKS)[number];

export interface MemoryGuardThreads {
  readonly rank: (threadId: string) => Effect.Effect<MemoryGuardRank>;
  readonly waitsOnBackgroundWork: (threadId: string) => Effect.Effect<boolean>;
  readonly tell: (threadId: string, stopped: string) => Effect.Effect<void>;
}

export const MemoryGuardThreadsRef = Context.Reference<{ current: MemoryGuardThreads | undefined }>(
  "t3/nuko/memoryGuard/Threads",
  { defaultValue: () => ({ current: undefined }) },
);

export const mostProtected = (ranks: ReadonlyArray<MemoryGuardRank>): number =>
  ranks.length === 0 ? RANKS.length - 1 : Math.max(...ranks.map((rank) => RANKS.indexOf(rank)));

const INTERPRETERS = new Set(["node", "python", "python3"]);
const words = (text: string) => new Set(text.split(" "));
const JOBS = words(
  "vitest jest mocha pytest tsc tsgo tsrs effect-tsgo webpack turbo gradle gradlew xcodebuild make ninja rustc",
);
const JOB_RUNNERS = words(
  "npm pnpm yarn bun vp vpr uv pip pip3 bundle cargo go swift docker next vite nx playwright",
);
const VERBS = words("install i ci add sync build test check lint");

const programName = (word: string) =>
  word.slice(word.lastIndexOf("/") + 1).replace(/\.[cm]?js$|-cli\.js$/u, "");

export function heavyJobName(argv: ReadonlyArray<string>): string | undefined {
  const parts = argv.flatMap((word) => word.split(" ")).filter((word) => word !== "");
  const start = INTERPRETERS.has(programName(parts[0] ?? ""))
    ? parts.findIndex((word, index) => index > 0 && !word.startsWith("-"))
    : 0;
  const program = programName(parts[start] ?? "");
  if (JOBS.has(program)) return program;
  if (!JOB_RUNNERS.has(program)) return undefined;
  const rest = parts.slice(start + 1).filter((word) => !word.startsWith("-"));
  const verb = rest[0] === "run" ? rest[1] : rest[0];
  return verb !== undefined && VERBS.has(verb.split(":")[0]!) ? `${program} ${verb}` : undefined;
}

const NUKO_INSTALL =
  /(?:^|\/)(?:\.nuko\/maintenance|scripts\/nuko)\/(?:service|maintenance|catch-up)\.ts$|(?:^|\/)(?:\.nuko\/maintenance|scripts\/nuko)\/(?:update|install-service|nightly|remote-build)\.sh$/u;

const isNukoInstall = (argv: ReadonlyArray<string>) =>
  argv.slice(0, 6).some((word) => NUKO_INSTALL.test(word));

interface GuardedProcess {
  readonly pid: number;
  readonly startTime: string;
}

export interface HeavyJob {
  readonly unit: string;
  readonly name: string;
  readonly memoryBytes: number;
  readonly processes: ReadonlyArray<GuardedProcess>;
}

const tree = PosixProcessTree.makePosixProcessTreeController;

const pidsIn = (procs: string) =>
  procs
    .split("\n")
    .filter((line) => line !== "")
    .map(Number);

export const withoutNukoInstall = Effect.fn("memoryGuard.withoutNukoInstall")(function* <
  Scope extends { readonly path: string },
>(scopes: ReadonlyArray<Scope>) {
  const fileSystem = yield* FileSystem.FileSystem;
  const read = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
  return yield* Effect.filter(
    scopes,
    Effect.fnUntraced(function* (scope) {
      const procs = yield* read(`/sys/fs/cgroup${scope.path}/cgroup.procs`);
      if (procs === undefined) return false;
      for (const pid of pidsIn(procs)) {
        const argv = yield* read(`/proc/${pid}/cmdline`);
        const unread =
          argv === undefined &&
          (yield* fileSystem.exists(`/proc/${pid}`).pipe(Effect.orElseSucceed(() => true)));
        if (unread || isNukoInstall(argv?.split("\0") ?? [])) return false;
      }
      return true;
    }),
  );
});

export const heaviestJob = Effect.fn("memoryGuard.heaviestJob")(function* (
  scopes: ReadonlyArray<{ readonly unit: string; readonly path: string }>,
  floorBytes: number,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const read = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
  const jobs = yield* Effect.forEach(
    scopes,
    Effect.fnUntraced(function* (scope) {
      const pids = pidsIn(yield* read(`/sys/fs/cgroup${scope.path}/cgroup.procs`));
      const processes = new Map<
        number,
        GuardedProcess & { parent: number; memoryBytes: number; job: string | undefined }
      >();
      for (const pid of pids) {
        const stat = yield* read(`/proc/${pid}/stat`);
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        const startTime = fields[19];
        if (startTime === undefined || fields[0] === "Z") continue;
        const status = yield* read(`/proc/${pid}/status`);
        const kilobytes = [...status.matchAll(/^Vm(?:RSS|Swap):\s+(\d+) kB/gmu)];
        const argv = (yield* read(`/proc/${pid}/cmdline`)).split("\0");
        processes.set(pid, {
          pid,
          startTime,
          parent: Number(fields[1]),
          memoryBytes: kilobytes.reduce((sum, [, size]) => sum + Number(size), 0) * 1024,
          job: heavyJobName(argv),
        });
      }
      const rootJob = (pid: number): number | undefined => {
        let found: number | undefined;
        for (let at = processes.get(pid); at !== undefined; at = processes.get(at.parent)) {
          if (at.job !== undefined) found = at.pid;
        }
        return found;
      };
      const members = Map.groupBy(processes.values(), ({ pid }) => rootJob(pid));
      members.delete(undefined);
      return [...members].map(([root, group]): HeavyJob => ({
        unit: scope.unit,
        name: processes.get(root!)!.job!,
        memoryBytes: group.reduce((sum, { memoryBytes }) => sum + memoryBytes, 0),
        processes: group,
      }));
    }),
  );
  return jobs
    .flat()
    .filter(({ memoryBytes }) => memoryBytes >= floorBytes)
    .toSorted((a, b) => b.memoryBytes - a.memoryBytes)[0];
});

export const stopJob = (job: HeavyJob) =>
  Effect.sync(() => {
    const controller = tree("linux");
    let stopped = false;
    for (const { pid, startTime } of job.processes) {
      if (controller.identity(pid)?.startTime !== startTime) continue;
      try {
        controller.signalProcess(pid, "SIGKILL");
        stopped = true;
      } catch {}
    }
    return stopped;
  });
