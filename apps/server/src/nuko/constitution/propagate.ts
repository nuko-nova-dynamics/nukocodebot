// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses randomUUID for forwarded launch dedupe IDs.
import * as NodeCrypto from "node:crypto";

import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type NukoBotCandidate, nukoIsBot } from "@t3tools/contracts/nuko";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import {
  nukoAnswersFor,
  nukoAttestedTurn,
  nukoCallerRunFor,
  nukoOpenAnswersOwnTurn,
} from "../botTurnNote.ts";
import {
  deriveTaskGrantFromOwnerTurn,
  isPeerLineageTool,
  type LineageBundlePayload,
  type LineageTaskGrant,
  ownerMessageWithholdsMerge,
  PEER_BUNDLE_MAX_AGE_MS,
  PEER_RULE_BUNDLE_HEADER,
  PEER_TASK_GRANT_HEADER,
  signPeerLineageBundleHeader,
  signPeerTaskGrantHeader,
  type VerifiedPeerLineageBundle,
  verifyPeerLineageBundleHeader,
  verifyPeerTaskGrantHeader,
} from "./lineage.ts";
import { nukoTakesBack } from "../takesBack.ts";
import { notePassedOn } from "./passedOn.ts";
import { readOncePerStep } from "./readOncePerStep.ts";
import { type HandedJob, mayHoldAnOrder, ownerWordsHandedOver } from "./handedOrder.ts";
import { activeConstitutionStore, type ConstitutionStore } from "./store.ts";

type LaunchCaller =
  | (NukoBotCandidate<object> & {
      readonly id: ThreadId;
      readonly title?: string | undefined;
    })
  | undefined;

export interface PeerLaunchBindingExpectation {
  readonly tool: "t3_thread_launch" | "delegate_task";
  readonly clientRequestId?: string | undefined;
}

const orchestrationError = (message: string) => () =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

const grantFrom = (
  botThreadId: ThreadId,
  runId: RunId,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
) => {
  const latest = messages.at(-1);
  if (latest === undefined) return undefined;
  const grant = deriveTaskGrantFromOwnerTurn({
    byOwner: true,
    originBotThreadId: botThreadId,
    originRunId: runId,
    grantedAtMs: DateTime.toEpochMillis(latest.createdAt),
    ownerMessages: messages.map((message) => message.text),
  });
  return grant === undefined
    ? undefined
    : { grant, ownerText: messages.map((message) => message.text).join("\n") };
};

const holdsMerge = ({ text }: { readonly text: string }) => ownerMessageWithholdsMerge(text);

export const grantOfOwnerWords = (
  botThreadId: ThreadId,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): LineageTaskGrant | undefined => {
  const order = messages.findLast(holdsMerge) ?? messages.at(-1);
  const sentAtMs = messages.map(({ createdAt }) => DateTime.toEpochMillis(createdAt));
  if (order === undefined || order.runId === null) return undefined;
  const grant = grantFrom(botThreadId, order.runId, messages)?.grant;
  return grant === undefined
    ? undefined
    : {
        ...grant,
        grantedAtMs: DateTime.toEpochMillis(order.createdAt),
        wordsSinceMs: Math.min(...sentAtMs),
      };
};

export const handedJobOf = (args: Readonly<Record<string, unknown>>): HandedJob => {
  const { message = args.task, answers = {} } = args;
  const answered = typeof answers === "object" && answers !== null ? Object.values(answers) : [];
  return {
    text: [message, ...answered.flat()].filter((part) => typeof part === "string").join("\n"),
    includeOwnerMessage: args.includeOwnerMessage === true,
  };
};

const PULL_REQUEST_LINK = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/iu;

const namesPullRequest = (text: string, pullRequestUrl: string) => {
  const [, repository, number] = PULL_REQUEST_LINK.exec(pullRequestUrl) ?? [];
  if (repository === undefined || number === undefined) return false;
  const name = repository.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(
    `(?:github\\.com/${name}/pull/|(?<![\\w./-])${name}#)${number}(?!\\d)`,
    "iu",
  ).test(text);
};

export const nukoCardGrantFor = Effect.fn("NukoConstitution.cardGrantFor")(
  function* (
    botThreadId: ThreadId,
    pullRequestUrl: string,
    mayMean: (ownerText: string) => boolean,
  ) {
    const threads = Option.getOrUndefined(
      yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService),
    );
    if (threads === undefined) return undefined;
    const run = yield* nukoCallerRunFor(threads, botThreadId);
    const turn = run === null ? undefined : yield* nukoAttestedTurn(threads, botThreadId, run);
    if (run === null || turn === undefined) return undefined;
    const naming = turn.cardAnswers.filter(
      (answer) => namesPullRequest(answer.text, pullRequestUrl) && !nukoTakesBack(answer),
    );
    if (naming.length > 0) return grantFrom(botThreadId, turn.runId, naming);
    const countsNext =
      (yield* nukoAnswersFor(threads, botThreadId, run)).some(({ text }) => mayMean(text)) &&
      (yield* nukoOpenAnswersOwnTurn(threads, botThreadId, run));
    return countsNext ? ("counts next" as const) : undefined;
  },
  Effect.catchCause(() => Effect.undefined),
);

/**
 * Derives a server-attested task merge grant for a Bot's active turn when the owner's own message(s)
 * started the turn (direct chat or picked card option). Preserves merge holds across steers in the
 * same turn and timestamps the grant using the latest owner message's recorded creation time.
 */
export const nukoDeriveBotTurnTaskGrant = Effect.fn("NukoConstitution.deriveBotTurnTaskGrant")(
  function* (
    botThreadId: ThreadId,
    options?: {
      readonly callerRun?: { readonly id: RunId; readonly enteredAt: number } | null | undefined;
      readonly threads?:
        | Pick<
            ThreadManagementService.ThreadManagementServiceShape,
            "getThreadShell" | "getThreadRecords"
          >
        | undefined;
    },
  ): Effect.fn.Return<
    { readonly grant: LineageTaskGrant; readonly ownerText: string } | undefined
  > {
    const threads =
      options?.threads ??
      Option.getOrUndefined(
        yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService),
      );
    if (threads === undefined) return undefined;
    const callerRun =
      options?.callerRun !== undefined
        ? options.callerRun
        : yield* nukoCallerRunFor(threads, botThreadId);
    if (callerRun === null) return undefined;
    const turn = yield* nukoAttestedTurn(threads, botThreadId, callerRun);
    if (turn === undefined) return undefined;
    const held = grantFrom(botThreadId, turn.runId, turn.ownerWords);
    if (held?.grant.mergeWithheld === true) return held;
    if (turn.byOwner && turn.starter !== undefined) {
      const ownerMsgs = [turn.starter, ...turn.steers];
      return grantFrom(botThreadId, turn.runId, ownerMsgs);
    }
    return undefined;
  },
  Effect.catchCause(() => Effect.undefined),
);

export const nukoHandedOverGrant = Effect.fn("NukoConstitution.handedOverGrant")(
  function* (
    botThreadId: ThreadId,
    job: HandedJob | undefined,
    options?: GrantOptions,
  ): Effect.fn.Return<LineageTaskGrant | undefined> {
    const threads =
      options?.threads ??
      Option.getOrUndefined(
        yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService),
      );
    if (threads === undefined || job === undefined || !mayHoldAnOrder(job)) return undefined;
    const run =
      options?.callerRun !== undefined
        ? options.callerRun
        : yield* nukoCallerRunFor(threads, botThreadId);
    const turn = run === null ? undefined : yield* nukoAttestedTurn(threads, botThreadId, run);
    if (run === null || turn === undefined) return undefined;
    const words = yield* ownerWordsHandedOver(threads, botThreadId, turn, run.enteredAt, job).pipe(
      Effect.orElseSucceed(() => []),
    );
    return grantOfOwnerWords(botThreadId, words);
  },
  Effect.catchCause(() => Effect.undefined),
);

type GrantOptions = Parameters<typeof nukoDeriveBotTurnTaskGrant>[1];

const threadsForOneStep = Effect.fnUntraced(function* (
  given: NonNullable<GrantOptions>["threads"],
) {
  const threads =
    given ??
    Option.getOrUndefined(
      yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService),
    );
  return threads === undefined ? undefined : readOncePerStep(threads);
});

const grantOfThisTurn = Effect.fnUntraced(function* (
  botThreadId: ThreadId,
  job: HandedJob | undefined,
) {
  const threads = yield* threadsForOneStep(undefined);
  return (
    (yield* nukoDeriveBotTurnTaskGrant(botThreadId, { threads }))?.grant ??
    (yield* nukoHandedOverGrant(botThreadId, job, { threads }))
  );
});

const PASSES_WORDS = new Set([
  "t3_thread_launch",
  "delegate_task",
  "t3_thread_send",
  "t3_thread_send_attachments",
  "t3_pending_request",
]);

export const nukoPassesWords = (
  caller: LaunchCaller,
  toolName: string,
): caller is NonNullable<LaunchCaller> =>
  caller !== undefined && nukoIsBot(caller, true) && PASSES_WORDS.has(toolName);

export const nukoNotePassedOn = Effect.fn("NukoConstitution.nukoNotePassedOn")(function* (
  botThreadId: ThreadId,
  workerThreadId: ThreadId,
  job: HandedJob,
  options?: GrantOptions,
) {
  const threads =
    options?.threads ??
    Option.getOrUndefined(
      yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService),
    );
  const run =
    options?.callerRun ??
    (threads === undefined ? null : yield* nukoCallerRunFor(threads, botThreadId));
  yield* notePassedOn(threads, botThreadId, workerThreadId, run, job).pipe(
    Effect.mapError(
      orchestrationError("Could not record the owner's words in this message. Nothing was sent."),
    ),
  );
});

export const nukoBotPassesOn = Effect.fn("NukoConstitution.botPassesOn")(function* (
  workerThreadId: ThreadId,
  args: Readonly<Record<string, unknown>>,
) {
  const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  if (Option.isSome(scope) && scope.value.thread?.bot === true)
    yield* nukoNotePassedOn(scope.value.thread.threadId, workerThreadId, handedJobOf(args));
});

export const nukoLaunchTaskGrant = Effect.fn("NukoConstitution.launchTaskGrant")(
  function* (
    botThreadId: ThreadId,
    options?: GrantOptions & { readonly job?: HandedJob | undefined },
  ): Effect.fn.Return<LineageTaskGrant | undefined> {
    const threads = yield* threadsForOneStep(options?.threads);
    if (threads === undefined) return undefined;
    const derived = yield* nukoDeriveBotTurnTaskGrant(botThreadId, { ...options, threads });
    if (derived !== undefined) return derived.grant;
    const run =
      options?.callerRun !== undefined
        ? options.callerRun
        : yield* nukoCallerRunFor(threads, botThreadId);
    const turn = run === null ? undefined : yield* nukoAttestedTurn(threads, botThreadId, run);
    if (turn === undefined || turn.byOwner || turn.messages.length === 0) return undefined;
    const order =
      (yield* activeConstitutionStore().orderBehind(botThreadId, turn.messages)) ??
      (yield* nukoHandedOverGrant(botThreadId, options?.job, { callerRun: run, threads }));
    if (order === undefined) yield* nukoOpenAnswersOwnTurn(threads, botThreadId, run);
    return order;
  },
  Effect.catchCause(() => Effect.undefined),
);

/** A verified bundle from a linked peer, when this request carries one. */
const linkedPeerBundle = Effect.gen(function* () {
  const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  return Option.isSome(scope) && scope.value.client?.linked === true
    ? scope.value.client.nukoRuleBundle
    : undefined;
});

/** A forwarded launch or send that carries a rule bundle needs a request id to bind it to. */
export const nukoEnsureForwardedRequestId = (
  existing: unknown,
  hasBundle: boolean,
): string | undefined => {
  if (typeof existing === "string" && existing.trim() !== "") return existing;
  return hasBundle ? `nuko-peer:${NodeCrypto.randomUUID()}` : undefined;
};

/**
 * Stores a server-signed rule bundle for a launched worker: from a Bot (hop 1), a worker (hop 2+),
 * or a verified full-access peer. A launch that fails before it commits removes the bundle; one
 * that fails after (for example, while replying) keeps it.
 */
export const nukoPropagateRuleBundleAroundLaunch =
  <E2, R2>(
    caller: LaunchCaller,
    workerThreadId: ThreadId,
    replaying: boolean,
    acceptedMeanwhile: Effect.Effect<boolean, E2, R2>,
    options?: {
      readonly store?: ConstitutionStore | undefined;
      readonly launchBinding?: PeerLaunchBindingExpectation | undefined;
      readonly job?: HandedJob | undefined;
    },
  ) =>
  <A, E, R>(
    launch: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | E2 | OrchestratorMcpFailure, R | R2> =>
    Effect.gen(function* () {
      const store = options?.store ?? activeConstitutionStore();
      if (caller !== undefined && nukoIsBot(caller, true) && options?.job !== undefined)
        yield* nukoNotePassedOn(caller.id, workerThreadId, options.job);
      const alreadyAccepted = replaying || (yield* acceptedMeanwhile);
      if (alreadyAccepted && store.getVerifiedThreadBundle(workerThreadId) !== null) {
        return yield* launch;
      }
      let peer: VerifiedPeerLineageBundle | undefined;
      const expected = options?.launchBinding;
      const candidate = caller === undefined ? yield* linkedPeerBundle : undefined;
      if (
        candidate !== undefined &&
        expected !== undefined &&
        candidate.binding.tool === expected.tool &&
        candidate.binding.clientRequestId !== "" &&
        candidate.binding.clientRequestId === expected.clientRequestId
      ) {
        const claimed = yield* store
          .claimPeerBundleSignature(
            candidate.signature,
            workerThreadId,
            candidate.binding.issuedAtMs + PEER_BUNDLE_MAX_AGE_MS,
          )
          .pipe(Effect.mapError(orchestrationError("Could not record the peer rule bundle.")));
        if (claimed) peer = candidate;
      }
      const parentIsBot = nukoIsBot(caller, true);
      const taskGrant =
        caller !== undefined && parentIsBot
          ? yield* nukoLaunchTaskGrant(caller.id, { job: options?.job })
          : undefined;
      const issued = yield* store
        .issueChildBundle({
          childThreadId: workerThreadId,
          parentThreadId: caller?.id,
          parentIsBot,
          parentName: caller?.title,
          ...(taskGrant === undefined ? {} : { taskGrant }),
          incomingPeerBundle: peer?.payload,
          incomingPeerIssuedAtMs: peer?.binding.issuedAtMs,
        })
        .pipe(
          Effect.mapError(
            orchestrationError("Could not persist the worker's inherited rule bundle."),
          ),
        );
      if (issued === null || alreadyAccepted) return yield* launch;
      return yield* launch.pipe(
        Effect.onError(() =>
          acceptedMeanwhile.pipe(
            Effect.orElseSucceed(() => true),
            Effect.flatMap((committed) =>
              committed ? Effect.void : Effect.ignore(store.deleteThreadBundle(workerThreadId)),
            ),
          ),
        ),
      );
    }).pipe(Effect.withSpan("Nuko.propagateRuleBundleAroundLaunch"));

/** Updates a linked worker's bundle when its origin Bot sends it a follow-up turn. */
export const nukoReconcileLinkedWorkerBundle = Effect.fn(
  "NukoConstitution.reconcileLinkedWorkerBundle",
)(function* (
  workerThreadId: ThreadId,
  clientRequestId: string | undefined,
  store: ConstitutionStore = activeConstitutionStore(),
) {
  const peer = yield* linkedPeerBundle;
  if (
    peer === undefined ||
    peer.binding.tool !== "t3_thread_send" ||
    peer.binding.clientRequestId === "" ||
    peer.binding.clientRequestId !== clientRequestId
  ) {
    return;
  }
  const claimed = yield* store
    .claimPeerBundleSignature(
      peer.signature,
      workerThreadId,
      peer.binding.issuedAtMs + PEER_BUNDLE_MAX_AGE_MS,
    )
    .pipe(Effect.orElseSucceed(() => false));
  if (!claimed) return;
  yield* Effect.ignore(
    store.reconcilePeerThreadBundle(workerThreadId, peer.payload, peer.binding.issuedAtMs),
  );
});

/** Synchronously updates a local worker's task grant when its Bot sends a follow-up in a turn the owner started. */
export const nukoReconcileLocalWorkerTaskGrant = Effect.fn(
  "NukoConstitution.reconcileLocalWorkerTaskGrant",
)(function* (
  workerThreadId: ThreadId,
  job?: HandedJob,
  store: ConstitutionStore = activeConstitutionStore(),
) {
  const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  if (Option.isNone(scope) || scope.value.thread?.bot !== true) return;
  const botThreadId = scope.value.thread.threadId;
  if (job !== undefined) yield* nukoNotePassedOn(botThreadId, workerThreadId, job);
  const grant = yield* grantOfThisTurn(botThreadId, job);
  if (grant === undefined) return;
  yield* Effect.ignore(store.reconcileLocalTaskGrant(workerThreadId, botThreadId, grant));
});

export interface ForwardedLineageBundle {
  readonly payload: LineageBundlePayload;
  /** Capture time, so a snapshot signed late still sorts before a newer one. */
  readonly capturedAtMs: number;
}

/** Captures the caller's bundle for a linked launch or send. */
export const nukoForwardRuleBundlePayload = Effect.fn("NukoConstitution.forwardRuleBundlePayload")(
  function* (
    caller: LaunchCaller,
    toolName: string,
    store: ConstitutionStore = activeConstitutionStore(),
    job?: HandedJob,
  ): Effect.fn.Return<ForwardedLineageBundle | undefined> {
    if (caller === undefined || !isPeerLineageTool(toolName)) return undefined;
    const callerIsBot = nukoIsBot(caller, true);
    const taskGrant = !callerIsBot
      ? undefined
      : toolName === "t3_thread_send"
        ? yield* grantOfThisTurn(caller.id, job)
        : yield* nukoLaunchTaskGrant(caller.id, { job });
    const payload = store.buildForwardedBundlePayload({
      callerThreadId: caller.id,
      callerIsBot,
      callerName: caller.title ?? caller.id,
      ...(taskGrant === undefined ? {} : { taskGrant }),
    });
    if (payload === null) return undefined;
    return {
      payload,
      capturedAtMs: store.nextSnapshotIssuedAtMs(yield* Clock.currentTimeMillis),
    };
  },
);

/** Signs `x-nuko-rule-bundle` only on full-access links, bound to the sender and request. */
export const nukoPeerRuleBundleHeader = Effect.fn("NukoConstitution.peerRuleBundleHeader")(
  function* (
    bundle: ForwardedLineageBundle | undefined,
    access: string,
    context: {
      readonly bearerToken: string;
      readonly senderEnvironmentId: EnvironmentId;
      readonly senderThreadId: ThreadId;
      readonly tool: string;
      readonly clientRequestId?: string | undefined;
    },
  ) {
    if (bundle === undefined || access !== "full-access" || !isPeerLineageTool(context.tool)) {
      return {};
    }
    const clientRequestId = context.clientRequestId?.trim() ?? "";
    if (clientRequestId === "") {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Forwarded rule bundle requires a non-empty clientRequestId.",
      });
    }
    const binding = {
      senderEnvironmentId: context.senderEnvironmentId,
      senderThreadId: context.senderThreadId,
      tool: context.tool,
      clientRequestId,
      issuedAtMs: bundle.capturedAtMs,
    } as const;
    const encoded = signPeerLineageBundleHeader(bundle.payload, binding, context.bearerToken);
    if (encoded === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Inherited rule bundle could not be encoded for the linked call.",
      });
    }
    const grantEncoded =
      bundle.payload.taskGrant === undefined
        ? undefined
        : signPeerTaskGrantHeader(bundle.payload.taskGrant, binding, context.bearerToken);
    const headers: Record<string, string> = { [PEER_RULE_BUNDLE_HEADER]: encoded };
    if (grantEncoded !== undefined) headers[PEER_TASK_GRANT_HEADER] = grantEncoded;
    return headers;
  },
);

/** Verifies `x-nuko-rule-bundle` (and optional sibling `x-nuko-task-grant`) on a full-access link. */
export const nukoReadPeerRuleBundleHeader = (
  headers: Readonly<Record<string, string | undefined>>,
  access: string,
  peerEnvironmentId: EnvironmentId | undefined,
  senderThreadId: ThreadId,
  bearerToken: string,
  nowMs: number,
): VerifiedPeerLineageBundle | undefined => {
  if (access !== "full-access" || peerEnvironmentId === undefined) return undefined;
  const verified = verifyPeerLineageBundleHeader(headers[PEER_RULE_BUNDLE_HEADER], {
    bearerToken,
    senderEnvironmentId: peerEnvironmentId,
    senderThreadId,
    nowMs,
  });
  if (verified === undefined) return undefined;
  const taskGrant = verifyPeerTaskGrantHeader(headers[PEER_TASK_GRANT_HEADER], {
    bearerToken,
    binding: verified.binding,
  });
  return taskGrant === undefined
    ? verified
    : { ...verified, payload: { ...verified.payload, taskGrant } };
};
