// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone build tooling that runs with Node built-ins only.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const CORE = NodePath.join(import.meta.dirname, "../../apps/server/src/nuko/core");
const SOURCE = NodePath.join(CORE, "blood");
const COMMITTED = NodePath.join(CORE, "core.wasm");

const toolchain = /toolchain:\s*"([^"]+)"/u.exec(
  NodeFS.readFileSync(NodePath.join(SOURCE, "package.blood"), "utf8"),
)?.[1];
if (toolchain === undefined) throw new Error("package.blood pins no toolchain.");

const BLOOD_HELP = `Blood ${toolchain} is missing. Only changing the core needs it; installing, building and running Nuko does not.
  Install it into ~/.blood: curl -fsSLO https://raw.githubusercontent.com/anomalyco/blood/v${toolchain}/tools/install/install.sh
  then read install.sh and run: sh install.sh --version ${toolchain}`;
const LINKER_HELP = `LLD 18's wasm-ld is missing. It generates the core's machine code, so another version gives other bytes.
  Debian or Ubuntu: sudo apt-get install lld-18
  macOS: brew install llvm@18
  Elsewhere: set BLOOD_WASM_LD to the wasm-ld of LLD 18.`;

const find = (
  commands: ReadonlyArray<string | undefined>,
  version: string,
  cwd: string,
  help: string,
) => {
  for (const command of commands) {
    if (!command) continue;
    const { stdout } = NodeChildProcess.spawnSync(command, ["--version"], {
      cwd,
      encoding: "utf8",
      timeout: 30_000,
    });
    if (stdout?.includes(version)) return command;
  }
  throw new Error(help);
};

const build = (folder: string) => {
  for (const file of NodeFS.readdirSync(SOURCE)) {
    if (/\.(?:blood|lock)$/u.test(file) && !file.startsWith(".") && !file.endsWith("_tests.blood"))
      NodeFS.copyFileSync(NodePath.join(SOURCE, file), NodePath.join(folder, file));
  }
  const blood = find(
    [NodePath.join(NodeOS.homedir(), ".blood/bin/blood"), "blood"],
    `blood ${toolchain} `,
    folder,
    BLOOD_HELP,
  );
  const linker = find(
    [
      process.env.BLOOD_WASM_LD,
      "wasm-ld-18",
      "wasm-ld",
      "/usr/lib/llvm-18/bin/wasm-ld",
      "/opt/homebrew/opt/llvm@18/bin/wasm-ld",
      "/usr/local/opt/llvm@18/bin/wasm-ld",
    ],
    "LLD 18.",
    folder,
    LINKER_HELP,
  );
  const target = ["--target", "wasm32-unknown-unknown", "--emit", "cdylib"];
  const { status, error } = NodeChildProcess.spawnSync(
    blood,
    ["build", "core.wasm", "--release", "--opt", "s", ...target, "-o", "core.wasm"],
    {
      cwd: folder,
      env: { ...process.env, BLOOD_WASM_LD: linker },
      stdio: "inherit",
      timeout: 600_000,
    },
  );
  if (status !== 0) throw new Error(`blood build failed: ${error?.message ?? `exit ${status}`}.`);
  return NodeFS.readFileSync(NodePath.join(folder, "core.wasm"));
};

const main = (argv: ReadonlyArray<string>) => {
  const check = argv.includes("--check");
  if (argv.some((arg) => arg !== "--check")) throw new Error("Usage: core-build.ts [--check]");
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-core-"));
  try {
    const built = build(folder);
    if (!check) {
      NodeFS.writeFileSync(COMMITTED, built);
      console.log(`core-build: wrote core.wasm, ${built.length} bytes.`);
    } else if (NodeFS.existsSync(COMMITTED) && built.equals(NodeFS.readFileSync(COMMITTED))) {
      console.log(`core-build: core.wasm matches its source, ${built.length} bytes.`);
    } else {
      throw new Error(
        "core.wasm does not match its source. Run `node scripts/nuko/core-build.ts` and commit core.wasm.",
      );
    }
  } finally {
    NodeFS.rmSync(folder, { recursive: true, force: true });
  }
};

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(`core-build: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
