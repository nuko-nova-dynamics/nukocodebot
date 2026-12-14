// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- Standalone entry point runs without installed dependencies.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";
import * as NodeURL from "node:url";
import {
  existingBuild,
  lineStamper,
  loadWindowsServiceEnv,
  nukoPort,
  run,
  serverEntry,
  windowsNode,
} from "./maintenance.ts";

const root = NodePath.dirname(import.meta.dirname);
const log = NodePath.join(root, "server-stderr.log");
const limit = 1024 * 1024;
// SERVER_EXIT_CODE_STATE_DIR_OWNED in @t3tools/contracts, which this script cannot import.
const homeOwned = 78;
let build = "no build";
const stamper = lineStamper(() => `${new Date().toISOString()} ${build}`);

// A log that cannot be written must not stop the server from starting or shutting down.
function append(text: string) {
  if (text === "") return;
  try {
    if (
      (NodeFS.statSync(log, { throwIfNoEntry: false })?.size ?? 0) + Buffer.byteLength(text) >
      limit
    )
      NodeFS.writeFileSync(log, "");
    NodeFS.appendFileSync(log, text.slice(-limit));
  } catch {}
}

const note = (message: string) => append(stamper.flush() + stamper.write(`${message}\n`));

try {
  loadWindowsServiceEnv(root);
  const cwd = existingBuild(root, "current");
  if (!cwd) throw new Error("Install a Nuko build before starting the server.");
  const commit = run(cwd, "git", ["rev-parse", "--short=10", "HEAD"]);
  build = commit.status === 0 ? commit.stdout.trim() : NodePath.basename(cwd);
  const node = windowsNode(cwd);
  const child = NodeChildProcess.spawn(
    node,
    [
      "--import",
      NodeURL.pathToFileURL(NodePath.join(import.meta.dirname, "windows-shutdown.mjs")).href,
      serverEntry,
      "serve",
      "--base-dir",
      root,
      "--host",
      "127.0.0.1",
      "--port",
      String(nukoPort),
      "--no-browser",
    ],
    {
      cwd,
      env: { ...process.env, PATH: NodePath.dirname(node) + NodePath.delimiter + process.env.PATH },
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  note(`Server started (pid ${child.pid}).`);
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (text: string) => append(stamper.write(text)));
  const consoleInput = process.stdin.isTTY ? process.stdin : undefined;
  let timeout: NodeJS.Timeout | undefined;
  // Ending the scheduled task closes conhost's input pipe.
  const stop = () => {
    if (child.connected) child.send("shutdown", () => undefined);
    timeout = NodeTimers.setTimeout(() => {
      note("Nuko did not shut down in 20 seconds. Ending the process.");
      child.kill();
    }, 20_000).unref();
  };
  consoleInput?.on("error", () => undefined);
  consoleInput?.once("close", stop);
  consoleInput?.resume();
  try {
    process.exitCode = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (status, signal) => {
        note(
          `Server exited (${status ?? signal}).${
            status === homeOwned ? " Another Nuko server process still held the Nuko home." : ""
          }`,
        );
        resolve(status ?? 1);
      });
    });
  } finally {
    clearTimeout(timeout);
    consoleInput?.off("close", stop);
    consoleInput?.destroy();
  }
} catch (error) {
  note(`${error}`);
  process.exitCode = 1;
}
