import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PullRequestMergeMethod } from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { NukoAskSourceHolder } from "../botChat/askSource.ts";
import { nukoAnswerCountsNext } from "../answersOwnTurn.ts";
import {
  holdsOfGrant,
  type LineageHold,
  type LineageTaskGrant,
  ownerMessageWithholdsMerge,
  quoteHold,
} from "../constitution/lineage.ts";
import { nukoCardGrantFor, nukoDeriveBotTurnTaskGrant } from "../constitution/propagate.ts";
import { activeConstitutionStore } from "../constitution/store.ts";
import { OpenWork } from "../openWork/OpenWorkService.ts";
import { openPullRequests, pullRequestFacts } from "./github.ts";
import { holdReason, type MergeTaskGrant, nukoMergeGate, OWNER_ONLY_EFFECTS } from "./mergeGate.ts";
import {
  decideByOwnerAnswers,
  isRefusalOf,
  listAnswers,
  listForBot,
  OWNER_MEANINGS,
  type OwnerMessage,
  showOwnerMessage,
} from "./ownerAnswers.ts";
import { joinAnswers } from "./rememberedAnswers.ts";
import { mergeRecheck } from "./recheck.ts";
import { ownerWords, renderOwnerText } from "../owner.ts";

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
  ownerOnlyEffects: Schema.optional(
    Schema.Array(Schema.Literals(["none", ...OWNER_ONLY_EFFECTS])).check(Schema.isMaxLength(7)),
  ).annotate({
    description: `What merging or releasing it does that only {{owner}} decides, or ["none"]. Needed for all work {{owner}} asked for. Go by the worker's report, and read the diff only when the report leaves it open. A destructive database change deletes data. Code that handles payments, or a sign-in change that leaves who has access as it is, is none of these.`,
  }),
  ownerMeant: Schema.optional(
    Schema.Array(
      Schema.Struct({
        messageId: Text,
        means: Schema.Literals(OWNER_MEANINGS),
        job: Schema.optional(Text),
        seemsAbout: Schema.optional(Text),
      }),
    ),
  ).annotate({
    description:
      "Your reading of every message in ownerSaid, for this pull request: holds (it must wait, or {{they}} refused what this pull request does, in any words), allows (it says to merge or ship this; praise or thanks alone is nothing), orders (it asked for the very work in this pull request), otherJob (it is about another job: give that worker's threadId or pull request URL as job), unclear (it asks to wait, and you cannot tell for which job: say in seemsAbout, in a few words, what it seems to be about; it holds until {{owner}} answers) or nothing (not about this pull request). A yes on a card ends a wait only for the pull requests the card names. A message with after is older than this work, and after is what the Bot in that chat had written just before it: read the message as the answer to that. A wait in it holds if it is about this work or about everything, also when this work was ordered later. If it is about something else, it is nothing. Unsure in any other way: holds.",
  }),
  showAnswers: Schema.optional(Schema.Boolean).annotate({
    description:
      "True lists the answers on record from your earlier checks of this pull request, with the messages. Pass ownerMeant to correct one.",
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
  description: `Before a worker's pull request merges: whether {{owner's}} standing approval covers it. It may merge without {{them}} only when Codex approved with no blocker open (should findings get one fix round, and what a round-2 verification leaves open does not hold it), checks passed, it is not a draft and merges cleanly, and it touches no auth, billing, money or giving, DNS, database schema or production config. In work {{owner}} asked for, those merge too, except what ownerOnlyEffects names, key files, CI workflows, Nuko's safety files, .github/nuko-merge.json and a convex/schema.ts change that does more than add. Test files and TLA+ models never count as auth or money. Work {{owner}} did not ask for also waits, except your own worker's fix for a reported bug (pass bugFix) while {{their}} bug-fix setting is on. Pass the full commit and base branch the approving review looked at; a newer push or a new base needs a new review. What you or the worker can fix (a missing screenshot, a failed check, an open finding) comes back in toFix: fix it and check again, never ask {{owner}} about it. Otherwise it waits for {{owner's}} Yes / No. ownerSaid lists what {{owner}} wrote since the job, and older words to wait: answer for each in ownerMeant. Nuko keeps your answers for this pull request, so a later check asks only about new messages, unclear ones and a no or wait.`,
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
    ownerSaid: Schema.optional(
      Schema.Array(
        Schema.Struct({
          messageId: Schema.String,
          at: Schema.String,
          chat: Schema.optional(Schema.String),
          private: Schema.optional(Schema.Boolean),
          text: Schema.optional(Schema.String),
          after: Schema.optional(Schema.String),
        }),
      ),
    ),
    answersOnRecord: Schema.optional(Schema.Int),
    recordedAnswers: Schema.optional(
      Schema.Array(
        Schema.Struct({
          messageId: Schema.String,
          at: Schema.String,
          chat: Schema.optional(Schema.String),
          private: Schema.optional(Schema.Boolean),
          text: Schema.optional(Schema.String),
          means: Schema.Literals(OWNER_MEANINGS),
          job: Schema.optional(Schema.String),
          seemsAbout: Schema.optional(Schema.String),
        }),
      ),
    ),
    setAside: Schema.optional(
      Schema.Array(
        Schema.Struct({ messageId: Schema.String, quote: Schema.String, job: Schema.String }),
      ),
    ),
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
    "It waits for {{owner}}. Ask {{them}} one Yes / No question with t3_bot_ask that links this pull request, because a yes counts only for the ones the card names: what it does, these reasons, and the proof. Do not merge or let a worker merge it until {{they}} {{verb:says|say}} yes. After a yes, merge that head with pull_request_merge (expectedHeadSha), run t3_bot_merge_recheck and follow its next, and report merged, installed and verified as separate states in one short batched line.",
  );

const askWhichJob = () =>
  renderOwnerText(
    "It waits for {{owner}}, because you cannot tell which job {{their}} message is about. Ask {{them}} one question for every pull request that message holds, with t3_bot_ask: quote it with its date, say what it seems to be about, link each pull request, and offer that it holds only that job, or these too. Do not merge any of them before {{they}} {{verb:answers|answer}}. Then run this check again.",
  );

const unreadable = () =>
  renderOwnerText(
    "Nothing was checked, so do not merge it and do not ask {{owner}} to approve the merge yet. Check the link and the GitHub sign-in, then run this check again. If GitHub still cannot be read, tell {{owner}} that with the proof.",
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

const MAX_LEAD_HOPS = 4;

const cardGrantFor = (callerId: ThreadId, pullRequestUrl: string) =>
  nukoCardGrantFor(callerId, pullRequestUrl, (ownerText) =>
    ownerTurnMatchesPullRequest(ownerText, pullRequestUrl),
  );

const resolveTaskGrant = Effect.fn("Nuko.resolveMergeTaskGrant")(function* (input: {
  readonly pullRequestUrl: string;
  readonly workerThreadId?: ThreadId | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly callerIsChief: boolean;
  readonly launchers: Set<ThreadId>;
  readonly openedAtMs?: number | undefined;
  readonly isSettled: (hold: LineageHold) => boolean;
}): Effect.fn.Return<MergeTaskGrant | undefined> {
  const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  const callerId =
    Option.isSome(scope) && scope.value.thread?.subagent !== true
      ? scope.value.thread?.threadId
      : undefined;
  if (callerId === undefined) return undefined;
  const isHeld = (grant: LineageTaskGrant | undefined) =>
    grant?.mergeWithheld === true && !holdsOfGrant(grant).every(input.isSettled);

  // 1. Active Bot turn started by the owner: an explicit hold always wins immediately.
  const fromTurn = yield* nukoDeriveBotTurnTaskGrant(callerId);
  const fromCard =
    fromTurn === undefined ? yield* cardGrantFor(callerId, input.pullRequestUrl) : undefined;
  const activeDerived = fromTurn ?? (fromCard === "counts next" ? undefined : fromCard);
  const activeTurnGrant = activeDerived?.grant;

  // 2. Canonical PR binding (and OpenWork lookup) checked FIRST so an unrelated workerThreadId
  //    cannot lend its grant to a PR bound to another task, and stale rows cannot lend approval.
  //    Chief checks inspect bindings and holds across all Bots so another Bot's hold is never missed.
  const openWorkOpt = yield* Effect.serviceOption(OpenWork);
  const lookUp = (workerThreadId: ThreadId | undefined) =>
    Option.isSome(openWorkOpt) && openWorkOpt.value.resolveMergeGrant !== undefined
      ? openWorkOpt.value.resolveMergeGrant({
          botThreadId: callerId,
          workerThreadId,
          environmentId: input.environmentId,
          pullRequestUrl: input.pullRequestUrl,
          openedAtMs: input.openedAtMs,
          isSettled: input.isSettled,
          ...(input.callerIsChief ? { includeAllBots: true } : {}),
        })
      : Effect.succeed(null);
  let openWorkLookup = yield* lookUp(input.workerThreadId);
  const { port } = yield* NukoAskSourceHolder;
  let launched = input.workerThreadId;
  for (
    let hop = 0;
    hop < MAX_LEAD_HOPS &&
    openWorkLookup?.source === "not_found" &&
    input.environmentId !== undefined &&
    launched !== undefined;
    hop += 1
  ) {
    launched = yield* (
      port?.launcherOf?.(callerId, input.environmentId, launched) ?? Effect.undefined
    );
    if (launched !== undefined) {
      input.launchers.add(launched);
      openWorkLookup = yield* lookUp(launched);
    }
  }

  const bundleHoldsOf = (threadIds: ReadonlyArray<ThreadId>): ReadonlyArray<LineageHold> =>
    threadIds.flatMap((threadId) => {
      const payload = activeConstitutionStore().getVerifiedThreadBundle(threadId)?.payload;
      return payload !== undefined && (payload.rootBotThreadId === callerId || input.callerIsChief)
        ? holdsOfGrant(payload.taskGrant).filter((hold) => !input.isSettled(hold))
        : [];
    });

  if (activeTurnGrant !== undefined && isHeld(activeTurnGrant)) {
    return {
      kind: "withheld",
      grantedAtMs: activeTurnGrant.grantedAtMs,
      holds: [
        ...holdsOfGrant(activeTurnGrant),
        ...(openWorkLookup?.grant?.kind === "withheld" ? (openWorkLookup.grant.holds ?? []) : []),
        ...bundleHoldsOf([
          ...(openWorkLookup?.localThreadIds ?? []),
          ...(input.workerThreadId !== undefined &&
          input.environmentId === undefined &&
          openWorkLookup?.source !== "mismatch"
            ? [input.workerThreadId]
            : []),
        ]),
      ],
    };
  }

  if (openWorkLookup?.source === "mismatch" || openWorkLookup?.source === "stale_binding") {
    return { kind: "unrequested" };
  }
  // Canonical PR bindings are authoritative over worker bundles and never fall back to standing
  // or chief approval on unknown provenance; also inspect live signed holds on bound local workers.
  if (openWorkLookup?.source === "pr_binding") {
    if (openWorkLookup.grant === null) return { kind: "unrequested" };
    const localIds = [
      ...new Set([
        ...(openWorkLookup.localThreadIds ?? []),
        ...(input.workerThreadId !== undefined && input.environmentId === undefined
          ? [input.workerThreadId]
          : []),
      ]),
    ];
    let liveHoldMs: number | undefined;
    const store = activeConstitutionStore();
    for (const threadId of localIds) {
      const bundle = store.getVerifiedThreadBundle(threadId);
      const tg = bundle?.payload.taskGrant;
      if (
        bundle !== null &&
        tg !== undefined &&
        isHeld(tg) &&
        (bundle.payload.rootBotThreadId === callerId || input.callerIsChief)
      ) {
        liveHoldMs =
          liveHoldMs === undefined ? tg.grantedAtMs : Math.max(liveHoldMs, tg.grantedAtMs);
      }
    }
    const liveHolds = bundleHoldsOf(localIds);
    if (openWorkLookup.grant.kind === "withheld") {
      return {
        ...openWorkLookup.grant,
        holds: [...(openWorkLookup.grant.holds ?? []), ...liveHolds],
      };
    }
    if (
      liveHoldMs !== undefined &&
      (openWorkLookup.grant.kind !== "owner" ||
        liveHoldMs >= (openWorkLookup.grant.grantedAtMs ?? 0))
    ) {
      return { kind: "withheld", grantedAtMs: liveHoldMs, holds: liveHolds };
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
      if (tg !== undefined) {
        if (bundle.payload.rootBotThreadId === callerId && (isHeld(tg) || !tg.mergeWithheld)) {
          bundleGrant = tg.mergeWithheld
            ? { kind: "withheld", grantedAtMs: tg.grantedAtMs, holds: holdsOfGrant(tg) }
            : {
                kind: "owner",
                allowedBaseBranches: tg.allowedBaseBranches,
                grantedAtMs: tg.grantedAtMs,
                mustBeNamed: tg.wordsSinceMs !== undefined,
              };
        } else if (input.callerIsChief && isHeld(tg)) {
          bundleGrant = {
            kind: "withheld",
            grantedAtMs: tg.grantedAtMs,
            holds: holdsOfGrant(tg),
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
    const withheldTs = Math.max(
      bundleGrant?.kind === "withheld" ? grantTs(bundleGrant) : -1,
      openWorkGrant?.kind === "withheld" ? grantTs(openWorkGrant) : -1,
    );
    const newerOwner = [bundleGrant, openWorkGrant].find(
      (grant): grant is Extract<MergeTaskGrant, { readonly kind: "owner" }> =>
        grant !== undefined &&
        grant !== null &&
        grant.kind === "owner" &&
        grantTs(grant) > withheldTs,
    );
    return (
      newerOwner ?? {
        kind: "withheld",
        grantedAtMs: withheldTs,
        holds: [bundleGrant, openWorkGrant].flatMap((grant) =>
          grant?.kind === "withheld" ? (grant.holds ?? []) : [],
        ),
      }
    );
  }
  if (openWorkGrant?.kind === "unrequested") {
    return input.callerIsChief ? { kind: "chief" } : openWorkGrant;
  }
  const approval = openWorkGrant?.kind === "owner" ? openWorkGrant : bundleGrant;
  if (approval?.kind === "owner") {
    const turnMatchesPr =
      activeDerived !== undefined &&
      ownerTurnMatchesPullRequest(activeDerived.ownerText, input.pullRequestUrl);
    const branches = [
      ...new Set([
        ...(approval?.kind === "owner" ? (approval.allowedBaseBranches ?? []) : []),
        ...(turnMatchesPr ? activeDerived.grant.allowedBaseBranches : []),
      ]),
    ].toSorted();
    return { kind: "owner", allowedBaseBranches: branches, mustBeNamed: approval.mustBeNamed };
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
      saidNow: activeDerived.ownerText,
    };
  }
  return undefined;
});

const isByPassedWords = (grant: MergeTaskGrant | undefined) =>
  grant?.kind === "owner" && grant.mustBeNamed === true;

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

const launchersOnThisMachine = (worker: ThreadId) => {
  const store = activeConstitutionStore();
  const bundle = store.getVerifiedThreadBundle(worker)?.payload;
  const launchers = new Set<ThreadId>();
  let next = bundle;
  while (
    next !== undefined &&
    next.parentThreadId !== next.rootBotThreadId &&
    !launchers.has(next.parentThreadId)
  ) {
    launchers.add(next.parentThreadId);
    next = store.getVerifiedThreadBundle(next.parentThreadId)?.payload;
  }
  return { launchers, orderedAtMs: bundle?.taskGrant?.grantedAtMs };
};

const whichJob = () =>
  renderOwnerText(
    "Nuko does not know which job this pull request came from, so it cannot show what {{owner}} wrote about it. If one of your workers made it, check again with its workerThreadId instead of asking {{owner}}.",
  );

const whichOrder = () =>
  renderOwnerText(
    "You gave this worker its job with a message from {{owner}}, and Nuko cannot tell whether that message asked for this pull request. If one of {{their}} messages did, answer orders for that one in ownerMeant and check again. A question, a maybe or a message about something else did not: then ask {{owner}}.",
  );

const unreadChat = () =>
  renderOwnerText(
    "Another Bot also wrote to this worker, and Nuko cannot read what {{owner}} told that Bot. It may have been to wait.",
  );

const answerFirst = (missing: ReadonlyArray<OwnerMessage>, hasAnswers: boolean) =>
  `Read every message in ownerSaid and pass ownerMeant for all of them.${
    hasAnswers
      ? ` Still without an answer: ${missing.map(({ answerId }) => answerId).join(", ")}.`
      : ""
  }`;

const notOnTheList = (ids: ReadonlyArray<string>) =>
  `Ignored, because these messages are not on this pull request's list: ${ids.join(", ")}.`;

const orderedElsewhere = () =>
  renderOwnerText(
    "You marked every message in which {{owner}} ordered this job as another job's. Read them again and correct your answers in ownerMeant.",
  );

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
  const launchers = new Set<ThreadId>();
  const openedAt = Date.parse(read._tag === "Success" ? (read.success.openedAt ?? "") : "");
  const openedAtMs = Number.isNaN(openedAt) ? undefined : openedAt;
  const grantFor = (pullRequestUrl: string, isSettled: (hold: LineageHold) => boolean) =>
    resolveTaskGrant({
      pullRequestUrl,
      workerThreadId: input.workerThreadId,
      environmentId: input.environmentId,
      callerIsChief,
      launchers,
      openedAtMs,
      isSettled,
    });
  const isNeverSettled = () => false;
  // A pull request Nuko cannot read cannot pass the gate: it goes to the owner with the proof.
  if (read._tag === "Failure") {
    return {
      pullRequest: { url: input.pullRequestUrl, title: "", headSha: "", baseRef: "", baseSha: "" },
      autoMerge: false,
      grantStatus: grantStatusOf(yield* grantFor(input.pullRequestUrl, isNeverSettled)),
      reasons: [`It could not be read from GitHub: ${read.failure.message}`],
      proof: input.proof,
      next: unreadable(),
    };
  }
  const facts = read.success;
  const urls = [input.pullRequestUrl, ...(facts.url === "" ? [] : [facts.url])];
  const grantOnRecord = Effect.fnUntraced(function* (isSettled: (hold: LineageHold) => boolean) {
    const taskGrant = yield* grantFor(input.pullRequestUrl, isSettled);
    if (new Set(urls.map(normalizePrUrlKey)).size === 1) return taskGrant;
    const canonical = yield* grantFor(facts.url, isSettled);
    return canonical?.kind === "withheld" ||
      (taskGrant?.kind !== "withheld" &&
        (canonical?.kind === "unrequested" ||
          (taskGrant?.kind !== "unrequested" && canonical !== undefined)))
      ? canonical
      : taskGrant;
  });
  let taskGrant = yield* grantOnRecord(isNeverSettled);

  const restsOnPassedWords =
    isByPassedWords(taskGrant) ||
    (taskGrant?.kind === "withheld" && isByPassedWords(yield* grantOnRecord(() => true)));
  const openWork = Option.getOrUndefined(yield* Effect.serviceOption(OpenWork));
  const local =
    input.workerThreadId === undefined || input.environmentId !== undefined
      ? undefined
      : launchersOnThisMachine(input.workerThreadId);
  const ofJob =
    callerId === undefined || openWork?.ownerMessagesOfJob === undefined
      ? {
          messages: [],
          isOtherJob: () => false,
          isJobKnown: true,
          isEveryChatRead: true,
          jobKey: "",
          remembered: [],
          orderedIn: [],
        }
      : yield* openWork.ownerMessagesOfJob({
          botThreadId: callerId,
          workerThreadIds: [
            ...(input.workerThreadId === undefined ? [] : [input.workerThreadId]),
            ...launchers,
            ...(local?.launchers ?? []),
          ],
          pullRequestUrls: urls,
          orderedAtMs: local?.orderedAtMs,
          openedAtMs,
          includeAllBots: callerIsChief,
          restsOnPassedWords,
          answers: input.ownerMeant ?? [],
        });
  if (ofJob === null) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: renderOwnerText(
        "Nuko could not read what {{owner}} wrote about this job. Do not merge it. Run this check again.",
      ),
    });
  }
  const meant = joinAnswers(ofJob.messages, input.ownerMeant ?? [], ofJob.remembered);
  const isKept =
    callerId === undefined || meant.now.length === 0 || openWork?.keepAnswers === undefined
      ? true
      : yield* openWork.keepAnswers(
          { botThreadId: callerId, pullRequest: urls.at(-1)!, jobKey: ofJob.jobKey },
          meant.now,
        );
  if (!isKept)
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: `Nuko could not keep your answers. Do not merge it. Run this check again and pass ownerMeant for every message it lists and for these again: ${meant.now.map(({ messageId }) => messageId).join(", ")}.`,
    });
  const said = decideByOwnerAnswers(ofJob, meant.all, urls);
  const isAnswered = (hold: LineageHold) =>
    said.unanswered.length === 0 && ofJob.messages.some((message) => isRefusalOf(hold, message));
  if (taskGrant?.kind === "withheld" && said.holds.length === 0)
    taskGrant = yield* grantOnRecord(isAnswered);
  if (said.holds.length > 0)
    taskGrant = {
      kind: "withheld",
      grantedAtMs: said.holds.at(-1)!.sentAtMs,
      holds:
        taskGrant?.kind === "withheld"
          ? (taskGrant.holds ?? []).filter((hold) => !isAnswered(hold))
          : [],
    };
  const newYes = said.allows?.isOnlyAsked === true ? undefined : said.allows;
  const isByWords = isByPassedWords(taskGrant) && newYes === undefined;
  const named =
    !isByWords || !ofJob.isEveryChatRead
      ? []
      : ofJob.messages.filter(
          ({ answerId, sentAtMs, isOnlyAsked }) =>
            isOnlyAsked !== true &&
            (openedAtMs === undefined || sentAtMs < openedAtMs) &&
            meant.all.some(({ messageId, means }) => messageId === answerId && means === "orders"),
        );
  const isChiefsCall = isByWords && named.length === 0 && callerIsChief && ofJob.isEveryChatRead;
  if (isChiefsCall) taskGrant = { kind: "chief" };
  const mustBeNamed = isByWords && !isChiefsCall;
  const bugFixGrant = yield* applyBugFixGrant(taskGrant, input.bugFix);
  taskGrant = bugFixGrant.grant;
  const grantStatus = grantStatusOf(taskGrant);
  if (taskGrant?.kind === "withheld" && openWork?.explainHolds !== undefined) {
    const elsewhere = yield* openWork.explainHolds(taskGrant.holds ?? []);
    taskGrant = {
      ...taskGrant,
      shown: [
        ...said.holds.toReversed().map((message) => {
          const seemsAbout = said.unclear.get(message);
          return seemsAbout === undefined
            ? showOwnerMessage(message)
            : { ...showOwnerMessage(message, "all of it"), seemsAbout };
        }),
        ...elsewhere,
      ],
    };
  }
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
    ownerOnlyEffects: input.ownerOnlyEffects,
    ...(taskGrant === undefined ? {} : { taskGrant }),
  });
  const orderedIn =
    taskGrant?.kind === "bugfix" || isChiefsCall
      ? []
      : ofJob.orderedIn.filter(
          (message) => !said.elsewhere.includes(message) && !said.ordersOthers.includes(message),
        );
  const restsOn = newYes !== undefined ? [newYes] : named.length > 0 ? named : orderedIn;
  const hasNoOrderLeft =
    taskGrant?.kind === "owner" && ofJob.orderedIn.length > 0 && restsOn.length === 0;
  const isOrderForOthers =
    hasNoOrderLeft && ofJob.orderedIn.some((message) => said.ordersOthers.includes(message));
  const answer = [
    ...(said.unanswered.length === 0 ? [] : [answerFirst(said.unanswered, meant.now.length > 0)]),
    ...(hasNoOrderLeft && !isOrderForOthers ? [orderedElsewhere()] : []),
  ];
  const isOrderUnnamed = mustBeNamed && answer.length === 0 && named.length === 0;
  const toFix = [...answer, ...(gate.toFix ?? [])];
  const saidNow = taskGrant?.kind === "owner" ? taskGrant.saidNow : undefined;
  const jobUnknown =
    gate.autoMerge && !ofJob.isJobKnown && saidNow === undefined ? [whichJob()] : [];
  const autoMerge =
    gate.autoMerge &&
    answer.length === 0 &&
    jobUnknown.length === 0 &&
    !isOrderForOthers &&
    !isOrderUnnamed;
  const quoted = (messages: ReadonlyArray<OwnerMessage>) =>
    messages.map((message) => holdReason(showOwnerMessage(message))).join(" ");
  const refusedElsewhere = said.elsewhere.filter(({ text }) => ownerMessageWithholdsMerge(text));
  const jobOf = (message: OwnerMessage) => {
    const answer = meant.all.find(({ messageId }) => messageId === message.answerId);
    return answer?.means === "otherJob" ? answer.job : undefined;
  };
  const ofOtherJobs = refusedElsewhere.filter((message) => jobOf(message) !== undefined);
  const ofOtherCards = refusedElsewhere.filter((message) => jobOf(message) === undefined);
  const quotes = [
    ...(restsOn.length === 0 ? [] : [`It rests on this: ${quoted(restsOn)}`]),
    ...(restsOn.length > 0 || saidNow === undefined
      ? []
      : [`It rests on this turn's words: "${quoteHold(saidNow)}"`]),
    ...(ofOtherJobs.length === 0 ? [] : [`You read this as another job's: ${quoted(ofOtherJobs)}`]),
    ...(ofOtherCards.length === 0
      ? []
      : [`You set this aside, because its card is about something else: ${quoted(ofOtherCards)}`]),
  ];
  const setAside = refusedElsewhere.map((message) => ({
    messageId: message.answerId,
    quote: holdReason(showOwnerMessage(message)),
    job: jobOf(message) ?? "",
  }));
  const answerCountsNext =
    callerId !== undefined &&
    (!gate.autoMerge || jobUnknown.length > 0) &&
    taskGrant?.kind !== "withheld" &&
    (yield* cardGrantFor(callerId, facts.url || input.pullRequestUrl)) === "counts next";
  return {
    pullRequest: {
      url: facts.url || input.pullRequestUrl,
      title: facts.title,
      headSha: facts.headSha,
      baseRef: facts.baseRef,
      baseSha: facts.baseSha,
    },
    autoMerge,
    grantStatus: isOrderUnnamed ? "unrequested" : grantStatus,
    reasons: [
      ...answer,
      ...(meant.notListed.length === 0 ? [] : [notOnTheList(meant.notListed)]),
      ...(isOrderUnnamed ? [ofJob.isEveryChatRead ? whichOrder() : unreadChat()] : []),
      ...jobUnknown,
      ...gate.reasons,
      ...((taskGrant?.kind === "withheld" || isOrderForOthers) && said.yesForOthers.length > 0
        ? [`This yes does not name this pull request: ${quoted(said.yesForOthers)}`]
        : []),
      ...(bugFixGrant.reason === undefined ? [] : [bugFixGrant.reason]),
    ],
    ...(toFix.length === 0 ? {} : { toFix }),
    ...(answer.length === 0 && !(isOrderUnnamed && ofJob.isEveryChatRead)
      ? {}
      : {
          ownerSaid: listForBot(
            isOrderUnnamed || (hasNoOrderLeft && !isOrderForOthers)
              ? ofJob.orderedIn
              : said.unanswered,
          ),
        }),
    ...(meant.kept.length === 0 ? {} : { answersOnRecord: meant.kept.length }),
    ...(input.showAnswers === true
      ? {
          recordedAnswers: listAnswers(ofJob.messages, meant.kept),
        }
      : {}),
    ...(setAside.length === 0 ? {} : { setAside }),
    proof: input.proof,
    next: autoMerge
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
          } Report merged, installed and verified as separate states in one short batched line afterward, never a card per PR.${
            gate.released === undefined
              ? ""
              : ` It touches ${gate.released.join(", ")}, so tell {{owner}} afterwards in plain words what changed.`
          }`,
        ) + quotes.map((quote) => ` ${quote}`).join("")
      : toFix.length > 0
        ? fixFirst()
        : said.unclear.size > 0
          ? askWhichJob()
          : answerCountsNext
            ? nukoAnswerCountsNext()
            : jobUnknown.length > 0
              ? whichJob()
              : isOrderUnnamed && ofJob.isEveryChatRead && gate.autoMerge
                ? whichOrder()
                : waitsForOwner(),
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
