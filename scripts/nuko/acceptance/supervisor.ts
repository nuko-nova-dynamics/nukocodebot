// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- Standalone Nuko test tooling.
// The one process that starts the acceptance run's servers and CLI calls. It keeps their process
// groups in memory only, ends them when the runner stops, disconnects or dies, and enforces the
// run's wall-clock deadline itself, so a suspended runner cannot keep work running.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

export type SupervisorRequest =
  | { readonly type: "init"; readonly deadlineMs: number; readonly removeOnStop: Array<string> }
  | {
      readonly type: "spawn";
      readonly id: number;
      readonly command: string;
      readonly args: Array<string>;
      readonly cwd: string;
      readonly env: Record<string, string>;
      readonly outputFile: string;
      readonly timeoutMs?: number;
    }
  /** Signals one group this process started, such as a server stopped mid-run. */
  | { readonly type: "signal"; readonly pid: number; readonly signal: NodeJS.Signals }
  | { readonly type: "stop" };

export type SupervisorEvent =
  | { readonly type: "spawned"; readonly id: number; readonly pid: number }
  | { readonly type: "failed"; readonly id: number; readonly reason: string }
  | { readonly type: "exit"; readonly id: number; readonly code: number | null }
  | { readonly type: "stopped"; readonly groups: Array<number> };

const send = (event: SupervisorEvent) => {
  if (process.connected) process.send?.(event);
};

/** Groups this process started whose leader is still running. Never read from anywhere else. */
const live = new Map<number, NodeChildProcess.ChildProcess>();
const started: Array<number> = [];
let removeOnStop: Array<string> = [];
let stopping: Promise<void> | undefined;

/** A group id this process may signal: one it started, never its own or its parent's. */
const ownGroup = (pid: number | undefined): pid is number =>
  pid !== undefined &&
  Number.isInteger(pid) &&
  pid > 1 &&
  pid !== process.pid &&
  pid !== process.ppid;

const signalGroup = (pid: number, signal: NodeJS.Signals) => {
  if (!ownGroup(pid) || !started.includes(pid)) return;
  try {
    process.kill(-pid, signal);
  } catch {}
};

function spawn(request: Extract<SupervisorRequest, { type: "spawn" }>) {
  const output = NodeFS.openSync(request.outputFile, "a", 0o600);
  // Its own group, so a stop reaches every process it starts (provider CLIs, MCP servers).
  const child = NodeChildProcess.spawn(request.command, request.args, {
    cwd: request.cwd,
    env: request.env,
    stdio: ["ignore", output, output],
    detached: true,
  });
  NodeFS.closeSync(output);
  // Attached before anything else: a missing command emits `error` on the next tick, and an
  // unhandled one would end this process without stopping the groups it already started.
  let failed = false;
  const fail = (reason: string) => {
    if (failed) return;
    failed = true;
    if (child.pid !== undefined) live.delete(child.pid);
    send({ type: "failed", id: request.id, reason });
  };
  child.once("error", (error) => fail(error.message));
  if (child.pid === undefined) return;
  if (!ownGroup(child.pid)) {
    child.kill("SIGKILL");
    fail("The child has no usable process group.");
    return;
  }
  const pid = child.pid;
  live.set(pid, child);
  started.push(pid);
  const timer =
    request.timeoutMs === undefined
      ? undefined
      : setTimeout(() => signalGroup(pid, "SIGKILL"), request.timeoutMs);
  child.once("exit", (code) => {
    if (timer) clearTimeout(timer);
    // Members can outlive the leader; end them while the group id is still theirs, then forget it.
    signalGroup(pid, "SIGKILL");
    live.delete(pid);
    send({ type: "exit", id: request.id, code });
  });
  send({ type: "spawned", id: request.id, pid });
}

function stopAll(): Promise<void> {
  stopping ??= (async () => {
    for (const pid of live.keys()) signalGroup(pid, "SIGTERM");
    const deadline = Date.now() + 10_000;
    while (live.size > 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 200));
    for (const pid of live.keys()) signalGroup(pid, "SIGKILL");
    for (const file of removeOnStop) NodeFS.rmSync(file, { force: true });
    send({ type: "stopped", groups: [...started] });
  })();
  return stopping;
}

const stopAndExit = (code: number) => void stopAll().then(() => process.exit(code));

if (import.meta.main) {
  process.on("message", (request: SupervisorRequest) => {
    if (request.type === "init") {
      removeOnStop = request.removeOnStop;
      // The run's hard deadline, on this process's clock, whatever the runner is doing.
      setTimeout(() => stopAndExit(1), Math.max(0, request.deadlineMs - Date.now())).unref();
    } else if (request.type === "spawn") {
      if (stopping) send({ type: "failed", id: request.id, reason: "The run is stopping." });
      else spawn(request);
    } else if (request.type === "signal") signalGroup(request.pid, request.signal);
    else stopAndExit(0);
  });
  // No throw may skip the stop: anything unexpected ends every group first.
  process.on("uncaughtException", () => stopAndExit(1));
  process.on("unhandledRejection", () => stopAndExit(1));
  // The runner exited, crashed or closed the channel: end everything.
  process.on("disconnect", () => stopAndExit(1));
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => stopAndExit(1));
  // Reparented means the runner is gone, even if the channel has not closed yet.
  const runner = process.ppid;
  setInterval(() => {
    if (process.ppid !== runner) stopAndExit(1);
  }, 1_000);
}
