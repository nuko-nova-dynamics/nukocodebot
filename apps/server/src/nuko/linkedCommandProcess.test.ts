// oxlint-disable effecttsgo/node-builtin-import -- Real processes in a temporary folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { runLinkedCommand } from "./linkedCommandProcess.ts";

const platform = HostProcess.Platform.defaultValue();
const windows = platform === "win32";
const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-linked-run-"));
afterAll(() => NodeFS.rmSync(folder, { recursive: true, force: true }));

const run = (command: string, timeoutMs: number) =>
  runLinkedCommand(
    command,
    folder,
    timeoutMs,
    HostProcess.Environment.defaultValue(),
    new AbortController().signal,
    {},
    platform,
  );

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("runLinkedCommand", () => {
  it("returns the command's output and exit code", async () => {
    const result = await run(
      windows ? "Write-Output hello; cmd /c exit 3" : "echo hello; exit 3",
      30_000,
    );
    expect(result).toMatchObject({ exitCode: 3, timedOut: false });
    expect(result.stdout.trim()).toBe("hello");
  });

  it("ends a background process the command started when its time runs out", async () => {
    const pidFile = NodePath.join(folder, "background.pid");
    const result = await run(
      windows
        ? `(Start-Process -PassThru -WindowStyle Hidden powershell -ArgumentList '-NoProfile','-Command','Start-Sleep 60').Id | Set-Content '${pidFile}'; Start-Sleep 60`
        : `sleep 60 & echo $! > '${pidFile}'; sleep 60`,
      windows ? 15_000 : 3_000,
    );
    expect(result.timedOut).toBe(true);
    const pid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
    expect(pid).toBeGreaterThan(0);
    await expect.poll(() => alive(pid)).toBe(false);
  });
});
