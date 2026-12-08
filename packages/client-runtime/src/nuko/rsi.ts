import { NUKO_RSI_WS_METHODS, type RsiBotSnapshot, type RsiImprovement } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type * as Persistence from "../platform/persistence.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "../state/runtime.ts";

/**
 * Live RSI observability stream and owner actions for a Bot: pending improvement decisions,
 * protected budget controls, weakness dismissal, policy checkpoint rollback, and on-demand evals.
 */
export function createRsiEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  return {
    live: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:nuko:rsi:live",
      tag: NUKO_RSI_WS_METHODS.subscribe,
    }),
    fleetOverview: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:nuko:rsi:fleet-overview",
      tag: NUKO_RSI_WS_METHODS.fleetOverview,
      staleTimeMs: 15_000,
    }),
    decideImprovement: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:rsi:decide-improvement",
      tag: NUKO_RSI_WS_METHODS.decideImprovement,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.improvementId]),
      },
    }),
    updateBudget: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:rsi:update-budget",
      tag: NUKO_RSI_WS_METHODS.updateBudget,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.threadId]),
      },
    }),
    dismissWeakness: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:rsi:dismiss-weakness",
      tag: NUKO_RSI_WS_METHODS.dismissWeakness,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.weaknessId]),
      },
    }),
    rollbackPolicy: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:rsi:rollback-policy",
      tag: NUKO_RSI_WS_METHODS.rollbackPolicy,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.policyKind, input.version]),
      },
    }),
    runEval: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:rsi:run-eval",
      tag: NUKO_RSI_WS_METHODS.runEval,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.suite]),
      },
    }),
  };
}

export interface RsiSnapshotBadges {
  readonly awaitingApproval: number;
  readonly activeExperiments: number;
  readonly openWeaknesses: number;
  readonly adopted: number;
  readonly rejectedOrReverted: number;
  readonly activeKnowledge: number;
  readonly latestScore: number | null;
  readonly scoreDelta: number | null;
  readonly needsAttention: boolean;
}

export function isRsiAwaitingOwnerDecision(item: RsiImprovement): boolean {
  return item.requiresOwnerApproval && item.stage === "verified";
}

export function summarizeRsiSnapshot(
  snapshot: RsiBotSnapshot | null | undefined,
): RsiSnapshotBadges {
  if (snapshot === null || snapshot === undefined) {
    return {
      awaitingApproval: 0,
      activeExperiments: 0,
      openWeaknesses: 0,
      adopted: 0,
      rejectedOrReverted: 0,
      activeKnowledge: 0,
      latestScore: null,
      scoreDelta: null,
      needsAttention: false,
    };
  }
  const awaitingApproval = snapshot.improvements.filter(isRsiAwaitingOwnerDecision).length;
  const activeExperiments = snapshot.improvements.filter(
    (item) => item.stage === "experimenting" || item.stage === "hypothesized",
  ).length;
  const openWeaknesses = snapshot.weaknesses.filter((item) => item.status === "open").length;
  const adopted = snapshot.improvements.filter((item) => item.stage === "adopted").length;
  const rejectedOrReverted = snapshot.improvements.filter(
    (item) => item.stage === "rejected" || item.stage === "rolled_back",
  ).length;
  const activeKnowledge = snapshot.knowledge.filter((item) => item.status === "active").length;
  const latest = snapshot.evaluations[0] ?? null;
  const earliest = snapshot.evaluations.at(-1) ?? null;
  const latestScore = latest === null ? null : latest.candidateScore;
  const scoreDelta =
    latest !== null && earliest !== null && snapshot.evaluations.length >= 2
      ? Math.round((latest.candidateScore - earliest.baselineScore) * 1000) / 1000
      : latest === null
        ? null
        : latest.deltaScore;

  return {
    awaitingApproval,
    activeExperiments,
    openWeaknesses,
    adopted,
    rejectedOrReverted,
    activeKnowledge,
    latestScore,
    scoreDelta,
    needsAttention:
      awaitingApproval > 0 || snapshot.improvements.some((i) => i.stage === "rolled_back"),
  };
}

export function formatRsiPercent(score: number | null | undefined): string {
  if (score === null || score === undefined || !Number.isFinite(score)) return "-";
  return `${Math.round(score * 100)}%`;
}

export function formatRsiDelta(delta: number | null | undefined): string {
  if (delta === null || delta === undefined || !Number.isFinite(delta)) return "-";
  const pct = Math.round(delta * 1000) / 10;
  if (pct === 0) return "0.0%";
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}
