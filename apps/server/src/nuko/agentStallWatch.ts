import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import {
  heaviestJob,
  MemoryGuardThreadsRef,
  mostProtected,
  stopJob,
  type HeavyJob,
  withoutNukoInstall,
} from "./memoryGuard.ts";

const AGENT_SLICE = "app-t3code-agents.slice";
const CHECK_INTERVAL = "2 seconds";
const IDLE_SAFETY_NET_INTERVAL = "2 minutes";
const LAUNCH_GRACE_MS = 10_000;
const COOLDOWN_MS = 15_000;
const MEMORY_SHARE = 0.1;
const STOPPABLE_BYTES = 100e6;
const HOST_SAMPLE_MS = 1_000;
const SAMPLE_MAX_AGE_MS = 30_000;
const MAX_REMEMBERED = 500;
const OOMD_COMPILED_LIMIT = 60;
const OOMD_COMPILED_DURATION_MS = 30_000;

interface Sampled {
  readonly unit: string;
  readonly agent: string;
  readonly path: string;
  readonly stall: number;
  readonly memoryBytes: number;
  readonly heldBytes: number;
}

export interface AgentStallWatch {
  readonly launched: (threadId: string, unit: string) => void;
  readonly joined: (threadId: string, sessionThreadIds: Iterable<string>) => void;
  readonly cleared: (threadId: string) => void;
  readonly reason: (
    threadId: string,
    oomKilled: Effect.Effect<boolean>,
  ) => Effect.Effect<string | undefined>;
}

const stallOf = (pressure: string) => Number(/^full avg10=([\d.]+)/m.exec(pressure)?.[1] ?? 0);

const stalledMicrosOf = (pressure: string) =>
  Number(/^full .*total=(\d+)/m.exec(pressure)?.[1] ?? 0);

const gigabytes = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

const remember = <K, V>(map: Map<K, V>, key: K, value: V): V | undefined => {
  map.delete(key);
  map.set(key, value);
  if (map.size <= MAX_REMEMBERED) return undefined;
  const [oldest, forgotten] = map.entries().next().value!;
  map.delete(oldest);
  return forgotten;
};

function lastSetting(config: string, key: string): string | undefined {
  const matches = [...config.matchAll(new RegExp(`^\\s*${key}\\s*=(.*)$`, "gm"))];
  return matches.at(-1)?.[1]?.trim();
}

const TIME_SPAN_UNITS_MS: Record<string, number> = {
  us: 0.001,
  usec: 0.001,
  ms: 1,
  msec: 1,
  "": 1000,
  s: 1000,
  sec: 1000,
  second: 1000,
  seconds: 1000,
  m: 60_000,
  min: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
};

function parseTimeSpanMs(text: string | undefined): number | undefined {
  const part = /(\d+(?:\.\d+)?)\s*([a-z]*)/g;
  const parts = text === undefined ? [] : [...text.matchAll(part)];
  if (parts.length === 0 || text!.replace(part, "").trim() !== "") return undefined;
  let total = 0;
  for (const [, amount, unit] of parts) {
    const scale = TIME_SPAN_UNITS_MS[unit!];
    if (scale === undefined) return undefined;
    total += Number(amount) * scale;
  }
  return total;
}

export function oomdWatch(
  unitProperties: string,
  oomdConfig: string,
): { readonly limit: number; readonly durationMs: number } | undefined {
  const values = new Map(
    unitProperties.split("\n").flatMap((line) => {
      const index = line.indexOf("=");
      return index > 0 ? [[line.slice(0, index), line.slice(index + 1).trim()] as const] : [];
    }),
  );
  if (values.get("ManagedOOMMemoryPressure") !== "kill") return undefined;
  const fraction = Number(values.get("ManagedOOMMemoryPressureLimit"));
  const configured = Number(
    lastSetting(oomdConfig, "DefaultMemoryPressureLimit")?.replace("%", ""),
  );
  return {
    limit:
      fraction > 0
        ? (fraction / 2 ** 32) * 100
        : configured > 0 && configured <= 100
          ? configured
          : OOMD_COMPILED_LIMIT,
    durationMs:
      parseTimeSpanMs(lastSetting(oomdConfig, "DefaultMemoryPressureDurationSec")) ??
      OOMD_COMPILED_DURATION_MS,
  };
}

const idle: AgentStallWatch = {
  launched: () => {},
  joined: () => {},
  cleared: () => {},
  reason: (_, oomKilled) =>
    Effect.map(oomKilled, (killed) => (killed ? "Killed: out of memory." : undefined)),
};

export const start = Effect.fn("agentStallWatch.start")(function* (
  systemd: { readonly systemctl: string } | undefined,
  ownedSlice: string,
) {
  if (systemd === undefined) return idle;
  const clock = yield* Clock.Clock;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const totalMemoryBytes = yield* HostProcess.TotalMemoryBytes;
  const userId = yield* HostProcess.UserId;
  const { systemctl } = systemd;
  const scope = yield* Effect.scope;
  const run = (command: string, args: ReadonlyArray<string>) =>
    runner.run({ command, args, timeout: "5 seconds" }).pipe(
      Effect.map((output) => (output.code === 0 ? output.stdout : "")),
      Effect.orElseSucceed(() => ""),
    );
  const read = (controlGroup: string, file: string) =>
    fileSystem
      .readFileString(path.join("/sys/fs/cgroup", controlGroup, file))
      .pipe(Effect.orElseSucceed(() => ""));

  const watch =
    userId === undefined
      ? undefined
      : oomdWatch(
          yield* run(systemctl, [
            "show",
            `user@${userId}.service`,
            "--property=ManagedOOMMemoryPressure,ManagedOOMMemoryPressureLimit",
          ]),
          yield* run("systemd-analyze", ["cat-config", "systemd/oomd.conf"]),
        );
  if (watch === undefined) return idle;
  yield* Effect.logInfo("Agent stall watch is on", watch);

  const hostStepMs = watch.durationMs / 4;
  const unitByThread = new Map<string, string>();
  const killed = new Map<string, { readonly scope: Sampled; readonly forHost: boolean }>();
  const guardThreads = yield* MemoryGuardThreadsRef;
  const hostControlGroup = `/user.slice/user-${userId}.slice/user@${userId}.service`;
  const threadsOf = (unit: string) =>
    [...unitByThread].flatMap(([threadId, own]) => (own === unit ? [threadId] : []));
  const rememberThread = (threadId: string, unit: string) => {
    const forgotten = remember(unitByThread, threadId, unit);
    if (forgotten === undefined) return;
    for (const sharing of threadsOf(forgotten)) unitByThread.delete(sharing);
  };
  const isKnown = (scope: Sampled) => threadsOf(scope.unit).length > 0;
  let lastSample: { readonly at: number; readonly scopes: ReadonlyArray<Sampled> } | undefined;

  let sliceControlGroup: string | undefined;
  const scopesIn = (controlGroup: string) =>
    fileSystem.readDirectory(path.join("/sys/fs/cgroup", controlGroup)).pipe(
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
      Effect.map((entries) =>
        entries.flatMap((unit) => {
          const agent = /^t3code-(.+)-[0-9a-f]{8}\.scope$/.exec(unit)?.[1];
          return agent === undefined ? [] : [{ unit, agent, path: path.join(controlGroup, unit) }];
        }),
      ),
    );

  const pickForHost = Effect.fnUntraced(function* (scopes: ReadonlyArray<Sampled>) {
    const threads = guardThreads.current;
    if (threads === undefined) return undefined;
    const ranked = yield* Effect.forEach(
      scopes,
      (scope) =>
        Effect.forEach(threadsOf(scope.unit), threads.rank, { concurrency: "unbounded" }).pipe(
          Effect.map((ranks) => ({ scope, rank: mostProtected(ranks) })),
        ),
      { concurrency: "unbounded" },
    );
    return ranked.toSorted((a, b) => a.rank - b.rank || b.scope.heldBytes - a.scope.heldBytes)[0]
      ?.scope;
  });
  const tell = (threadIds: ReadonlyArray<string>, stopped: string) =>
    Effect.forEach(
      threadIds,
      (threadId) => guardThreads.current?.tell(threadId, stopped) ?? Effect.void,
      { discard: true },
    ).pipe(Effect.forkIn(scope));
  const tellOfJob = (job: HeavyJob) =>
    tell(
      threadsOf(job.unit),
      `This machine ran out of memory, so Nuko stopped ${job.name} (${gigabytes(job.memoryBytes)}). ` +
        "The command did not fail by itself. Run it again later or on another machine.",
    );

  const overSince = new Map<string, number>();
  let hostOverSince: number | undefined;
  let hostStallNow = 0;
  let lastHost: { readonly at: number; readonly stalledMicros: number } | undefined;
  let quietUntil = 0;
  const sampleHost = Effect.gen(function* () {
    const pressure = yield* read(hostControlGroup, "memory.pressure");
    const at = yield* Clock.currentTimeMillis;
    const stalledMicros = stalledMicrosOf(pressure);
    if (lastHost === undefined || at - lastHost.at >= HOST_SAMPLE_MS) {
      hostStallNow =
        lastHost === undefined
          ? 0
          : (stalledMicros - lastHost.stalledMicros) / ((at - lastHost.at) * 10);
      lastHost = { at, stalledMicros };
    }
    return stallOf(pressure);
  });
  const hostStillShort = Effect.map(sampleHost, (hostStall) => {
    if (hostStall < watch.limit) hostOverSince = undefined;
    return hostStall >= watch.limit && hostStallNow >= watch.limit;
  });
  const check = Effect.gen(function* () {
    sliceControlGroup ??=
      /^ControlGroup=(.+)$/m.exec(
        yield* run(systemctl, ["--user", "show", AGENT_SLICE, "--property=ControlGroup"]),
      )?.[1] || undefined;
    if (sliceControlGroup === undefined) return new Set<string>();
    const now = yield* Clock.currentTimeMillis;
    const listed = [
      ...(yield* scopesIn(sliceControlGroup)),
      ...(yield* scopesIn(path.join(sliceControlGroup, ownedSlice))),
    ];
    const observed = new Set(listed.map((scope) => scope.unit));
    const scopes = yield* Effect.forEach(listed, (scope) =>
      Effect.gen(function* () {
        const pressure = yield* read(scope.path, "memory.pressure");
        const memoryBytes = Number((yield* read(scope.path, "memory.current")).trim()) || 0;
        const swapBytes = Number((yield* read(scope.path, "memory.swap.current")).trim()) || 0;
        return {
          ...scope,
          stall: stallOf(pressure),
          memoryBytes,
          heldBytes: memoryBytes + swapBytes,
        } satisfies Sampled;
      }),
    );
    lastSample = { at: now, scopes };
    const floor = totalMemoryBytes() * MEMORY_SHARE;
    const stalling = new Map(
      scopes.flatMap((scope) =>
        scope.stall >= watch.limit && scope.memoryBytes >= floor
          ? [[scope.unit, scope] as const]
          : [],
      ),
    );
    for (const unit of overSince.keys()) if (!stalling.has(unit)) overSince.delete(unit);
    for (const unit of stalling.keys()) if (!overSince.has(unit)) overSince.set(unit, now);
    const hostStall = yield* sampleHost;
    hostOverSince = hostStall >= watch.limit ? (hostOverSince ?? now) : undefined;
    if (now < quietUntil) return observed;
    const worst = [...stalling.values()]
      .filter((scope) => now - overSince.get(scope.unit)! >= watch.durationMs / 2)
      .sort((a, b) => b.stall - a.stall || b.memoryBytes - a.memoryBytes)[0];
    const hostShort =
      hostOverSince !== undefined &&
      now - hostOverSince >= hostStepMs &&
      hostStallNow >= watch.limit;
    if (worst === undefined && !hostShort) return observed;
    const alone = hostShort ? undefined : worst;
    const inFileSystem = Effect.provideService(FileSystem.FileSystem, fileSystem);
    const stoppable = yield* withoutNukoInstall(
      alone === undefined ? scopes.filter(isKnown) : [alone],
    ).pipe(inFileSystem);
    if (stoppable.length === 0) return observed;
    const job = yield* heaviestJob(stoppable, STOPPABLE_BYTES).pipe(inFileSystem);
    if (job !== undefined) {
      if (alone === undefined && !(yield* hostStillShort)) return observed;
      const stopped = yield* stopJob(job);
      if (!stopped) return observed;
      quietUntil = (yield* Clock.currentTimeMillis) + hostStepMs;
      overSince.clear();
      yield* Effect.logWarning("Stopped a job that ran while the host was short of memory", {
        unit: job.unit,
        job: job.name,
        memoryBytes: job.memoryBytes,
        hostStall,
      });
      yield* tellOfJob(job);
      return observed;
    }
    const victim =
      alone ??
      (yield* pickForHost(stoppable.filter((scope) => scope.heldBytes >= STOPPABLE_BYTES)));
    if (victim === undefined) return observed;
    const threads = guardThreads.current;
    const waiting =
      threads === undefined
        ? []
        : yield* Effect.filter(threadsOf(victim.unit), threads.waitsOnBackgroundWork, {
            concurrency: "unbounded",
          });
    if (alone === undefined && !(yield* hostStillShort)) return observed;
    remember(killed, victim.unit, { scope: victim, forHost: alone === undefined });
    const signaled =
      (yield* fileSystem
        .writeFileString(path.join("/sys/fs/cgroup", victim.path, "cgroup.kill"), "1")
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )) ||
      (yield* runner
        .run({
          command: systemctl,
          args: ["--user", "kill", "--signal=SIGKILL", victim.unit],
          timeout: "5 seconds",
        })
        .pipe(
          Effect.map((output) => output.code === 0),
          Effect.orElseSucceed(() => false),
        ));
    if (!signaled) {
      killed.delete(victim.unit);
      return observed;
    }
    yield* tell(
      waiting,
      `This machine ran out of memory, so Nuko stopped this agent (${gigabytes(victim.heldBytes)}) ` +
        "and the background work it was waiting for. Start what you still need again.",
    );
    quietUntil =
      (yield* Clock.currentTimeMillis) + (alone === undefined ? hostStepMs : COOLDOWN_MS);
    overSince.clear();
    yield* Effect.logWarning("Stopped an agent that stalled the host on memory", {
      unit: victim.unit,
      stall: victim.stall,
      memoryBytes: victim.memoryBytes,
      limit: watch.limit,
      hostStall,
    });
    return observed;
  });
  let active = false;
  const pendingUnits = new Map<string, number>();
  let wake = Deferred.makeUnsafe<void>();
  const signal = () => {
    const current = wake;
    wake = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(current, Exit.void);
  };
  yield* Effect.gen(function* () {
    while (true) {
      if (!active) {
        overSince.clear();
        hostOverSince = undefined;
        lastHost = undefined;
        const next = wake;
        if (!active) {
          const woke = yield* Deferred.await(next).pipe(
            Effect.timeoutOption(IDLE_SAFETY_NET_INTERVAL),
          );
          if (Option.isNone(woke) && !active) {
            const before = wake;
            const observed = yield* check;
            if (observed.size > 0) {
              active = true;
              if (wake === before) {
                yield* Deferred.await(before).pipe(Effect.timeoutOption(CHECK_INTERVAL));
              }
            }
          }
        }
        continue;
      }
      const before = wake;
      const observed = yield* check;
      if (!active) continue;
      for (const unit of observed) pendingUnits.delete(unit);
      if (wake !== before) continue;
      const now = yield* Clock.currentTimeMillis;
      for (const [unit, deadline] of pendingUnits) {
        if (now >= deadline) pendingUnits.delete(unit);
      }
      if (observed.size === 0 && pendingUnits.size === 0) {
        active = false;
        continue;
      }
      yield* Deferred.await(before).pipe(Effect.timeoutOption(CHECK_INTERVAL));
    }
  }).pipe(Effect.forkIn(scope));

  return {
    launched: (threadId, unit) => {
      const previous = unitByThread.get(threadId);
      if (previous !== undefined) pendingUnits.delete(previous);
      rememberThread(threadId, unit);
      remember(pendingUnits, unit, clock.currentTimeMillisUnsafe() + LAUNCH_GRACE_MS);
      active = true;
      signal();
    },
    joined: (threadId, sessionThreadIds) => {
      for (const other of sessionThreadIds) {
        const unit = unitByThread.get(other);
        if (unit !== undefined) return rememberThread(threadId, unit);
      }
    },
    cleared: (threadId) => {
      const previous = unitByThread.get(threadId);
      if (previous !== undefined) pendingUnits.delete(previous);
      if (unitByThread.delete(threadId) && unitByThread.size === 0 && active) {
        pendingUnits.clear();
        signal();
      }
    },
    reason: Effect.fn("agentStallWatch.reason")(function* (threadId, oomKilled) {
      const unit = unitByThread.get(threadId);
      const stalled = unit === undefined ? undefined : killed.get(unit);
      if (stalled?.forHost === true) {
        return (
          `Killed: the host ran out of memory, so Nuko stopped this agent (${gigabytes(stalled.scope.heldBytes)}) ` +
          "to keep the others running. Its work did not fail by itself and can be started again."
        );
      }
      if (stalled !== undefined) {
        return (
          `Killed: this agent stalled the host on memory at ${gigabytes(stalled.scope.memoryBytes)}, ` +
          "so Nuko stopped it before the host's out-of-memory killer could stop other sessions."
        );
      }
      if (!(yield* oomKilled)) return undefined;
      const now = yield* Clock.currentTimeMillis;
      const largest =
        lastSample === undefined || now - lastSample.at > SAMPLE_MAX_AGE_MS
          ? undefined
          : lastSample.scopes.reduce<Sampled | undefined>(
              (most, scope) =>
                most === undefined || scope.memoryBytes > most.memoryBytes ? scope : most,
              undefined,
            );
      return largest !== undefined &&
        largest.unit !== unit &&
        largest.memoryBytes >= totalMemoryBytes() * MEMORY_SHARE
        ? `Killed: the host ran short of memory while ${largest.agent} used ${gigabytes(largest.memoryBytes)}.`
        : "Killed: out of memory.";
    }),
  } satisfies AgentStallWatch;
});
