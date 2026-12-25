import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NukoRsiError, RsiImprovement } from "@t3tools/contracts/nuko/rsi";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as SqlClient from "effect/sql/SqlClient";

import { recordTurnTelemetryAndDetectWeaknesses } from "./telemetry.ts";

/** Default wall-clock budget for a single active RSI verifier invocation (10 minutes). */
export const DEFAULT_RSI_VERIFIER_TIMEOUT_MS = 10 * 60_000;

/** Default budget before an evaluated improvement waiting on external verification times out (2 hours). */
export const DEFAULT_PENDING_VERIFICATION_TIMEOUT_MS = 2 * 3_600_000;

/** Minimum timeout clamp in milliseconds so invalid/zero values never stall or spin. */
const MIN_RSI_VERIFIER_TIMEOUT_MS = 1;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Returns true only when a user prompt explicitly assigns independent RSI verification for
 * `improvementId` (containing the `RSI_VERIFY_APPROVE:<id>` or `RSI_VERIFY_REJECT:<id>` directive).
 * Casual mentions of an improvement ID in unrelated child threads return false.
 */
export const isRsiVerifierPrompt = (text: string, improvementId: string): boolean => {
  const id = improvementId.trim();
  if (id === "") return false;
  return new RegExp(`RSI_VERIFY_(?:APPROVE|REJECT):${escapeRegExp(id)}(?![A-Za-z0-9_-])`).test(
    text,
  );
};

export interface RsiVerifierRunLike {
  readonly id: string;
  readonly status: string;
  readonly userMessageId?: string | null | undefined;
  readonly requestedAt: DateTime.Utc;
  readonly startedAt?: DateTime.Utc | null | undefined;
}

export interface RsiVerifierMessageLike {
  readonly id: string;
  readonly role: string;
  readonly text: string;
}

export const isVerifierTerminalFailureStatus = (status: string): boolean =>
  status === "failed" || status === "cancelled" || status === "interrupted";

export const isVerifierActiveRunStatus = (status: string): boolean =>
  status !== "completed" && !isVerifierTerminalFailureStatus(status);

/**
 * Returns elapsed execution milliseconds for an actively running verifier run, or `null` when
 * the run is still queued/unstarted or already terminal. Queued runs stay under the separate
 * pending-verification timeout rather than consuming the active execution deadline.
 */
export const getActiveVerifierExecutionElapsedMs = (
  run: RsiVerifierRunLike,
  nowMs: number,
): number | null => {
  if (!isVerifierActiveRunStatus(run.status) || run.status === "queued") {
    return null;
  }
  const anchor = run.startedAt ?? run.requestedAt;
  const anchorMs = DateTime.toEpochMillis(anchor);
  return Number.isFinite(anchorMs) ? Math.max(0, nowMs - anchorMs) : null;
};

/**
 * Selects the exact verifier run for `improvementId`, preferring `boundRunId`, then the earliest
 * active run whose triggering prompt carries the verifier directive (never a queued follow-up).
 */
export const selectRsiVerifierRun = <R extends RsiVerifierRunLike>(input: {
  readonly runs: ReadonlyArray<R>;
  readonly messages: ReadonlyArray<RsiVerifierMessageLike>;
  readonly improvementId: string;
  readonly boundRunId?: string | null | undefined;
  readonly sinceMs?: number | undefined;
  readonly requireExplicitDirective?: boolean | undefined;
}): R | null => {
  if (input.boundRunId !== undefined && input.boundRunId !== null && input.boundRunId !== "") {
    return input.runs.find((run) => run.id === input.boundRunId) ?? null;
  }

  const requireDirective = input.requireExplicitDirective ?? true;
  const userMessageTextById = new Map<string, string>();
  for (const msg of input.messages) {
    if (msg.role === "user") {
      userMessageTextById.set(msg.id, msg.text);
    }
  }

  const eligibleRuns =
    input.sinceMs !== undefined && Number.isFinite(input.sinceMs)
      ? input.runs.filter((run) => DateTime.toEpochMillis(run.requestedAt) >= input.sinceMs!)
      : input.runs;

  let candidates: ReadonlyArray<R> = eligibleRuns.filter((run) => {
    if (run.userMessageId === undefined || run.userMessageId === null) return false;
    const prompt = userMessageTextById.get(run.userMessageId);
    return prompt !== undefined && isRsiVerifierPrompt(prompt, input.improvementId);
  });

  if (candidates.length === 0 && !requireDirective) {
    candidates = eligibleRuns.filter((run) => {
      if (run.userMessageId === undefined || run.userMessageId === null) return false;
      const prompt = userMessageTextById.get(run.userMessageId);
      return prompt !== undefined && prompt.includes(input.improvementId);
    });
    if (candidates.length === 0) {
      candidates = eligibleRuns;
    }
  }

  if (candidates.length === 0) return null;

  const executing = candidates.find(
    (run) => isVerifierActiveRunStatus(run.status) && run.status !== "queued",
  );
  if (executing !== undefined) return executing;

  const queued = candidates.find((run) => isVerifierActiveRunStatus(run.status));
  if (queued !== undefined) return queued;

  return candidates.at(-1) ?? null;
};

export interface RsiVerifierRunResult {
  readonly verdict: "approved" | "rejected";
  readonly verifierThreadId: string;
  readonly verifierModel?: string | null | undefined;
  readonly authorModel?: string | null | undefined;
  readonly notes?: string | null | undefined;
  readonly verifierRunRequestedAtIso?: string | undefined;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly cachedTokens?: number | undefined;
  readonly usdCost?: number | null | undefined;
}

export type RsiVerifierStepOutcome =
  | {
      readonly status: "approved" | "rejected";
      readonly verifierThreadId: string;
      readonly verifierModel: string | null;
      readonly authorModel: string | null;
      readonly notes: string | null;
      readonly verifierRunRequestedAtIso?: string | undefined;
      readonly durationMs: number;
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly cachedTokens: number;
      readonly usdCost?: number | null | undefined;
    }
  | {
      readonly status: "timed_out";
      readonly verifierThreadId: string | null;
      readonly verifierModel: string | null;
      readonly reason: string;
      readonly timeoutMs: number;
      readonly durationMs: number;
    }
  | {
      readonly status: "failed";
      readonly verifierThreadId: string | null;
      readonly verifierModel: string | null;
      readonly reason: string;
      readonly durationMs: number;
    };

export type RsiVerifierRunError = NukoRsiError | Error;

export interface RsiVerifierUsage {
  readonly model?: string | undefined;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly usdCost?: number | null | undefined;
}

export interface RunRsiVerifierStepInput {
  readonly improvement: Pick<RsiImprovement, "id" | "botThreadId" | "title" | "targetArtifact">;
  readonly timeoutMs?: number | undefined;
  readonly verifierThreadId?: string | null | undefined;
  readonly verifierModel?: string | null | undefined;
  readonly run: () => Effect.Effect<RsiVerifierRunResult, RsiVerifierRunError>;
}

export const clampRsiVerifierTimeoutMs = (timeoutMs: number | undefined): number => {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return DEFAULT_RSI_VERIFIER_TIMEOUT_MS;
  }
  return Math.max(MIN_RSI_VERIFIER_TIMEOUT_MS, Math.round(timeoutMs));
};

const formatDurationShort = (ms: number): string => {
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms >= 1_000 && ms % 1_000 === 0) return `${ms / 1_000}s`;
  return `${ms}ms`;
};

const formatErrorMessage = (err: unknown): string => {
  if (err instanceof Error && err.message.trim() !== "") {
    return err.message.trim().slice(0, 600);
  }
  if (typeof err === "object" && err !== null && "message" in err) {
    const msg = (err as { readonly message?: unknown }).message;
    if (typeof msg === "string" && msg.trim() !== "") {
      return msg.trim().slice(0, 600);
    }
  }
  const text = String(err ?? "unknown error").trim();
  return (text === "" ? "unknown error" : text).slice(0, 600);
};

/**
 * Executes an RSI verifier step under a hard caller deadline. If the verifier hangs—even inside
 * an uninterruptible region or slow finalizer—this interrupts the worker fiber asynchronously
 * and returns `timed_out` at the deadline without blocking the caller or letting late results
 * resolve the step.
 */
export const runRsiVerifierStep = Effect.fn("NukoRsi.runVerifierStep")(function* (
  input: RunRsiVerifierStepInput,
): Effect.fn.Return<RsiVerifierStepOutcome> {
  const timeoutMs = clampRsiVerifierTimeoutMs(input.timeoutMs);
  const startedMs = yield* Clock.currentTimeMillis;

  type GuardedResult =
    | { readonly kind: "completed"; readonly result: RsiVerifierRunResult }
    | { readonly kind: "failed"; readonly reason: string };

  const done = yield* Deferred.make<GuardedResult>();
  const guarded = Effect.suspend(() => input.run()).pipe(
    Effect.map((result): GuardedResult => ({ kind: "completed", result })),
    Effect.catch((error) =>
      Effect.succeed<GuardedResult>({
        kind: "failed",
        reason: formatErrorMessage(error),
      }),
    ),
    Effect.catchDefect((defect) =>
      Effect.succeed<GuardedResult>({
        kind: "failed",
        reason: formatErrorMessage(defect),
      }),
    ),
    Effect.flatMap((outcome) => Deferred.succeed(done, outcome)),
  );

  const worker = yield* Effect.forkDetach(guarded);
  const raced = yield* Deferred.await(done).pipe(
    Effect.timeoutOption(Duration.millis(timeoutMs)),
    Effect.onInterrupt(() => Effect.asVoid(Effect.forkDetach(Fiber.interrupt(worker)))),
  );
  const finishedMs = yield* Clock.currentTimeMillis;
  const durationMs = Math.max(0, finishedMs - startedMs);

  if (Option.isNone(raced)) {
    yield* Effect.asVoid(Effect.forkDetach(Fiber.interrupt(worker)));
    return {
      status: "timed_out",
      verifierThreadId: input.verifierThreadId ?? null,
      verifierModel: input.verifierModel ?? null,
      reason: `Verifier timed out after ${formatDurationShort(timeoutMs)} while reviewing "${input.improvement.id}".`,
      timeoutMs,
      durationMs: Math.max(durationMs, timeoutMs),
    } satisfies RsiVerifierStepOutcome;
  }

  if (raced.value.kind === "failed") {
    return {
      status: "failed",
      verifierThreadId: input.verifierThreadId ?? null,
      verifierModel: input.verifierModel ?? null,
      reason: `Verifier failed while reviewing "${input.improvement.id}": ${raced.value.reason}`,
      durationMs,
    } satisfies RsiVerifierStepOutcome;
  }

  const res = raced.value.result;
  if (
    (res.verdict !== "approved" && res.verdict !== "rejected") ||
    typeof res.verifierThreadId !== "string" ||
    res.verifierThreadId.trim() === ""
  ) {
    return {
      status: "failed",
      verifierThreadId: input.verifierThreadId ?? null,
      verifierModel: res.verifierModel ?? input.verifierModel ?? null,
      reason: `Verifier returned an invalid verdict payload for "${input.improvement.id}".`,
      durationMs,
    } satisfies RsiVerifierStepOutcome;
  }

  return {
    status: res.verdict,
    verifierThreadId: res.verifierThreadId.trim(),
    verifierModel: res.verifierModel ?? input.verifierModel ?? null,
    authorModel: res.authorModel ?? null,
    notes: res.notes ?? null,
    ...(res.verifierRunRequestedAtIso === undefined
      ? {}
      : { verifierRunRequestedAtIso: res.verifierRunRequestedAtIso }),
    durationMs,
    inputTokens: res.inputTokens ?? 0,
    outputTokens: res.outputTokens ?? 0,
    cachedTokens: res.cachedTokens ?? 0,
    ...(res.usdCost === undefined ? {} : { usdCost: res.usdCost }),
  } satisfies RsiVerifierStepOutcome;
});

export const verifierTelemetryPrefix = (improvementId: string) =>
  `verif-${improvementId.slice(0, 32)}-`;

const nextVerifierTelemetryId = (improvementId: string) =>
  SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.map(
      (uuid) => `${verifierTelemetryPrefix(improvementId)}${uuid.replaceAll("-", "").slice(0, 12)}`,
    ),
  );

export interface RecordVerifierTelemetryOutcomeInput {
  readonly botThreadId: ThreadId;
  readonly improvementId: string;
  readonly verifierThreadId?: string | null | undefined;
  readonly verifierModel?: string | null | undefined;
  readonly outcome: "completed" | "timed_out" | "failed";
  readonly durationMs: number;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly cachedTokens?: number | undefined;
  readonly usdCost?: number | null | undefined;
  readonly failureSummary?: string | undefined;
  readonly startedAt?: string | null | undefined;
  readonly createdAt?: string | undefined;
  /** True when called inside an already-open SQL transaction where tables are already ensured. */
  readonly skipEnsureTables?: boolean | undefined;
}

/**
 * Records an RSI verifier execution outcome (`completed`, `timed_out`, or `failed`) in
 * `nuko_rsi_telemetry` with `triggerKind: "rsi_verifier"` so timeouts and failures are
 * visible in telemetry and cost-per-resolved-task rollups.
 */
export const recordVerifierTelemetryOutcome = Effect.fn("NukoRsi.recordVerifierTelemetryOutcome")(
  function* (sql: SqlClient.SqlClient, input: RecordVerifierTelemetryOutcomeInput) {
    const now = yield* DateTime.now;
    const createdAt = input.createdAt ?? DateTime.formatIso(now);
    const id = yield* nextVerifierTelemetryId(input.improvementId);
    const threadId =
      input.verifierThreadId !== undefined &&
      input.verifierThreadId !== null &&
      input.verifierThreadId.trim() !== ""
        ? ThreadId.make(input.verifierThreadId.trim())
        : input.botThreadId;
    const durationMs =
      Number.isFinite(input.durationMs) && input.durationMs > 0 ? Math.round(input.durationMs) : 0;
    const startedAt =
      input.startedAt !== undefined
        ? input.startedAt
        : DateTime.formatIso(
            DateTime.makeUnsafe(Math.max(0, DateTime.toEpochMillis(now) - durationMs)),
          );

    return yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
      id,
      botThreadId: input.botThreadId,
      threadId,
      category: "eval",
      triggerKind: "rsi_verifier",
      model: input.verifierModel ?? null,
      inputTokens: input.inputTokens ?? 0,
      outputTokens: input.outputTokens ?? 0,
      ...(input.cachedTokens === undefined ? {} : { cachedTokens: input.cachedTokens }),
      ...(input.usdCost === undefined ? {} : { usdCost: input.usdCost }),
      durationMs,
      outcome: input.outcome,
      ...(input.failureSummary === undefined ? {} : { failureSummary: input.failureSummary }),
      startedAt,
      createdAt,
      ...(input.skipEnsureTables === true ? { skipEnsureTables: true } : {}),
    });
  },
);
