// oxlint-disable effecttsgo/node-builtin-import -- unit names and RAM size come from the host.
import * as NodeCrypto from "node:crypto";

import {
  type AgentControlGroups,
  type AgentProcess,
  AgentScope,
  agentScopeCommand,
  type AgentScopeShape,
  type AgentSystemdScope,
} from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import { type WindowsKillJob, windowsKillJob } from "./windowsJob.ts";

const AGENT_SLICE = "app-t3code-agents.slice";
// Owns every agent slice and competes with the server's unit or scope under app.slice.
const AGENTS_PARENT_SLICE = "app-t3code.slice";
// Low weights yield CPU and disk to the server under contention, where the user manager
// has those controllers: current systemd delegates cpu, rarely io. TasksMax keeps agents
// below logind's 33% per-user task limit, leaving forks for the server.
const AGENTS_PARENT_PROPERTIES = ["CPUWeight=10", "IOWeight=10", "TasksMax=25%"];

export function ownedAgentSlice(stateDir: string): string {
  const hash = NodeCrypto.createHash("sha256").update(stateDir).digest("hex").slice(0, 12);
  return `app-t3code-agents-${hash}.slice`;
}

const GiB = 1024 ** 3;

/**
 * Agents leave about 6 GB free before throttling and 4 GB before an OOM kill (at
 * least half and three quarters of RAM go to agents) so the server and sshd keep
 * working. Without swap, MemoryHigh stalls every agent and never reaches the kill.
 */
function agentSliceMemoryLimits(totalBytes: number, hasSwap: boolean) {
  return {
    high: hasSwap ? Math.max(totalBytes - 6 * GiB, Math.floor(totalBytes / 2)) : "infinity",
    max: Math.max(totalBytes - 4 * GiB, Math.floor(totalBytes * 0.75)),
  };
}

/**
 * Where systemd-oomd watches the user manager, stop a large agent stalling past oomd's limit by
 * itself in half oomd's 20 s: before systemd 256 on kernels before 6.9, oomd kills the next
 * candidate after each Node cgroup too (8783355fd984). Agents under a tenth of RAM suffer stalls.
 */
const STALL_CHECK_INTERVAL = "2 seconds";
const STALL_KILL_AFTER_MS = 10_000;
const STALL_COOLDOWN_MS = 15_000;
const STALL_MEMORY_SHARE = 0.1;
// oomd.conf's DefaultMemoryPressureLimit when the unit leaves its limit at 0.
const OOMD_DEFAULT_LIMIT = 60;
const SAMPLE_MAX_AGE_MS = 30_000;

interface SampledScope {
  readonly unit: string;
  readonly agent: string;
  readonly path: string;
  readonly stall: number;
  readonly memoryBytes: number;
}

const gigabytes = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

export interface ScopeState {
  readonly loadState: string;
  readonly activeState: string;
  readonly result: string;
  readonly oomPolicy: string;
  readonly oomKills: number | undefined;
  readonly populated: boolean | undefined;
}

/** Pipes can close before systemd records oom-kill; stopping, empty or OOM-counted scopes remain pending. */
function classifyScope(state: ScopeState): "oom-killed" | "gone" | "running" | "stopping" {
  if (state.result === "oom-kill") return "oom-killed";
  if (
    state.loadState !== "loaded" ||
    state.activeState === "inactive" ||
    state.activeState === "failed"
  ) {
    return "gone";
  }
  if (
    state.activeState === "deactivating" ||
    (state.oomKills ?? 0) > 0 ||
    state.populated === false
  ) {
    return "stopping";
  }
  return "running";
}

function parseKeyValues(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const index = line.indexOf("=");
    if (index > 0) values.set(line.slice(0, index), line.slice(index + 1).trim());
  }
  return values;
}

function parseCgroupCounter(text: string, key: string): number | undefined {
  const match = new RegExp(`^${key} (\\d+)$`, "m").exec(text);
  return match === null ? undefined : Number(match[1]);
}

// systemd's default 90 s stop timeout would outlast our leftover-agent wait.
// Delegation lets rootless containers (Podman, kind) manage their own cgroups.
const SCOPE_OPTIONS = ["--property=TimeoutStopSec=10s", "--property=Delegate=yes"];
const STOPPING_POLL_INTERVAL = "100 millis";
const STOPPING_POLL_ATTEMPTS = 20;
const CLEAR_FAILED_INTERVAL = "1 second";
const CLEAR_FAILED_ATTEMPTS = 120;
const MAX_TRACKED_THREADS = 500;

const unitName = (name: string, suffix: string) =>
  `t3code-${name}-${NodeCrypto.randomUUID().slice(0, 8)}.${suffix}`;

// A job is created only once the agent runs, so a unit that is never held costs nothing.
function makeWindows(): AgentScopeShape {
  const jobs = new Map<string, WindowsKillJob>();
  return {
    ...AgentScope.defaultValue(),
    wrap: ({ command, args, name }) =>
      Effect.sync(() => ({ command, args, unit: unitName(name, "job") })),
    hold: (unit, pid) =>
      Effect.sync(() => {
        if (jobs.has(unit)) return;
        const job = windowsKillJob(pid);
        if (job !== undefined) jobs.set(unit, job);
      }),
    windowsJobPids: (unit) => jobs.get(unit)?.pids() ?? [],
    stop: (unit) =>
      Effect.sync(() => {
        const job = jobs.get(unit);
        jobs.delete(unit);
        job?.stop();
      }),
  };
}

export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") return makeWindows();
  if (platform === "darwin") {
    const clock = yield* Clock.Clock;
    const roots = new Map<number, AgentProcess>();
    return {
      ...AgentScope.defaultValue(),
      processes: {
        roots,
        register(pid, agent, threadId) {
          const entry = { agent, threadId, registeredAt: clock.currentTimeMillisUnsafe() };
          roots.set(pid, entry);
          return () => {
            if (roots.get(pid) === entry) roots.delete(pid);
          };
        },
      },
    } satisfies AgentScopeShape;
  }
  if (platform !== "linux") return AgentScope.defaultValue();

  const runner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostEnvironment = yield* HostProcess.Environment;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const { hasOtherLiveOwner } = yield* ProviderProcesses.ProviderProcesses;
  const totalMemoryBytes = yield* HostProcess.TotalMemoryBytes;
  const userId = yield* HostProcess.UserId;
  const ownedSlice = ownedAgentSlice(stateDir);
  const layerScope = yield* Effect.scope;

  const resolve = (command: string, env: NodeJS.ProcessEnv) =>
    resolveCommandPath(command, { env }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
    );

  // systemd-run does not search the caller's cwd, so anchor a relative path to it. Keep ".."
  // as spelled: collapsing it would skip a symlinked parent directory.
  const anchor = (resolved: string) =>
    path.isAbsolute(resolved) ? resolved : `${process.cwd()}${path.sep}${resolved}`;

  // Termux and similar hosts have no /bin/sh, only an `sh` on PATH. Launcher
  // scripts put it in a shebang, which needs an absolute path.
  const shell = (yield* fileSystem.exists("/bin/sh").pipe(Effect.orElseSucceed(() => false)))
    ? "/bin/sh"
    : anchor((yield* resolve("sh", hostEnvironment)) ?? "/bin/sh");

  const run = (command: string, args: ReadonlyArray<string>) =>
    runner.run({ command, args, timeout: "5 seconds" }).pipe(Effect.option);

  const readCgroupFile = (controlGroup: string, file: string) =>
    fileSystem
      .readFileString(path.join("/sys/fs/cgroup", controlGroup, file))
      .pipe(Effect.orElseSucceed(() => ""));

  // Old agents keep their scopes when the server is killed, and the restarted
  // server resumes their sessions. Stop them first, so two copies of one
  // session never work in the same worktree.
  const stopLeftoverAgents = Effect.fn("agentScope.stopLeftoverAgents")(function* (
    systemctl: string,
  ) {
    if (hasOtherLiveOwner) return;
    const shown = yield* run(systemctl, [
      "--user",
      "show",
      ownedSlice,
      "--property=ActiveState,ControlGroup",
    ]);
    if (shown._tag === "None") return;
    const values = parseKeyValues(shown.value.stdout);
    if (values.get("ActiveState") !== "active") return;
    const controlGroup = values.get("ControlGroup") ?? "";
    const events = controlGroup ? yield* readCgroupFile(controlGroup, "cgroup.events") : "";
    if (parseCgroupCounter(events, "populated") === 0) return;
    yield* Effect.logWarning("Stopping agents left by a previous server", { slice: ownedSlice });
    const stopped = yield* runner
      .run({ command: systemctl, args: ["--user", "stop", ownedSlice], timeout: "30 seconds" })
      .pipe(Effect.option);
    if (stopped._tag === "None" || stopped.value.code !== 0) {
      yield* Effect.logWarning("Could not stop agents left by a previous server", {
        slice: ownedSlice,
        stderr: stopped._tag === "Some" ? stopped.value.stderr.trim() : undefined,
      });
    }
  });

  const systemd = yield* Effect.cached(
    Effect.gen(function* () {
      const runtimeDir = hostEnvironment.XDG_RUNTIME_DIR;
      if (runtimeDir === undefined || runtimeDir.length === 0) {
        yield* Effect.logInfo("Agent scopes are off: XDG_RUNTIME_DIR is not set");
        return undefined;
      }
      const systemdRun = yield* resolve("systemd-run", hostEnvironment);
      const systemctl = yield* resolve("systemctl", hostEnvironment);
      if (systemdRun === null || systemctl === null) {
        yield* Effect.logInfo("Agent scopes are off: systemd-run or systemctl not found");
        return undefined;
      }
      yield* stopLeftoverAgents(systemctl);
      const probe = (options: ReadonlyArray<string>) =>
        run(systemdRun, [
          "--user",
          "--scope",
          "--quiet",
          "--collect",
          `--slice=${AGENT_SLICE}`,
          ...options,
          "--",
          "true",
        ]).pipe(Effect.map((result) => result._tag === "Some" && result.value.code === 0));
      // Scopes take OOMPolicy from systemd 253; older managers still get scopes.
      const supportsOomPolicy = yield* probe([...SCOPE_OPTIONS, "--property=OOMPolicy=stop"]);
      if (!supportsOomPolicy && !(yield* probe(SCOPE_OPTIONS))) {
        yield* Effect.logInfo("Agent scopes are off: no systemd user manager");
        return undefined;
      }
      const setProperties = Effect.fn("agentScope.setProperties")(function* (
        slice: string,
        properties: ReadonlyArray<string>,
      ) {
        const result = yield* run(systemctl, [
          "--user",
          "set-property",
          "--runtime",
          slice,
          ...properties,
        ]);
        if (result._tag === "Some" && result.value.code === 0) return true;
        yield* Effect.logWarning("Could not set resource limits on an agents slice", {
          slice,
          properties,
          stderr: result._tag === "Some" ? result.value.stderr.trim() : undefined,
        });
        return false;
      });
      // VMs and containers can resize RAM live, so each launch re-checks the total
      // the limits came from. A failed update is retried by the next launch.
      // An unreadable meminfo keeps the throttle, as before swap was checked.
      const readHasSwap = fileSystem.readFileString("/proc/meminfo").pipe(
        Effect.map((text) => /^SwapTotal:\s*0 kB$/m.exec(text) === null),
        Effect.orElseSucceed(() => true),
      );
      let appliedTotal: number | undefined;
      let appliedHasSwap: boolean | undefined;
      const memoryLimitsLock = yield* Semaphore.make(1);
      const applyMemoryLimits = memoryLimitsLock.withPermits(1)(
        Effect.gen(function* () {
          const total = totalMemoryBytes();
          const hasSwap = yield* readHasSwap;
          if (total === appliedTotal && hasSwap === appliedHasSwap) return;
          const limits = agentSliceMemoryLimits(total, hasSwap);
          const applied = yield* setProperties(AGENT_SLICE, [
            `MemoryHigh=${limits.high}`,
            `MemoryMax=${limits.max}`,
          ]);
          if (!applied) return;
          if (appliedTotal !== undefined) {
            yield* Effect.logInfo("Agent memory limits follow a memory change", {
              slice: AGENT_SLICE,
              previousTotal: appliedTotal,
              total,
              ...limits,
            });
          }
          appliedTotal = total;
          appliedHasSwap = hasSwap;
        }),
      );
      yield* applyMemoryLimits;
      yield* setProperties(AGENTS_PARENT_SLICE, AGENTS_PARENT_PROPERTIES);
      // The system manager's watch on the user manager; the limit is a fraction of 2^32.
      const oomdWatch =
        userId === undefined
          ? undefined
          : yield* run(systemctl, [
              "show",
              `user@${userId}.service`,
              "--property=ManagedOOMMemoryPressure,ManagedOOMMemoryPressureLimit",
            ]);
      const oomdValues =
        oomdWatch?._tag === "Some" && oomdWatch.value.code === 0
          ? parseKeyValues(oomdWatch.value.stdout)
          : undefined;
      const oomdFraction = Number(oomdValues?.get("ManagedOOMMemoryPressureLimit"));
      const stallLimit =
        oomdValues?.get("ManagedOOMMemoryPressure") !== "kill"
          ? undefined
          : oomdFraction > 0
            ? (oomdFraction / 2 ** 32) * 100
            : OOMD_DEFAULT_LIMIT;
      yield* Effect.logInfo("Agent scopes are on", {
        slice: AGENT_SLICE,
        ...agentSliceMemoryLimits(totalMemoryBytes(), yield* readHasSwap),
        oomPolicy: supportsOomPolicy,
        stallLimit,
      });
      return {
        systemdRun,
        systemctl,
        runtimeDir,
        supportsOomPolicy,
        applyMemoryLimits,
        stallLimit,
      };
    }),
  );

  // Layer acquisition is the startup barrier: recovery must not terminalize or
  // continue old runs while a previous server's providers can still execute.
  const startup = yield* systemd;

  // `shared` scopes serve other threads too: never force-stopped. A `continuing` scope records
  // no OOM result for one thread; only a stall-watch kill of it labels the launch thread.
  const scopeByThread = new Map<
    string,
    { unit: string; killReason: string | undefined; shared: boolean; continuing: boolean }
  >();
  // Scopes the stall watch killed, by unit, and what every agent held at its last check.
  const stallKills = new Map<string, SampledScope>();
  let lastSample: { readonly at: number; readonly scopes: ReadonlyArray<SampledScope> } | undefined;

  const readScope = Effect.fn("agentScope.readScope")(function* (systemctl: string, unit: string) {
    const shown = yield* run(systemctl, [
      "--user",
      "show",
      unit,
      "--property=LoadState,ActiveState,Result,OOMPolicy,ControlGroup",
    ]);
    if (shown._tag === "None" || shown.value.code !== 0) return undefined;
    const values = parseKeyValues(shown.value.stdout);
    const controlGroup = values.get("ControlGroup") ?? "";
    const memoryEvents = controlGroup ? yield* readCgroupFile(controlGroup, "memory.events") : "";
    const cgroupEvents = controlGroup ? yield* readCgroupFile(controlGroup, "cgroup.events") : "";
    const populated = parseCgroupCounter(cgroupEvents, "populated");
    return {
      loadState: values.get("LoadState") ?? "",
      activeState: values.get("ActiveState") ?? "",
      result: values.get("Result") ?? "",
      oomPolicy: values.get("OOMPolicy") ?? "",
      oomKills: parseCgroupCounter(memoryEvents, "oom_kill"),
      populated: populated === undefined ? undefined : populated === 1,
    } satisfies ScopeState;
  });

  const clearFailed = Effect.fn("agentScope.clearFailed")(function* (
    systemctl: string,
    unit: string,
  ) {
    for (let attempt = 0; attempt < CLEAR_FAILED_ATTEMPTS; attempt++) {
      const state = yield* readScope(systemctl, unit);
      if (state === undefined) return;
      if (state.activeState === "failed") {
        yield* run(systemctl, ["--user", "reset-failed", unit]);
        return;
      }
      if (state.activeState !== "deactivating") return;
      yield* Effect.sleep(CLEAR_FAILED_INTERVAL);
    }
  });

  const forget = (systemctl: string, unit: string) =>
    clearFailed(systemctl, unit).pipe(Effect.forkIn(layerScope), Effect.asVoid);

  const evictOldest = Effect.fn("agentScope.evictOldest")(function* (systemctl: string) {
    const oldest = scopeByThread.entries().next();
    if (oldest.done === true) return;
    const [threadId, tracked] = oldest.value;
    const state = yield* readScope(systemctl, tracked.unit);
    if (scopeByThread.get(threadId) !== tracked) return;
    scopeByThread.delete(threadId);
    const status = state === undefined ? "running" : classifyScope(state);
    if (status === "running" || status === "stopping") {
      scopeByThread.set(threadId, tracked);
      return;
    }
    yield* forget(systemctl, tracked.unit);
  });

  const track = Effect.fn("agentScope.track")(function* (
    systemctl: string,
    threadId: string,
    unit: string | undefined,
    shared = false,
    continuing = false,
  ) {
    const previous = scopeByThread.get(threadId);
    scopeByThread.delete(threadId);
    if (unit !== undefined) {
      scopeByThread.set(threadId, { unit, killReason: undefined, shared, continuing });
    }
    if (previous !== undefined) yield* forget(systemctl, previous.unit);
    if (scopeByThread.size > MAX_TRACKED_THREADS) yield* evictOldest(systemctl);
  });

  // On hosts the stall watch samples, a large agent other than this one is the likelier cause.
  const outOfMemoryReason = Effect.fn("agentScope.outOfMemoryReason")(function* (unit: string) {
    const now = yield* Clock.currentTimeMillis;
    const largest =
      lastSample === undefined || now - lastSample.at > SAMPLE_MAX_AGE_MS
        ? undefined
        : lastSample.scopes.reduce<SampledScope | undefined>(
            (most, scope) =>
              most === undefined || scope.memoryBytes > most.memoryBytes ? scope : most,
            undefined,
          );
    return largest !== undefined &&
      largest.unit !== unit &&
      largest.memoryBytes >= totalMemoryBytes() * STALL_MEMORY_SHARE
      ? `Killed: the host ran short of memory while ${largest.agent} used ${gigabytes(largest.memoryBytes)}.`
      : "Killed: out of memory.";
  });

  const oomKilled: AgentScopeShape["oomKilled"] = Effect.fn("agentScope.oomKilled")(
    function* (threadId) {
      const tracked = scopeByThread.get(threadId);
      if (tracked === undefined) return undefined;
      if (tracked.killReason !== undefined) return tracked.killReason;
      const stalled = stallKills.get(tracked.unit);
      if (stalled !== undefined) {
        tracked.killReason =
          `Killed: this agent stalled the host on memory at ${gigabytes(stalled.memoryBytes)}, ` +
          "so Nuko stopped it before the host's out-of-memory killer could stop other sessions.";
        return tracked.killReason;
      }
      if (tracked.continuing) return undefined;
      const scope = yield* systemd;
      if (scope === undefined) return undefined;
      for (let attempt = 0; attempt < STOPPING_POLL_ATTEMPTS; attempt++) {
        const state = yield* readScope(scope.systemctl, tracked.unit);
        if (state === undefined) return undefined;
        const status = classifyScope(state);
        if (status === "running") return undefined;
        if (status === "stopping") {
          yield* Effect.sleep(STOPPING_POLL_INTERVAL);
          continue;
        }
        yield* forget(scope.systemctl, tracked.unit);
        if (status === "gone") return undefined;
        tracked.killReason = yield* outOfMemoryReason(tracked.unit);
        yield* Effect.logWarning("Agent scope was killed: out of memory", {
          threadId,
          unit: tracked.unit,
          reason: tracked.killReason,
        });
        return tracked.killReason;
      }
      return undefined;
    },
  );

  const stop = Effect.fn("AgentScope.stop")(function* (unit: string) {
    if (!unit.startsWith("t3code-") || !unit.endsWith(".scope")) return;
    const scope = yield* systemd;
    if (scope === undefined) return;
    const state = yield* readScope(scope.systemctl, unit);
    if (
      state === undefined ||
      state.loadState !== "loaded" ||
      state.activeState !== "active" ||
      state.result === "oom-kill" ||
      state.populated === false
    )
      return;
    // The kernel counts OOM kills before signaling the victim. Let OOMPolicy
    // record the result before a manual stop can overwrite it; an unreadable
    // counter cannot rule out that race. Older managers need us to stop it, and
    // a continuing shared scope records no OOM result: a tool's past kill stays counted.
    if (
      scope.supportsOomPolicy &&
      state.oomPolicy !== "continue" &&
      (state.oomKills === undefined || state.oomKills > 0)
    )
      return;
    const stopped = yield* run(scope.systemctl, ["--user", "stop", "--no-block", unit]);
    if (stopped._tag === "None" || stopped.value.code !== 0) {
      yield* Effect.logWarning("Could not stop an exited agent's scope", {
        unit,
        exitCode: stopped._tag === "Some" ? stopped.value.code : undefined,
      });
    }
  });

  // cgroup.kill (Linux 5.14+) kills the whole tree at once; systemd's kill is the fallback.
  const sigkill = Effect.fn("agentScope.sigkill")(function* (
    systemctl: string,
    unit: string,
    controlGroup: string,
  ) {
    const killedByCgroup =
      controlGroup.length > 0 &&
      (yield* fileSystem
        .writeFileString(path.join("/sys/fs/cgroup", controlGroup, "cgroup.kill"), "1")
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ));
    if (killedByCgroup) return true;
    const killed = yield* run(systemctl, ["--user", "kill", "--signal=SIGKILL", unit]);
    return killed._tag === "Some" && killed.value.code === 0;
  });

  const kill: AgentScopeShape["kill"] = Effect.fn("AgentScope.kill")(function* (threadId) {
    const tracked = scopeByThread.get(threadId);
    if (tracked === undefined || tracked.shared) return false;
    const scope = yield* systemd;
    if (scope === undefined) return false;
    const shown = yield* run(scope.systemctl, [
      "--user",
      "show",
      tracked.unit,
      "--property=ActiveState,ControlGroup",
    ]);
    if (shown._tag === "None" || shown.value.code !== 0) return false;
    const values = parseKeyValues(shown.value.stdout);
    if (values.get("ActiveState") !== "active") return false;
    return yield* sigkill(scope.systemctl, tracked.unit, values.get("ControlGroup") ?? "");
  });

  let sliceControlGroup: string | undefined;
  const agentSliceControlGroup = Effect.fn("agentScope.agentSliceControlGroup")(function* (
    systemctl: string,
  ) {
    if (sliceControlGroup !== undefined) return sliceControlGroup;
    const shown = yield* run(systemctl, ["--user", "show", AGENT_SLICE, "--property=ControlGroup"]);
    const controlGroup =
      shown._tag === "Some" ? parseKeyValues(shown.value.stdout).get("ControlGroup") : undefined;
    // Empty until the first agent starts the slice.
    if (controlGroup === undefined || controlGroup.length === 0) return undefined;
    sliceControlGroup = controlGroup;
    return controlGroup;
  });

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

  const controlGroups: AgentScopeShape["controlGroups"] = Effect.gen(function* () {
    const scope = yield* systemd;
    if (scope === undefined) return undefined;
    const slice = yield* agentSliceControlGroup(scope.systemctl);
    if (slice === undefined) return undefined;
    const threadByUnit = new Map(
      [...scopeByThread].flatMap(([threadId, tracked]) =>
        tracked.shared ? [] : [[tracked.unit, threadId] as const],
      ),
    );
    return {
      slice,
      scopes: (yield* scopesIn(path.join(slice, ownedSlice))).map(({ unit, agent, path }) => ({
        path,
        threadId: threadByUnit.get(unit),
        agent,
      })),
    } satisfies AgentControlGroups;
  });

  // Checks every agent scope this server can stop: its own, and those in the shared slice
  // (terminals and servers that survive a restart).
  const watchStalls = Effect.fn("agentScope.watchStalls")(function* (
    systemctl: string,
    limit: number,
  ) {
    const overSince = new Map<string, number>();
    let quietUntil = 0;
    const check = Effect.gen(function* () {
      const slice = yield* agentSliceControlGroup(systemctl);
      if (slice === undefined) return;
      const now = yield* Clock.currentTimeMillis;
      const listed = [
        ...(yield* scopesIn(slice)),
        ...(yield* scopesIn(path.join(slice, ownedSlice))),
      ];
      const scopes = yield* Effect.forEach(listed, (scope) =>
        Effect.gen(function* () {
          const pressure = yield* readCgroupFile(scope.path, "memory.pressure");
          const current = yield* readCgroupFile(scope.path, "memory.current");
          return {
            ...scope,
            stall: Number(/^full avg10=([\d.]+)/m.exec(pressure)?.[1] ?? 0),
            memoryBytes: Number(current.trim()) || 0,
          } satisfies SampledScope;
        }),
      );
      lastSample = { at: now, scopes };
      const floor = totalMemoryBytes() * STALL_MEMORY_SHARE;
      const stalling = new Map(
        scopes.flatMap((scope) =>
          scope.stall >= limit && scope.memoryBytes >= floor ? [[scope.unit, scope] as const] : [],
        ),
      );
      for (const unit of overSince.keys()) if (!stalling.has(unit)) overSince.delete(unit);
      for (const unit of stalling.keys()) if (!overSince.has(unit)) overSince.set(unit, now);
      if (now < quietUntil) return;
      const worst = [...stalling.values()]
        .filter((scope) => now - overSince.get(scope.unit)! >= STALL_KILL_AFTER_MS)
        .sort((a, b) => b.stall - a.stall || b.memoryBytes - a.memoryBytes)[0];
      if (worst === undefined || !(yield* sigkill(systemctl, worst.unit, worst.path))) return;
      stallKills.set(worst.unit, worst);
      if (stallKills.size > MAX_TRACKED_THREADS) {
        stallKills.delete(stallKills.keys().next().value!);
      }
      quietUntil = now + STALL_COOLDOWN_MS;
      overSince.clear();
      yield* Effect.logWarning("Stopped an agent that stalled the host on memory", {
        unit: worst.unit,
        stall: worst.stall,
        memoryBytes: worst.memoryBytes,
        limit,
      });
    });
    yield* check.pipe(Effect.repeat(Schedule.spaced(STALL_CHECK_INTERVAL)));
  });

  if (startup?.stallLimit !== undefined) {
    yield* watchStalls(startup.systemctl, startup.stallLimit).pipe(Effect.forkIn(layerScope));
  }

  const clear: AgentScopeShape["clear"] = Effect.fn("agentScope.clear")(function* (threadId) {
    if (!scopeByThread.has(threadId)) return;
    const scope = yield* systemd;
    if (scope !== undefined) yield* track(scope.systemctl, threadId, undefined);
  });

  return {
    wrap: Effect.fn("AgentScope.wrap")(function* ({
      command,
      args,
      name,
      threadId,
      env,
      survivesRestart,
      shared,
    }) {
      const resolved = yield* resolve(command, env ?? hostEnvironment);
      if (resolved === null) return { command, args };
      const scope = yield* systemd;
      if (scope === undefined) return agentScopeCommand({ command: resolved, args, shell });
      yield* scope.applyMemoryLimits;
      const unit = unitName(name, "scope");
      // A continuing shared scope cannot attribute a tool's OOM to one thread.
      const continuing = shared === true && scope.supportsOomPolicy;
      const owned = threadId !== undefined && !continuing;
      if (threadId !== undefined)
        yield* track(scope.systemctl, threadId, unit, shared === true, continuing);
      const systemdScope: AgentSystemdScope = {
        systemdRun: scope.systemdRun,
        runtimeDir: scope.runtimeDir,
        slice: survivesRestart === true ? AGENT_SLICE : ownedSlice,
        unit,
        // Without an owning thread nothing reads the result, so let systemd
        // unload the unit even when it fails.
        options: [
          ...SCOPE_OPTIONS,
          ...(scope.supportsOomPolicy
            ? [`--property=OOMPolicy=${continuing ? "continue" : "stop"}`]
            : []),
          ...(owned ? [] : ["--collect"]),
        ],
      };
      return {
        ...agentScopeCommand({ command: anchor(resolved), args, scope: systemdScope, shell }),
        unit,
      };
    }),
    oomKilled,
    stop,
    hold: () => Effect.void,
    kill,
    controlGroups,
    clear,
  } satisfies AgentScopeShape;
});

export const layer = Layer.effect(AgentScope, make).pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provideMerge(ProviderProcesses.layer),
);
