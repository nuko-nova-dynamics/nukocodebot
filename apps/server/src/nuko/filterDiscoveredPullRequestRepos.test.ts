import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { expect, it } from "@effect/vitest";
import { filterDiscoveredRepositories } from "./filterDiscoveredPullRequestRepos.ts";

const root = {
  id: ProjectId.make("one"),
  workspaceRoot: "/root",
  trackedFolders: [
    { name: "scan", path: "/scan", discovered: true },
    { name: "manual", path: "/manual" },
  ],
};
const scan = { ...root, workspaceRoot: "/scan" };
const manual = { ...root, workspaceRoot: "/manual" };

it.effect.each([
  {
    name: "omits a scanned repository without push access",
    projects: [root, scan],
    push: false,
    expected: [root],
    calls: 1,
  },
  {
    name: "includes a scanned repository with push access",
    projects: [root, scan],
    push: true,
    expected: [root, scan],
    calls: 1,
  },
  {
    name: "includes a hand-added repository without a lookup",
    projects: [root, manual],
    push: false,
    expected: [root, manual],
    calls: 0,
  },
  {
    name: "includes a workspace repository without a lookup",
    projects: [root],
    push: false,
    expected: [root],
    calls: 0,
  },
  {
    name: "includes a scanned repository when permissions are unknown",
    projects: [root, scan],
    push: undefined,
    expected: [root, scan],
    calls: 1,
  },
  {
    name: "keeps a scanned repository also added explicitly",
    projects: [root, scan, manual],
    push: false,
    expected: [root, scan, manual],
    calls: 0,
  },
])("$name", ({ projects, push, expected, calls }) =>
  Effect.gen(function* () {
    let requests = 0;
    const result = yield* filterDiscoveredRepositories(
      projects,
      (project) => ({
        host: "github.com",
        repository: project === root ? "owner/root" : "owner/other",
      }),
      () =>
        Effect.sync(() => {
          requests++;
          return push;
        }),
      2,
    );
    expect(result).toEqual(expected);
    expect(requests).toBe(calls);
  }),
);
