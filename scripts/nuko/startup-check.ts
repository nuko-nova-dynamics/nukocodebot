// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone maintenance tooling.
// Starts the built server against a scratch base dir and exits non-zero unless it reports ready
// within 60 s. Run `vp run --filter t3 build` first.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { ready, serverEntry } from "./maintenance.ts";

const DEADLINE_MS = 60_000;
const repo = NodeFS.realpathSync(NodePath.join(import.meta.dirname, "../.."));
const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-startup-check-"));
const polling = new AbortController();
let child: NodeChildProcess.ChildProcess | undefined;
let closed: Promise<void> = Promise.resolve();

const freePort = () =>
  new Promise<number>((accept, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => {
        if (error || !address || typeof address === "string") reject(new Error("No free port."));
        else accept(address.port);
      });
    });
  });

// One cleanup however it ends; a second signal waits for it instead of cutting it short.
let stopping: Promise<void> | undefined;
const stop = () =>
  (stopping ??= (async () => {
    polling.abort();
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const timedOut = await Promise.race([
      closed.then(() => false),
      NodeTimersPromises.setTimeout(10_000, true, { ref: false }),
    ]);
    if (timedOut) {
      child?.kill("SIGKILL");
      await closed;
    }
    NodeFS.rmSync(home, { recursive: true, force: true });
  })());

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void stop().finally(() => process.exit(1));
  });
}

try {
  const port = await freePort();
  // Only what the server needs to run: an inherited T3CODE_* or NUKO_* variable (a trace file, a
  // home) could point it at live data despite --base-dir.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    LANG: process.env.LANG ?? "C.UTF-8",
    TMPDIR: home,
    HOME: home,
    XDG_CONFIG_HOME: NodePath.join(home, "config"),
    XDG_DATA_HOME: NodePath.join(home, "data"),
    XDG_CACHE_HOME: NodePath.join(home, "cache"),
    XDG_STATE_HOME: NodePath.join(home, "state"),
  };
  const spawned = NodeChildProcess.spawn(
    process.execPath,
    [
      serverEntry,
      "serve",
      "--base-dir",
      home,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--no-browser",
    ],
    { cwd: repo, env, stdio: "ignore" },
  );
  child = spawned;
  closed = new Promise<void>((done) => {
    spawned.once("close", () => done());
    spawned.once("error", () => done());
  });
  await Promise.race([
    ready(home, (runtime) => runtime.pid === spawned.pid, {
      signal: polling.signal,
      idleMs: DEADLINE_MS,
    }).catch((error: unknown) => {
      throw polling.signal.aborted ? new Error("The check was stopped.") : error;
    }),
    closed.then(() => {
      throw new Error("The built server exited before reporting ready.");
    }),
  ]);
  console.log("The built server started against a scratch base dir and reported ready.");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await stop();
}
