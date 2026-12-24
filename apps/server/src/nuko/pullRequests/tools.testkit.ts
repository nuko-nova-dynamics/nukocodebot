import * as Effect from "effect/Effect";

import { NukoGh, NukoGhError } from "./github.ts";

/** A pull request GitHub shows as open, green and mergeable, and the gh answers that read it. */
export const BASE = "b".repeat(40);
export const HEAD = "3f2a9c1d0e4b5a6978877665544332211aabbccd";

export const facts = JSON.stringify({
  data: {
    repository: {
      defaultBranchRef: { name: "main" },
      pullRequest: {
        url: "https://github.com/acme/web/pull/88",
        title: "Add saved cards",
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
        headRefOid: HEAD,
        baseRefName: "main",
        changedFiles: 1,
        isMergeQueueEnabled: false,
        baseRef: { target: { oid: BASE, checkSuites: { nodes: [] }, status: null } },
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      {
                        __typename: "CheckRun",
                        name: "Test",
                        status: "COMPLETED",
                        conclusion: "SUCCESS",
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    },
  },
});

export const answers = (path: string) => (args: ReadonlyArray<string>) => {
  if (args[1] === "graphql") {
    return args.some((arg) => arg.startsWith("expression="))
      ? JSON.stringify({ data: { repository: { object: null } } })
      : facts;
  }
  const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
  if (endpoint.includes("/files")) {
    return JSON.stringify([[{ filename: path, additions: 20, deletions: 2 }]]);
  }
  if (endpoint.endsWith("/permissions")) return "true\n";
  if (endpoint.includes("/workflows")) return "2\n";
  throw new Error(`unexpected gh ${args.join(" ")}`);
};

export const withGh = (answer: (args: ReadonlyArray<string>) => string) => {
  const calls: Array<ReadonlyArray<string>> = [];
  return {
    calls,
    provide: Effect.provideService(NukoGh, {
      run: (args) =>
        Effect.try({
          try: () => (calls.push(args), answer(args)),
          catch: (error) => new NukoGhError({ message: `gh failed: ${String(error)}` }),
        }),
    }),
  };
};

export const input = {
  pullRequestUrl: "https://github.com/acme/web/pull/88",
  codexApproved: true,
  reviewedSha: HEAD,
  reviewedBase: "main",
  reviewRound: 1,
  openBlockers: 0,
  openShould: 0,
  ownerOnlyEffects: ["none"] as const,
  proof: {
    checks: [{ name: "vp run check:changed", result: "passed" as const }],
    screenshots: ["https://github.com/user-attachments/assets/before-after.png"],
  },
};
