// oxlint-disable effecttsgo/node-builtin-import -- A NukoScript run is a child process with an IPC channel and kill signals, which Effect's process API does not expose.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";

import * as HostProcess from "@t3tools/shared/HostProcess";

import type { FromWorker, ScriptFailureKind, ToWorker, WireFromWorker } from "./protocol.ts";

/**
 * Runs one NukoScript program in its own worker process. Nothing the program does runs on the
 * server's event loop: the server only answers its host calls, each as an ordinary Effect with a
 * timeout, and kills the process at the deadline.
 */

export interface ScriptLimits {
  /**
   * psychoscript's own budget, summed across resumes. The TypeScript engine counts wall time,
   * waits on host calls included, so it bounds a busy loop and a slow host alike.
   */
  readonly timeoutMs: number;
  /** The worker is killed at this wall time, whatever it is doing. */
  readonly deadlineMs: number;
  readonly maxHeapMb: number;
  readonly maxRssBytes: number;
  readonly maxOutputBytes: number;
  readonly maxSnapshotBytes: number;
  readonly maxHostCalls: number;
  readonly hostCallTimeoutMs: number;
  /** Bytes of one host call's arguments or answer, as JSON. */
  readonly maxMessageBytes: number;
  /** Bytes of the program's state, as JSON. */
  readonly maxStateBytes: number;
}

const DEFAULT_SCRIPT_LIMITS: ScriptLimits = {
  timeoutMs: 5_000,
  deadlineMs: 10_000,
  maxHeapMb: 64,
  maxRssBytes: 256 * 1024 * 1024,
  maxOutputBytes: 32 * 1024,
  maxSnapshotBytes: 256 * 1024,
  maxHostCalls: 100,
  hostCallTimeoutMs: 4_000,
  maxMessageBytes: 512 * 1024,
  maxStateBytes: 64 * 1024,
};

/** At most this many programs run at once on one server; the rest wait their turn. */
const MAX_CONCURRENT_SCRIPTS = 2;

export class ScriptHostFailure extends Schema.TaggedError<ScriptHostFailure>()(
  "NukoScriptHostFailure",
  { kind: Schema.String, message: Schema.String },
) {}

export interface ScriptHostFunction<R> {
  readonly name: string;
  readonly handle: (args: ReadonlyArray<unknown>) => Effect.Effect<unknown, ScriptHostFailure, R>;
}

export type ScriptWaitAnswer =
  | { readonly ready: true; readonly value: unknown }
  | { readonly ready: false };

export interface ScriptRunOptions {
  readonly applyAddressSpaceLimit?: (
    command: string,
    pid: number,
    addressSpaceBytes: number,
  ) => Effect.Effect<boolean>;
  readonly residentBytes?: (platform: NodeJS.Platform, pid: number) => Promise<number | null>;
}

export interface ScriptRunInput<R> {
  readonly code?: string | undefined;
  readonly resume?: Uint8Array | undefined;
  /** The author's source when `code` wraps it; it must compile on its own. */
  readonly body?: string | undefined;
  /** Only check that `code` compiles: a `Returned` null outcome, or `Failed` with the syntax error. */
  readonly compileOnly?: boolean | undefined;
  readonly functions: ReadonlyArray<ScriptHostFunction<R>>;
  /** Data the program reads without a host call, by dotted name: `nuko.snapshot()`. */
  readonly values?: Readonly<Record<string, unknown>> | undefined;
  /** Durable waits by kind: `nuko.wait.<kind>(...)`. */
  readonly waits?: Readonly<
    Record<string, (data: unknown) => Effect.Effect<ScriptWaitAnswer, ScriptHostFailure, R>>
  >;
  readonly state: unknown;
  readonly limits?: Partial<ScriptLimits> | undefined;
}

export interface ScriptRunStats {
  readonly wallMs: number;
  readonly hostCalls: number;
}

export type ScriptOutcome =
  | {
      readonly _tag: "Returned";
      readonly value: unknown;
      readonly state: unknown;
      readonly logs: ReadonlyArray<string>;
      readonly stats: ScriptRunStats;
    }
  | {
      readonly _tag: "Parked";
      readonly bytes: Uint8Array;
      readonly waits: ReadonlyArray<{ readonly kind: string; readonly data: unknown }>;
      readonly state: unknown;
      readonly logs: ReadonlyArray<string>;
      readonly stats: ScriptRunStats;
    }
  | {
      readonly _tag: "Failed";
      readonly kind: ScriptFailureKind;
      readonly message: string;
      readonly logs: ReadonlyArray<string>;
      readonly stats: ScriptRunStats;
    };

const STDERR_TAIL_BYTES = 4_096;

const jsonBytes = (value: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

/** The worker entry: the TypeScript source when the server runs from source, else the bundle's. */
const workerEntry = (): { readonly path: string; readonly fromSource: boolean } => {
  const fromSource = import.meta.url.endsWith(".ts");
  return {
    path: NodeURL.fileURLToPath(
      new URL(
        fromSource ? "../../nuko-script-worker.ts" : "./nuko-script-worker.mjs",
        import.meta.url,
      ),
    ),
    fromSource,
  };
};

/**
 * What the worker may read under Node's permission model: its own code, and the `package.json`
 * files and `node_modules` folders Node walks up the tree to resolve psychoscript. Nothing else:
 * no home directory, no secrets.
 */
const readablePaths = (entry: string): ReadonlyArray<string> => {
  const paths = new Set<string>();
  const add = (path: string) => {
    paths.add(path);
    try {
      paths.add(NodeFS.realpathSync(path));
    } catch {
      // A path that does not exist needs no grant.
    }
  };
  let directory = NodePath.dirname(entry);
  add(directory);
  while (true) {
    for (const name of ["node_modules", "package.json"]) {
      const candidate = NodePath.join(directory, name);
      if (NodeFS.existsSync(candidate)) add(candidate);
    }
    const parent = NodePath.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return [...paths];
};

/** Set once a runtime refuses the permission flags (Electron's Node does), so later runs skip them. */
let permissionFlagsRefused = false;

/** Whether workers run under Node's permission model in this process. */
export const scriptPermissionsActive = () => !permissionFlagsRefused;

const workerArgs = (
  entry: { readonly path: string; readonly fromSource: boolean },
  limits: ScriptLimits,
) => [
  `--max-old-space-size=${limits.maxHeapMb}`,
  "--max-semi-space-size=4",
  "--disallow-code-generation-from-strings",
  ...(permissionFlagsRefused
    ? []
    : [
        // No --allow-worker: a worker thread can start without the permission model.
        "--permission",
        ...readablePaths(entry.path).map((path) => `--allow-fs-read=${path}`),
      ]),
  ...(entry.fromSource ? ["--experimental-strip-types", "--no-warnings"] : []),
  entry.path,
];

const scriptSlots = Semaphore.makeUnsafe(MAX_CONCURRENT_SCRIPTS);

/**
 * Memory a worker may not take from the server: a worker starts only when at least this much is
 * free, both on the machine and under the server's own cgroup limit (Linux), so a worker that
 * reaches its cap cannot push the server's cgroup into an out-of-memory kill.
 */
const MIN_MEMORY_HEADROOM_BYTES = 768 * 1024 * 1024;

const readText = (path: string): string | null => {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

/**
 * Memory left under the tightest cgroup v2 limit from `cgroup` up to `root`: a cgroup that says
 * `max` can still sit under a parent with a finite limit, which its whole subtree shares.
 * Null when no level has a limit.
 */
export const cgroupHeadroomBytes = (root: string, cgroup: string): number | null => {
  let headroom: number | null = null;
  let dir = NodePath.join(root, cgroup);
  while (dir === root || dir.startsWith(`${root}${NodePath.sep}`)) {
    const max = readText(NodePath.join(dir, "memory.max"))?.trim();
    const current = readText(NodePath.join(dir, "memory.current"))?.trim();
    if (max !== undefined && max !== "max" && current !== undefined) {
      const left = Number(max) - Number(current);
      if (Number.isFinite(left)) headroom = headroom === null ? left : Math.min(headroom, left);
    }
    if (dir === root) break;
    dir = NodePath.dirname(dir);
  }
  return headroom;
};

/** Free memory for a new worker: the smallest of the machine's and every enclosing cgroup's. */
const memoryHeadroomBytes = async (platform: NodeJS.Platform): Promise<number | null> => {
  if (platform !== "linux") return null;
  const available = /^MemAvailable:\s+(\d+)\s+kB/mu.exec(readText("/proc/meminfo") ?? "")?.[1];
  const machine = available === undefined ? null : Number(available) * 1024;
  const cgroup = /^0::(.*)$/mu.exec(readText("/proc/self/cgroup") ?? "")?.[1];
  const limited = cgroup === undefined ? null : cgroupHeadroomBytes("/sys/fs/cgroup", cgroup);
  return machine === null ? limited : limited === null ? machine : Math.min(machine, limited);
};

const WORKER_ADDRESS_SPACE_SLACK_BYTES = 64 * 1024 * 1024;

export const workerAddressSpaceBytes = (baselineBytes: number, maxRssBytes: number): number =>
  baselineBytes + maxRssBytes + WORKER_ADDRESS_SPACE_SLACK_BYTES;

const virtualBytes = (pid: number): number | null => {
  const status = readText(`/proc/${pid}/status`);
  const kb = /^VmSize:\s+(\d+)\s+kB/mu.exec(status ?? "")?.[1];
  return kb === undefined ? null : Number(kb) * 1024;
};

/**
 * The worker's resident memory in bytes, read by the server from outside the worker: a program
 * that blocks its own thread (a regular expression match, a long loop) cannot stop this. Linux
 * reads /proc; macOS asks ps; elsewhere it is unknown and only the V8 heap flag and the deadline
 * bound the worker.
 */
const residentBytes = (platform: NodeJS.Platform, pid: number): Promise<number | null> => {
  if (platform === "linux") {
    try {
      const status = NodeFS.readFileSync(`/proc/${pid}/status`, "utf8");
      const kb = /^VmRSS:\s+(\d+)\s+kB/mu.exec(status)?.[1];
      return Promise.resolve(kb === undefined ? null : Number(kb) * 1024);
    } catch {
      return Promise.resolve(null);
    }
  }
  if (platform === "darwin") {
    return new Promise((resolve) => {
      NodeChildProcess.execFile("ps", ["-o", "rss=", "-p", String(pid)], (error, stdout) => {
        const kb = Number(stdout.trim());
        resolve(error !== null || !Number.isFinite(kb) || kb <= 0 ? null : kb * 1024);
      });
    });
  }
  return Promise.resolve(null);
};

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const decodeWorkerMessage = (json: string): FromWorker | null => {
  const decoded = Option.getOrNull(decodeJson(json));
  return typeof decoded === "object" && decoded !== null && "t" in decoded
    ? (decoded as FromWorker)
    : null;
};

type Event =
  | { readonly _tag: "message"; readonly message: FromWorker }
  | { readonly _tag: "oversized" }
  | { readonly _tag: "exit"; readonly code: number | null; readonly signal: string | null };

/**
 * Runs a program to its end, its first park, or its failure. Never fails: every problem is a
 * `Failed` outcome. Interrupting it kills the worker and every host call still running.
 */
export const runScript = <R = never>(
  input: ScriptRunInput<R>,
  options: ScriptRunOptions = {},
): Effect.Effect<ScriptOutcome, never, R> => scriptSlots.withPermit(runScriptNow(input, options));

const runScriptNow = Effect.fn("NukoScript.run")(function* <R = never>(
  input: ScriptRunInput<R>,
  options: ScriptRunOptions,
) {
  const limits: ScriptLimits = { ...DEFAULT_SCRIPT_LIMITS, ...input.limits };
  const startedAt = yield* Clock.currentTimeMillis;
  let hostCalls = 0;
  let wallMs = 0;
  const stats = (): ScriptRunStats => ({ wallMs, hostCalls });
  const failed = (kind: ScriptFailureKind, message: string, logs: ReadonlyArray<string> = []) =>
    ({ _tag: "Failed", kind, message, logs, stats: stats() }) as const satisfies ScriptOutcome;

  if (yield* HostProcess.IsExecutable) {
    return failed("unavailable", "NukoScript does not run in the single-executable build yet.");
  }
  const hostPlatform = yield* HostProcess.Platform;
  // Without a way to read the worker's memory, typed arrays would have no cap.
  if (hostPlatform !== "linux" && hostPlatform !== "darwin") {
    return failed("unavailable", `NukoScript cannot cap a worker's memory on ${hostPlatform} yet.`);
  }
  // On Linux the kernel caps the worker's address space too, so a burst between two memory
  // polls fails inside the worker instead of reaching a shared memory limit.
  const prlimit =
    hostPlatform === "linux"
      ? ["/usr/bin/prlimit", "/bin/prlimit"].find((path) => NodeFS.existsSync(path))
      : undefined;
  if (hostPlatform === "linux" && prlimit === undefined) {
    return failed("unavailable", "NukoScript needs prlimit to cap a worker's memory on Linux.");
  }
  const headroom = yield* Effect.promise(() => memoryHeadroomBytes(hostPlatform));
  if (headroom !== null && headroom < MIN_MEMORY_HEADROOM_BYTES) {
    return failed(
      "unavailable",
      "Too little memory is left to run a worker beside the server; the model runs instead.",
    );
  }
  const executable = yield* HostProcess.ExecutablePath;
  const entry = workerEntry();

  const attempt = Effect.fn("NukoScript.attempt")(function* () {
    const events = yield* Queue.unbounded<Event>();
    let stderrTail = "";
    let heapOutOfMemory = false;
    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        NodeChildProcess.spawn(executable, workerArgs(entry, limits), {
          // No secrets or tokens reach a program's process.
          env: { ELECTRON_RUN_AS_NODE: "1" },
          stdio: ["ignore", "ignore", "pipe", "ipc"],
          serialization: "advanced",
          windowsHide: true,
        }),
      ),
      (spawned) =>
        Effect.sync(() => {
          if (spawned.exitCode === null && spawned.signalCode === null) spawned.kill("SIGKILL");
        }),
    );
    let memoryKilled = false;
    let memoryUnreadable = false;
    let workerReady = false;
    const platform = yield* HostProcess.Platform;
    // Polled from the server, so a worker that blocks its own thread cannot stop it.
    yield* Effect.promise(async () => {
      const pid = child.pid;
      if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
      const rss = await (options.residentBytes ?? residentBytes)(platform, pid);
      if (child.exitCode !== null || (rss !== null && rss <= limits.maxRssBytes)) return;
      // Unreadable memory is no cap, so the worker stops; its exit tells whether it had already ended.
      if (rss === null) memoryUnreadable = true;
      else memoryKilled = true;
      child.kill("SIGKILL");
    }).pipe(
      Effect.repeat(Schedule.spaced(Duration.millis(platform === "linux" ? 25 : 50))),
      Effect.forkScoped,
    );
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      const joined = stderrTail + chunk;
      if (/heap out of memory/u.test(joined)) heapOutOfMemory = true;
      stderrTail = joined.slice(-STDERR_TAIL_BYTES);
    });
    // The worker sends one measured JSON string per message; anything else, or a string over
    // the largest message the worker may send, ends the run before it is decoded.
    const wireLimit = limits.maxMessageBytes + limits.maxStateBytes + 4_096;
    child.on("message", (wire: WireFromWorker) => {
      const json = typeof wire === "object" && wire !== null ? wire.json : undefined;
      if (typeof json !== "string" || json.length > wireLimit) {
        Queue.offerUnsafe(events, { _tag: "oversized" });
        return;
      }
      const decoded = decodeWorkerMessage(json);
      if (decoded === null) {
        Queue.offerUnsafe(events, { _tag: "oversized" });
        return;
      }
      const message: FromWorker =
        wire.t === "wire-parked" && decoded.t === "parked"
          ? { ...decoded, bytes: wire.bytes }
          : decoded;
      Queue.offerUnsafe(events, { _tag: "message", message });
    });
    child.on("error", () => {
      Queue.offerUnsafe(events, { _tag: "exit", code: null, signal: "error" });
    });
    // "close" comes after stderr has ended, so the diagnostics below see all of it.
    child.on("close", (code, signal) => {
      Queue.offerUnsafe(events, { _tag: "exit", code, signal });
    });
    const send = (message: ToWorker) =>
      Effect.sync(() => {
        if (child.connected) child.send(message);
      });
    const calls = yield* FiberSet.make<void, never>();

    const answer = (id: number, effect: Effect.Effect<unknown, ScriptHostFailure, R>) =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(limits.hostCallTimeoutMs),
          orElse: () =>
            Effect.fail(
              new ScriptHostFailure({
                kind: "HostTimeout",
                message: `The host call took longer than ${limits.hostCallTimeoutMs} ms.`,
              }),
            ),
        }),
        Effect.filterOrFail(
          (value) => jsonBytes(value) <= limits.maxMessageBytes,
          () =>
            new ScriptHostFailure({
              kind: "TooLarge",
              message: `The answer is over ${limits.maxMessageBytes} bytes.`,
            }),
        ),
        Effect.exit,
        Effect.flatMap((exit) =>
          send(
            Exit.isSuccess(exit)
              ? { t: "reply", id, ok: true, value: exit.value }
              : {
                  t: "reply",
                  id,
                  ok: false,
                  ...Option.match(Exit.findErrorOption(exit), {
                    onNone: () => ({ kind: "HostError", message: "The host call failed." }),
                    onSome: (error) => ({ kind: error.kind, message: error.message }),
                  }),
                },
          ),
        ),
      );

    const exitSignal = Effect.gen(function* () {
      const taken: Event[] = [];
      while (true) {
        const event = yield* Queue.take(events);
        taken.push(event);
        if (event._tag !== "exit") continue;
        for (const earlier of taken) Queue.offerUnsafe(events, earlier);
        return event.signal;
      }
    });

    const loop: Effect.Effect<ScriptOutcome, never, R> = Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(events);
        if (event._tag === "oversized")
          return failed("too-large", "The worker sent a message over its cap.");
        if (event._tag === "exit") {
          // Before ready the program has not run yet: a kill then is the host's, not the program's.
          if (memoryKilled || heapOutOfMemory || (memoryUnreadable && event.signal !== null))
            return failed(
              workerReady ? "memory" : "unavailable",
              "The program used more memory than it may.",
            );
          // Only a runtime that does not know the flags drops them; a denied read at startup is a
          // broken grant, and the sandbox never runs without its walls because of one.
          if (
            /bad option: --(?:permission|allow-fs-read)/u.test(stderrTail) &&
            !permissionFlagsRefused
          )
            return failed("unavailable", "PERMISSION_FLAGS_REFUSED");
          // A worker that never got ready failed on this host, not in the program.
          return failed(
            workerReady ? "crashed" : "unavailable",
            `The worker stopped (${event.signal ?? `exit ${event.code}`}) before the program finished.`,
          );
        }
        // Once the memory poll has rejected the run, nothing the worker sent after counts.
        if (memoryKilled || (memoryUnreadable && (yield* exitSignal) !== null))
          return failed("memory", "The program used more memory than it may.");
        const message = event.message;
        switch (message.t) {
          case "ready": {
            if (prlimit !== undefined) {
              const pid = child.pid;
              const baseline = pid === undefined ? null : virtualBytes(pid);
              if (pid === undefined || baseline === null)
                return failed("unavailable", "Could not read the worker's memory layout.");
              const limit = workerAddressSpaceBytes(baseline, limits.maxRssBytes);
              const applyLimit = options.applyAddressSpaceLimit;
              const applied =
                applyLimit === undefined
                  ? yield* Effect.promise(
                      () =>
                        new Promise<boolean>((resolve) => {
                          NodeChildProcess.execFile(
                            prlimit,
                            [`--pid=${pid}`, `--as=${limit}`],
                            (error) => resolve(error === null),
                          );
                        }),
                    )
                  : yield* applyLimit(prlimit, pid, limit);
              if (!applied)
                return failed("unavailable", "Could not cap the worker's address space.");
            }
            workerReady = true;
            if (jsonBytes(input.state) + jsonBytes(input.values ?? {}) > limits.maxMessageBytes)
              return failed("too-large", "The program's state is too large.");
            yield* send({
              t: "start",
              code: input.code,
              resume: input.resume,
              compileOnly: input.compileOnly,
              body: input.body,
              functions: input.functions.map(({ name }) => name),
              values: input.values ?? {},
              waits: Object.keys(input.waits ?? {}),
              state: input.state,
              limits: {
                timeoutMs: limits.timeoutMs,
                maxOutputBytes: limits.maxOutputBytes,
                maxSnapshotBytes: limits.maxSnapshotBytes,
                maxResultBytes: limits.maxOutputBytes,
                maxStateBytes: limits.maxStateBytes,
                maxMessageBytes: limits.maxMessageBytes,
              },
            });
            break;
          }
          case "unavailable":
            return failed("unavailable", message.message);
          case "call":
          case "wait": {
            hostCalls += 1;
            const refuse = (kind: string, text: string) =>
              send({ t: "reply", id: message.id, ok: false, kind, message: text });
            if (hostCalls > limits.maxHostCalls) {
              yield* refuse(
                "TooManyCalls",
                `A program may make ${limits.maxHostCalls} host calls.`,
              );
              break;
            }
            if (message.t === "call") {
              if (jsonBytes(message.args) > limits.maxMessageBytes) {
                yield* refuse("TooLarge", "The call's arguments are too large.");
                break;
              }
              const fn = input.functions.find((candidate) => candidate.name === message.name);
              if (fn === undefined) {
                yield* refuse("NotFound", `${message.name} is not a host function.`);
                break;
              }
              const args = Array.isArray(message.args) ? message.args : [];
              yield* FiberSet.run(calls, answer(message.id, fn.handle(args)));
            } else {
              const wait = input.waits?.[message.kind];
              if (wait === undefined) {
                yield* refuse("NotFound", `nuko.wait.${message.kind} is not a wait.`);
                break;
              }
              yield* FiberSet.run(
                calls,
                wait(message.data).pipe(
                  Effect.timeoutOrElse({
                    duration: Duration.millis(limits.hostCallTimeoutMs),
                    orElse: () =>
                      Effect.fail(
                        new ScriptHostFailure({
                          kind: "HostTimeout",
                          message: "The wait check timed out.",
                        }),
                      ),
                  }),
                  Effect.exit,
                  Effect.flatMap((exit) =>
                    Exit.isSuccess(exit)
                      ? send(
                          exit.value.ready
                            ? {
                                t: "wait-reply",
                                id: message.id,
                                ready: true,
                                value: exit.value.value,
                              }
                            : { t: "wait-reply", id: message.id, ready: false },
                        )
                      : send({
                          t: "reply",
                          id: message.id,
                          ok: false,
                          ...Option.match(Exit.findErrorOption(exit), {
                            onNone: () => ({
                              kind: "HostError",
                              message: "The wait check failed.",
                            }),
                            onSome: (error) => ({ kind: error.kind, message: error.message }),
                          }),
                        }),
                  ),
                ),
              );
            }
            break;
          }
          case "done":
            if (jsonBytes(message.value) > limits.maxOutputBytes)
              return failed("too-large", "The program's result is too large.", message.logs);
            if (jsonBytes(message.state) > limits.maxStateBytes)
              return failed("too-large", "The program's state is too large.", message.logs);
            return {
              _tag: "Returned",
              value: message.value,
              state: message.state,
              logs: message.logs,
              stats: stats(),
            } as const;
          case "parked":
            return {
              _tag: "Parked",
              bytes: message.bytes,
              waits: message.waits,
              state: message.state,
              logs: message.logs,
              stats: stats(),
            } as const;
          case "failed":
            return failed(message.kind, message.message, message.logs);
        }
      }
    });

    return yield* loop.pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(limits.deadlineMs),
        orElse: () =>
          Effect.succeed(
            failed(
              "timeout",
              `The program ran past its ${limits.deadlineMs} ms deadline and was stopped.`,
            ),
          ),
      }),
      Effect.ensuring(FiberSet.clear(calls)),
    );
  });

  let outcome = yield* Effect.scoped(attempt());
  if (outcome._tag === "Failed" && outcome.message === "PERMISSION_FLAGS_REFUSED") {
    permissionFlagsRefused = true;
    yield* Effect.logWarning(
      "This runtime refuses Node's permission flags; NukoScript runs without them.",
    );
    outcome = yield* Effect.scoped(attempt());
  }
  wallMs = (yield* Clock.currentTimeMillis) - startedAt;
  return { ...outcome, stats: stats() } satisfies ScriptOutcome;
});
