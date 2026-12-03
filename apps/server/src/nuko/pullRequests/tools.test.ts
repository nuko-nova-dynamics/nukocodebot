import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { NukoGh, NukoGhError } from "./github.ts";
import { nukoBotMergeCheckAction, nukoBotMergeRecheckAction } from "./tools.ts";

const BASE = "b".repeat(40);
const LANDED = "c".repeat(40);
const MERGE = "d".repeat(40);
const HEAD = "3f2a9c1d0e4b5a6978877665544332211aabbccd";

const view = JSON.stringify({
  url: "https://github.com/acme/web/pull/88",
  title: "Add saved cards",
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  headRefOid: "3f2a9c1d0e4b5a6978877665544332211aabbccd",
  baseRefName: "main",
  changedFiles: 1,
  statusCheckRollup: [
    { __typename: "CheckRun", name: "Test", status: "COMPLETED", conclusion: "SUCCESS" },
  ],
});

/** Answers `gh` like GitHub would for one pull request that changes `path`. */
const answers = (path: string) => (args: ReadonlyArray<string>) => {
  if (args[0] === "pr") return view;
  if (args[1] === "graphql") return "false\n";
  const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
  if (endpoint.includes("/files")) {
    return JSON.stringify([[{ filename: path, additions: 20, deletions: 2 }]]);
  }
  if (endpoint === "repos/acme/web") return "main\n";
  if (endpoint.endsWith("/branches/main")) return `${BASE}\n`;
  if (endpoint.includes("/git/trees/")) return "";
  if (endpoint.endsWith("/permissions")) return "true\n";
  if (endpoint.endsWith("/check-runs") || endpoint.endsWith("/status")) return "0\n";
  if (endpoint.includes("/workflows")) return "2\n";
  throw new Error(`unexpected gh ${args.join(" ")}`);
};

const withGh = (answer: (args: ReadonlyArray<string>) => string) => {
  const calls: Array<ReadonlyArray<string>> = [];
  return {
    calls,
    provide: Effect.provideService(NukoGh, {
      run: (args) => Effect.sync(() => (calls.push(args), answer(args))),
    }),
  };
};

const input = {
  pullRequestUrl: "https://github.com/acme/web/pull/88",
  codexApproved: true,
  reviewedSha: "3f2a9c1d0e4b5a6978877665544332211aabbccd",
  reviewedBase: "main",
  openFindings: 0,
  proof: {
    checks: [{ name: "vp run check:changed", result: "passed" as const }],
    screenshots: ["https://github.com/user-attachments/assets/before-after.png"],
  },
};

it.effect("sends a billing change to Julio with the proof, and lets a footer fix merge", () =>
  Effect.gen(function* () {
    const billing = withGh(answers("apps/server/src/billing/savedCards.ts"));
    const refused = yield* nukoBotMergeCheckAction(input).pipe(billing.provide);
    assert.isFalse(refused.autoMerge);
    assert.match(refused.reasons.join(" "), /billing/);
    assert.deepStrictEqual(refused.proof, input.proof);
    assert.include(refused.next, "Yes / No");
    assert.deepStrictEqual(billing.calls[0]?.slice(0, 3), ["pr", "view", input.pullRequestUrl]);

    const footer = withGh(answers("apps/web/src/components/Footer.tsx"));
    const allowed = yield* nukoBotMergeCheckAction(input).pipe(footer.provide);
    assert.isTrue(allowed.autoMerge);
    assert.include(allowed.next, "merged, installed and verified");
    assert.strictEqual(allowed.pullRequest.headSha, "3f2a9c1d0e4b5a6978877665544332211aabbccd");
    assert.strictEqual(allowed.pullRequest.baseSha, BASE);
    assert.include(allowed.next, "t3_bot_merge_recheck");
  }),
);

it.effect("sends a pull request GitHub cannot show to Julio, with the proof", () =>
  Effect.gen(function* () {
    const result = yield* nukoBotMergeCheckAction(input).pipe(
      Effect.provideService(NukoGh, {
        run: () => Effect.fail(new NukoGhError({ message: "gh failed: not logged in" })),
      }),
    );
    assert.isFalse(result.autoMerge);
    assert.include(result.reasons[0] ?? "", "could not be read");
    assert.deepStrictEqual(result.proof, input.proof);
  }),
);

/** GitHub after the merge: `parents` of each commit, by sha. */
const merged =
  (parents: Record<string, ReadonlyArray<string>>, commits = 1) =>
  (args: ReadonlyArray<string>) => {
    const endpoint = args[1] ?? "";
    if (endpoint === "repos/acme/web/pulls/88") {
      return JSON.stringify({ merged: true, merge_commit_sha: MERGE, commits });
    }
    const commit = /\/commits\/([0-9a-f]{40})$/.exec(endpoint)?.[1];
    if (commit !== undefined) {
      return JSON.stringify({ parents: (parents[commit] ?? []).map((sha) => ({ sha })) });
    }
    if (endpoint.includes("/compare/")) {
      return JSON.stringify({
        ahead_by: 1,
        commits: [{ sha: LANDED, commit: { message: "fix: other change\n\nbody" } }],
      });
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };

const recheck = { pullRequestUrl: input.pullRequestUrl, baseSha: BASE };

it.effect("finds a merge onto the base the check saw, for a merge commit and a squash", () =>
  Effect.gen(function* () {
    const mergeCommit = withGh(merged({ [MERGE]: [BASE, HEAD] }));
    const asMerged = yield* nukoBotMergeRecheckAction({ ...recheck, method: "merge" }).pipe(
      mergeCommit.provide,
    );
    assert.isFalse(asMerged.baseMoved);
    assert.include(asMerged.next, "Report it merged");

    const squash = withGh(merged({ [MERGE]: [BASE] }, 3));
    const asSquash = yield* nukoBotMergeRecheckAction({ ...recheck, method: "squash" }).pipe(
      squash.provide,
    );
    assert.isFalse(asSquash.baseMoved);
  }),
);

it.effect("flags a merge onto a base that moved after the check, with what landed", () =>
  Effect.gen(function* () {
    const moved = withGh(merged({ [MERGE]: [LANDED, HEAD] }));
    const result = yield* nukoBotMergeRecheckAction({ ...recheck, method: "merge" }).pipe(
      moved.provide,
    );
    assert.isTrue(result.baseMoved);
    assert.strictEqual(result.landedCount, 1);
    assert.deepStrictEqual(result.landedBetween, [
      { sha: LANDED.slice(0, 12), title: "fix: other change" },
    ]);
    assert.include(result.next, "Do not revert it yourself");
  }),
);

it.effect("walks a rebase back past each of its commits, and flags a shape it cannot read", () =>
  Effect.gen(function* () {
    const second = "e".repeat(40);
    const rebase = withGh(merged({ [MERGE]: [second], [second]: [BASE] }, 2));
    const rebased = yield* nukoBotMergeRecheckAction({ ...recheck, method: "rebase" }).pipe(
      rebase.provide,
    );
    assert.isFalse(rebased.baseMoved);

    // Called a squash, but GitHub made a merge commit: not something to guess about.
    const wrong = withGh(merged({ [MERGE]: [BASE, HEAD] }));
    const unknown = yield* nukoBotMergeRecheckAction({ ...recheck, method: "squash" }).pipe(
      wrong.provide,
    );
    assert.isNull(unknown.baseMoved);
    assert.include(unknown.next, "could not be worked out");
  }),
);
