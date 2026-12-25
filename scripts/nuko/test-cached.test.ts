// oxlint-disable effecttsgo/node-builtin-import -- runs the real script on fake test files in a subprocess.
import { describe, expect, it } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const root = NodePath.resolve(import.meta.dirname, "../..");

async function fakeCheckout(vp: string, tests: Record<string, string>) {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "test-cached-"));
  const at = (path: string) => NodePath.join(directory, path);
  await NodeFSP.mkdir(at("scripts/lib"), { recursive: true });
  await NodeFSP.mkdir(at("node_modules/.bin"), { recursive: true });
  for (const file of [
    "test-cached.ts",
    "lib/cached-tests.ts",
    "lib/cli-test-files.ts",
    "lib/sharded-tests.ts",
  ]) {
    await NodeFSP.copyFile(NodePath.join(root, "scripts", file), at(`scripts/${file}`));
  }
  await NodeFSP.symlink(NodePath.join(root, "scripts/node_modules"), at("scripts/node_modules"));
  await NodeFSP.symlink(
    NodePath.join(root, "node_modules/vite-plus"),
    at("node_modules/vite-plus"),
  );
  await NodeFSP.writeFile(at("node_modules/.bin/vp"), `#!/bin/sh\n${vp}\n`, { mode: 0o755 });
  await NodeFSP.writeFile(at(".gitignore"), "node_modules\ncache\n");
  await NodeFSP.writeFile(at("package.json"), '{"type":"module"}');
  await NodeFSP.writeFile(
    at("vite.config.ts"),
    'import {cachedTestInclude, cachedTestTasks} from "./scripts/lib/cached-tests.ts"; export default {run:{tasks:cachedTestTasks(process.env.T3_CACHED_TESTS_FILE)},test:{include:(await cachedTestInclude()) ?? ["**/*.test.ts"]}};',
  );
  const write = (name: string, body: string) =>
    NodeFSP.writeFile(
      at(name),
      `import {test,expect} from "vite-plus/test"; test("fake",()=>{${body}});`,
    );
  for (const [name, body] of Object.entries(tests)) await write(name, body);
  NodeChildProcess.execFileSync("git", ["init", "-q"], { cwd: directory });
  const run = () => {
    const result = NodeChildProcess.spawnSync(process.execPath, ["scripts/test-cached.ts"], {
      cwd: directory,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_OPTIONS: "",
        VP_REMOTE_CACHE: "off",
        VITE_CACHE_PATH: at("cache"),
      },
    });
    return { status: result.status, lines: result.stdout.trimEnd().split("\n") };
  };
  return {
    run,
    write,
    [Symbol.asyncDispose]: () => NodeFSP.rm(directory, { recursive: true, force: true }),
  };
}

const realVp = `exec "${NodePath.join(root, "node_modules/.bin/vp")}" "$@"`;

describe("test-cached", () => {
  it("runs the files after a failure, counts cached results, and never caches a failure", async () => {
    await using checkout = await fakeCheckout(realVp, {
      "a.test.ts": "expect(1).toBe(2)",
      "b.test.ts": "expect(1).toBe(2)",
      "c.test.ts": "",
    });
    const broken = checkout.run();
    expect(broken.status).not.toBe(0);
    expect(broken.lines.slice(-4)).toEqual([
      "Failed:",
      "  a.test.ts",
      "  b.test.ts",
      "Test files: 3 of 3 ran, 2 failed",
    ]);
    expect(checkout.run().lines.at(-1)).toBe("Test files: 3 of 3 ran, 2 failed");
    await checkout.write("a.test.ts", "");
    await checkout.write("b.test.ts", "");
    const fixed = checkout.run();
    expect(fixed.status).toBe(0);
    expect(fixed.lines.join("\n")).toContain("1/3 cache hit");
    expect(fixed.lines.at(-1)).toBe("Test files: 3 of 3 ran, 0 failed");
  });

  it.each([
    ["was cut off", "kill -9 $$"],
    ["left no summary", "exit 0"],
  ])("names the files without a result when the run %s", async (_, vp) => {
    await using checkout = await fakeCheckout(vp, { "a.test.ts": "", "b.test.ts": "" });
    const { status, lines } = checkout.run();
    expect(status).not.toBe(0);
    expect(lines.slice(-4)).toEqual([
      "No result:",
      "  a.test.ts",
      "  b.test.ts",
      "Test files: 0 of 2 ran, 0 failed",
    ]);
  });
});
