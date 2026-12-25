// oxlint-disable effecttsgo/node-builtin-import -- Standalone maintenance tooling.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { vitePlusCommand } from "../check-changed-command.ts";

export const SPLIT_TEST_JOBS = ["test", "test_web", "test_server"] as const;
type Outputs = { test_packages: string } & Record<(typeof SPLIT_TEST_JOBS)[number], boolean>;
type Plan = {
  plan: Record<string, { package: string; steps: Array<{ program: string; args: string[] }> }>;
};

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

export async function mergedFiles(cwd: string) {
  const args = ["diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD"];
  const diff = await execFile("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 }).catch(() => null);
  return diff?.stdout.split("\0").filter(Boolean);
}

export async function splitJobTests(outputs: Outputs, root: string) {
  const everyOther = "!t3 !@t3tools/monorepo !@t3tools/web";
  const packages = {
    test: outputs.test_packages || everyOther,
    test_web: "@t3tools/web",
    test_server: "t3",
  };
  const commands: Array<{ cwd: string; program: string; args: string[] }> = [];
  for (const job of SPLIT_TEST_JOBS.filter((name) => outputs[name])) {
    const filters = packages[job].split(" ").flatMap((name) => ["--filter", name]);
    const plan = vitePlusCommand(["run", "--dry-run", "--json", ...filters, "test"]);
    const { stdout } = await execFile(...plan, {
      cwd: root,
      maxBuffer: 64 * 1024 * 1024,
    });
    for (const task of Object.values((JSON.parse(stdout) as Plan).plan)) {
      for (const { program, args } of task.steps) {
        if (!args[0] || !/[\\/]vitest\.mjs$/.test(args[0]) || args[1] !== "run") continue;
        const list = [args[0], "list", "--filesOnly", ...args.slice(2)];
        commands.push({ cwd: NodePath.join(root, task.package), program, args: list });
      }
    }
  }
  const files = new Set<string>();
  const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "split-test-jobs-"));
  try {
    for (let start = 0; start < commands.length; start += 4) {
      const batch = commands.slice(start, start + 4).map(async ({ cwd, program, args }, index) => {
        const report = NodePath.join(temp, `${start + index}.json`);
        await execFile(program, [...args, `--json=${report}`], { cwd });
        const listed = JSON.parse(await NodeFSP.readFile(report, "utf8")) as { file: string }[];
        for (const { file } of listed) {
          files.add(NodePath.relative(root, file).replaceAll("\\", "/"));
        }
      });
      await Promise.all(batch);
    }
  } finally {
    await NodeFSP.rm(temp, { recursive: true, force: true });
  }
  return files;
}
