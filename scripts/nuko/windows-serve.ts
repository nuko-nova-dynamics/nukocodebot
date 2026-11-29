// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Standalone entry point runs without installed dependencies.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";
import * as NodeURL from "node:url";
import {
  existingBuild,
  loadWindowsServiceEnv,
  nukoPort,
  serverEntry,
  windowsNode,
} from "./maintenance.ts";

const root = NodePath.dirname(import.meta.dirname);
const log = NodePath.join(root, "server-stderr.log");
const limit = 1024 * 1024;

function logError(chunk: Buffer) {
  if ((NodeFS.statSync(log, { throwIfNoEntry: false })?.size ?? 0) + chunk.length > limit)
    NodeFS.writeFileSync(log, "");
  NodeFS.appendFileSync(log, chunk.subarray(-limit));
}

try {
  loadWindowsServiceEnv(root);
  const cwd = existingBuild(root, "current");
  if (!cwd) throw new Error("Install a Nuko build before starting the server.");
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
  child.stderr?.on("data", logError);
  const consoleInput = process.stdin.isTTY ? process.stdin : undefined;
  let timeout: NodeJS.Timeout | undefined;
  // Ending the scheduled task closes conhost's input pipe.
  const stop = () => {
    if (child.connected) child.send("shutdown", () => undefined);
    timeout = NodeTimers.setTimeout(() => {
      logError(Buffer.from("Nuko did not shut down in 20 seconds. Ending the process.\n"));
      child.kill();
    }, 20_000).unref();
  };
  consoleInput?.on("error", () => undefined);
  consoleInput?.once("close", stop);
  consoleInput?.resume();
  try {
    process.exitCode = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (status) => resolve(status ?? 1));
    });
  } finally {
    clearTimeout(timeout);
    consoleInput?.off("close", stop);
    consoleInput?.destroy();
  }
} catch (error) {
  logError(Buffer.from(`${error}\n`));
  process.exitCode = 1;
}
