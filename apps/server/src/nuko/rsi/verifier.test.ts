import { assert, describe, it } from "@effect/vitest";
import { NukoRsiError, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  buildRsiApprovalCard,
  buildRsiRollbackCard,
  interpretRsiApprovalAnswer,
  parseRsiApprovalImprovementId,
  parseRsiCardSourceKey,
  rsiApprovalSourceKey,
  rsiRollbackSourceKey,
} from "./approvalCards.ts";
import { ensureRsiTables } from "./store.ts";
import {
  DEFAULT_RSI_VERIFIER_TIMEOUT_MS,
  clampRsiVerifierTimeoutMs,
  getActiveVerifierExecutionElapsedMs,
  isRsiVerifierPrompt,
  recordVerifierTelemetryOutcome,
  runRsiVerifierStep,
  selectRsiVerifierRun,
} from "./verifier.ts";

const BOT_A = ThreadId.make("bot-verifier-test-a");
const VERIFIER_THREAD = "verifier-thread-1";

const sampleImprovement = {
  id: "imp-verif-1",
  botThreadId: BOT_A,
  title: "Enforce explicit approval on protected edits",
  targetArtifact: "policy:behavior",
};

describe("RSI verifier timeout and approval card helpers", () => {
  it.effect("interrupts a hung verifier at the timeout deadline and returns timed_out", () =>
    Effect.gen(function* () {
      let cleanedUp = false;

      const fiber = yield* runRsiVerifierStep({
        improvement: sampleImprovement,
        timeoutMs: 5_000,
        verifierThreadId: VERIFIER_THREAD,
        verifierModel: "gpt-6.2-sol",
        run: () =>
          Effect.never.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                cleanedUp = true;
              }),
            ),
          ),
      }).pipe(Effect.forkChild);

      yield* TestClock.adjust(Duration.seconds(6));
      const outcome = yield* Fiber.join(fiber);

      assert.strictEqual(outcome.status, "timed_out");
      assert.isTrue(cleanedUp);
      if (outcome.status === "timed_out") {
        assert.strictEqual(outcome.timeoutMs, 5_000);
        assert.isAtLeast(outcome.durationMs, 5_000);
        assert.strictEqual(outcome.verifierThreadId, VERIFIER_THREAD);
        assert.strictEqual(outcome.verifierModel, "gpt-6.2-sol");
        assert.include(outcome.reason, "timed out");
        assert.include(outcome.reason, sampleImprovement.id);
      }
    }),
  );

  it.effect(
    "returns timed_out at the caller deadline even when the verifier is stuck in uninterruptible work",
    () =>
      Effect.gen(function* () {
        const fiber = yield* runRsiVerifierStep({
          improvement: sampleImprovement,
          timeoutMs: 10,
          verifierThreadId: VERIFIER_THREAD,
          run: () =>
            Effect.uninterruptible(
              Effect.sleep(Duration.millis(250)).pipe(
                Effect.as({
                  verdict: "approved" as const,
                  verifierThreadId: VERIFIER_THREAD,
                }),
              ),
            ),
        }).pipe(Effect.forkChild);

        yield* TestClock.adjust(Duration.millis(15));
        const outcome = yield* Fiber.join(fiber);

        assert.strictEqual(outcome.status, "timed_out");
        if (outcome.status === "timed_out") {
          assert.strictEqual(outcome.timeoutMs, 10);
          assert.isBelow(outcome.durationMs, 250);
        }
      }),
  );

  it.effect("captures verifier failures and invalid verdict payloads as failed outcomes", () =>
    Effect.gen(function* () {
      const failed = yield* runRsiVerifierStep({
        improvement: sampleImprovement,
        timeoutMs: 5_000,
        verifierThreadId: VERIFIER_THREAD,
        verifierModel: "gpt-6.2-sol",
        run: () => Effect.fail(new NukoRsiError({ message: "verifier provider crashed" })),
      });
      assert.strictEqual(failed.status, "failed");
      if (failed.status === "failed") {
        assert.include(failed.reason, "verifier provider crashed");
      }

      const invalid = yield* runRsiVerifierStep({
        improvement: sampleImprovement,
        timeoutMs: 5_000,
        run: () =>
          Effect.succeed({
            verdict: "approved",
            verifierThreadId: "   ",
          }),
      });
      assert.strictEqual(invalid.status, "failed");
      if (invalid.status === "failed") {
        assert.include(invalid.reason, "invalid verdict payload");
      }
    }),
  );

  it.effect("returns approved/rejected verdict when verifier finishes within timeout", () =>
    Effect.gen(function* () {
      const fiber = yield* runRsiVerifierStep({
        improvement: sampleImprovement,
        timeoutMs: 10_000,
        run: () =>
          Effect.sleep(Duration.millis(250)).pipe(
            Effect.as({
              verdict: "approved" as const,
              verifierThreadId: VERIFIER_THREAD,
              verifierModel: "gpt-6.2-sol",
              notes: "Holdout verified independently.",
              inputTokens: 1_200,
              outputTokens: 300,
            }),
          ),
      }).pipe(Effect.forkChild);

      yield* TestClock.adjust(Duration.millis(300));
      const outcome = yield* Fiber.join(fiber);

      assert.strictEqual(outcome.status, "approved");
      if (outcome.status === "approved") {
        assert.strictEqual(outcome.verifierThreadId, VERIFIER_THREAD);
        assert.strictEqual(outcome.verifierModel, "gpt-6.2-sol");
        assert.strictEqual(outcome.notes, "Holdout verified independently.");
        assert.strictEqual(outcome.durationMs, 250);
        assert.strictEqual(outcome.inputTokens, 1_200);
        assert.strictEqual(outcome.outputTokens, 300);
      }
    }),
  );

  it.effect("records timed_out and failed verifier outcomes in nuko_rsi_telemetry", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureRsiTables(sql);

      yield* recordVerifierTelemetryOutcome(sql, {
        botThreadId: BOT_A,
        improvementId: sampleImprovement.id,
        verifierThreadId: VERIFIER_THREAD,
        verifierModel: "gpt-6.2-sol",
        outcome: "timed_out",
        durationMs: 12_500,
        failureSummary: 'Verifier timed out after 12s while reviewing "imp-verif-1".',
      });

      const rows = yield* sql<{
        readonly category: string;
        readonly trigger_kind: string;
        readonly outcome: string;
        readonly duration_ms: number;
        readonly thread_id: string;
        readonly model: string | null;
      }>`
        SELECT category, trigger_kind, outcome, duration_ms, thread_id, model
        FROM nuko_rsi_telemetry
        WHERE bot_thread_id = ${BOT_A}
      `;
      assert.lengthOf(rows, 1);
      assert.strictEqual(rows[0]!.category, "eval");
      assert.strictEqual(rows[0]!.trigger_kind, "rsi_verifier");
      assert.strictEqual(rows[0]!.outcome, "timed_out");
      assert.strictEqual(rows[0]!.duration_ms, 12_500);
      assert.strictEqual(rows[0]!.thread_id, VERIFIER_THREAD);
      assert.strictEqual(rows[0]!.model, "gpt-6.2-sol");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it("clamps timeout values and formats/parses RSI approval cards cleanly", () => {
    assert.strictEqual(clampRsiVerifierTimeoutMs(undefined), DEFAULT_RSI_VERIFIER_TIMEOUT_MS);
    assert.strictEqual(clampRsiVerifierTimeoutMs(0), 1);
    assert.strictEqual(clampRsiVerifierTimeoutMs(-50), 1);
    assert.strictEqual(clampRsiVerifierTimeoutMs(3_000), 3_000);

    const key = rsiApprovalSourceKey("imp-abc123", 2);
    assert.deepStrictEqual(parseRsiCardSourceKey(key), {
      kind: "approval",
      improvementId: "imp-abc123",
      revision: 2,
    });
    assert.strictEqual(parseRsiApprovalImprovementId(key), "imp-abc123");
    assert.deepStrictEqual(parseRsiCardSourceKey(rsiRollbackSourceKey("imp-abc123", 2)), {
      kind: "rollback",
      improvementId: "imp-abc123",
      revision: 2,
    });
    assert.isNull(parseRsiCardSourceKey("rsi:approval:imp-abc123"));
    assert.isNull(parseRsiApprovalImprovementId("subject:github.com/org/repo#1"));
    assert.isNull(parseRsiApprovalImprovementId(null));

    const item = {
      id: "imp-abc123",
      botThreadId: BOT_A,
      weaknessId: null,
      domain: "meta_rsi" as const,
      stage: "verified" as const,
      riskTier: "protected_control" as const,
      requiresOwnerApproval: true,
      title: "Raise daily experiment budget",
      hypothesis: "Allow more evals",
      targetArtifact: "budget:dailyUsdBudget",
      changeSummary: "Raise cap from $10 to $15",
      changePayloadJson: "{}",
      baselineMetrics: null,
      candidateMetrics: null,
      baselineScore: 0.8,
      candidateScore: 0.8,
      deltaScore: 0,
      holdoutPassed: true,
      verifierThreadId: VERIFIER_THREAD,
      verifierModel: "gpt-6.2-sol",
      verifierVerdict: "approved" as const,
      verifierNotes: "Looks safe",
      workerThreadId: null,
      worktreePath: null,
      prUrl: null,
      commitSha: null,
      rollbackSnapshotJson: null,
      decisionReason: null,
      createdAt: "2026-12-11T00:00:00.000Z",
      updatedAt: "2026-12-11T00:00:00.000Z",
      decidedAt: null,
    };
    const card = buildRsiApprovalCard(item, 2);
    assert.strictEqual(card.subject, key);
    assert.include(card.question, "Approve protected RSI change");
    assert.include(card.question, "no measurable change");
    assert.lengthOf(card.options, 2);

    const rollbackCard = buildRsiRollbackCard(item, 2, "Latency increased");
    assert.strictEqual(rollbackCard.subject, rsiRollbackSourceKey("imp-abc123", 2));
    assert.include(rollbackCard.question, "Roll back adopted RSI change");
    assert.include(rollbackCard.question, "Latency increased");

    assert.strictEqual(interpretRsiApprovalAnswer({ option: 0 }, "approval"), "approve");
    assert.strictEqual(interpretRsiApprovalAnswer({ option: 1 }, "approval"), "reject");
    assert.strictEqual(interpretRsiApprovalAnswer({ option: 0 }, "rollback"), "rollback");
    assert.strictEqual(interpretRsiApprovalAnswer({ option: 1 }, "rollback"), "keep_active");
    assert.strictEqual(interpretRsiApprovalAnswer({ text: "Yes!" }, "approval"), "approve");
    assert.strictEqual(interpretRsiApprovalAnswer({ text: "LGTM." }, "approval"), "approve");
    // Conditional or qualified text must never auto-apply protected changes.
    assert.strictEqual(
      interpretRsiApprovalAnswer({ text: "Yes, if CI passes" }, "approval"),
      "ambiguous",
    );
    assert.strictEqual(
      interpretRsiApprovalAnswer({ text: "Approve after checking prod" }, "approval"),
      "ambiguous",
    );
    assert.strictEqual(
      interpretRsiApprovalAnswer({ text: "Yes, but wait until tomorrow" }, "approval"),
      "ambiguous",
    );
    assert.strictEqual(interpretRsiApprovalAnswer({ text: "roll back" }, "rollback"), "rollback");
    assert.strictEqual(
      interpretRsiApprovalAnswer({ text: "keep active" }, "rollback"),
      "keep_active",
    );
    assert.strictEqual(interpretRsiApprovalAnswer({ text: "reject" }, "approval"), "reject");
    assert.strictEqual(
      interpretRsiApprovalAnswer({ text: "Why does this touch guardrails?" }, "approval"),
      "ambiguous",
    );
  });

  it("selects only explicitly assigned verifier runs and never lets queued follow-ups mask a hung verifier", () => {
    const t0 = DateTime.makeUnsafe("2026-12-11T00:00:00.000Z");
    const t1 = DateTime.makeUnsafe("2026-12-11T00:10:00.000Z");

    assert.isFalse(isRsiVerifierPrompt("Check imp-123 during refactor", "imp-123"));
    assert.isFalse(isRsiVerifierPrompt("Emit RSI_VERIFY_APPROVE:imp-1234", "imp-123"));
    assert.isTrue(
      isRsiVerifierPrompt("Review and emit RSI_VERIFY_APPROVE:imp-123 or reject", "imp-123"),
    );

    const messages = [
      { id: "m-unrelated", role: "user", text: "Discuss imp-123 casually" },
      {
        id: "m-verify",
        role: "user",
        text: "Verify imp-123: emit RSI_VERIFY_APPROVE:imp-123 or RSI_VERIFY_REJECT:imp-123.",
      },
      { id: "m-followup", role: "user", text: "Follow up on imp-123" },
    ];
    const runs = [
      { id: "run-unrelated", userMessageId: "m-unrelated", status: "failed", requestedAt: t0 },
      { id: "run-verify", userMessageId: "m-verify", status: "running", requestedAt: t0 },
      { id: "run-followup", userMessageId: "m-followup", status: "queued", requestedAt: t1 },
    ];

    // Strict directive mode ignores unrelated run and queued follow-up, returning the hung verifier.
    assert.strictEqual(
      selectRsiVerifierRun({
        runs,
        messages,
        improvementId: "imp-123",
        requireExplicitDirective: true,
      })?.id,
      "run-verify",
    );
    // Even with requireExplicitDirective=false (explicit verify(verifierThreadId)), prefers active running verifier over queued follow-up.
    assert.strictEqual(
      selectRsiVerifierRun({
        runs,
        messages,
        improvementId: "imp-123",
        requireExplicitDirective: false,
      })?.id,
      "run-verify",
    );
    // Unrelated thread mentioning the ID casually produces null under strict directive mode.
    assert.isNull(
      selectRsiVerifierRun({
        runs: [runs[0]!],
        messages: [messages[0]!],
        improvementId: "imp-123",
        requireExplicitDirective: true,
      }),
    );
    // Explicit boundRunId takes precedence regardless of other runs on the thread.
    assert.strictEqual(
      selectRsiVerifierRun({
        runs,
        messages,
        improvementId: "imp-123",
        boundRunId: "run-verify",
      })?.id,
      "run-verify",
    );

    // Queued runs return null execution elapsed time; running runs measure from startedAt, not requestedAt.
    const t2 = DateTime.makeUnsafe("2026-12-11T00:12:00.000Z");
    assert.isNull(
      getActiveVerifierExecutionElapsedMs(
        { id: "q1", status: "queued", requestedAt: t0, startedAt: null },
        DateTime.toEpochMillis(t2),
      ),
    );
    assert.strictEqual(
      getActiveVerifierExecutionElapsedMs(
        { id: "r1", status: "running", requestedAt: t0, startedAt: t1 },
        DateTime.toEpochMillis(t2),
      ),
      2 * 60_000,
    );
  });
});
