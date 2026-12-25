import * as SlowClock from "../../testkit/slowClock.ts";
// oxlint-disable effecttsgo/node-builtin-import -- fake cgroup files live in a temp dir.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../processRunner.ts";
import { oomdWatch, start } from "./agentStallWatch.ts";
import { heavyJobName, type MemoryGuardRank, MemoryGuardThreadsRef } from "./memoryGuard.ts";

const UBUNTU_UNIT = "ManagedOOMMemoryPressure=kill\nManagedOOMMemoryPressureLimit=2147483648\n";
const UBUNTU_CONFIG =
  "# /usr/lib/systemd/oomd.conf.d/10-oomd-defaults.conf\n[OOM]\nDefaultMemoryPressureDurationSec=20s\n";
const OWNED = "app-t3code-agents-0123456789ab.slice";

const withWatch = <A, E>(
  unitProperties: string,
  body: (input: {
    readonly watch: Effect.Success<ReturnType<typeof start>>;
    readonly scope: (path: string, stall: number, bytes: number) => string;
    readonly stats: {
      cgroupDirectoryReads: number;
      controlGroupQueries: number;
    };
    readonly host: (average: number, current?: number) => void;
    readonly told: Array<readonly [string, string]>;
    readonly processes: Map<string, string>;
  }) => Effect.Effect<A, E>,
  ranks: Readonly<Record<string, MemoryGuardRank>> = {},
) =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-stall-watch-"));
    NodeFS.mkdirSync(NodePath.join(root, "agents", OWNED), { recursive: true });
    const fake = (path: string) => path.replace("/sys/fs/cgroup", root);
    const stats = {
      cgroupDirectoryReads: 0,
      controlGroupQueries: 0,
    };
    const output = (stdout: string): ProcessRunner.ProcessRunOutput => ({
      stdout,
      stderr: "",
      code: ChildProcessSpawner.ExitCode(0),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ command, args }) =>
        Effect.sync(() => {
          if (args[2] === "app-t3code-agents.slice") stats.controlGroupQueries += 1;
          return output(
            command === "systemd-analyze"
              ? UBUNTU_CONFIG
              : args[0] === "show"
                ? unitProperties
                : args[2] === "app-t3code-agents.slice"
                  ? "ControlGroup=/agents\n"
                  : "",
          );
        }),
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const sync = <T, E>(effect: () => T, fallback: Effect.Effect<T, E>) =>
      Effect.suspend(() => {
        try {
          return Effect.succeed(effect());
        } catch {
          return fallback;
        }
      });
    const processes = new Map<string, string>();
    let hostAverage = 0;
    let hostNow = 0;
    let stalledMicros = 0;
    let readAt = 0;
    const host = (average: number, current = average) => {
      hostAverage = average;
      hostNow = current;
    };
    const hostPressure = Clock.currentTimeMillis.pipe(
      Effect.map((now) => {
        stalledMicros += (now - readAt) * 10 * hostNow;
        readAt = now;
        return `full avg10=${hostAverage} avg60=0.00 avg300=0.00 total=${Math.round(stalledMicros)}\n`;
      }),
    );
    const told: Array<readonly [string, string]> = [];
    const watch = yield* start({ systemctl: "systemctl" }, OWNED).pipe(
      Effect.provideService(MemoryGuardThreadsRef, {
        current: {
          rank: (threadId) =>
            Effect.succeed(ranks[threadId] ?? "bot").pipe(
              Effect.delay(threadId.startsWith("slow") ? "1500 millis" : 0),
            ),
          waitsOnBackgroundWork: (threadId) => Effect.succeed(threadId === "waiting"),
          tell: (threadId, text) => Effect.sync(() => void told.push([threadId, text])),
        },
      }),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.TotalMemoryBytes, () => 31 * 1024 ** 3),
      Effect.provideService(HostProcess.UserId, 1),
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        readFileString: (path, encoding) =>
          path === "/sys/fs/cgroup/user.slice/user-1.slice/user@1.service/memory.pressure"
            ? hostPressure
            : processes.has(path)
              ? Effect.succeed(processes.get(path)!)
              : sync(
                  () => NodeFS.readFileSync(fake(path), "utf8"),
                  fileSystem.readFileString(fake(path), encoding),
                ),
        readDirectory: (path, options) =>
          Effect.suspend(() => {
            if (path.startsWith("/sys/fs/cgroup")) stats.cgroupDirectoryReads += 1;
            return sync(
              () => NodeFS.readdirSync(fake(path)),
              fileSystem.readDirectory(fake(path), options),
            );
          }),
        writeFileString: (path, data, options) =>
          sync(
            () => NodeFS.writeFileSync(fake(path), data),
            fileSystem.writeFileString(fake(path), data, options),
          ),
      }),
    );
    const scope = (path: string, stall: number, bytes: number) => {
      const directory = NodePath.join(root, "agents", path);
      NodeFS.mkdirSync(directory, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(directory, "memory.pressure"),
        `some avg10=${stall} avg60=0.00 avg300=0.00 total=1\nfull avg10=${stall} avg60=0.00 avg300=0.00 total=1\n`,
      );
      NodeFS.writeFileSync(NodePath.join(directory, "memory.current"), `${bytes}\n`);
      NodeFS.writeFileSync(NodePath.join(directory, "memory.swap.current"), "0\n");
      NodeFS.writeFileSync(NodePath.join(directory, "cgroup.procs"), "");
      return directory;
    };
    return yield* body({ watch, scope, stats, host, told, processes }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true }))),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const killed = (directory: string) => NodeFS.existsSync(NodePath.join(directory, "cgroup.kill"));

describe("agent stall watch", () => {
  it.each([
    { unit: UBUNTU_UNIT, config: UBUNTU_CONFIG, watch: { limit: 50, durationMs: 20_000 } },
    {
      unit: "ManagedOOMMemoryPressure=kill\nManagedOOMMemoryPressureLimit=0\n",
      config: "[OOM]\nDefaultMemoryPressureLimit=40%\n",
      watch: { limit: 40, durationMs: 30_000 },
    },
    {
      unit: "ManagedOOMMemoryPressure=kill\nManagedOOMMemoryPressureLimit=0\n",
      config:
        "[OOM]\nDefaultMemoryPressureLimit = 45%\nDefaultMemoryPressureDurationSec = 10 seconds\n",
      watch: { limit: 45, durationMs: 10_000 },
    },
    { unit: "ManagedOOMMemoryPressure=auto\n", config: UBUNTU_CONFIG, watch: undefined },
  ])("reads oomd's watch on the user manager ($watch)", ({ unit, config, watch }) => {
    expect(oomdWatch(unit, config)).toEqual(watch);
  });

  it.effect.each([
    { unit: UBUNTU_UNIT, stops: true },
    { unit: "ManagedOOMMemoryPressure=auto\n", stops: false },
  ])(
    "stops a large agent stalling the host alone, before oomd (oomd watching $stops)",
    ({ unit, stops }) =>
      withWatch(unit, ({ watch, scope }) =>
        Effect.gen(function* () {
          watch.launched("a", "t3code-opencode-5906764d.scope");
          const opencode = scope("t3code-opencode-5906764d.scope", 84.58, 7.9e9);
          const bot = scope(`${OWNED}/t3code-claude-5787a3f3.scope`, 46.07, 285e6);

          yield* SlowClock.adjust("8 seconds");
          expect(killed(opencode)).toBe(false);
          yield* SlowClock.adjust("2 seconds");
          expect(killed(opencode)).toBe(stops);
          expect(killed(bot)).toBe(false);
          expect(yield* watch.reason("a", Effect.succeed(false))).toBe(
            stops
              ? "Killed: this agent stalled the host on memory at 7.9 GB, so Nuko stopped it " +
                  "before the host's out-of-memory killer could stop other sessions."
              : undefined,
          );
          watch.cleared("a");
          expect(yield* watch.reason("a", Effect.succeed(false))).toBeUndefined();
        }),
      ),
  );

  it.effect("names a larger agent when the host's OOM killer stopped a small one", () =>
    withWatch(UBUNTU_UNIT, ({ watch, scope }) =>
      Effect.gen(function* () {
        watch.launched("a", "t3code-claude-2a4aedf0.scope");
        scope(`${OWNED}/t3code-claude-2a4aedf0.scope`, 0, 885e6);
        scope("t3code-opencode-5906764d.scope", 20, 7.9e9);
        yield* SlowClock.adjust("2 seconds");

        expect(yield* watch.reason("a", Effect.succeed(true))).toBe(
          "Killed: the host ran short of memory while opencode used 7.9 GB.",
        );
      }),
    ),
  );

  it.effect(
    "scans only on the 2-minute safety net while idle, drops back after clear, and resumes on next launch",
    () =>
      withWatch(UBUNTU_UNIT, ({ watch, scope, stats }) =>
        Effect.gen(function* () {
          yield* SlowClock.adjust("1 minute");
          yield* SlowClock.adjust("59 seconds");
          expect(stats.cgroupDirectoryReads).toBe(0);
          expect(stats.controlGroupQueries).toBe(0);

          yield* SlowClock.adjust("58 minutes");
          yield* SlowClock.adjust("1 second");
          expect(stats.cgroupDirectoryReads).toBe(60);
          expect(stats.controlGroupQueries).toBe(1);

          const first = scope("t3code-opencode-11111111.scope", 84.58, 7.9e9);
          const healthy = scope(`${OWNED}/t3code-claude-00000000.scope`, 0, 100e6);
          watch.launched("a", "t3code-opencode-11111111.scope");
          for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;
          expect(stats.cgroupDirectoryReads).toBeGreaterThan(60);
          yield* SlowClock.adjust("8 seconds");
          expect(killed(first)).toBe(false);
          yield* SlowClock.adjust("2 seconds");
          expect(killed(first)).toBe(true);
          expect(killed(healthy)).toBe(false);

          NodeFS.rmSync(first, { recursive: true, force: true });
          NodeFS.rmSync(healthy, { recursive: true, force: true });
          watch.cleared("a");
          for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;
          const readsAfterClear = stats.cgroupDirectoryReads;
          yield* SlowClock.adjust("1 minute");
          yield* SlowClock.adjust("59 seconds");
          expect(stats.cgroupDirectoryReads).toBe(readsAfterClear);

          const second = scope("t3code-opencode-22222222.scope", 84.58, 7.9e9);
          watch.launched("b", "t3code-opencode-22222222.scope");
          for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;
          expect(stats.cgroupDirectoryReads).toBeGreaterThan(readsAfterClear);
          yield* SlowClock.adjust("8 seconds");
          expect(killed(second)).toBe(false);
          yield* SlowClock.adjust("2 seconds");
          expect(killed(second)).toBe(true);
        }),
      ),
  );

  it.effect(
    "drops to the 2-minute safety net after the last process scope exits without cleared and keeps kill attribution",
    () =>
      withWatch(UBUNTU_UNIT, ({ watch, scope, stats }) =>
        Effect.gen(function* () {
          const first = scope("t3code-opencode-66666666.scope", 84.58, 7.9e9);
          const healthy = scope(`${OWNED}/t3code-claude-77777777.scope`, 0, 100e6);
          watch.launched("a", "t3code-opencode-66666666.scope");
          for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;
          yield* SlowClock.adjust("10 seconds");
          expect(killed(first)).toBe(true);

          NodeFS.rmSync(first, { recursive: true, force: true });
          NodeFS.rmSync(healthy, { recursive: true, force: true });
          yield* SlowClock.adjust("2 seconds");
          const readsAfterExit = stats.cgroupDirectoryReads;

          yield* SlowClock.adjust("1 minute");
          yield* SlowClock.adjust("59 seconds");
          expect(stats.cgroupDirectoryReads).toBe(readsAfterExit);
          yield* SlowClock.adjust("58 minutes");
          yield* SlowClock.adjust("1 second");
          expect(stats.cgroupDirectoryReads - readsAfterExit).toBe(60);
          expect(yield* watch.reason("a", Effect.succeed(false))).toBe(
            "Killed: this agent stalled the host on memory at 7.9 GB, so Nuko stopped it " +
              "before the host's out-of-memory killer could stop other sessions.",
          );
        }),
      ),
  );

  it.effect(
    "samples immediately when a second unit launches while another is active and preserves overSince",
    () =>
      withWatch(UBUNTU_UNIT, ({ watch, scope, stats }) =>
        Effect.gen(function* () {
          const stalling = scope("t3code-opencode-33333333.scope", 84.58, 7.9e9);
          scope(`${OWNED}/t3code-claude-44444444.scope`, 10, 285e6);
          watch.launched("a", "t3code-opencode-33333333.scope");
          watch.launched("b", "t3code-claude-44444444.scope");
          for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;

          yield* SlowClock.adjust("5 seconds");
          expect(killed(stalling)).toBe(false);

          const readsBeforeSecond = stats.cgroupDirectoryReads;
          const late = scope("t3code-opencode-88888888.scope", 84.58, 7.9e9);
          watch.cleared("b");
          watch.launched("c", "t3code-opencode-88888888.scope");
          for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;
          expect(stats.cgroupDirectoryReads).toBeGreaterThan(readsBeforeSecond);

          yield* SlowClock.adjust("4 seconds");
          expect(killed(stalling)).toBe(false);
          yield* SlowClock.adjust("2 seconds");
          expect(killed(stalling)).toBe(true);
          expect(killed(late)).toBe(false);
        }),
      ),
  );

  it.effect(
    "keeps polling for a delayed second scope when the first scope exits before the second appears",
    () =>
      withWatch(UBUNTU_UNIT, ({ watch, scope, stats }) =>
        Effect.gen(function* () {
          const first = scope(`${OWNED}/t3code-claude-aaaaaaaa.scope`, 0, 100e6);
          watch.launched("a", "t3code-claude-aaaaaaaa.scope");
          for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;

          watch.launched("b", "t3code-opencode-bbbbbbbb.scope");
          for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;
          for (let n = 0; n < 5; n += 1) {
            watch.launched(`sibling-${n}`, `t3code-claude-0000000${n}.scope`);
            for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;
            watch.cleared(`sibling-${n}`);
          }

          NodeFS.rmSync(first, { recursive: true, force: true });
          yield* SlowClock.adjust("3 seconds");

          const delayed = scope("t3code-opencode-bbbbbbbb.scope", 84.58, 7.9e9);
          yield* SlowClock.adjust("9 seconds");
          expect(killed(delayed)).toBe(false);
          yield* SlowClock.adjust("2 seconds");
          expect(killed(delayed)).toBe(true);

          NodeFS.rmSync(delayed, { recursive: true, force: true });
          yield* SlowClock.adjust("2 seconds");
          const readsAfterExit = stats.cgroupDirectoryReads;
          yield* SlowClock.adjust("1 minute");
          yield* SlowClock.adjust("59 seconds");
          expect(stats.cgroupDirectoryReads).toBe(readsAfterExit);
        }),
      ),
  );

  it.effect(
    "catches and kills a stalled scope within the 2-minute safety net even if launched was dropped",
    () =>
      withWatch(UBUNTU_UNIT, ({ scope, stats }) =>
        Effect.gen(function* () {
          const stalled = scope("t3code-opencode-cccccccc.scope", 84.58, 7.9e9);
          scope(`${OWNED}/t3code-claude-dddddddd.scope`, 0, 100e6);

          yield* SlowClock.adjust("1 minute");
          yield* SlowClock.adjust("59 seconds");
          expect(stats.cgroupDirectoryReads).toBe(0);
          expect(killed(stalled)).toBe(false);

          yield* SlowClock.adjust("1 second");
          expect(stats.cgroupDirectoryReads).toBe(2);
          expect(killed(stalled)).toBe(false);

          yield* SlowClock.adjust("8 seconds");
          expect(killed(stalled)).toBe(false);
          yield* SlowClock.adjust("2 seconds");
          expect(killed(stalled)).toBe(true);
        }),
      ),
  );

  it.effect(
    "stays active and keeps overSince when the last registered thread clears while a dropped-launch scope is still stalling",
    () =>
      withWatch(UBUNTU_UNIT, ({ watch, scope }) =>
        Effect.gen(function* () {
          const registered = scope(`${OWNED}/t3code-claude-eeeeeeee.scope`, 0, 100e6);
          const dropped = scope("t3code-opencode-ffffffff.scope", 84.58, 7.9e9);
          watch.launched("a", "t3code-claude-eeeeeeee.scope");
          for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;

          yield* SlowClock.adjust("6 seconds");
          expect(killed(dropped)).toBe(false);

          NodeFS.rmSync(registered, { recursive: true, force: true });
          watch.cleared("a");
          for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;

          yield* SlowClock.adjust("2 seconds");
          expect(killed(dropped)).toBe(false);
          yield* SlowClock.adjust("2 seconds");
          expect(killed(dropped)).toBe(true);
        }),
      ),
  );

  it.effect(
    "stops one agent at a time when the host stalls: workers, then Bots, the owner's last",
    () =>
      withWatch(
        UBUNTU_UNIT,
        ({ watch, scope, host, told }) =>
          Effect.gen(function* () {
            const agent = (id: string, stall: number, bytes: number) => {
              const unit = `t3code-claude-${id}.scope`;
              return scope(`${OWNED}/${unit}`, stall, bytes);
            };
            const owner = agent("00000001", 45, 3e9);
            const bot = agent("00000002", 40, 2e9);
            const light = agent("00000003", 45, 1e9);
            const swapped = agent("00000004", 5, 1e9);
            NodeFS.writeFileSync(NodePath.join(swapped, "memory.swap.current"), "2000000000\n");
            const small = agent("00000005", 49, 9e7);
            const unknown = agent("00000006", 49, 4e9);
            const ids = ["owner", "waiting", "light", "swapped", "small"];
            ids.forEach((id, index) =>
              watch.launched(id, `t3code-claude-0000000${index + 1}.scope`),
            );
            const order = () =>
              Object.entries({ owner, bot, light, swapped, small, unknown }).flatMap(
                ([name, directory]) => (killed(directory) ? [name] : []),
              );
            const gone = (directory: string) => NodeFS.rmSync(directory, { recursive: true });

            host(49);
            yield* SlowClock.adjust("30 seconds");
            expect(order()).toEqual([]);

            host(57);
            yield* SlowClock.adjust("8 seconds");
            expect(order()).toEqual(["swapped"]);
            expect(yield* watch.reason("swapped", Effect.succeed(false))).toBe(
              "Killed: the host ran out of memory, so Nuko stopped this agent (3.0 GB) " +
                "to keep the others running. Its work did not fail by itself and can be started again.",
            );
            gone(swapped);
            yield* SlowClock.adjust("4 seconds");
            expect(order()).toEqual([]);
            yield* SlowClock.adjust("2 seconds");
            expect(order()).toEqual(["light"]);
            gone(light);
            host(57, 20);
            yield* SlowClock.adjust("30 seconds");
            expect(order()).toEqual([]);
            host(57);
            yield* SlowClock.adjust("4 seconds");
            expect(order()).toEqual(["bot"]);
            expect(told.map(([threadId]) => threadId)).toEqual(["waiting"]);
            gone(bot);
            host(10);
            yield* SlowClock.adjust("60 seconds");
            expect(order()).toEqual([]);
            host(57);
            yield* SlowClock.adjust("8 seconds");
            expect(order()).toEqual(["owner"]);
          }),
        { owner: "owner", waiting: "bot", light: "worker", swapped: "worker", small: "worker" },
      ),
  );

  it.effect("keeps the order when the owner's agent stalls too, also in a session it joined", () =>
    withWatch(
      UBUNTU_UNIT,
      ({ watch, scope, host }) =>
        Effect.gen(function* () {
          const shared = scope(`${OWNED}/t3code-codex-00000001.scope`, 80, 9e9);
          const worker = scope(`${OWNED}/t3code-claude-00000002.scope`, 10, 1e9);
          watch.launched("launcher", "t3code-codex-00000001.scope");
          watch.cleared("owner");
          watch.joined("owner", ["launcher"]);
          watch.launched("worker", "t3code-claude-00000002.scope");
          host(57);
          yield* SlowClock.adjust("8 seconds");
          expect([killed(shared), killed(worker)]).toEqual([false, true]);
          NodeFS.rmSync(worker, { recursive: true });
          yield* SlowClock.adjust("8 seconds");
          expect(killed(shared)).toBe(true);
          expect(yield* watch.reason("owner", Effect.succeed(false))).toMatch(/9\.0 GB/);
        }),
      { launcher: "worker", worker: "worker", owner: "owner" },
    ),
  );

  it.effect("leaves an agent alone while its build just ended or while it installs Nuko", () =>
    withWatch(
      UBUNTU_UNIT,
      ({ watch, scope, host, processes }) =>
        Effect.gen(function* () {
          const run = (pid: number, ...argv: ReadonlyArray<string>) => {
            processes.set(`/proc/${pid}/cmdline`, argv.join("\0"));
            processes.set(`/proc/${pid}/stat`, `${pid} (x) S 1 ${"0 ".repeat(17)}77 0`);
            processes.set(`/proc/${pid}/status`, "VmRSS:\t 900000 kB\n");
          };
          const gone = 4_194_305;
          const installer = gone + 1;
          run(gone, "node", "/w/node_modules/.bin/vitest", "run");
          run(installer, "node", "/h/.nuko/maintenance/service.ts", "update");
          const installing = scope(`${OWNED}/t3code-claude-00000001.scope`, 80, 9e9);
          const worker = scope(`${OWNED}/t3code-claude-00000002.scope`, 10, 1e9);
          NodeFS.writeFileSync(NodePath.join(installing, "cgroup.procs"), `${installer}\n`);
          NodeFS.writeFileSync(NodePath.join(worker, "cgroup.procs"), `${gone}\n`);
          watch.launched("installing", "t3code-claude-00000001.scope");
          watch.launched("worker", "t3code-claude-00000002.scope");
          host(57);
          yield* SlowClock.adjust("20 seconds");
          expect([killed(installing), killed(worker)]).toEqual([false, false]);
          NodeFS.writeFileSync(NodePath.join(worker, "cgroup.procs"), "");
          yield* SlowClock.adjust("2 seconds");
          expect([killed(installing), killed(worker)]).toEqual([false, true]);
          host(0);
          yield* SlowClock.adjust("30 seconds");
          expect(killed(installing)).toBe(false);
        }),
      { installing: "worker", worker: "worker" },
    ),
  );

  it.effect("stops a small worker before a large Bot, and nobody once the stall is over", () =>
    withWatch(
      UBUNTU_UNIT,
      ({ watch, scope, host }) =>
        Effect.gen(function* () {
          const bot = scope(`${OWNED}/t3code-claude-00000001.scope`, 10, 2e9);
          const worker = scope(`${OWNED}/t3code-claude-00000002.scope`, 10, 3e8);
          watch.launched("slow bot", "t3code-claude-00000001.scope");
          watch.launched("worker", "t3code-claude-00000002.scope");
          host(57);
          yield* SlowClock.adjust("6 seconds");
          host(57, 0);
          yield* SlowClock.adjust("4 seconds");
          expect([killed(bot), killed(worker)]).toEqual([false, false]);
          host(57);
          yield* SlowClock.adjust("2 seconds");
          host(49, 57);
          yield* SlowClock.adjust("4 seconds");
          expect([killed(bot), killed(worker)]).toEqual([false, false]);
          host(57);
          yield* SlowClock.adjust("10 seconds");
          expect([killed(bot), killed(worker)]).toEqual([false, true]);
        }),
      { "slow bot": "bot", worker: "worker" },
    ),
  );

  it.effect("stops the largest worker first when no turn's origin can be read", () =>
    withWatch(
      UBUNTU_UNIT,
      ({ watch, scope, host }) =>
        Effect.gen(function* () {
          const bot = scope(`${OWNED}/t3code-claude-00000001.scope`, 10, 3e9);
          const small = scope(`${OWNED}/t3code-claude-00000002.scope`, 10, 5e8);
          const large = scope(`${OWNED}/t3code-claude-00000003.scope`, 10, 1e9);
          watch.launched("bot", "t3code-claude-00000001.scope");
          watch.launched("small", "t3code-claude-00000002.scope");
          watch.launched("large", "t3code-claude-00000003.scope");
          host(57);
          yield* SlowClock.adjust("8 seconds");
          expect([bot, small, large].map(killed)).toEqual([false, false, true]);
        }),
      { bot: "owner", small: "unread worker", large: "unread worker" },
    ),
  );

  it.effect(
    "still stops the largest agent, one at a time, when nothing about any can be read",
    () =>
      withWatch(
        UBUNTU_UNIT,
        ({ watch, scope, host }) =>
          Effect.gen(function* () {
            const small = scope(`${OWNED}/t3code-claude-00000001.scope`, 10, 1e9);
            const large = scope(`${OWNED}/t3code-claude-00000002.scope`, 10, 3e9);
            watch.launched("small", "t3code-claude-00000001.scope");
            watch.launched("large", "t3code-claude-00000002.scope");
            host(57);
            yield* SlowClock.adjust("8 seconds");
            expect([small, large].map(killed)).toEqual([false, true]);
          }),
        { small: "owner", large: "owner" },
      ),
  );

  it.effect("leaves a shared agent alone once it no longer knows all of its threads", () =>
    withWatch(
      UBUNTU_UNIT,
      ({ watch, scope, host }) =>
        Effect.gen(function* () {
          const shared = scope(`${OWNED}/t3code-codex-00000001.scope`, 10, 9e9);
          const worker = scope(`${OWNED}/t3code-claude-00000002.scope`, 10, 1e9);
          watch.launched("owner", "t3code-codex-00000001.scope");
          watch.joined("sharing", ["owner"]);
          for (let index = 0; index < 498; index += 1) {
            watch.launched(`ended ${index}`, `t3code-claude-ended-${index}.scope`);
          }
          watch.launched("worker", "t3code-claude-00000002.scope");
          host(57);
          yield* SlowClock.adjust("30 seconds");
          expect([shared, worker].map(killed)).toEqual([false, true]);
        }),
      { owner: "owner", sharing: "worker", worker: "worker" },
    ),
  );

  it.effect("leaves an agent alone when it cannot tell whether it installs Nuko", () =>
    withWatch(UBUNTU_UNIT, ({ watch, scope, host }) =>
      Effect.gen(function* () {
        const unread = scope(`${OWNED}/t3code-claude-00000001.scope`, 10, 3e9);
        NodeFS.rmSync(NodePath.join(unread, "cgroup.procs"));
        watch.launched("unread", "t3code-claude-00000001.scope");
        host(57);
        yield* SlowClock.adjust("30 seconds");
        expect(killed(unread)).toBe(false);
      }),
    ),
  );

  it.effect("stops a build before the agent that runs it, and tells its thread", () =>
    withWatch(UBUNTU_UNIT, ({ watch, scope, host, told }) =>
      Effect.gen(function* () {
        const build = NodeChildProcess.spawn(
          process.execPath,
          [
            "-e",
            "globalThis.held = Buffer.alloc(3e8, 1); console.log('ready'); setInterval(() => {}, 1e6)",
          ],
          { argv0: "vitest", stdio: ["ignore", "pipe", "ignore"] },
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => build.kill("SIGKILL")));
        const ended = new Promise<string | null>((resolve) =>
          build.once("exit", (_code, signal) => resolve(signal)),
        );
        yield* Effect.promise(() => new Promise((resolve) => build.stdout.once("data", resolve)));
        watch.launched("a", "t3code-claude-00000001.scope");
        const agent = scope(`${OWNED}/t3code-claude-00000001.scope`, 40, 3e9);
        NodeFS.writeFileSync(
          NodePath.join(agent, "cgroup.procs"),
          `${process.pid}\n${build.pid}\n`,
        );

        host(57);
        yield* SlowClock.adjust("8 seconds");
        expect(yield* Effect.promise(() => ended)).toBe("SIGKILL");
        expect(killed(agent)).toBe(false);
        expect(told[0]?.[1]).toMatch(
          /^This machine ran out of memory, so Nuko stopped vitest \(0\.\d GB\)/,
        );
      }).pipe(Effect.scoped),
    ),
  );

  it.each([
    [["node", "/w/node_modules/.bin/vitest", "run"], "vitest"],
    [["node (vitest 3)"], undefined],
    [["/usr/bin/node", "/opt/pnpm/bin/pnpm.cjs", "install", "--frozen-lockfile"], "pnpm install"],
    [["pnpm", "run", "test:unit"], "pnpm test:unit"],
    [["cargo", "build", "--release"], "cargo build"],
    [["npm", "exec", "chrome-devtools-mcp@1.11.0"], undefined],
    [["pnpm", "run", "dev"], undefined],
    [["/bin/sh", "-c", "script", "t3-agent", "claude", "run pnpm install"], undefined],
    [["claude", "--append-system-prompt", "always run pnpm test"], undefined],
    [["postgres", "-D", "/data"], undefined],
  ])("names %j as the job %s", (argv, job) => {
    expect(heavyJobName(argv)).toBe(job);
  });
});
