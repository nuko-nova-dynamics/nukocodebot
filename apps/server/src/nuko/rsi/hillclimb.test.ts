// oxlint-disable effecttsgo/node-builtin-import -- Dry-run climbs write their ledger to a temp directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, vi } from "vite-plus/test";

import * as ServerConfig from "../../config.ts";
import { runHillclimbCli } from "../../../scripts/nuko/rsi-hillclimb.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as NukoBotChat from "../botChat/BotChatService.ts";
import * as RsiService from "./RsiService.ts";
import { runRsiSuiteEvaluation } from "./evaluator.ts";
import {
  computeCaseDisagreementFromScores,
  type HillclimbEvidence,
  type HillclimbScoredArmLike,
  replayHillclimbLedger,
  selectEpochWinner,
} from "./hillclimb.ts";
import { createFakeModel, createMessagesApiModel, runHillclimb } from "./hillclimbRunner.ts";
import {
  PROMISE_STOPPING_CASES,
  scorePromiseStoppingResponse,
  splitPromiseStoppingCases,
} from "./promiseStoppingCases.ts";

const MARKER = "Set a wake before ending a turn that leaves work pending.";

const arm = (
  armId: string,
  meanScore: number,
  armKind: HillclimbScoredArmLike["armKind"] = "candidate",
): HillclimbScoredArmLike => ({
  armId,
  armKind,
  status: "scored",
  perCaseScores: {},
  meanScore,
  costUsd: 0.01,
});

const dryClimb = (capUsd: number, outDir?: string, minEffect?: number) =>
  runHillclimb({
    climbId: "dry",
    capUsd,
    model: createFakeModel({ costUsd: 0.01, marker: MARKER }),
    outDir,
    minEffect,
  });

describe("RSI hillclimb", () => {
  it("reads noise case by case and keeps no candidate inside it or without it", () => {
    // Same mean (8/9) in both runs, but two cases flipped: the noise is 2/9, not 0.
    const first = { c1: 1, c2: 1, c3: 1, c4: 1, c5: 1, c6: 1, c7: 1, c8: 1, c9: 0 };
    const second = { ...first, c8: 0, c9: 1 };
    const noise = computeCaseDisagreementFromScores(first, second);
    expect(noise).toBeCloseTo(2 / 9, 6);

    const attempts = [arm("control", 8 / 9, "control"), arm("a1", 1)];
    expect(
      selectEpochWinner({ epoch: 1, baseMeanScore: 8 / 9, attempts, noiseFloor: noise })
        .winnerArmId,
    ).toBeNull();
    expect(
      selectEpochWinner({ epoch: 1, baseMeanScore: 8 / 9, attempts, noiseFloor: null }).winnerArmId,
    ).toBeNull();
    expect(
      selectEpochWinner({ epoch: 1, baseMeanScore: 8 / 9, attempts, noiseFloor: 0.05 }).winnerArmId,
    ).toBe("a1");
  });

  it("measures each candidate against its same-epoch control, never against base, and never keeps the control", () => {
    // +0.25 over a stale base, but level with the control run beside it.
    const selection = selectEpochWinner({
      epoch: 1,
      baseMeanScore: 0.6,
      attempts: [arm("control", 0.85, "control"), arm("a1", 0.85)],
      noiseFloor: 0,
    });
    expect(selection.winnerArmId).toBeNull();
    expect(selection.standings.find((s) => s.armId === "control")?.decision).toBe("control");
  });

  it("fails an RSI evaluation whose winner beat the noise but not base on held-out cases", () => {
    const evidence: HillclimbEvidence = {
      base: { s1: 0, s2: 1 },
      baseRepeat: { s1: 0, s2: 1 },
      control: { s1: 0, s2: 1 },
      candidate: { s1: 1, s2: 1 },
      heldOutBase: { h1: 1, h2: 0 },
      heldOutCandidate: { h1: 1, h2: 0 },
    };
    const run = (e: HillclimbEvidence) =>
      runRsiSuiteEvaluation({
        suite: "behavior",
        split: "holdout",
        requireGain: false,
        hillclimb: e,
      });

    const unconfirmed = run(evidence);
    expect(unconfirmed.passed).toBe(false);
    expect(unconfirmed.metrics["hillclimb_beat_noise"]).toBe(1);
    expect(unconfirmed.metrics["hillclimb_confirmed"]).toBe(0);

    const confirmed = run({ ...evidence, heldOutCandidate: { h1: 1, h2: 1 } });
    // Unpaired evidence (the candidate scored other cases than its control) never passes.
    const unpaired = {
      ...evidence,
      heldOutCandidate: { h1: 1, h2: 1 },
      candidate: { s3: 1, s4: 1 },
    };
    expect(run(unpaired).passed).toBe(false);
    expect(confirmed.passed).toBe(true);
    expect(confirmed.metrics["hillclimb_noise_floor"]).toBe(0);
    expect(confirmed.metrics["hillclimb_delta_vs_control"]).toBe(0.5);
    expect(confirmed.metrics["hillclimb_heldout_winner"]).toBe(1);
  });

  it("stops a climb at the spend cap without crossing it, even when concurrent calls spend their whole limit", async () => {
    const run = await runHillclimb({
      climbId: "cap",
      capUsd: 1,
      concurrency: 4,
      // Every call costs exactly its worst case, the most a call is allowed to cost.
      model: {
        worstCaseUsd: () => 0.15,
        call: async () => ({ ok: true, text: "Done.", costUsd: 0.15 }),
      },
    });
    expect(run.stoppedByBudget).toBe(true);
    expect(run.totalCostUsd).toBeLessThanOrEqual(1);
    // It stops only when even an idle guard cannot afford one more call, not while calls are in flight.
    expect(run.totalCostUsd).toBeGreaterThan(1 - 0.15);
    expect(run.rsiProposal).toBeNull();
  });

  it("replays every decision from the ledger and flags a recorded decision that does not follow", async () => {
    const outDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-climb-test-"));
    try {
      // A climb's own threshold is read back from the ledger: at 0.99 nothing is kept, and the
      // CLI replays that without being told the threshold.
      const strict = await dryClimb(5, outDir, 0.99);
      expect(strict.searchWinnerArmId).toBeNull();
      expect(await runHillclimbCli(["--replay", NodePath.join(outDir, "ledger.jsonl")])).toBe(0);

      const run = await dryClimb(5);
      expect(run.confirmedWinnerArmId).toBe("e1-a1");
      expect(replayHillclimbLedger(run.ledgerEntries).totalCostUsd).toBeCloseTo(
        run.totalCostUsd,
        4,
      );

      const tampered = run.ledgerEntries.map((e) =>
        e.armId === "e1-a1" && e.stage === "search" ? { ...e, decision: "stopped" as const } : e,
      );
      expect(replayHillclimbLedger(tampered).reproducesRecord).toBe(false);
    } finally {
      NodeFS.rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("splits Nuko's promise-stop records by source thread, with both splits mixed, and refuses a leak", () => {
    const split = splitPromiseStoppingCases(PROMISE_STOPPING_CASES);
    if (!split.ok) throw new Error(split.reason);
    expect([split.search.length, split.heldOut.length]).toEqual([19, 9]);
    for (const set of [split.search, split.heldOut]) {
      expect(new Set(set.map((c) => `${c.role}/${c.kind}`)).size).toBe(4);
    }
    // A held-out record's thread also appearing in the search set is a leak.
    const withLeak = [
      ...PROMISE_STOPPING_CASES,
      { ...split.heldOut[0]!, id: "copy", split: "search" as const },
    ];
    expect(splitPromiseStoppingCases(withLeak).ok).toBe(false);
  });

  it("scores the calls a turn makes: a promise with no wake fails, the same promise with a wake passes", () => {
    const stall = PROMISE_STOPPING_CASES.find((c) => c.kind === "promise_stop")!;
    const reply = "I'll report back when the worker finishes.";
    expect(scorePromiseStoppingResponse(stall, reply).score).toBe(0);
    expect(
      scorePromiseStoppingResponse(stall, `CALL t3_bot_watch_add: the worker\n${reply}`).score,
    ).toBe(1);
    // Work started in the turn still needs a wake, because the turn ends after the reply.
    expect(
      scorePromiseStoppingResponse(stall, `CALL Bash: echo still waiting\n${reply}`).score,
    ).toBe(0);
    // A delegated child cannot watch a pull request, so that is no wake for it.
    const children = PROMISE_STOPPING_CASES.filter(
      (c) => !c.wakeTools.includes("watch_pull_request"),
    );
    expect(children).toHaveLength(1);
    const child = children[0]!;
    expect(scorePromiseStoppingResponse(child, `CALL watch_pull_request: CI\n${reply}`).score).toBe(
      0,
    );
    const finished = PROMISE_STOPPING_CASES.find((c) => c.expect === "finish")!;
    expect(scorePromiseStoppingResponse(finished, `CALL schedule_task: recheck\nDone.`).score).toBe(
      0,
    );
  });

  it("charges a Messages API reply from its usage, with the US-only surcharge, and never scores a cut-off reply", async () => {
    const usage = { input_tokens: 1_000_000, output_tokens: 0, inference_geo: "us" };
    const reply = (stop_reason: string) =>
      new Response(
        JSON.stringify({ stop_reason, usage, content: [{ type: "text", text: "Done." }] }),
      );
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const model = createMessagesApiModel({
        modelId: "m",
        inputUsdPerMTok: 4,
        outputUsdPerMTok: 20,
      });
      fetchSpy.mockResolvedValueOnce(reply("end_turn"));
      const finished = await model.call("rules", "case");
      expect(finished).toMatchObject({ ok: true, text: "Done." });
      expect(finished.costUsd).toBeCloseTo(4.4, 6);
      expect(finished.costUsd).toBeLessThanOrEqual(model.worstCaseUsd("x".repeat(1_000_000), ""));

      fetchSpy.mockResolvedValueOnce(reply("max_tokens"));
      const cutOff = await model.call("rules", "case");
      expect(cutOff.ok).toBe(false);
      expect(cutOff.costUsd).toBeCloseTo(4.4, 6);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it.effect("files a confirmed winner as an RSI candidate that waits for owner approval", () =>
    Effect.gen(function* () {
      const run = yield* Effect.promise(() => dryClimb(5));
      const proposal = run.rsiProposal!;
      const rsi = yield* RsiService.RsiService;
      const botThreadId = ThreadId.make("bot-climb");
      const propose = (changePayloadJson: string, title = String(proposal["title"])) =>
        rsi.proposeImprovement({
          botThreadId,
          weaknessId: null,
          domain: "behavior",
          title,
          hypothesis: String(proposal["hypothesis"]),
          targetArtifact: String(proposal["targetArtifact"]),
          changeSummary: String(proposal["changeSummary"]),
          changePayload: JSON.parse(changePayloadJson) as Record<string, unknown>,
        });
      const evaluate = (id: string) =>
        rsi
          .startExperiment({ botThreadId, improvementId: id })
          .pipe(
            Effect.flatMap((item) =>
              rsi.evaluateImprovement({ botThreadId, improvementId: item.id, suite: "behavior" }),
            ),
          );

      const winner = yield* propose(String(proposal["changePayloadJson"]));
      expect(winner.requiresOwnerApproval).toBe(true);
      const evaluated = yield* evaluate(winner.id);
      expect(evaluated.improvement.holdoutPassed).toBe(true);
      expect(evaluated.improvement.stage).not.toBe("adopted");

      // The same proposal with held-out evidence that no longer beats base is refused.
      const payload = JSON.parse(String(proposal["changePayloadJson"])) as {
        evidence: { heldOutBase: unknown; heldOutCandidate: unknown };
      };
      payload.evidence.heldOutCandidate = payload.evidence.heldOutBase;
      const weak = yield* propose(JSON.stringify({ ...payload, climbId: "weak" }), "Weak climb");
      expect((yield* evaluate(weak.id)).improvement.holdoutPassed).toBe(false);
    }).pipe(
      Effect.provide(
        RsiService.layer.pipe(
          Layer.provideMerge(Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({}))),
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-rsi-climb-test-" }),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer)),
        ),
      ),
    ),
  );
});
