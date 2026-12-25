// oxlint-disable effecttsgo/node-builtin-import -- fake cgroup files live in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../processRunner.ts";
import { oomdWatch, start } from "./agentStallWatch.ts";

const UBUNTU_UNIT = "ManagedOOMMemoryPressure=kill\nManagedOOMMemoryPressureLimit=2147483648\n";
const UBUNTU_CONFIG =
  "# /usr/lib/systemd/oomd.conf.d/10-oomd-defaults.conf\n[OOM]\nDefaultMemoryPressureDurationSec=20s\n";
const OWNED = "app-t3code-agents-0123456789ab.slice";

const withWatch = <A, E>(
  unitProperties: string,
  body: (input: {
    readonly watch: Effect.Success<ReturnType<typeof start>>;
    readonly scope: (path: string, stall: number, bytes: number) => string;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-stall-watch-"));
    const fake = (path: string) => path.replace("/sys/fs/cgroup", root);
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
        Effect.succeed(
          output(
            command === "systemd-analyze"
              ? UBUNTU_CONFIG
              : args[0] === "show"
                ? unitProperties
                : args[2] === "app-t3code-agents.slice"
                  ? "ControlGroup=/agents\n"
                  : "",
          ),
        ),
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
    const watch = yield* start({ systemctl: "systemctl" }, OWNED).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.TotalMemoryBytes, () => 31 * 1024 ** 3),
      Effect.provideService(HostProcess.UserId, 1),
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        readFileString: (path, encoding) =>
          sync(
            () => NodeFS.readFileSync(fake(path), "utf8"),
            fileSystem.readFileString(fake(path), encoding),
          ),
        readDirectory: (path, options) =>
          sync(() => NodeFS.readdirSync(fake(path)), fileSystem.readDirectory(fake(path), options)),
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
      return directory;
    };
    return yield* body({ watch, scope }).pipe(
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

          yield* TestClock.adjust("8 seconds");
          expect(killed(opencode)).toBe(false);
          yield* TestClock.adjust("2 seconds");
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
        yield* TestClock.adjust("2 seconds");

        expect(yield* watch.reason("a", Effect.succeed(true))).toBe(
          "Killed: the host ran short of memory while opencode used 7.9 GB.",
        );
      }),
    ),
  );
});
