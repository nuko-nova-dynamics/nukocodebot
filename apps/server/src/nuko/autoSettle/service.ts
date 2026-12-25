import {
  CommandId,
  MessageId,
  EnvironmentId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadReadResult } from "@t3tools/contracts/orchestratorMcp";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import { PullRequestsToolkit } from "../../mcp/toolkits/pullRequests/tools.ts";
import { ThreadToolkit } from "../../mcp/toolkits/thread/tools.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import { nukoBotRoster } from "../botRoster.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import { linkedWorkerScope } from "../linkedWorkerLaunches.ts";
import {
  finishedLaunch,
  hasFreshSettleBlocker,
  loadSweepAuxLocks,
  type SweepAuxLocks,
} from "./dbGuards.ts";
import { workerLaunchClaims } from "../openWork/openWorkStore.ts";
import { deliverLaunchClaims, ownerGone } from "./launchClaims.ts";
import {
  evaluateTier0,
  extractLastSubstantiveReport,
  promisesCheckBack,
  receivedLaunchCheck,
} from "./tier0.ts";
import {
  classifyGrayCase,
  makeAutoSettleTextGenerationCaller,
  resolveAutoSettleModels,
  type Tier1ClassifierDeps,
} from "./tier1.ts";
import type {
  BotWorkerSettlementCandidate,
  SettlementDecision,
  SettlementPullRequestInfo,
} from "./types.ts";

/** How often the Bot auto-settlement sweeper checks for finished unsettled Bot/routine threads. */
const AUTO_SETTLE_SWEEP_INTERVAL = "2 minutes";
const LINKED_RPC_TIMEOUT_MS = 10_000;
const DAY_MS = 24 * 60 * 60_000;
const FALLBACK_GRAY_VERDICT_TTL_MS = 60 * 60_000;
const MAX_TIER1_LEAVE_CACHE_SIZE = 500;

const GRAY_VERDICT_AGE_THRESHOLDS_MS = [60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000] as const;

interface GrayVerdictAgeWindow {
  readonly bucket: string;
  readonly expiresAtMs: number;
}

const grayVerdictAgeWindow = (
  completedAtIso: string | null,
  nowMs: number,
): GrayVerdictAgeWindow => {
  const completedAtMs =
    completedAtIso === null || completedAtIso === "" ? Number.NaN : Date.parse(completedAtIso);
  if (!Number.isFinite(completedAtMs)) {
    const slot = Math.floor(nowMs / FALLBACK_GRAY_VERDICT_TTL_MS);
    return {
      bucket: `fallback_${slot}`,
      expiresAtMs: (slot + 1) * FALLBACK_GRAY_VERDICT_TTL_MS,
    };
  }
  const elapsedMs = Math.max(0, nowMs - completedAtMs);
  for (const thresholdMs of GRAY_VERDICT_AGE_THRESHOLDS_MS) {
    if (elapsedMs < thresholdMs) {
      return {
        bucket: `lt_${thresholdMs}`,
        expiresAtMs: completedAtMs + thresholdMs,
      };
    }
  }
  const dayIndex = Math.floor(elapsedMs / DAY_MS);
  return {
    bucket: `day_${dayIndex}`,
    expiresAtMs: completedAtMs + (dayIndex + 1) * DAY_MS,
  };
};

interface CachedTier1LeaveVerdict {
  readonly fingerprint: string;
  readonly reason: string;
  readonly expiresAtMs: number;
}

const auxLockDigestOf = (candidate: BotWorkerSettlementCandidate): string =>
  [
    candidate.hasHeldEnd ? "1" : "0",
    candidate.hasPendingBotWait ? "1" : "0",
    candidate.hasPendingReminder ? "1" : "0",
    candidate.hasOpenBotQuestion ? "1" : "0",
    candidate.hasPendingBackgroundTasks ? "1" : "0",
    candidate.blockedOnThreadWait ? "1" : "0",
    String(candidate.pendingRequestCount),
    String(candidate.pendingGuestMessageCount),
  ].join(":");

const pullRequestsDigestOf = (pullRequests: ReadonlyArray<SettlementPullRequestInfo>): string =>
  pullRequests
    .map(
      (pr) =>
        `${pr.url}@${pr.state}@${pr.mergedAt ?? ""}@${pr.closedAt ?? ""}@${pr.watched ? "1" : "0"}`,
    )
    .toSorted()
    .join(",");

const grayVerdictScopeKey = (
  candidate: Pick<BotWorkerSettlementCandidate, "environmentId" | "threadId">,
): string => `${candidate.environmentId ?? "local"}|${candidate.threadId}`;

const grayVerdictCacheEntry = (
  candidate: BotWorkerSettlementCandidate,
  matchedSignal: string,
  nowMs: number,
): { readonly fingerprint: string; readonly expiresAtMs: number } => {
  const anchorIso =
    candidate.substantiveCompletedAt ?? candidate.latestRunCompletedAt ?? candidate.deliveredAt;
  const ageWindow = grayVerdictAgeWindow(anchorIso, nowMs);
  const fingerprint = [
    candidate.environmentId ?? "local",
    candidate.machine,
    candidate.threadId,
    candidate.latestRunId ?? "none",
    candidate.latestRunStatus ?? "none",
    candidate.updatedAt ?? "none",
    String(candidate.messageCount ?? -1),
    auxLockDigestOf(candidate),
    pullRequestsDigestOf(candidate.pullRequests),
    candidate.deliveryKind,
    String(candidate.reportDeliveredToBot),
    candidate.deliveredAt ?? "none",
    anchorIso ?? "none",
    candidate.snoozedUntil ?? "none",
    candidate.title,
    matchedSignal,
    candidate.finalReportText,
    ageWindow.bucket,
  ].join("|");
  return { fingerprint, expiresAtMs: ageWindow.expiresAtMs };
};

export interface AutoSettleSweepSummary {
  readonly evaluated: number;
  readonly settledTier0: number;
  readonly settledTier1: number;
  readonly leftOpen: number;
}

export class BotAutoSettleService extends Context.Service<
  BotAutoSettleService,
  {
    readonly sweep: Effect.Effect<AutoSettleSweepSummary>;
  }
>()("t3/nuko/autoSettle/service/BotAutoSettleService") {}

interface LocalOpenWorkCandidateRow {
  readonly thread_id: string;
  readonly bot_thread_id: string;
  readonly state: string;
  readonly outcome: string | null;
  readonly ended_at: string | null;
  readonly changed_at: string;
}

interface LinkedOpenWorkCandidateRow {
  readonly thread_id: string;
  readonly bot_thread_id: string;
  readonly environment_id: string;
  readonly machine: string | null;
  readonly state: string;
  readonly outcome: string | null;
  readonly round: number;
  readonly ended_at: string | null;
  readonly changed_at: string;
}

interface LocalRoutineCandidateRow {
  readonly thread_id: string;
  readonly bot_thread_id: string;
  readonly state: string;
  readonly result_kind: string | null;
  readonly settled_at: string | null;
  readonly handled_at: string | null;
  readonly message_id: string | null;
}

const pullRequestsFromShell = (
  shell: Pick<OrchestrationV2ThreadShell, "pullRequests">,
): ReadonlyArray<SettlementPullRequestInfo> =>
  visibleThreadPullRequests(shell.pullRequests ?? []).map((link) => {
    const state = link.snapshot?.state;
    return {
      url: link.url,
      state: state === "open" || state === "closed" || state === "merged" ? state : "unknown",
      mergedAt: link.snapshot?.mergedAt ?? null,
      closedAt: link.snapshot?.closedAt ?? null,
      watched: link.watch !== undefined,
    };
  });

const pendingBackgroundForShell = (
  shell: Pick<OrchestrationV2ThreadShell, "pendingBackgroundTasks">,
): boolean => {
  const tasks = shell.pendingBackgroundTasks ?? [];
  return backgroundWorkHoldsCompletion(tasks) || tasks.some(isPullRequestWatchTask);
};

const candidateFromLinkedRead = (input: {
  readonly machine: string;
  readonly environmentId: string;
  readonly ownerBotThreadId: string;
  readonly row: Pick<LinkedOpenWorkCandidateRow, "state" | "ended_at" | "changed_at">;
  readonly read: OrchestratorMcpThreadReadResult;
  readonly hasOpenBotQuestion: boolean;
  readonly hasPendingBotWait: boolean;
  readonly hasPendingReminder: boolean;
}): BotWorkerSettlementCandidate => {
  const detail = input.read.thread;
  const runs = input.read.recentRuns.map((run) => ({
    id: run.runId,
    ordinal: run.ordinal,
    status: run.status,
    completedAt: run.completedAt,
    userMessageId: null,
  }));
  const messages = input.read.items
    .filter((item) => item.type === "user_message" || item.type === "assistant_message")
    .map((item) => ({
      id: item.messageId ?? item.itemId,
      runId: item.runId,
      role: item.type === "user_message" ? "user" : "assistant",
      text: item.text ?? "",
      createdBy: item.createdBy,
      creationSource: item.creationSource,
    }));

  const extracted = extractLastSubstantiveReport(runs, messages);
  const newestRun = [...runs].toSorted((a, b) => b.ordinal - a.ordinal)[0];
  const deliveredAt = input.row.ended_at ?? input.row.changed_at;

  const userItems = input.read.items.filter((item) => item.type === "user_message");
  const hasHumanFollowUp = userItems.some(
    (item) =>
      item.position > 0 &&
      item.createdBy === "user" &&
      item.creationSource !== "mcp" &&
      item.creationSource !== "server" &&
      item.creationSource !== "provider" &&
      item.senderThreadId === undefined,
  );

  const openPrs: Array<SettlementPullRequestInfo> = (detail.pullRequests ?? []).map((pr) => ({
    url: pr.url,
    state:
      pr.state === "open" || pr.state === "closed" || pr.state === "merged" ? pr.state : "unknown",
    mergedAt: null,
    closedAt: null,
    watched: pr.watching,
  }));
  if ((detail.openPullRequestCount ?? 0) > openPrs.length) {
    openPrs.push({
      url: "(open pull request)",
      state: "open",
      mergedAt: null,
      closedAt: null,
      watched: false,
    });
  }

  const pendingTasks = detail.pendingBackgroundTasks ?? [];
  const hasPendingBg = pendingTasks.length > 0 || detail.status === "waiting";

  return {
    machine: input.machine,
    environmentId: input.environmentId,
    threadId: detail.threadId,
    title: detail.title,
    isBot: detail.nukoBot === true,
    createdBy: detail.createdBy,
    creationSource: detail.creationSource,
    relationshipToParent: detail.relationshipToParent,
    ownerBotThreadId: input.ownerBotThreadId,
    settled: detail.settled,
    archived: detail.archived,
    deleted: false,
    pinned: detail.pinned === true,
    snoozedUntil: detail.snoozed ? (detail.snoozedUntil ?? "9999-12-31T23:59:59.000Z") : null,
    autoSettleDisabled: false,
    activeRunId: detail.activeRunId,
    // Orchestrator validates expectedLatestRunId against max-ordinal projection runs (including
    // silent `/compact` runs), which detail.latestRunId omits; prefer newestRun.id when present.
    latestRunId: newestRun?.id ?? detail.latestRunId,
    latestRunStatus: newestRun?.status ?? detail.status,
    latestRunCompletedAt: newestRun?.completedAt ?? null,
    substantiveCompletedAt: extracted.substantiveCompletedAt,
    pendingRequestCount: detail.pendingRequestCount,
    pendingGuestMessageCount: 0,
    hasOpenBotQuestion: input.hasOpenBotQuestion,
    hasPendingBackgroundTasks: hasPendingBg,
    blockedOnThreadWait: detail.blockedOnThreadWait === true,
    hasHeldEnd: false,
    hasPendingBotWait: input.hasPendingBotWait,
    hasPendingReminder: input.hasPendingReminder,
    hasHumanFollowUp,
    pullRequests: openPrs,
    deliveryKind: "open_work",
    reportDeliveredToBot: input.row.state === "reported" || input.row.state === "closed",
    deliveredAt,
    routineResultKind: null,
    routineHandedOff: false,
    finalReportText: extracted.finalReportText,
    unclearFollowUp: extracted.unclearFollowUp,
    updatedAt: detail.updatedAt,
    messageCount: Math.max(detail.itemCount, input.read.items.length),
  };
};

export interface BotAutoSettleRuntimeOptions {
  readonly botQuietMs?: number | undefined;
  readonly routineQuietMs?: number | undefined;
  readonly classifierDeps?: Tier1ClassifierDeps | undefined;
  readonly startLoop?: boolean | undefined;
}

export const makeBotAutoSettleService = Effect.fn("BotAutoSettle.make")(function* (
  options: BotAutoSettleRuntimeOptions = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const forwarding = Option.getOrUndefined(
    yield* Effect.serviceOption(PeerForwarding.PeerForwarding),
  );
  const links = Option.getOrUndefined(yield* Effect.serviceOption(PeerLinks.PeerLinks));
  const providers = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  const textGeneration = Option.getOrUndefined(yield* Effect.serviceOption(TextGeneration));
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig.ServerConfig));

  const homeEnvId = yield* environment.getEnvironmentId;
  const homeMachine = (yield* environment.getDescriptor).label;
  const sweeping = yield* Semaphore.make(1);

  // Cache Tier 1 "leave" decisions per (env, thread, latestRunId, PR, lock, report, and age bucket) so we don't re-bill on every sweep.
  const tier1LeaveCache = new Map<string, CachedTier1LeaveVerdict>();
  // Skip already-settled linked open-work rounds on future sweeps without extra RPCs.
  const settledLinkedRounds = new Set<string>();

  const resolveTier1Deps = Effect.fn("BotAutoSettle.resolveTier1Deps")(function* () {
    if (options.classifierDeps !== undefined) return options.classifierDeps;
    if (providers === undefined || textGeneration === undefined) {
      return { primary: null, fallback: null, callModel: null } satisfies Tier1ClassifierDeps;
    }
    const catalog = yield* providers.getProviders.pipe(Effect.orElseSucceed(() => []));
    const { primary, fallback } = resolveAutoSettleModels(catalog);
    const callModel = makeAutoSettleTextGenerationCaller(
      textGeneration,
      config?.baseDir ?? process.cwd(),
    );
    return { primary, fallback, callModel } satisfies Tier1ClassifierDeps;
  });

  const checkAuxLocks = (locks: SweepAuxLocks, botThreadId: string, threadId: string) => ({
    hasHeldEnd: locks.hasHeldEnd(threadId),
    hasPendingBotWait: locks.hasActiveBotWait(botThreadId, threadId),
    hasPendingReminder: locks.hasPendingReminder(threadId),
    hasOpenBotQuestion: locks.hasOpenBotQuestion(botThreadId, threadId),
  });

  const decideCandidate = Effect.fn("BotAutoSettle.decideCandidate")(function* (
    candidate: BotWorkerSettlementCandidate,
    nowMs: number,
    sweepBotThreadId: string,
    enrichGrayCandidate?: (base: BotWorkerSettlementCandidate) => Effect.Effect<{
      readonly candidate: BotWorkerSettlementCandidate;
      readonly enrichmentFailed: boolean;
    }>,
  ): Effect.fn.Return<SettlementDecision> {
    const scopeKey = grayVerdictScopeKey(candidate);
    const tier0 = evaluateTier0(candidate, nowMs, {
      sweepBotThreadId,
      botQuietMs: options.botQuietMs,
      routineQuietMs: options.routineQuietMs,
    });
    if (tier0.action !== "gray") {
      tier1LeaveCache.delete(scopeKey);
      return tier0;
    }

    const enrichedResult =
      enrichGrayCandidate === undefined
        ? { candidate, enrichmentFailed: false }
        : yield* enrichGrayCandidate(candidate);
    // Key on every classifier input plus elapsed-time bucket so PR, lock, message, run, or
    // threshold transitions invalidate immediately without re-classifying unchanged threads.
    const enriched = enrichedResult.candidate;
    const { fingerprint, expiresAtMs } = grayVerdictCacheEntry(
      enriched,
      tier0.matchedSignal,
      nowMs,
    );
    const cached = tier1LeaveCache.get(scopeKey);
    if (cached !== undefined && cached.fingerprint === fingerprint && nowMs < cached.expiresAtMs) {
      tier1LeaveCache.delete(scopeKey);
      tier1LeaveCache.set(scopeKey, cached);
      return { action: "leave", tier: 1, reason: cached.reason };
    }

    const tier1Deps = yield* resolveTier1Deps();
    const tier1 = yield* classifyGrayCase(
      enrichedResult.candidate,
      nowMs,
      tier0.matchedSignal,
      tier1Deps,
    );
    // Only cache genuine model verdicts backed by complete context; transient classifier or
    // linked-PR lookup failures must retry on later sweeps.
    if (
      !enrichedResult.enrichmentFailed &&
      tier1.action === "leave" &&
      (tier1.reason.startsWith("tier1_not_done") || tier1.reason.startsWith("tier1_low_confidence"))
    ) {
      tier1LeaveCache.delete(scopeKey);
      tier1LeaveCache.set(scopeKey, { fingerprint, reason: tier1.reason, expiresAtMs });
      if (tier1LeaveCache.size > MAX_TIER1_LEAVE_CACHE_SIZE) {
        const oldest = tier1LeaveCache.keys().next().value;
        if (oldest !== undefined) tier1LeaveCache.delete(oldest);
      }
    } else {
      tier1LeaveCache.delete(scopeKey);
    }
    return tier1;
  });

  const sweepLocalCandidate = Effect.fn("BotAutoSettle.sweepLocalCandidate")(function* (input: {
    readonly botThreadId: ThreadId | null;
    readonly threadId: ThreadId;
    readonly deliveryKind: "open_work" | "routine" | "launch";
    readonly reportDeliveredToBot: boolean;
    readonly deliveredAt: string | null;
    readonly routineResultKind: string | null;
    readonly routineStartMessageId: string | null;
    readonly nowMs: number;
    readonly getSweepAuxLocks: () => Effect.Effect<SweepAuxLocks>;
  }): Effect.fn.Return<SettlementDecision | null> {
    const shell = yield* threads
      .getThreadShell(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      shell === null ||
      shell.deletedAt !== null ||
      shell.archivedAt !== null ||
      shell.settledOverride === "settled" ||
      shell.settledAt !== null
    ) {
      return null;
    }

    if (
      input.deliveryKind === "launch" &&
      (shell.createdBy !== "agent" ||
        shell.creationSource !== "mcp" ||
        shell.botConfig != null ||
        shell.lineage.parentThreadId != null ||
        shell.linkOrigin?.adopted ||
        shell.delegatedFrom != null ||
        shell.workflowRun != null ||
        shell.settledOverride != null ||
        shell.activeRunId != null ||
        shell.status !== "completed" ||
        (shell.pendingBackgroundTasks?.length ?? 0) > 0)
    )
      return null;

    const records = yield* threads
      .getThreadRecords(input.threadId, ["runs", "messages", "runtimeRequests"])
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null) return null;

    const runs = records.runs.map((run) => ({
      id: run.id,
      ordinal: run.ordinal,
      status: run.status,
      completedAt: run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
      userMessageId: run.userMessageId,
    }));
    const messages = records.messages.map((message) => ({
      id: message.id,
      runId: message.runId,
      role: message.role,
      text: message.text,
      createdBy: message.createdBy,
      creationSource: message.creationSource,
    }));

    const orderedRuns = [...runs].toSorted((a, b) => b.ordinal - a.ordinal);
    const latestRun = orderedRuns[0];
    const extracted = extractLastSubstantiveReport(runs, messages);

    const userMessages = records.messages.filter((message) => message.role === "user");
    const hasHumanFollowUp = userMessages.some((message, index) => {
      if (index === 0 && input.deliveryKind === "open_work") return false;
      return (
        nukoIsOwnerMessage(message) ||
        (input.deliveryKind === "launch" && message.context?.guest !== undefined)
      );
    });

    // Check if a routine thread was handed off to someone else after its routine prompt.
    let routineHandedOff = false;
    if (input.deliveryKind === "routine" && input.routineStartMessageId !== null) {
      const startIndex = records.runs.findIndex(
        (run) => run.userMessageId === input.routineStartMessageId,
      );
      if (startIndex !== -1) {
        const laterRuns = records.runs.slice(startIndex + 1);
        const msgById = new Map(records.messages.map((message) => [message.id, message]));
        routineHandedOff = laterRuns.some((run) => {
          if (run.startedAt === null) return false;
          const startMsg = msgById.get(run.userMessageId);
          return (
            startMsg !== undefined &&
            startMsg.delegatedCompletion === undefined &&
            startMsg.notification === undefined &&
            startMsg.text.trim().toLowerCase() !== "/compact"
          );
        });
      }
    }

    const lockBotThreadId =
      input.botThreadId ??
      shell.groupedUnderThreadId ??
      shell.linkOrigin?.nukoBotThreadId ??
      shell.id;
    const auxLocks = yield* input.getSweepAuxLocks();
    const aux = checkAuxLocks(auxLocks, lockBotThreadId, input.threadId);
    let botOwnedLaunch = false;
    if (input.deliveryKind === "launch") {
      const first = userMessages[0];
      if (
        first?.createdBy !== "agent" ||
        first.creationSource !== "mcp" ||
        hasHumanFollowUp ||
        latestRun?.status !== "completed"
      )
        return null;
      botOwnedLaunch =
        shell.linkOrigin?.nukoBotThreadId != null ||
        first.nukoBotTurn !== undefined ||
        first.linkedSender?.nukoBot !== undefined;
      const launcher = first.senderThreadId ?? shell.groupedUnderThreadId;
      if (launcher != null) {
        const owner = yield* threads.getThreadShell(launcher).pipe(Effect.option);
        if (Option.isNone(owner)) return null;
        botOwnedLaunch ||= owner.value?.botConfig != null;
        // A restart can interrupt the local launch event listener. Reconcile from the
        // immutable initial sender, never from the current display group alone.
        if (
          !botOwnedLaunch &&
          first.senderThreadId != null &&
          first.runId != null &&
          latestRun.completedAt !== null &&
          input.nowMs - Date.parse(latestRun.completedAt) < 24 * 60 * 60_000 &&
          owner.value?.createdBy === "agent" &&
          !ownerGone(owner.value)
        ) {
          const claims = workerLaunchClaims(sql);
          const pending = yield* Effect.gen(function* () {
            yield* claims.open({
              ownerId: launcher,
              environmentId: "",
              threadId: shell.id,
              runId: first.runId!,
              title: shell.title,
            });
            auxLocks.markLaunchClaimOwner(launcher);
            return yield* sql`SELECT 1 FROM nuko_open_work WHERE thread_id = ${shell.id}
              AND environment_id = '' AND id LIKE 'launch:%' AND state = 'claimed' LIMIT 1`;
          }).pipe(Effect.option);
          if (Option.isNone(pending)) return null;
          if (pending.value.length > 0 && !promisesCheckBack(extracted.finalReportText))
            return null;
        }
      }
    }

    const ownerBotThreadId =
      shell.groupedUnderThreadId ?? shell.linkOrigin?.nukoBotThreadId ?? input.botThreadId;

    const candidate: BotWorkerSettlementCandidate = {
      machine: homeMachine,
      environmentId: homeEnvId,
      threadId: shell.id,
      title: shell.title,
      isBot: nukoIsBot(shell, true),
      createdBy: shell.createdBy,
      creationSource: shell.creationSource,
      relationshipToParent: shell.lineage.relationshipToParent,
      ownerBotThreadId,
      settled: false,
      archived: false,
      deleted: false,
      pinned: shell.pinnedAt != null,
      snoozedUntil: shell.snoozedUntil == null ? null : DateTime.formatIso(shell.snoozedUntil),
      autoSettleDisabled: shell.autoSettleDisabledAt != null,
      activeRunId: shell.activeRunId,
      latestRunId: latestRun?.id ?? shell.latestRunId,
      latestRunStatus: latestRun?.status ?? shell.status,
      latestRunCompletedAt: latestRun?.completedAt ?? null,
      substantiveCompletedAt: extracted.substantiveCompletedAt,
      pendingRequestCount: records.runtimeRequests.filter((req) => req.status === "pending").length,
      pendingGuestMessageCount: shell.pendingGuestMessageCount ?? 0,
      hasOpenBotQuestion: aux.hasOpenBotQuestion,
      hasPendingBackgroundTasks:
        pendingBackgroundForShell(shell) || auxLocks.hasLaunchClaim(shell.id),
      blockedOnThreadWait: shell.blockedOnThreadWait === true,
      hasHeldEnd: aux.hasHeldEnd,
      hasPendingBotWait: aux.hasPendingBotWait,
      hasPendingReminder: aux.hasPendingReminder,
      hasHumanFollowUp,
      pullRequests: pullRequestsFromShell(shell),
      deliveryKind: input.deliveryKind,
      reportDeliveredToBot: input.reportDeliveredToBot,
      deliveredAt: input.deliveredAt,
      routineResultKind: input.routineResultKind,
      routineHandedOff,
      finalReportText: extracted.finalReportText,
      unclearFollowUp: extracted.unclearFollowUp,
      updatedAt: DateTime.formatIso(shell.updatedAt),
      messageCount: records.messages.length,
    };

    if (botOwnedLaunch) return null;
    // One check-back per assignment. A repeated promise in the check-back itself
    // must not keep waking the worker or turn its promise into a completion.
    const latestMessage = records.messages.at(-1);
    if (
      input.deliveryKind === "launch" &&
      latestRun !== undefined &&
      latestMessage?.role === "assistant" &&
      latestMessage.runId === latestRun.id &&
      promisesCheckBack(candidate.finalReportText) &&
      !receivedLaunchCheck(userMessages, latestRun.id)
    ) {
      const check = evaluateTier0(candidate, input.nowMs, {
        sweepBotThreadId: null,
        botQuietMs: options.botQuietMs,
      });
      if (check.action === "gray") {
        yield* threads
          .dispatch({
            type: "message.dispatch",
            threadId: shell.id,
            commandId: CommandId.make(`server:launch-check:${shell.id}:${latestRun.id}`),
            messageId: MessageId.make(`message:launch-check:${shell.id}:${latestRun.id}`),
            ifLatestMessageId: latestMessage.id,
            nukoAutoBotReply: true,
            text: "You promised a follow-up, but no wake is scheduled. Check the result now. If work remains, arrange a wake or report the blocker to the launcher.",
            notification: {
              source: { kind: "system" },
              outcome: "updated",
              sourceRunId: RunId.make(latestRun.id),
              summary: "Follow-up due",
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(Effect.ignoreCause({ log: true }));
        return check;
      }
    }
    const decision =
      input.deliveryKind === "launch"
        ? evaluateTier0(candidate, input.nowMs, {
            sweepBotThreadId: null,
            botQuietMs: options.botQuietMs,
          })
        : yield* decideCandidate(candidate, input.nowMs, input.botThreadId!);
    if (decision.action !== "settle" || latestRun === undefined) return decision;

    if (
      yield* hasFreshSettleBlocker(sql, lockBotThreadId, shell.id, {
        includeLaunchClaims: true,
      })
    ) {
      return { action: "leave", tier: decision.tier, reason: "lock_added_before_settle" };
    }

    const settled = yield* threads
      .dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make(`nuko-auto-settle:${shell.id}:${latestRun.id}`),
        threadId: shell.id,
        snapshotAt: shell.updatedAt,
        expectedLatestRunId: RunId.make(latestRun.id),
        strictAutoSettle: true,
        ...(input.deliveryKind === "launch" ? { [finishedLaunch]: true } : {}),
      })
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logInfo("Bot auto-settle skipped local thread after state changed.", {
            threadId: shell.id,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
    return settled
      ? decision
      : { action: "leave", tier: decision.tier, reason: "dispatch_skipped" };
  });

  const sweep: BotAutoSettleService["Service"]["sweep"] = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const bots = yield* nukoBotRoster(projections).pipe(Effect.orElseSucceed(() => []));
    const liveBots = bots.filter((bot) => bot.archivedAt === null);

    let evaluated = 0;
    let settledTier0 = 0;
    let settledTier1 = 0;
    let leftOpen = 0;

    let cachedSweepAuxLocks: SweepAuxLocks | undefined;
    const getSweepAuxLocks = () =>
      cachedSweepAuxLocks !== undefined
        ? Effect.succeed(cachedSweepAuxLocks)
        : loadSweepAuxLocks(sql).pipe(
            Effect.tap((loaded) =>
              Effect.sync(() => {
                cachedSweepAuxLocks = loaded;
              }),
            ),
          );

    const recordDecision = (decision: SettlementDecision | null) => {
      if (decision === null) return;
      evaluated += 1;
      if (decision.action === "settle") {
        if (decision.tier === 0) settledTier0 += 1;
        else settledTier1 += 1;
      } else {
        leftOpen += 1;
      }
    };

    if (forwarding !== undefined && links !== undefined) {
      yield* deliverLaunchClaims(sql, threads, forwarding, links, (owner) =>
        linkedWorkerScope(homeEnvId, owner.id, owner.providerInstanceId),
      ).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Could not read worker claims", { cause })),
      );
    }

    // Direct MCP clients have no sender thread. Discover their completed work on the
    // destination too, including on machines that have never hosted a Bot.
    const launches = yield* sql<{ readonly thread_id: string }>`
      SELECT t.thread_id FROM orchestration_v2_projection_threads t
      WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
        AND t.thread_id LIKE 'mcp:%'
        AND json_extract(t.payload_json, '$.createdBy') = 'agent'
        AND json_extract(t.payload_json, '$.creationSource') = 'mcp'
        AND json_extract(t.payload_json, '$.settledOverride') IS NULL
        AND json_extract(t.payload_json, '$.settledAt') IS NULL
        AND json_extract(t.payload_json, '$.botConfig') IS NULL
        AND json_extract(t.payload_json, '$.delegatedFrom') IS NULL
        AND json_extract(t.payload_json, '$.workflowRun') IS NULL
        AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NULL
    `.pipe(Effect.orElseSucceed(() => []));
    for (const row of launches) {
      const threadId = ThreadId.make(row.thread_id);
      recordDecision(
        yield* sweepLocalCandidate({
          threadId,
          deliveryKind: "launch",
          botThreadId: null,
          reportDeliveredToBot: false,
          deliveredAt: null,
          routineResultKind: null,
          routineStartMessageId: null,
          nowMs,
          getSweepAuxLocks,
        }),
      );
    }

    for (const bot of liveBots) {
      const seenLocal = new Set<string>();

      // 1. Local open-work rows owned by this Bot that have been reported or closed.
      const localOpenWork = yield* sql<LocalOpenWorkCandidateRow>`
        SELECT ow.thread_id, ow.bot_thread_id, ow.state, ow.outcome, ow.ended_at, ow.changed_at
        FROM nuko_open_work ow
        INNER JOIN orchestration_v2_projection_threads t ON t.thread_id = ow.thread_id
        WHERE ow.bot_thread_id = ${bot.id}
          AND ow.environment_id = ''
          AND ow.state IN ('reported', 'closed')
          AND t.deleted_at IS NULL
          AND t.archived_at IS NULL
          AND COALESCE(json_extract(t.payload_json, '$.settledOverride'), '') != 'settled'
          AND json_extract(t.payload_json, '$.settledAt') IS NULL
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<LocalOpenWorkCandidateRow>));

      for (const row of localOpenWork) {
        seenLocal.add(row.thread_id);
        const decision = yield* sweepLocalCandidate({
          botThreadId: bot.id,
          threadId: ThreadId.make(row.thread_id),
          deliveryKind: "open_work",
          reportDeliveredToBot: row.state === "reported" || row.state === "closed",
          deliveredAt: row.ended_at ?? row.changed_at,
          routineResultKind: null,
          routineStartMessageId: null,
          nowMs,
          getSweepAuxLocks,
        });
        recordDecision(decision);
      }

      // 2. Local routine runs owned by this Bot whose occurrence settled (NOTHING TO REPORT or wake handled).
      const localRoutines = yield* sql<LocalRoutineCandidateRow>`
        SELECT r.thread_id, o.bot_thread_id, r.state, r.result_kind, r.settled_at, r.handled_at, r.message_id
        FROM nuko_routine_runs r
        INNER JOIN nuko_routines o ON o.task_id = r.task_id
        INNER JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
        WHERE o.bot_thread_id = ${bot.id}
          AND r.thread_id IS NOT NULL
          AND r.state = 'settled'
          AND (r.result_kind IN ('nothing', 'blind') OR r.handled_at IS NOT NULL)
          AND t.deleted_at IS NULL
          AND t.archived_at IS NULL
          AND COALESCE(json_extract(t.payload_json, '$.settledOverride'), '') != 'settled'
          AND json_extract(t.payload_json, '$.settledAt') IS NULL
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<LocalRoutineCandidateRow>));

      for (const row of localRoutines) {
        if (seenLocal.has(row.thread_id)) continue;
        seenLocal.add(row.thread_id);
        const decision = yield* sweepLocalCandidate({
          botThreadId: bot.id,
          threadId: ThreadId.make(row.thread_id),
          deliveryKind: "routine",
          reportDeliveredToBot:
            row.state === "settled" &&
            (row.result_kind === "nothing" ||
              row.result_kind === "blind" ||
              row.handled_at !== null),
          deliveredAt: row.handled_at ?? row.settled_at,
          routineResultKind: row.result_kind,
          routineStartMessageId: row.message_id,
          nowMs,
          getSweepAuxLocks,
        });
        recordDecision(decision);
      }

      // 3. Linked workers owned by this Bot (on other machines) whose open work is reported or closed.
      if (forwarding === undefined || links === undefined || links.disabled !== undefined) continue;

      const linkedOpenWork = yield* sql<LinkedOpenWorkCandidateRow>`
        SELECT thread_id, bot_thread_id, environment_id, machine, state, outcome, round, ended_at, changed_at
        FROM nuko_open_work
        WHERE bot_thread_id = ${bot.id}
          AND environment_id != ''
          AND state IN ('reported', 'closed')
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<LinkedOpenWorkCandidateRow>));

      for (const row of linkedOpenWork) {
        const roundKey = `${row.environment_id}:${row.thread_id}:${row.round}`;
        if (settledLinkedRounds.has(roundKey)) continue;

        const envId = EnvironmentId.make(row.environment_id);
        const link = yield* links.get(envId).pipe(Effect.orElseSucceed(Option.none));
        if (Option.isNone(link)) continue;
        const currentTime = DateTime.makeUnsafe(nowMs);
        if (DateTime.isLessThanOrEqualTo(link.value.expiresAt, currentTime)) continue;

        const scope = linkedWorkerScope(homeEnvId, bot.id, bot.providerInstanceId);
        const readResult = yield* forwarding
          .call(scope, OrchestratorToolkit.tools.t3_thread_read, envId, {
            threadId: ThreadId.make(row.thread_id),
            limit: 50,
            runLimit: 50,
            maxCharsPerItem: 20_000,
          })
          .pipe(
            Effect.timeoutOption(LINKED_RPC_TIMEOUT_MS),
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
          );
        if (readResult === undefined) continue;
        if (readResult.thread.settled || readResult.thread.archived) {
          settledLinkedRounds.add(roundKey);
          continue;
        }

        // Expand any truncated assistant message so waiting/approval language at the tail of a
        // long report can never be missed by Tier 0 or Tier 1; fail safe (leave) if unreadable.
        const expandedItems = [...readResult.items];
        let truncationUnreadable = false;
        for (let idx = 0; idx < expandedItems.length; idx += 1) {
          const item = expandedItems[idx]!;
          if (item.type !== "assistant_message" || !item.textTruncated) continue;
          let combined = item.text ?? "";
          let nextOffset = item.nextTextOffset ?? null;
          let stillTruncated = true;
          while (stillTruncated) {
            if (nextOffset === null || nextOffset <= 0) {
              truncationUnreadable = true;
              break;
            }
            const chunk = yield* forwarding
              .call(scope, OrchestratorToolkit.tools.t3_thread_read, envId, {
                threadId: ThreadId.make(row.thread_id),
                itemId: item.itemId,
                textOffset: nextOffset,
                maxCharsPerItem: 20_000,
              })
              .pipe(
                Effect.timeoutOption(LINKED_RPC_TIMEOUT_MS),
                Effect.map(Option.getOrUndefined),
                Effect.orElseSucceed(() => undefined),
              );
            const continued = chunk?.items.find((entry) => entry.itemId === item.itemId);
            if (continued === undefined) {
              truncationUnreadable = true;
              break;
            }
            combined += continued.text ?? "";
            stillTruncated = continued.textTruncated;
            const advanced = continued.nextTextOffset ?? null;
            if (stillTruncated && (advanced === null || advanced <= nextOffset)) {
              truncationUnreadable = true;
              break;
            }
            nextOffset = advanced;
          }
          if (truncationUnreadable) break;
          expandedItems[idx] = { ...item, text: combined, textTruncated: false };
        }
        if (truncationUnreadable) {
          recordDecision({
            action: "leave",
            tier: 0,
            reason: "linked_report_truncated_unreadable",
          });
          continue;
        }

        const aux = checkAuxLocks(yield* getSweepAuxLocks(), bot.id, row.thread_id);
        const candidate = candidateFromLinkedRead({
          machine: row.machine ?? link.value.label,
          environmentId: row.environment_id,
          ownerBotThreadId: bot.id,
          row,
          read: { ...readResult, items: expandedItems },
          hasOpenBotQuestion: aux.hasOpenBotQuestion,
          hasPendingBotWait: aux.hasPendingBotWait,
          hasPendingReminder: aux.hasPendingReminder,
        });

        const enrichGrayLinked = (
          base: BotWorkerSettlementCandidate,
        ): Effect.Effect<{
          readonly candidate: BotWorkerSettlementCandidate;
          readonly enrichmentFailed: boolean;
        }> =>
          (readResult.thread.pullRequestCount ?? 0) > 0 &&
          (readResult.thread.openPullRequestCount ?? 0) === 0
            ? forwarding
                .call(scope, PullRequestsToolkit.tools.list_thread_pull_requests, envId, {
                  threadId: ThreadId.make(row.thread_id),
                  states: ["merged", "closed"],
                })
                .pipe(
                  Effect.timeoutOption(LINKED_RPC_TIMEOUT_MS),
                  Effect.map((opt) => {
                    if (Option.isNone(opt)) return { candidate: base, enrichmentFailed: true };
                    const pullRequests: ReadonlyArray<SettlementPullRequestInfo> =
                      opt.value.pullRequests.map((pr) => ({
                        url: pr.url,
                        state:
                          pr.state === "open" || pr.state === "closed" || pr.state === "merged"
                            ? pr.state
                            : "unknown",
                        mergedAt: null,
                        closedAt: null,
                        watched: pr.watching,
                      }));
                    return { candidate: { ...base, pullRequests }, enrichmentFailed: false };
                  }),
                  Effect.orElseSucceed(() => ({ candidate: base, enrichmentFailed: true })),
                )
            : Effect.succeed({ candidate: base, enrichmentFailed: false });

        const decision = yield* decideCandidate(candidate, nowMs, bot.id, enrichGrayLinked);
        if (decision.action !== "settle" || candidate.latestRunId === null) {
          recordDecision(decision);
          continue;
        }

        if (
          yield* hasFreshSettleBlocker(sql, bot.id, row.thread_id, {
            includeLaunchClaims: false,
          })
        ) {
          recordDecision({
            action: "leave",
            tier: decision.tier,
            reason: "lock_added_before_settle",
          });
          continue;
        }

        const settled = yield* forwarding
          .call(scope, ThreadToolkit.tools.t3_thread_organize, envId, {
            threadId: ThreadId.make(row.thread_id),
            action: "settle",
            expectedLatestRunId: RunId.make(candidate.latestRunId),
            snapshotAt: readResult.thread.updatedAt,
          })
          .pipe(
            Effect.timeoutOption(LINKED_RPC_TIMEOUT_MS),
            Effect.map(Option.isSome),
            Effect.orElseSucceed(() => false),
          );
        if (settled) {
          settledLinkedRounds.add(roundKey);
          recordDecision(decision);
        } else {
          recordDecision({ action: "leave", tier: decision.tier, reason: "linked_settle_failed" });
        }
      }
    }

    return { evaluated, settledTier0, settledTier1, leftOpen };
  }).pipe(
    Effect.withSpan("BotAutoSettle.sweep"),
    Effect.catchCause((cause) =>
      Effect.logWarning("Bot auto-settlement sweep failed.", { cause }).pipe(
        Effect.as({ evaluated: 0, settledTier0: 0, settledTier1: 0, leftOpen: 0 }),
      ),
    ),
    sweeping.withPermits(1),
  );

  if (options.startLoop !== false) {
    yield* Effect.forever(Effect.andThen(Effect.sleep(AUTO_SETTLE_SWEEP_INTERVAL), sweep)).pipe(
      Effect.forkScoped,
    );
  }

  return { sweep };
});

export const botAutoSettleLayer = (options?: BotAutoSettleRuntimeOptions) =>
  Layer.effect(BotAutoSettleService, makeBotAutoSettleService(options));
