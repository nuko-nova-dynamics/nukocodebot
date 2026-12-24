import {
  EnvironmentId,
  MessageId,
  nukoIsBot,
  OrchestratorMcpFailure,
  PullRequestMergeMethod,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  holdsOfGrant,
  type LineageTaskGrant,
  ownerMessageClearlyApproves,
} from "../constitution/lineage.ts";
import { nukoDeriveBotTurnTaskGrant } from "../constitution/propagate.ts";
import type { StandingHold } from "../constitution/mergeHold.ts";
import { activeConstitutionStore } from "../constitution/store.ts";
import { OpenWork } from "../openWork/OpenWorkService.ts";
import { openPullRequests, pullRequestFacts } from "./github.ts";
import { type MergeTaskGrant, nukoMergeGate } from "./mergeGate.ts";
import { mergeRecheck } from "./recheck.ts";
import { ownerWords, renderOwnerText } from "../owner.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";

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
  workerThreadId: Schema.optional(ThreadId).annotate({
    description:
      "The Bot's launched worker thread that owns this task, so the server can verify {{owner's}} task merge grant across its lineage.",
  }),
  environmentId: Schema.optional(EnvironmentId).annotate({
    description: "That worker's linked machine environmentId, when it ran on another machine.",
  }),
  ownerApproval: Schema.optional(
    Schema.Struct({
      botThreadId: ThreadId.annotate({ description: "The Bot chat {{owner}} wrote it in." }),
      messageId: MessageId,
    }),
  ).annotate({
    description:
      "Chief of staff only, to lift a hold: {{owner's}} own message that approves this same work, written after the hold in any Bot's chat (messageId from t3_thread_read). Its last sentence must be a clear yes, such as 'Ship it.' Never a Bot's message.",
  }),
  bugFix: Schema.optional(
    Schema.Struct({
      source: Schema.Literals(["client", "user", "sentry"]),
      report: Text.annotate({
        description:
          "The report: a Sentry issue link, or who reported the bug and where, with their words.",
      }),
    }),
  ).annotate({
    description:
      "Only when the pull request fixes a real bug a client, a user or Sentry reported: who reported it and the report.",
  }),
});

export const NukoBotMergeCheck = Tool.make("t3_bot_merge_check", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
  description: `Before a worker's pull request merges: whether {{owner's}} standing approval covers it. It may merge without {{them}} only when Codex approved with no blocker open (should findings get one fix round, and what a round-2 verification leaves open does not hold it), checks passed, it is not a draft and merges cleanly, and it touches no auth, billing, giving, refund or donor code, DNS, database schema or production config. Work {{owner}} did not ask for also waits, except your own worker's fix for a reported bug (pass bugFix) while {{their}} bug-fix setting is on. Pass the full commit and base branch the approving review looked at; a newer push or a new base needs a new review. What you or the worker can fix (a missing screenshot, a failed check, an open finding) comes back in toFix: fix it and check again, never ask {{owner}} about it. Otherwise it waits for {{owner's}} Yes / No.`,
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
    grantStatus: Schema.optional(
      Schema.Literals([
        "owner_task",
        "chief_of_staff",
        "standing_bugfix",
        "standing_only",
        "unrequested",
        "withheld",
      ]),
    ),
    reasons: Schema.Array(Schema.String),
    toFix: Schema.optional(Schema.Array(Schema.String)),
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
    "Right after merging a pull request t3_bot_merge_check allowed: whether the head it approved merged into the branch that check allowed, as the check saw it. GitHub pins the head commit, not the base, so a commit that landed in between merged without anyone reviewing the two together. Merge with the merge or squash method; a rebase of several commits cannot be checked and goes to {{owner}}.",
  parameters: MergeRecheckParameters,
  success: Schema.Struct({
    pullRequestUrl: Schema.optional(Schema.String),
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
    "{{Owner's}} open pull requests across {{their}} repositories, newest change first, each marked working (draft or checks running), ready (waits only for review or merge) or blocked (conflicts, failing checks or changes requested).",
  // No `parameters`: Schema.Struct({}) advertises an input schema with no top-level
  // `type: "object"`, which MCP rejects when the server registers its tools, so it would not start.
  success: Schema.Struct({ pullRequests: Schema.Array(OpenPullRequest), total: Schema.Number }),
})
  .annotate(Tool.Title, "{{Owner's}} open pull requests")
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

const waitsForOwner = () =>
  renderOwnerText(
    "It waits for {{owner}}. Ask {{them}} one Yes / No question with t3_bot_ask: what the pull request does, these reasons, and the proof. Do not merge or let a worker merge it until {{they}} {{verb:says|say}} yes. After a yes, merge that head with pull_request_merge (expectedHeadSha), run t3_bot_merge_recheck and follow its next, and report merged, installed and verified as separate states in one short batched line.",
  );

const unreadable = () =>
  renderOwnerText(
    "Nothing was checked, so do not merge it and do not ask {{owner}} to approve the merge yet. Check the link and the GitHub sign-in, then run this check again. If GitHub still cannot be read, tell {{owner}} that with the proof.",
  );

const approvedElsewhere = () =>
  renderOwnerText(
    " If {{owner}} already approved this same work after the hold, in any Bot's chat, the chief of staff can lift it: run this check with ownerApproval pointing to that message.",
  );

const fixFirst = () =>
  renderOwnerText(
    "Do not ask {{owner}} yet. Fix everything in toFix, or have the worker fix it, then run this check again: only what is left after that can need {{their}} Yes / No. If something in toFix cannot be fixed, tell {{owner}} what blocks it.",
  );

const ghFailure = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

const PR_NUMBER_FROM_URL_RE = /\/pull\/(\d+)\/?$/u;
const EXPLICIT_TURN_MERGE_ALL_RE = /\b(?:merge\s+(?:all|them|both)|yes,?\s*merge)\b/iu;

const ownerTurnMatchesPullRequest = (ownerText: string, pullRequestUrl: string): boolean => {
  const normalizedUrl = pullRequestUrl.trim().replace(/\/+$/u, "").toLowerCase();
  const lowerOwner = ownerText.toLowerCase();
  if (normalizedUrl !== "" && lowerOwner.includes(normalizedUrl)) return true;
  const numMatch = PR_NUMBER_FROM_URL_RE.exec(normalizedUrl);
  if (numMatch?.[1] !== undefined) {
    const numRe = new RegExp(`(?:#|\\bpr\\s*#?)${numMatch[1]}\\b`, "iu");
    if (numRe.test(ownerText)) return true;
  }
  return EXPLICIT_TURN_MERGE_ALL_RE.test(ownerText);
};

const isCallerChief = Effect.fn("Nuko.isMergeCheckCallerChief")(function* (
  callerId: ThreadId | undefined,
): Effect.fn.Return<boolean> {
  if (callerId === undefined) return false;
  const threadsOpt = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
  if (Option.isNone(threadsOpt)) return false;
  const shell = yield* threadsOpt.value
    .getThreadShell(callerId)
    .pipe(Effect.orElseSucceed(() => null));
  return (
    nukoIsBot(shell) &&
    shell.archivedAt === null &&
    shell.deletedAt === null &&
    shell.botConfig.chief === true
  );
});

const readOwnerApproval = Effect.fn("Nuko.readOwnerApproval")(function* (
  pointer: NonNullable<(typeof MergeCheckParameters.Type)["ownerApproval"]>,
  callerIsChief: boolean,
): Effect.fn.Return<{ readonly atMs: number } | { readonly refused: string }> {
  if (!callerIsChief) return { refused: "Only the chief of staff can lift a hold." };
  const threads = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
  const unread = { refused: "The approval message could not be read, so the hold stays." };
  if (Option.isNone(threads)) return unread;
  const { botThreadId, messageId } = pointer;
  return yield* Effect.gen(function* () {
    const shell = yield* threads.value.getThreadShell(botThreadId);
    const message = (yield* threads.value.getMessagesById(botThreadId, [messageId])).get(messageId);
    if (!nukoIsBot(shell) || message === undefined || message.threadId !== botThreadId)
      return unread;
    if (message.role !== "user" || !nukoIsOwnerMessage(message))
      return {
        refused: renderOwnerText(
          "{{Owner}} did not write the message ownerApproval points to, so the hold stays.",
        ),
      };
    if (!ownerMessageClearlyApproves(message.text))
      return {
        refused: renderOwnerText(
          "The message ownerApproval points to is not a clear yes on its own: its last sentence must be one, such as 'Ship it.', and nothing in it may say no or wait. The hold stays. Ask {{owner}} one Yes / No question about this merge.",
        ),
      };
    return { atMs: DateTime.toEpochMillis(message.createdAt) };
  }).pipe(Effect.catchCause(() => Effect.succeed(unread)));
});

const resolveTaskGrant = Effect.fn("Nuko.resolveMergeTaskGrant")(function* (input: {
  readonly pullRequestUrl: string;
  readonly pullRequestTitle?: string | undefined;
  readonly approvedAtMs?: number | undefined;
  readonly workerThreadId?: ThreadId | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly callerIsChief: boolean;
}): Effect.fn.Return<MergeTaskGrant | undefined> {
  const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  const callerId =
    Option.isSome(scope) && scope.value.thread?.subagent !== true
      ? scope.value.thread?.threadId
      : undefined;
  if (callerId === undefined) return undefined;

  const openWorkOpt = yield* Effect.serviceOption(OpenWork);
  const openWork = Option.getOrUndefined(openWorkOpt);
  const standingHold = (grant: LineageTaskGrant | undefined, threadId?: ThreadId) =>
    grant?.mergeWithheld !== true
      ? Effect.succeed(null)
      : (openWork?.standingHold?.({
          holds: holdsOfGrant(grant),
          threadId,
          pullRequestUrl: input.pullRequestUrl,
          pullRequestTitle: input.pullRequestTitle,
          approvedAtMs: input.approvedAtMs,
        }) ?? Effect.succeed({ grantedAtMs: grant.grantedAtMs }));

  // 1. Active Bot turn started by the owner: a hold wins unless it clearly means other held work.
  const activeDerived = yield* nukoDeriveBotTurnTaskGrant(callerId);
  const activeHold = yield* standingHold(
    activeDerived?.grant,
    input.environmentId === undefined ? input.workerThreadId : undefined,
  );
  if (activeHold !== null) return { kind: "withheld", ...activeHold };

  // 2. Canonical PR binding (and OpenWork lookup) checked FIRST so an unrelated workerThreadId
  //    cannot lend its grant to a PR bound to another task, and stale rows cannot lend approval.
  //    Chief checks inspect bindings and holds across all Bots so another Bot's hold is never missed.
  const openWorkLookup =
    openWork?.resolveMergeGrant !== undefined
      ? yield* openWork.resolveMergeGrant({
          botThreadId: callerId,
          workerThreadId: input.workerThreadId,
          environmentId: input.environmentId,
          pullRequestUrl: input.pullRequestUrl,
          pullRequestTitle: input.pullRequestTitle,
          approvedAtMs: input.approvedAtMs,
          ...(input.callerIsChief ? { includeAllBots: true } : {}),
        })
      : null;

  if (openWorkLookup?.source === "mismatch" || openWorkLookup?.source === "stale_binding") {
    return { kind: "unrequested" };
  }
  // Canonical PR bindings are authoritative over worker bundles and never fall back to standing
  // or chief approval on unknown provenance; also inspect live signed holds on bound local workers.
  if (openWorkLookup?.source === "pr_binding") {
    if (openWorkLookup.grant === null) return { kind: "unrequested" };
    if (openWorkLookup.grant.kind === "withheld") return openWorkLookup.grant;
    const localIds = [
      ...new Set([
        ...(openWorkLookup.localThreadIds ?? []),
        ...(input.workerThreadId !== undefined && input.environmentId === undefined
          ? [input.workerThreadId]
          : []),
      ]),
    ];
    let liveHold: StandingHold | null = null;
    const store = activeConstitutionStore();
    for (const threadId of localIds) {
      const bundle = store.getVerifiedThreadBundle(threadId);
      const tg = bundle?.payload.taskGrant;
      if (
        bundle !== null &&
        tg?.mergeWithheld === true &&
        (bundle.payload.rootBotThreadId === callerId || input.callerIsChief)
      ) {
        const hold = yield* standingHold(tg, threadId);
        if (hold !== null && hold.grantedAtMs > (liveHold?.grantedAtMs ?? -Infinity))
          liveHold = hold;
      }
    }
    if (
      liveHold !== null &&
      (openWorkLookup.grant.kind !== "owner" ||
        liveHold.grantedAtMs >= (openWorkLookup.grant.grantedAtMs ?? 0))
    ) {
      return { kind: "withheld", ...liveHold };
    }
    if (openWorkLookup.grant.kind === "owner" && activeDerived !== undefined) {
      const turnMatchesPr = ownerTurnMatchesPullRequest(
        activeDerived.ownerText,
        input.pullRequestUrl,
      );
      if (turnMatchesPr && activeDerived.grant.allowedBaseBranches.length > 0) {
        return {
          ...openWorkLookup.grant,
          allowedBaseBranches: [
            ...new Set([
              ...(openWorkLookup.grant.allowedBaseBranches ?? []),
              ...activeDerived.grant.allowedBaseBranches,
            ]),
          ].toSorted(),
        };
      }
    }
    if (openWorkLookup.grant.kind === "unrequested" && input.callerIsChief) {
      return { kind: "chief" };
    }
    return openWorkLookup.grant;
  }

  // 3. Local lineage bundle (covers local workers and nested local subagents when no PR binding
  //    contradicts them).
  let bundleGrant: MergeTaskGrant | undefined;
  if (input.workerThreadId !== undefined && input.environmentId === undefined) {
    const bundle = activeConstitutionStore().getVerifiedThreadBundle(input.workerThreadId);
    if (bundle !== null) {
      const tg = bundle.payload.taskGrant;
      if (
        tg !== undefined &&
        (bundle.payload.rootBotThreadId === callerId || input.callerIsChief)
      ) {
        const hold = yield* standingHold(tg, input.workerThreadId);
        if (hold !== null) {
          bundleGrant = { kind: "withheld", ...hold };
        } else if (
          bundle.payload.rootBotThreadId === callerId &&
          (!tg.mergeWithheld || input.approvedAtMs !== undefined)
        ) {
          bundleGrant = {
            kind: "owner",
            allowedBaseBranches: tg.allowedBaseBranches,
            ...(tg.mergeWithheld ? {} : { grantedAtMs: tg.grantedAtMs }),
          };
        }
      }
    }
  }

  // If the caller explicitly named a workerThreadId but NEITHER OpenWork NOR a verified lineage
  // bundle recognizes it, fail closed instead of falling back to standing or chief approval.
  const openWorkGrant = openWorkLookup?.grant ?? null;
  if (
    input.workerThreadId !== undefined &&
    bundleGrant === undefined &&
    openWorkLookup !== null &&
    openWorkLookup.source === "not_found"
  ) {
    return { kind: "unrequested" };
  }

  // Compare timestamps when both bundle and OpenWork carry an owner-derived grant so a newer
  // follow-up ("go ahead and merge" or "don't merge") wins; ties fail closed to withheld.
  const grantTs = (grant: MergeTaskGrant | null | undefined): number =>
    grant !== undefined && grant !== null && "grantedAtMs" in grant ? (grant.grantedAtMs ?? 0) : 0;
  if (bundleGrant?.kind === "withheld" || openWorkGrant?.kind === "withheld") {
    const withheld = [bundleGrant, openWorkGrant]
      .filter((grant) => grant?.kind === "withheld")
      .toSorted((left, right) => grantTs(right) - grantTs(left))[0]!;
    const newerOwner = [bundleGrant, openWorkGrant].find(
      (grant): grant is Extract<MergeTaskGrant, { readonly kind: "owner" }> =>
        grant !== undefined &&
        grant !== null &&
        grant.kind === "owner" &&
        grantTs(grant) > grantTs(withheld),
    );
    return newerOwner ?? withheld;
  }
  if (bundleGrant?.kind === "owner" || openWorkGrant?.kind === "owner") {
    const turnMatchesPr =
      activeDerived !== undefined &&
      ownerTurnMatchesPullRequest(activeDerived.ownerText, input.pullRequestUrl);
    const branches = [
      ...new Set([
        ...(bundleGrant?.kind === "owner" ? (bundleGrant.allowedBaseBranches ?? []) : []),
        ...(openWorkGrant?.kind === "owner" ? (openWorkGrant.allowedBaseBranches ?? []) : []),
        ...(turnMatchesPr ? activeDerived.grant.allowedBaseBranches : []),
      ]),
    ].toSorted();
    return { kind: "owner", allowedBaseBranches: branches };
  }
  if (openWorkGrant?.kind === "unrequested") {
    return input.callerIsChief ? { kind: "chief" } : openWorkGrant;
  }
  if (
    activeDerived !== undefined &&
    !activeDerived.grant.mergeWithheld &&
    ownerTurnMatchesPullRequest(activeDerived.ownerText, input.pullRequestUrl)
  ) {
    return {
      kind: "owner",
      allowedBaseBranches: activeDerived.grant.allowedBaseBranches,
      grantedAtMs: activeDerived.grant.grantedAtMs,
    };
  }
  return undefined;
});

const grantStatusOf = (
  grant: MergeTaskGrant | undefined,
):
  | "owner_task"
  | "chief_of_staff"
  | "standing_bugfix"
  | "standing_only"
  | "unrequested"
  | "withheld" =>
  grant === undefined
    ? "standing_only"
    : grant.kind === "owner"
      ? "owner_task"
      : grant.kind === "chief"
        ? "chief_of_staff"
        : grant.kind === "bugfix"
          ? "standing_bugfix"
          : grant.kind;

const bugFixAutoMergeOn = Effect.gen(function* () {
  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  if (Option.isNone(settings)) return true;
  return yield* settings.value.getSettings.pipe(
    Effect.map((value) => value.nukoBugFixAutoMerge),
    Effect.orElseSucceed(() => false),
  );
});

const applyBugFixGrant = Effect.fn("Nuko.applyBugFixGrant")(function* (
  grant: MergeTaskGrant | undefined,
  bugFix: (typeof MergeCheckParameters.Type)["bugFix"],
): Effect.fn.Return<{ readonly grant: MergeTaskGrant | undefined; readonly reason?: string }> {
  if (grant?.kind !== "unrequested") return { grant };
  if (bugFix === undefined) {
    return {
      grant,
      reason:
        "It is not marked as a fix for a bug a client, a user or Sentry reported (bugFix), so the bug-fix approval does not cover it.",
    };
  }
  if (grant.botStarted !== true) {
    return {
      grant,
      reason:
        "The bug-fix approval covers only work your own worker started, and Nuko's record of this pull request does not show that.",
    };
  }
  if (!(yield* bugFixAutoMergeOn)) {
    return {
      grant,
      reason: renderOwnerText("{{Owner's}} bug-fix merge setting is off."),
    };
  }
  return { grant: { kind: "bugfix" } };
});

const normalizePrUrlKey = (url: string) => url.trim().replace(/\/+$/u, "").toLowerCase();

export const nukoBotMergeCheckAction = Effect.fn("Nuko.botMergeCheck")(function* (
  input: typeof MergeCheckParameters.Type,
) {
  const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  const callerId =
    Option.isSome(scope) && scope.value.thread?.subagent !== true
      ? scope.value.thread?.threadId
      : undefined;
  const read = yield* pullRequestFacts(input.pullRequestUrl).pipe(Effect.result);
  // Resolve chief status and task grants AFTER reading GitHub so any hold signed while reading
  // PR facts is visible when evaluating the merge gate.
  const callerIsChief = yield* isCallerChief(callerId);
  const approval =
    input.ownerApproval === undefined
      ? undefined
      : yield* readOwnerApproval(input.ownerApproval, callerIsChief);
  const about = {
    pullRequestTitle: read._tag === "Success" ? read.success.title : undefined,
    approvedAtMs: approval !== undefined && "atMs" in approval ? approval.atMs : undefined,
  };
  let taskGrant = yield* resolveTaskGrant({
    ...about,
    pullRequestUrl: input.pullRequestUrl,
    workerThreadId: input.workerThreadId,
    environmentId: input.environmentId,
    callerIsChief,
  });
  // A pull request Nuko cannot read cannot pass the gate: it goes to the owner with the proof.
  if (read._tag === "Failure") {
    return {
      pullRequest: { url: input.pullRequestUrl, title: "", headSha: "", baseRef: "", baseSha: "" },
      autoMerge: false,
      grantStatus: grantStatusOf(taskGrant),
      reasons: [`It could not be read from GitHub: ${read.failure.message}`],
      proof: input.proof,
      next: unreadable(),
    };
  }
  const facts = read.success;
  if (
    facts.url !== "" &&
    normalizePrUrlKey(facts.url) !== normalizePrUrlKey(input.pullRequestUrl)
  ) {
    const canonical = yield* resolveTaskGrant({
      ...about,
      pullRequestUrl: facts.url,
      workerThreadId: input.workerThreadId,
      environmentId: input.environmentId,
      callerIsChief,
    });
    if (
      canonical?.kind === "withheld" ||
      (taskGrant?.kind !== "withheld" &&
        (canonical?.kind === "unrequested" ||
          (taskGrant?.kind !== "unrequested" && canonical !== undefined)))
    ) {
      taskGrant = canonical;
    }
  }
  const bugFixGrant = yield* applyBugFixGrant(taskGrant, input.bugFix);
  taskGrant = bugFixGrant.grant;
  const grantStatus = grantStatusOf(taskGrant);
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
    ...(taskGrant === undefined ? {} : { taskGrant }),
  });
  const stillHeld =
    taskGrant?.kind !== "withheld" || approval === undefined
      ? undefined
      : "refused" in approval
        ? approval.refused
        : renderOwnerText(
            "{{Owner}} wrote the message ownerApproval points to before this hold, or at the same moment, so it does not lift it.",
          );
  return {
    pullRequest: {
      url: facts.url || input.pullRequestUrl,
      title: facts.title,
      headSha: facts.headSha,
      baseRef: facts.baseRef,
      baseSha: facts.baseSha,
    },
    autoMerge: gate.autoMerge,
    grantStatus,
    reasons: [...gate.reasons, bugFixGrant.reason, stillHeld].filter(
      (reason) => reason !== undefined,
    ),
    ...(gate.toFix === undefined ? {} : { toFix: gate.toFix }),
    proof: input.proof,
    next: gate.autoMerge
      ? renderOwnerText(
          `${
            taskGrant?.kind === "chief"
              ? "As chief of staff, your approval covers it."
              : taskGrant?.kind === "bugfix"
                ? "{{Owner's}} standing approval for reported bug fixes covers it."
                : "{{Owner's}} approval covers it."
          } Merge automatically without asking {{owner}} (pull_request_merge with expectedHeadSha set to headSha), then call t3_bot_merge_recheck with headSha, baseSha, baseRef, the method you merged with, and merged true when the merge answered merged, before you report it merged.${
            taskGrant?.kind === "bugfix"
              ? " Then release it the project's usual way without asking: deploy it to production, publish it by OTA, or submit a store build when an OTA cannot carry it. Your reply to whoever reported the bug still waits for {{their}} Send, and changes to accounts, billing, DNS, payment settings or database migrations still wait for {{them}}."
              : ""
          } Report merged, installed and verified as separate states in one short batched line afterward, never a card per PR.`,
        )
      : gate.toFix !== undefined
        ? fixFirst()
        : `${waitsForOwner()}${taskGrant?.kind === "withheld" && approval === undefined ? approvedElsewhere() : ""}`,
  };
});

export const nukoBotMergeCheckHandler = McpToolAccess.readsAsCaller(
  (input: typeof MergeCheckParameters.Type) =>
    callerIsBot.pipe(Effect.andThen(nukoBotMergeCheckAction(input))),
);

export const nukoBotOpenPullRequestsHandler = McpToolAccess.readsAsCaller(() =>
  callerIsBot.pipe(Effect.andThen(openPullRequests.pipe(Effect.mapError(ghFailure)))),
);

const askOwner = () =>
  renderOwnerText(
    "Tell {{owner}} now, as a Needs you item, and ask whether to keep it or revert it. Do not revert it yourself, and do not report it verified until {{they}} {{verb:answers|answer}}.",
  );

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
      pullRequestUrl: input.pullRequestUrl,
      merged: true,
      mergeCommit: null,
      mergedInto: null,
      mergedHead: null,
      baseMoved: null,
      baseMoveDisjoint: null,
      landedBetween: [],
      landedCount: 0,
      next: `It merged (pull_request_merge said so), but GitHub could not be read (${read.failure.message}), so its base and head are not checked. Run t3_bot_merge_recheck again shortly with the same arguments; if it still fails, report it merged with its base and head unverified, and tell ${ownerWords().name}.`,
    };
  }
  if (read._tag === "Failure") {
    return {
      pullRequestUrl: input.pullRequestUrl,
      merged: null,
      mergeCommit: null,
      mergedInto: null,
      mergedHead: null,
      baseMoved: null,
      baseMoveDisjoint: null,
      landedBetween: [],
      landedCount: 0,
      next: `GitHub could not be read (${read.failure.message}), so neither the merge nor its base is confirmed. Try again shortly; if it still fails, tell ${ownerWords().name} that, and do not report it merged or verified.`,
    };
  }
  const { intoCheckedBranch, headIsApproved, baseRewritten, ...shown } = read.success;
  const withUrl = { pullRequestUrl: input.pullRequestUrl, ...shown };
  if (!shown.merged && input.merged === true) {
    return {
      ...withUrl,
      merged: true,
      next: `pull_request_merge said it merged, but GitHub does not show it yet. Run t3_bot_merge_recheck again shortly with the same arguments; if GitHub still disagrees, report it merged with its base and head unverified, and tell ${ownerWords().name}.`,
    };
  }
  if (!shown.merged) {
    return {
      ...withUrl,
      next: 'It has not merged yet; it may be in a merge queue. Report it not merged, call watch_pull_request on it with until "merged", and when it merges run t3_bot_merge_recheck again with the same headSha, baseSha, baseRef and method, and merged true. If the watch answers that it already merged, run that recheck right away, before you end your turn.',
    };
  }
  if (intoCheckedBranch === false) {
    return {
      ...withUrl,
      next: `It merged into ${shown.mergedInto ?? "another branch"}, not ${input.baseRef}, the branch the check allowed. ${askOwner()}`,
    };
  }
  if (headIsApproved !== true) {
    return {
      ...withUrl,
      next:
        headIsApproved === false
          ? `The head that merged (${shown.mergedHead?.slice(0, 12)}) is not ${input.headSha.slice(0, 12)}, the head the check approved: commits nobody reviewed merged with it. ${askOwner()}`
          : `GitHub did not say which head merged, so it may not be the one the check approved. ${askOwner()}`,
    };
  }
  if (shown.baseMoved === false && intoCheckedBranch === true) {
    return {
      ...withUrl,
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
      ...withUrl,
      next: "The base moved while merging, but every commit that landed in between touched strictly disjoint non-sensitive files. Report it merged.",
    };
  }
  return {
    ...withUrl,
    next:
      shown.baseMoved === true
        ? baseRewritten
          ? `It merged onto a base that was force-pushed after the check (rewound or rewritten), so the commit the check saw is no longer under it. ${askOwner()}`
          : shown.landedCount === null
            ? `It merged onto a base that changed after the check; GitHub could not list the commits that landed in between, so that list is unavailable. ${askOwner()}`
            : `It merged onto a base that changed after the check; these commits landed in between. ${askOwner()}`
        : `Whether the base moved could not be worked out (GitHub did not return the merge commit, a rebase of several commits, or a history that does not fit). ${askOwner()}`,
  };
});

export const nukoBotMergeRecheckHandler = McpToolAccess.readsAsCaller(
  (input: typeof MergeRecheckParameters.Type) =>
    callerIsBot.pipe(Effect.andThen(nukoBotMergeRecheckAction(input))),
);
