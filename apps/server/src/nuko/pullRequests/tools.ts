import { OrchestratorMcpFailure, PullRequestMergeMethod } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { openPullRequests, pullRequestFacts } from "./github.ts";
import { mergeRecheck } from "./recheck.ts";
import { nukoMergeGate } from "./mergeGate.ts";

const dependencies = [McpInvocationContext.McpInvocationContext, BotService.BotService];

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500));

const Proof = Schema.Struct({
  checks: Schema.Array(Schema.Struct({ name: Text, result: Schema.Literals(["passed", "failed"]) }))
    .check(Schema.isMaxLength(20))
    .annotate({
      description:
        "Each test, eval or check the worker ran (such as vp run check:changed), with its result.",
    }),
  screenshots: Schema.Array(Text).check(Schema.isMaxLength(10)).annotate({
    description:
      "Links or paths of its before and after screenshots or recordings of the real app.",
  }),
  urlChecked: Schema.optional(Text),
});

const MergeCheckParameters = Schema.Struct({
  pullRequestUrl: Text,
  codexApproved: Schema.Boolean.annotate({
    description:
      "The worker's last Codex review round approved the current code. Round 2 approves unless a blocker is unresolved or new.",
  }),
  reviewedSha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/i)).annotate({
    description: "The full 40-character commit that approving review round looked at.",
  }),
  reviewedBase: Text.annotate({
    description: "The branch that review compared it against, such as main.",
  }),
  reviewRound: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
    description:
      "That round's number: 1 reviews the change, 2 only verifies that round 1's findings were fixed.",
  }),
  openBlockers: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
    description: "Blocker findings still open after that round, unresolved or new.",
  }),
  openShould: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
    description: "Should findings still open after that round.",
  }),
  proof: Proof,
  verifiedFlake: Schema.optional(
    Schema.Struct({
      checkName: Text,
      headSha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/i)),
      isolatedRerunsPassed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      isolatedRerunsTotal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      suiteFileCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    }),
  ).annotate({
    description:
      "Evidence for a single verified terminal CI flake at headSha in a >=500-file suite passing >=3/3 isolated reruns.",
  }),
});

export const NukoBotMergeCheck = Tool.make("t3_bot_merge_check", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
  description: `Before a worker's pull request merges: whether Julio's standing approval covers it. It may merge without him only when Codex approved with no blocker open (should findings get one fix round, and what a round-2 verification leaves open does not hold it), checks passed, it is not a draft and merges cleanly, and it touches no auth, billing, DNS, database schema or production config. Pass the full commit and base branch the approving review looked at; a newer push or a new base needs a new review. Otherwise it waits for Julio's Yes / No.`,
  parameters: MergeCheckParameters,
  success: Schema.Struct({
    pullRequest: Schema.Struct({
      url: Schema.String,
      title: Schema.String,
      headSha: Schema.String,
      baseRef: Schema.String,
      baseSha: Schema.String,
    }),
    autoMerge: Schema.Boolean,
    reasons: Schema.Array(Schema.String),
    proof: Proof,
    next: Schema.String,
  }),
})
  .annotate(Tool.Title, "Check a pull request before merging")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const MergeRecheckParameters = Schema.Struct({
  pullRequestUrl: Text,
  headSha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/i)).annotate({
    description: "pullRequest.headSha from the t3_bot_merge_check that allowed the merge.",
  }),
  baseSha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/i)).annotate({
    description: "pullRequest.baseSha from the t3_bot_merge_check that allowed the merge.",
  }),
  baseRef: Text.annotate({ description: "pullRequest.baseRef from that same check." }),
  method: Schema.optional(
    PullRequestMergeMethod.annotate({
      description: "The method you passed to pull_request_merge.",
    }),
  ),
  merged: Schema.optional(
    Schema.Boolean.annotate({
      description: 'true when pull_request_merge answered state "merged".',
    }),
  ),
});

export const NukoBotMergeRecheck = Tool.make("t3_bot_merge_recheck", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
  description:
    "Right after merging a pull request t3_bot_merge_check allowed: whether the head it approved merged into the branch that check allowed, as the check saw it. GitHub pins the head commit, not the base, so a commit that landed in between merged without anyone reviewing the two together. Merge with the merge or squash method; a rebase of several commits cannot be checked and goes to Julio.",
  parameters: MergeRecheckParameters,
  success: Schema.Struct({
    merged: Schema.NullOr(Schema.Boolean),
    mergeCommit: Schema.NullOr(Schema.String),
    mergedInto: Schema.NullOr(Schema.String),
    mergedHead: Schema.NullOr(Schema.String),
    baseMoved: Schema.NullOr(Schema.Boolean),
    baseMoveDisjoint: Schema.NullOr(Schema.Boolean),
    landedBetween: Schema.Array(Schema.Struct({ sha: Schema.String, title: Schema.String })),
    landedCount: Schema.NullOr(Schema.Number),
    next: Schema.String,
  }),
})
  .annotate(Tool.Title, "Check a merge after it landed")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const OpenPullRequest = Schema.Struct({
  url: Schema.String,
  title: Schema.String,
  repo: Schema.String,
  state: Schema.Literals(["working", "ready", "blocked"]),
  why: Schema.String,
  updatedAt: Schema.String,
});

export const NukoBotOpenPullRequests = Tool.make("t3_bot_open_prs", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
  description:
    "Julio's open pull requests across his repositories, newest change first, each marked working (draft or checks running), ready (waits only for review or merge) or blocked (conflicts, failing checks or changes requested).",
  // No `parameters`: Schema.Struct({}) advertises an input schema with no top-level
  // `type: "object"`, which MCP rejects when the server registers its tools, so it would not start.
  success: Schema.Struct({ pullRequests: Schema.Array(OpenPullRequest), total: Schema.Number }),
})
  .annotate(Tool.Title, "Julio's open pull requests")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const callerIsBot = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId))) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only a Bot checks pull requests here.",
    });
  }
});

const WAITS_FOR_JULIO =
  "It waits for Julio. Ask him one Yes / No question with t3_bot_ask: what the pull request does, these reasons, and the proof. Do not merge or let a worker merge it until he says yes.";

const ghFailure = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

export const nukoBotMergeCheckAction = Effect.fn("Nuko.botMergeCheck")(function* (
  input: typeof MergeCheckParameters.Type,
) {
  const read = yield* pullRequestFacts(input.pullRequestUrl).pipe(Effect.result);
  // A pull request Nuko cannot read cannot pass the gate: it goes to Julio with the proof.
  if (read._tag === "Failure") {
    return {
      pullRequest: { url: input.pullRequestUrl, title: "", headSha: "", baseRef: "", baseSha: "" },
      autoMerge: false,
      reasons: [`It could not be read from GitHub: ${read.failure.message}`],
      proof: input.proof,
      next: WAITS_FOR_JULIO,
    };
  }
  const facts = read.success;
  const gate = nukoMergeGate({
    ...facts,
    codexApproved: input.codexApproved,
    reviewedSha: input.reviewedSha,
    reviewedBase: input.reviewedBase,
    reviewRound: input.reviewRound,
    openBlockers: input.openBlockers,
    openShould: input.openShould,
    proof: input.proof,
    ...(input.verifiedFlake === undefined ? {} : { verifiedFlake: input.verifiedFlake }),
  });
  return {
    pullRequest: {
      url: facts.url || input.pullRequestUrl,
      title: facts.title,
      headSha: facts.headSha,
      baseRef: facts.baseRef,
      baseSha: facts.baseSha,
    },
    autoMerge: gate.autoMerge,
    reasons: gate.reasons,
    proof: input.proof,
    next: gate.autoMerge
      ? "Julio's standing approval covers it. Merge exactly headSha (pull_request_merge with expectedHeadSha), then call t3_bot_merge_recheck with headSha, baseSha, baseRef, the method you merged with, and merged true when the merge answered merged, before you report it merged. Report merged, installed and verified as separate states, with the proof."
      : WAITS_FOR_JULIO,
  };
});

export const nukoBotMergeCheckHandler = McpToolAccess.readsAsCaller(
  (input: typeof MergeCheckParameters.Type) =>
    callerIsBot.pipe(Effect.andThen(nukoBotMergeCheckAction(input))),
);

export const nukoBotOpenPullRequestsHandler = McpToolAccess.readsAsCaller(() =>
  callerIsBot.pipe(Effect.andThen(openPullRequests.pipe(Effect.mapError(ghFailure)))),
);

const ASK_JULIO =
  "Tell Julio now, as a Needs you item, and ask whether to keep it or revert it. Do not revert it yourself, and do not report it verified until he answers.";

export const nukoBotMergeRecheckAction = Effect.fn("Nuko.botMergeRecheck")(function* (
  input: typeof MergeRecheckParameters.Type,
) {
  const read = yield* mergeRecheck({
    ...input,
    expectMerged: input.merged === true,
  }).pipe(Effect.result);
  // pull_request_merge already confirmed the merge: a failed read leaves only its checks unknown.
  if (read._tag === "Failure" && input.merged === true) {
    return {
      merged: true,
      mergeCommit: null,
      mergedInto: null,
      mergedHead: null,
      baseMoved: null,
      baseMoveDisjoint: null,
      landedBetween: [],
      landedCount: 0,
      next: `It merged (pull_request_merge said so), but GitHub could not be read (${read.failure.message}), so its base and head are not checked. Run t3_bot_merge_recheck again shortly with the same arguments; if it still fails, report it merged with its base and head unverified, and tell Julio.`,
    };
  }
  if (read._tag === "Failure") {
    return {
      merged: null,
      mergeCommit: null,
      mergedInto: null,
      mergedHead: null,
      baseMoved: null,
      baseMoveDisjoint: null,
      landedBetween: [],
      landedCount: 0,
      next: `GitHub could not be read (${read.failure.message}), so neither the merge nor its base is confirmed. Try again shortly; if it still fails, tell Julio that, and do not report it merged or verified.`,
    };
  }
  const { intoCheckedBranch, headIsApproved, baseRewritten, ...shown } = read.success;
  if (!shown.merged && input.merged === true) {
    return {
      ...shown,
      merged: true,
      next: "pull_request_merge said it merged, but GitHub does not show it yet. Run t3_bot_merge_recheck again shortly with the same arguments; if GitHub still disagrees, report it merged with its base and head unverified, and tell Julio.",
    };
  }
  if (!shown.merged) {
    return {
      ...shown,
      next: 'It has not merged yet; it may be in a merge queue. Report it not merged, call watch_pull_request on it with until "merged", and when it merges run t3_bot_merge_recheck again with the same headSha, baseSha, baseRef and method, and merged true. If the watch answers that it already merged, run that recheck right away, before you end your turn.',
    };
  }
  if (intoCheckedBranch === false) {
    return {
      ...shown,
      next: `It merged into ${shown.mergedInto ?? "another branch"}, not ${input.baseRef}, the branch the check allowed. ${ASK_JULIO}`,
    };
  }
  if (headIsApproved !== true) {
    return {
      ...shown,
      next:
        headIsApproved === false
          ? `The head that merged (${shown.mergedHead?.slice(0, 12)}) is not ${input.headSha.slice(0, 12)}, the head the check approved: commits nobody reviewed merged with it. ${ASK_JULIO}`
          : `GitHub did not say which head merged, so it may not be the one the check approved. ${ASK_JULIO}`,
    };
  }
  if (shown.baseMoved === false && intoCheckedBranch === true) {
    return {
      ...shown,
      next: "The approved head merged onto the base commit the check saw. Report it merged.",
    };
  }
  if (
    shown.baseMoved === true &&
    !baseRewritten &&
    intoCheckedBranch === true &&
    shown.baseMoveDisjoint === true
  ) {
    return {
      ...shown,
      next: "The base moved while merging, but every commit that landed in between touched strictly disjoint non-sensitive files. Report it merged.",
    };
  }
  return {
    ...shown,
    next:
      shown.baseMoved === true
        ? baseRewritten
          ? `It merged onto a base that was force-pushed after the check (rewound or rewritten), so the commit the check saw is no longer under it. ${ASK_JULIO}`
          : shown.landedCount === null
            ? `It merged onto a base that changed after the check; GitHub could not list the commits that landed in between, so that list is unavailable. ${ASK_JULIO}`
            : `It merged onto a base that changed after the check; these commits landed in between. ${ASK_JULIO}`
        : `Whether the base moved could not be worked out (GitHub did not return the merge commit, a rebase of several commits, or a history that does not fit). ${ASK_JULIO}`,
  };
});

export const nukoBotMergeRecheckHandler = McpToolAccess.readsAsCaller(
  (input: typeof MergeRecheckParameters.Type) =>
    callerIsBot.pipe(Effect.andThen(nukoBotMergeRecheckAction(input))),
);
