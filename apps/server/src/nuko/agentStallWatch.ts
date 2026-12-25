import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";

const AGENT_SLICE = "app-t3code-agents.slice";
const CHECK_INTERVAL = "2 seconds";
const IDLE_SAFETY_NET_INTERVAL = "2 minutes";
const LAUNCH_GRACE_MS = 10_000;
const COOLDOWN_MS = 15_000;
const MEMORY_SHARE = 0.1;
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
}

export interface AgentStallWatch {
  readonly launched: (threadId: string, unit: string) => void;
  readonly cleared: (threadId: string) => void;
  readonly reason: (
    threadId: string,
    oomKilled: Effect.Effect<boolean>,
  ) => Effect.Effect<string | undefined>;
}

const gigabytes = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

const remember = <K, V>(map: Map<K, V>, key: K, value: V) => {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value!);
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

  const unitByThread = new Map<string, string>();
  const killed = new Map<string, Sampled>();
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

  const overSince = new Map<string, number>();
  let quietUntil = 0;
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
        const current = yield* read(scope.path, "memory.current");
        return {
          ...scope,
          stall: Number(/^full avg10=([\d.]+)/m.exec(pressure)?.[1] ?? 0),
          memoryBytes: Number(current.trim()) || 0,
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
    if (now < quietUntil) return observed;
    const worst = [...stalling.values()]
      .filter((scope) => now - overSince.get(scope.unit)! >= watch.durationMs / 2)
      .sort((a, b) => b.stall - a.stall || b.memoryBytes - a.memoryBytes)[0];
    if (worst === undefined) return observed;
    remember(killed, worst.unit, worst);
    const signaled =
      (yield* fileSystem
        .writeFileString(path.join("/sys/fs/cgroup", worst.path, "cgroup.kill"), "1")
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )) ||
      (yield* runner
        .run({
          command: systemctl,
          args: ["--user", "kill", "--signal=SIGKILL", worst.unit],
          timeout: "5 seconds",
        })
        .pipe(
          Effect.map((output) => output.code === 0),
          Effect.orElseSucceed(() => false),
        ));
    if (!signaled) {
      killed.delete(worst.unit);
      return observed;
    }
    quietUntil = now + COOLDOWN_MS;
    overSince.clear();
    yield* Effect.logWarning("Stopped an agent that stalled the host on memory", {
      unit: worst.unit,
      stall: worst.stall,
      memoryBytes: worst.memoryBytes,
      limit: watch.limit,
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
  }).pipe(Effect.forkIn(yield* Effect.scope));

  return {
    launched: (threadId, unit) => {
      const previous = unitByThread.get(threadId);
      if (previous !== undefined) pendingUnits.delete(previous);
      remember(unitByThread, threadId, unit);
      remember(pendingUnits, unit, clock.currentTimeMillisUnsafe() + LAUNCH_GRACE_MS);
      active = true;
      signal();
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
      if (stalled !== undefined) {
        return (
          `Killed: this agent stalled the host on memory at ${gigabytes(stalled.memoryBytes)}, ` +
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
