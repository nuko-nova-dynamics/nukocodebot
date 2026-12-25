import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import { formatMiamiTime } from "../dayReview/time.ts";
import {
  DEFAULT_LOOKBACK_DAYS,
  DEFAULT_MAX_ENTRIES_PER_MACHINE,
  makeUserActivityAggregator,
  type PeerLinkSummary,
  type UserActivityAggregator,
} from "./collector.ts";
import {
  defaultExternalSessionPaths,
  excludeStateDirFromExternalPaths,
  ExternalSessionConfig,
  makeExternalSessionCollectors,
} from "./externalSessions.ts";
import { maskActivityText } from "./masking.ts";
import {
  AlreadyHandledVerdict,
  CLASSIFIER_MIN_CONFIDENCE,
  makeGrayZoneClassifier,
  makeTextGenerationClassifierCaller,
  resolveAlreadyHandledModels,
  type GrayZoneClassifier,
} from "./modelFallback.ts";
import { NukoPeerUserActivity } from "./peerToolDef.ts";
import {
  CODE_ONLY_DECISION_THRESHOLD,
  GRAY_ZONE_LOW_THRESHOLD,
  isEntryActionable,
  isEntryInProgress,
  scoreUserActivity,
  STRONG_MATCH_THRESHOLD,
  type ScoredActivityCandidate,
} from "./scorer.ts";
import { UserActivitySource, type UserActivityEntry } from "./types.ts";

export const AlreadyHandledStage = Schema.Literals([
  "code_strong",
  "code_none",
  "code_only",
  "model_primary",
  "model_fallback",
  "fail_open",
]);
export type AlreadyHandledStage = typeof AlreadyHandledStage.Type;

export const AlreadyHandledCandidateSummary = Schema.Struct({
  id: Schema.String,
  source: UserActivitySource,
  machine: Schema.String,
  link: Schema.NullOr(Schema.String),
  title: Schema.String,
  project: Schema.String,
  branch: Schema.NullOr(Schema.String),
  pullRequests: Schema.Array(Schema.String),
  model: Schema.NullOr(Schema.String),
  status: Schema.String,
  settled: Schema.Boolean,
  updatedAt: Schema.String,
  updatedAtEt: Schema.String,
  score: Schema.Number,
  firstUser: Schema.String,
  lastMsg: Schema.String,
});
export type AlreadyHandledCandidateSummary = typeof AlreadyHandledCandidateSummary.Type;

export const AlreadyHandledCheckResult = Schema.Struct({
  verdict: AlreadyHandledVerdict,
  stage: AlreadyHandledStage,
  confidence: Schema.Number,
  reason: Schema.String,
  topScore: Schema.Number,
  matched: Schema.NullOr(AlreadyHandledCandidateSummary),
  candidates: Schema.Array(AlreadyHandledCandidateSummary),
  unreachableMachines: Schema.Array(Schema.String),
  truncated: Schema.Boolean,
  modelUsed: Schema.NullOr(Schema.String),
  durationMs: Schema.Number,
});
export type AlreadyHandledCheckResult = typeof AlreadyHandledCheckResult.Type;

const toCandidateSummary = (
  candidate: ScoredActivityCandidate,
): AlreadyHandledCandidateSummary => ({
  id: candidate.entry.id,
  source: candidate.entry.source,
  machine: candidate.entry.machine,
  link: candidate.entry.link,
  title: candidate.entry.title,
  project: candidate.entry.project,
  branch: candidate.entry.branch,
  pullRequests: candidate.entry.pullRequests,
  model: candidate.entry.model,
  status: candidate.entry.status,
  settled: candidate.entry.settled,
  updatedAt: candidate.entry.updatedAt,
  updatedAtEt: formatMiamiTime(candidate.entry.updatedAt),
  score: candidate.score,
  firstUser: maskActivityText(candidate.entry.firstUser, 240),
  lastMsg: maskActivityText(candidate.entry.lastMsg, 240),
});

export interface CheckAlreadyHandledInput {
  readonly topic: string;
  readonly lookbackDays?: number | undefined;
  readonly limitPerMachine?: number | undefined;
  readonly mode?: "full" | "code_only" | undefined;
  readonly modelMustConfirm?: boolean | undefined;
  readonly forceRefresh?: boolean | undefined;
  readonly nowMs?: number | undefined;
  /** Thread IDs (or `envId/threadId`) to ignore, such as the requesting/source thread. */
  readonly excludeThreadIds?: ReadonlySet<string> | undefined;
}

/** Runs weighted BM25 + coverage scoring, escalating gray-zone matches to the optional classifier (failing open). */
export const evaluateAlreadyHandledEntries = Effect.fn("AlreadyHandled.evaluateEntries")(
  function* (input: {
    readonly topic: string;
    readonly entries: ReadonlyArray<UserActivityEntry>;
    readonly unreachableMachines?: ReadonlyArray<string> | undefined;
    readonly truncated?: boolean | undefined;
    readonly mode?: "full" | "code_only" | undefined;
    readonly modelMustConfirm?: boolean | undefined;
    readonly nowMs?: number | undefined;
    readonly classifier?: GrayZoneClassifier | null | undefined;
    readonly excludeThreadIds?: ReadonlySet<string> | undefined;
  }) {
    const startedMs = yield* Clock.currentTimeMillis;
    const nowMs = input.nowMs ?? startedMs;
    const mode = input.mode ?? "full";
    const scored = scoreUserActivity(input.topic, input.entries, {
      topK: 3,
      nowMs,
      excludeThreadIds: input.excludeThreadIds,
    });
    const summaries = scored.candidates.map(toCandidateSummary);
    const top = scored.candidates[0] ?? null;
    const topSummary = summaries[0] ?? null;
    const unreachableMachines = [...(input.unreachableMachines ?? [])];
    const truncated = input.truncated ?? false;

    const finish = (
      fields: Pick<
        AlreadyHandledCheckResult,
        "verdict" | "stage" | "confidence" | "reason" | "matched" | "modelUsed"
      >,
    ) =>
      Effect.map(Clock.currentTimeMillis, (doneMs): AlreadyHandledCheckResult => ({
        ...fields,
        topScore: scored.topScore,
        candidates: summaries,
        unreachableMachines,
        truncated,
        durationMs: Math.max(0, doneMs - startedMs),
      }));

    if (top === null || topSummary === null || scored.zone === "none") {
      return yield* finish({
        verdict: "new",
        stage: "code_none",
        confidence: 0.9,
        reason: "No recent user-started thread matched this topic.",
        matched: null,
        modelUsed: null,
      });
    }

    const actionableIndex = (minScore: number): number =>
      scored.candidates.findIndex(
        (candidate) => candidate.score >= minScore && isEntryActionable(candidate.entry),
      );

    if (scored.zone === "strong" && input.modelMustConfirm !== true) {
      const idx = actionableIndex(STRONG_MATCH_THRESHOLD);
      if (idx !== -1) {
        const chosen = scored.candidates[idx]!;
        const chosenSummary = summaries[idx]!;
        const inProgress = isEntryInProgress(chosen.entry);
        return yield* finish({
          verdict: inProgress ? "in_progress" : "already_handled",
          stage: "code_strong",
          confidence: Math.min(0.99, Math.max(0.8, chosen.score)),
          reason: `Strong lexical match (${chosen.score.toFixed(2)}) on ${chosen.entry.machine} (${chosen.entry.source}): "${chosen.entry.title}".`,
          matched: chosenSummary,
          modelUsed: null,
        });
      }
      // Top strong hit(s) had no completed/active run: if no actionable gray-zone candidate exists, allow work.
      if (actionableIndex(GRAY_ZONE_LOW_THRESHOLD) === -1) {
        return yield* finish({
          verdict: "related_but_different",
          stage: "code_strong",
          confidence: 0.6,
          reason: `Closest match on ${top.entry.machine} has status "${top.entry.status}"; safe to proceed.`,
          matched: topSummary,
          modelUsed: null,
        });
      }
    }

    // Gray zone: [0.36, 0.56) (or fallback from non-actionable strong hit with actionable gray candidate)
    if (mode === "code_only") {
      const idx = actionableIndex(CODE_ONLY_DECISION_THRESHOLD);
      if (idx !== -1) {
        const chosen = scored.candidates[idx]!;
        const chosenSummary = summaries[idx]!;
        const inProgress = isEntryInProgress(chosen.entry);
        return yield* finish({
          verdict: inProgress ? "in_progress" : "already_handled",
          stage: "code_only",
          confidence: Math.min(0.85, Math.max(0.6, chosen.score)),
          reason: `Code-only match (${chosen.score.toFixed(2)}) on ${chosen.entry.machine}: "${chosen.entry.title}".`,
          matched: chosenSummary,
          modelUsed: null,
        });
      }
      return yield* finish({
        verdict: "related_but_different",
        stage: "code_only",
        confidence: 0.55,
        reason: !isEntryActionable(top.entry)
          ? `Closest match on ${top.entry.machine} has status "${top.entry.status}"; safe to proceed.`
          : `Related candidate found (${scored.topScore.toFixed(2)}) below code-only threshold.`,
        matched: topSummary,
        modelUsed: null,
      });
    }

    const classifier = input.classifier ?? null;
    const actionableCandidates = scored.candidates.filter(
      (candidate) =>
        isEntryActionable(candidate.entry) && candidate.score >= GRAY_ZONE_LOW_THRESHOLD,
    );
    if (actionableCandidates.length === 0) {
      return yield* finish({
        verdict: "related_but_different",
        stage: "code_none",
        confidence: 0.6,
        reason: `Closest match on ${top.entry.machine} has status "${top.entry.status}"; safe to proceed.`,
        matched: topSummary,
        modelUsed: null,
      });
    }
    if (classifier !== null) {
      const classified = yield* classifier({
        topic: input.topic,
        candidates: actionableCandidates,
      });
      if (classified !== null) {
        const matchedCandidate =
          classified.matchedId === null
            ? null
            : (scored.candidates.find((item) => item.entry.id === classified.matchedId) ?? null);
        const matchedSummary =
          classified.matchedId === null
            ? null
            : (summaries.find((item) => item.id === classified.matchedId) ?? null);
        const safePositive =
          (classified.verdict === "already_handled" || classified.verdict === "in_progress") &&
          matchedCandidate !== null &&
          isEntryActionable(matchedCandidate.entry) &&
          classified.confidence >= CLASSIFIER_MIN_CONFIDENCE;
        const verdict =
          classified.verdict === "already_handled" || classified.verdict === "in_progress"
            ? safePositive
              ? classified.verdict
              : "related_but_different"
            : classified.verdict;
        return yield* finish({
          verdict,
          stage: classified.usedFailover ? "model_fallback" : "model_primary",
          confidence: classified.confidence,
          reason: classified.reason,
          matched: matchedSummary,
          modelUsed: classified.modelUsed,
        });
      }
    }

    // Fail open when the gray-zone classifier is unavailable, timed out, or returned unreadable output.
    return yield* finish({
      verdict: "related_but_different",
      stage: "fail_open",
      confidence: 0.4,
      reason:
        "Gray-zone match could not be confirmed by the fallback model; failing open with top candidates for review.",
      matched: topSummary,
      modelUsed: null,
    });
  },
);

/**
 * Full fleet check: gathers local + peer snapshots via `aggregator`, then runs the 2-stage
 * BM25 + optional gray-zone classifier.
 */
const checkAlreadyHandled = Effect.fn("AlreadyHandled.check")(function* (
  aggregator: UserActivityAggregator,
  classifier: GrayZoneClassifier | null,
  input: CheckAlreadyHandledInput,
) {
  const aggregated = yield* aggregator.collect({
    lookbackDays: input.lookbackDays ?? DEFAULT_LOOKBACK_DAYS,
    limitPerMachine: input.limitPerMachine ?? DEFAULT_MAX_ENTRIES_PER_MACHINE,
    forceRefresh: input.forceRefresh,
  });
  return yield* evaluateAlreadyHandledEntries({
    topic: input.topic,
    entries: aggregated.entries,
    unreachableMachines: aggregated.unreachableMachines,
    truncated: aggregated.truncated,
    mode: input.mode,
    modelMustConfirm: input.modelMustConfirm,
    nowMs: input.nowMs,
    classifier,
    excludeThreadIds: input.excludeThreadIds,
  });
});

/**
 * Builds the live fleet `UserActivityAggregator` + tool-free gray-zone classifier from the
 * current server Effect context for a Bot MCP call (`t3_bot_already_handled`, launch/ask hooks).
 */
export const runFleetAlreadyHandledCheck = Effect.fn("AlreadyHandled.runFleetCheck")(function* (
  sql: SqlClient.SqlClient,
  scope: McpInvocationContext.McpInvocationScope,
  input: CheckAlreadyHandledInput,
) {
  const envOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const descriptor = Option.isSome(envOpt)
    ? yield* envOpt.value.getDescriptor.pipe(
        Effect.asSome,
        Effect.catchCause(() => Effect.succeedNone),
      )
    : Option.none();
  const localMachine = Option.match(descriptor, {
    onNone: () => "this machine",
    onSome: (value) => value.label,
  });
  const localEnvironmentId = Option.match(descriptor, {
    onNone: () => scope.environmentId ?? null,
    onSome: (value) => value.environmentId,
  });

  const externalConfigOpt = yield* Effect.serviceOption(ExternalSessionConfig);
  const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const rawExternalPaths = Option.match(externalConfigOpt, {
    onNone: () => (process.env.VITEST === "true" ? null : defaultExternalSessionPaths()),
    onSome: (config) => config.paths,
  });
  const resolvedExternalPaths = excludeStateDirFromExternalPaths(
    rawExternalPaths,
    Option.isSome(serverConfigOpt) ? serverConfigOpt.value.stateDir : undefined,
  );

  const linksOpt = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const forwardingOpt = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);

  const listPeers: Effect.Effect<ReadonlyArray<PeerLinkSummary>> =
    Option.isSome(linksOpt) && Option.isSome(forwardingOpt) && linksOpt.value.disabled === undefined
      ? linksOpt.value.list.pipe(
          Effect.map((links) =>
            links
              .filter((link) => link.access === "full-access")
              .map((link): PeerLinkSummary => ({
                environmentId: link.environmentId,
                label: link.label,
                status: link.status,
              })),
          ),
          Effect.orElseSucceed(() => [] as ReadonlyArray<PeerLinkSummary>),
        )
      : Effect.succeed([] as ReadonlyArray<PeerLinkSummary>);

  const aggregator = makeUserActivityAggregator({
    sql,
    localMachine,
    localEnvironmentId,
    extraCollectors: makeExternalSessionCollectors(resolvedExternalPaths),
    listPeers,
    fetchPeer: ({ environmentId, lookbackDays, limit }) =>
      Option.isSome(forwardingOpt)
        ? forwardingOpt.value.call(scope, NukoPeerUserActivity, EnvironmentId.make(environmentId), {
            lookbackDays,
            limit,
          })
        : Effect.fail({ message: "Peer forwarding unavailable" }),
  });

  let classifier: GrayZoneClassifier | null = null;
  if ((input.mode ?? "full") === "full") {
    const registryOpt = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const generationOpt = yield* Effect.serviceOption(TextGeneration);
    if (Option.isSome(registryOpt) && Option.isSome(generationOpt)) {
      const providers = yield* registryOpt.value.getProviders.pipe(Effect.orElseSucceed(() => []));
      const { primary, fallback } = resolveAlreadyHandledModels(providers);
      const cwd = Option.isSome(serverConfigOpt) ? serverConfigOpt.value.stateDir : ".";
      const callModel = makeTextGenerationClassifierCaller(generationOpt.value, cwd);
      if (callModel !== null && (primary !== null || fallback !== null)) {
        classifier = makeGrayZoneClassifier({ primary, fallback, callModel });
      }
    }
  }

  return yield* checkAlreadyHandled(aggregator, classifier, input);
});
