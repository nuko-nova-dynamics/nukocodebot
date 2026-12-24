// oxlint-disable effecttsgo/node-builtin-import -- Standalone CI tooling that runs with Node built-ins only.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly hasTest: boolean;
}

interface CiTestOutputs {
  readonly test: boolean;
  readonly test_packages: string;
  readonly test_web: boolean;
  readonly test_server: boolean;
}

const SHARED_CONFIG_COMMAND = /^vp test run --config (?:\.\.\/)+vite\.config\.ts --dir \.$/u;
const OWN_CONFIG_COMMANDS: Readonly<Record<string, string>> = {
  "apps/desktop": "vp test run --passWithNoTests",
  "apps/mobile": "vp test run --project unit --project react",
  "apps/mobile-nitro": "vp test run",
  "apps/server": "vp test run",
  "apps/web": "vp test run --passWithNoTests --project unit --project browser",
  "packages/client-runtime": "vp test run",
};
const TASK_COMMAND = /\btest: \{\s*command:\s*"([^"]*)"/u;

const read = (file: string) =>
  NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : undefined;

export const testCommand = (root: string, dir: string): string | undefined => {
  const manifest = read(NodePath.join(root, dir, "package.json"));
  const script: unknown = manifest && JSON.parse(manifest).scripts?.test;
  if (typeof script === "string") return script;
  return TASK_COMMAND.exec(read(NodePath.join(root, dir, "vite.config.ts")) ?? "")?.[1];
};

export const runsEveryTest = (dir: string, command: string | undefined) =>
  command !== undefined &&
  (SHARED_CONFIG_COMMAND.test(command) || OWN_CONFIG_COMMANDS[dir] === command);

export const runsInCiTestJobs = (
  packages: ReadonlyArray<WorkspacePackage>,
  outputs: CiTestOutputs,
  commandOf: (dir: string) => string | undefined,
) => {
  const listed = new Set(outputs.test_packages.split(" ").filter(Boolean));
  const jobRuns = ({ name, hasTest }: WorkspacePackage) => {
    if (name === "t3") return outputs.test_server;
    if (name === "@t3tools/web") return outputs.test_web;
    if (name === "@t3tools/monorepo") return false;
    return hasTest && outputs.test && (listed.size === 0 || listed.has(name));
  };
  const covered = new Set(
    packages
      .filter((entry) => jobRuns(entry) && runsEveryTest(entry.dir, commandOf(entry.dir)))
      .map(({ name }) => name),
  );
  return (file: string) => {
    const owner = packages
      .filter(({ dir }) => file.startsWith(`${dir}/`))
      .toSorted((a, b) => b.dir.length - a.dir.length)[0];
    return owner !== undefined && covered.has(owner.name);
  };
};

export const leftToCi = (
  root: string,
  packages: ReadonlyArray<WorkspacePackage>,
  outputs: CiTestOutputs,
) => {
  const runsInCi = runsInCiTestJobs(packages, outputs, (dir) => testCommand(root, dir));
  return (file: string) => runsInCi(file) && NodeFS.existsSync(NodePath.join(root, file));
};
