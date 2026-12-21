import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";

import * as ProcessRunner from "../processRunner.ts";

const AGENT_SLICE = "app-t3code-agents.slice";
const CHECK_INTERVAL = "2 seconds";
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
  const matches = [...config.matchAll(new RegExp(`^${key}=(.*)$`, "gm"))];
  return matches.at(-1)?.[1]?.trim();
}

function parseTimeSpanMs(text: string | undefined): number | undefined {
  if (text === undefined || text.length === 0) return undefined;
  const units: Record<string, number> = { ms: 1, s: 1000, sec: 1000, m: 60_000, min: 60_000 };
  let total = 0;
  for (const part of text.split(/\s+/)) {
    const match = /^(\d+(?:\.\d+)?)(ms|s|sec|m|min)?$/.exec(part);
    if (match === null) return undefined;
    total += Number(match[1]) * units[match[2] ?? "s"]!;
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
  reason: (_, oomKilled) =>
    Effect.map(oomKilled, (killed) => (killed ? "Killed: out of memory." : undefined)),
};

export const start = Effect.fn("agentStallWatch.start")(function* (
  systemd: { readonly systemctl: string } | undefined,
  ownedSlice: string,
) {
  if (systemd === undefined) return idle;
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
    if (sliceControlGroup === undefined) return;
    const now = yield* Clock.currentTimeMillis;
    const listed = [
      ...(yield* scopesIn(sliceControlGroup)),
      ...(yield* scopesIn(path.join(sliceControlGroup, ownedSlice))),
    ];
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
    if (now < quietUntil) return;
    const worst = [...stalling.values()]
      .filter((scope) => now - overSince.get(scope.unit)! >= watch.durationMs / 2)
      .sort((a, b) => b.stall - a.stall || b.memoryBytes - a.memoryBytes)[0];
    if (worst === undefined) return;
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
      return;
    }
    quietUntil = now + COOLDOWN_MS;
    overSince.clear();
    yield* Effect.logWarning("Stopped an agent that stalled the host on memory", {
      unit: worst.unit,
      stall: worst.stall,
      memoryBytes: worst.memoryBytes,
      limit: watch.limit,
    });
  });
  yield* check.pipe(
    Effect.repeat(Schedule.spaced(CHECK_INTERVAL)),
    Effect.forkIn(yield* Effect.scope),
  );

  return {
    launched: (threadId, unit) => remember(unitByThread, threadId, unit),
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
