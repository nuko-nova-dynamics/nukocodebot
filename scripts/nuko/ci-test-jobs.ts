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

const TESTED_IN_LINT = new Set(["@t3tools/monorepo", "@t3tools/marketing"]);

export const runsInCiTestJobs = (
  packages: ReadonlyArray<WorkspacePackage>,
  outputs: CiTestOutputs,
) => {
  const listed = new Set(outputs.test_packages.split(" ").filter(Boolean));
  const jobRuns = ({ name, hasTest }: WorkspacePackage) => {
    if (name === "t3") return outputs.test_server;
    if (name === "@t3tools/web") return outputs.test_web;
    if (TESTED_IN_LINT.has(name)) return false;
    return hasTest && outputs.test && (listed.size === 0 || listed.has(name));
  };
  return (file: string) => {
    const owner = packages
      .filter(({ dir }) => file.startsWith(`${dir}/`))
      .toSorted((a, b) => b.dir.length - a.dir.length)[0];
    return owner !== undefined && jobRuns(owner);
  };
};
