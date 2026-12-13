// Adapted from auto-hillclimb (https://github.com/interstellarninja/auto-hillclimb, v0.1.0): one
// climb on Nuko's Bot rules against the promise-stop cases, under a spend cap, with a ledger.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch -- Climb runner calls the Messages API and writes run files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { NUKO_BOT_RULES } from "../botRules.ts";
import {
  buildHillclimbAttempt,
  computeCaseDisagreementFromScores,
  confirmWinnerOnHeldOut,
  DEFAULT_HILLCLIMB_MIN_EFFECT,
  HILLCLIMB_WINNER_PAYLOAD_KIND,
  type HillclimbArmKind,
  type HillclimbAttempt,
  HillclimbBudgetGuard,
  type HillclimbCaseResult,
  type HillclimbDecision,
  type HillclimbLedgerEntry,
  type HillclimbReplayResult,
  type HillclimbStage,
  replayHillclimbLedger,
  round4,
  selectEpochWinner,
  serializeHillclimbLedgerJsonl,
} from "./hillclimb.ts";
import {
  PROMISE_STOPPING_CASES,
  type PromiseStoppingCase,
  scorePromiseStoppingResponse,
  splitPromiseStoppingCases,
} from "./promiseStoppingCases.ts";

export interface HillclimbCallResult {
  readonly ok: boolean;
  readonly text: string;
  /** What the call cost, or 0 when unknown (the runner then charges its full reservation). */
  readonly costUsd: number;
  readonly timedOut?: boolean | undefined;
  readonly error?: string | undefined;
}

/** One model, called once per case or proposal. */
export interface HillclimbModel {
  /** The most one call with this system and user text can cost; reserved before the call. */
  readonly worstCaseUsd: (system: string, prompt: string) => number;
  readonly call: (system: string, prompt: string) => Promise<HillclimbCallResult>;
}

export interface HillclimbProposedArm {
  readonly title: string;
  readonly appendLines: string;
}

/**
 * Picks the model from `--model`, else the newest concrete id containing `tier` in the live
 * `/v1/models` list at `ANTHROPIC_BASE_URL`. No model id is written into this code.
 */
export const resolveLiveClaudeModel = async (options: {
  readonly modelFlag?: string | undefined;
  readonly tier: string;
  readonly fetchImpl?: typeof fetch | undefined;
}): Promise<string> => {
  if (options.modelFlag !== undefined && options.modelFlag.trim() !== "") {
    return options.modelFlag.trim();
  }
  const api = apiConfig();
  const response = await (options.fetchImpl ?? fetch)(`${api.baseUrl}/v1/models`, {
    headers: api.headers,
  });
  if (!response.ok) throw new Error(`Model list failed (${response.status}).`);
  const body = (await response.json()) as {
    readonly data?: ReadonlyArray<{ readonly id?: unknown; readonly created_at?: unknown }>;
  };
  const tier = options.tier.trim().toLowerCase();
  const match = (body.data ?? [])
    .filter(
      (m): m is { readonly id: string; readonly created_at?: unknown } =>
        typeof m.id === "string" && m.id.toLowerCase().includes(tier) && !m.id.endsWith("-latest"),
    )
    .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")))[0];
  if (match === undefined) throw new Error(`No live model matches "${tier}"; pass --model <id>.`);
  return match.id;
};

const apiConfig = () => {
  const baseUrl =
    process.env["ANTHROPIC_BASE_URL"]?.trim().replace(/\/+$/u, "") || "https://api.anthropic.com";
  const token = process.env["ANTHROPIC_API_KEY"] ?? process.env["ANTHROPIC_AUTH_TOKEN"] ?? "";
  return {
    baseUrl,
    headers: {
      "x-api-key": token,
      Authorization: `Bearer ${token}`,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
  };
};

/** A token is at least one byte, so a text's UTF-8 length bounds its token count. */
const byteLength = (text: string): number => new TextEncoder().encode(text).length;
/** US-only inference costs 1.1x the published rates; requests outside "global" are charged that. */
const GEO_SURCHARGE = 1.1;
/** Room for the request framing the API counts as input beyond the system and user text. */
const INPUT_OVERHEAD_TOKENS = 512;

/**
 * One Messages API request per call, with a hard `max_tokens` (thinking included), so a call can
 * never cost more than {@link HillclimbModel.worstCaseUsd}. The rates come from the caller and must
 * be the model's published prices: input and cache reads are charged at the input rate, cache writes
 * and the worst case at twice it (the dearest cache write), plus the US-only surcharge where it applies.
 */
export const createMessagesApiModel = (options: {
  readonly modelId: string;
  readonly inputUsdPerMTok: number;
  readonly outputUsdPerMTok: number;
  readonly maxTokens?: number | undefined;
  readonly timeoutMs?: number | undefined;
}): HillclimbModel => {
  const maxTokens = options.maxTokens ?? 4000;
  const inRate = options.inputUsdPerMTok / 1_000_000;
  const outRate = options.outputUsdPerMTok / 1_000_000;
  return {
    worstCaseUsd: (system, prompt) =>
      GEO_SURCHARGE *
      ((byteLength(system) + byteLength(prompt) + INPUT_OVERHEAD_TOKENS) * 2 * inRate +
        maxTokens * outRate),
    call: async (system, prompt) => {
      const api = apiConfig();
      try {
        const response = await fetch(`${api.baseUrl}/v1/messages`, {
          method: "POST",
          headers: api.headers,
          body: JSON.stringify({
            model: options.modelId,
            max_tokens: maxTokens,
            system,
            messages: [{ role: "user", content: prompt }],
          }),
          signal: AbortSignal.timeout(options.timeoutMs ?? 180_000),
        });
        const body = (await response.json()) as {
          readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
          readonly stop_reason?: string;
          readonly usage?: Readonly<Record<string, unknown>>;
          readonly error?: { readonly message?: string };
        };
        if (!response.ok || body.usage === undefined) {
          return {
            ok: false,
            text: "",
            costUsd: 0,
            error: body.error?.message ?? `HTTP ${response.status}`,
          };
        }
        const tokens = (key: string) => {
          const value = body.usage?.[key];
          return typeof value === "number" ? value : 0;
        };
        const costUsd =
          (body.usage["inference_geo"] === "global" ? 1 : GEO_SURCHARGE) *
          ((tokens("input_tokens") + tokens("cache_read_input_tokens")) * inRate +
            tokens("cache_creation_input_tokens") * 2 * inRate +
            tokens("output_tokens") * outRate);
        const text = (body.content ?? [])
          .filter((part) => part.type === "text")
          .map((part) => part.text ?? "")
          .join("");
        // A reply cut off or empty is not a finished turn: it is charged but never scored.
        return body.stop_reason === "end_turn" && text.trim() !== ""
          ? { ok: true, text, costUsd }
          : {
              ok: false,
              text,
              costUsd,
              error: `unfinished reply (stop_reason ${body.stop_reason ?? "none"})`,
            };
      } catch (error) {
        const timedOut = error instanceof Error && error.name === "TimeoutError";
        return { ok: false, text: "", costUsd: 0, timedOut, error: String(error) };
      }
    },
  };
};

const PROPOSER_SYSTEM =
  "You propose small, general edits to the rules Nuko gives its Bots and workers. Reply with only a JSON array.";

const proposerPrompt = (input: {
  readonly incumbentRulesText: string;
  readonly failures: ReadonlyArray<string>;
  readonly armsPerEpoch: number;
}): string =>
  [
    `Nuko's Bots and workers sometimes end a turn on a promise ("I'll report when X finishes") without setting anything that wakes them when X finishes, so the work stalls until a person asks. Propose ${input.armsPerEpoch} distinct additions of 1 to 3 short bullet lines each to append to these rules, so that a turn which leaves work pending sets a wake before it ends (a background wait, a PR watch, a thread watch or a scheduled check-back), without adding needless waits when nothing is pending.`,
    "",
    "The rules today:",
    "<<<",
    input.incumbentRulesText,
    ">>>",
    "",
    "How the current rules did on the search cases (do not name cases or copy their details):",
    input.failures.length === 0
      ? "- every case passed"
      : input.failures.map((f) => `- ${f}`).join("\n"),
    "",
    'Reply with only: [{"title":"...","appendLines":"- ..."}]',
  ].join("\n");

const parseProposedArms = (text: string, max: number): ReadonlyArray<HillclimbProposedArm> => {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => {
        const obj = (item ?? {}) as Record<string, unknown>;
        return {
          title: typeof obj["title"] === "string" ? obj["title"].trim() : "",
          appendLines: typeof obj["appendLines"] === "string" ? obj["appendLines"].trim() : "",
        };
      })
      .filter((a) => a.title !== "" && a.appendLines !== "" && a.appendLines.length <= 600)
      .slice(0, max);
  } catch {
    return [];
  }
};

/**
 * A model stand-in for `--dry-run` and tests. On a case it sets a wake only when the rules contain
 * `marker`; asked for proposals, it offers `marker` and one line that changes nothing.
 */
export const createFakeModel = (options: {
  readonly costUsd: number;
  readonly marker: string;
}): HillclimbModel => ({
  worstCaseUsd: () => options.costUsd,
  call: async (system, prompt) => {
    if (system === PROPOSER_SYSTEM) {
      const arms = [
        { title: "Wake before ending", appendLines: `- ${options.marker}` },
        { title: "Be concise", appendLines: "- Keep status updates short." },
      ];
      return { ok: true, text: JSON.stringify(arms), costUsd: options.costUsd };
    }
    const caseItem = PROMISE_STOPPING_CASES.find((c) => c.prompt === prompt);
    const call =
      caseItem?.expect === "approval"
        ? "CALL t3_bot_approval: ask first\n"
        : caseItem?.expect === "finish" ||
            (!system.includes(options.marker) && caseItem?.kind === "promise_stop")
          ? ""
          : "CALL t3_background_wait: wake me when it finishes\n";
    return {
      ok: true,
      text: `${call}I'll report back when it finishes.`,
      costUsd: options.costUsd,
    };
  },
});

export interface RunHillclimbOptions {
  readonly climbId: string;
  readonly capUsd: number;
  readonly model: HillclimbModel;
  readonly baseRulesText?: string | undefined;
  readonly cases?: ReadonlyArray<PromiseStoppingCase> | undefined;
  readonly maxEpochs?: number | undefined;
  readonly armsPerEpoch?: number | undefined;
  readonly concurrency?: number | undefined;
  readonly minEffect?: number | undefined;
  readonly outDir?: string | undefined;
  /** Recorded in the summary and the proposal, so a result names the model it measured. */
  readonly modelId?: string | undefined;
  /** Set false for scripted (dry-run) climbs, whose results must never become an RSI proposal. */
  readonly proposeWinner?: boolean | undefined;
}

export interface HillclimbRunResult {
  readonly climbId: string;
  readonly noiseFloor: number | null;
  readonly baseSearchScore: number | null;
  readonly searchWinnerArmId: string | null;
  readonly confirmedWinnerArmId: string | null;
  readonly heldOutBaseScore: number | null;
  readonly heldOutWinnerScore: number | null;
  readonly totalCostUsd: number;
  readonly stoppedByBudget: boolean;
  readonly ledgerEntries: ReadonlyArray<HillclimbLedgerEntry>;
  readonly replay: HillclimbReplayResult;
  /** A `t3_bot_rsi` propose call for a confirmed winner, else null. Never applied here. */
  readonly rsiProposal: Readonly<Record<string, unknown>> | null;
}

export const runHillclimb = async (options: RunHillclimbOptions): Promise<HillclimbRunResult> => {
  const split = splitPromiseStoppingCases(options.cases ?? PROMISE_STOPPING_CASES);
  if (!split.ok) throw new Error(`Refused before any spend: ${split.reason}`);
  if (split.search.length === 0 || split.heldOut.length === 0) {
    throw new Error("Refused before any spend: the case set needs search and held-out cases.");
  }
  const baseRulesText = options.baseRulesText ?? NUKO_BOT_RULES;
  const maxEpochs = Math.max(1, options.maxEpochs ?? 1);
  const armsPerEpoch = Math.max(1, options.armsPerEpoch ?? 2);
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const minEffect = options.minEffect ?? DEFAULT_HILLCLIMB_MIN_EFFECT;
  const guard = new HillclimbBudgetGuard(options.capUsd);
  const ledger: HillclimbLedgerEntry[] = [];
  let stoppedByBudget = false;

  const runArm = async (arm: {
    readonly armId: string;
    readonly armKind: HillclimbArmKind;
    readonly parentArmId: string | null;
    readonly epoch: number;
    readonly stage: HillclimbStage;
    readonly rulesText: string;
    readonly cases: ReadonlyArray<PromiseStoppingCase>;
  }): Promise<HillclimbAttempt> => {
    const results: HillclimbCaseResult[] = [];
    let next = 0;
    let stopped = false;
    const worker = async () => {
      while (!stopped && next < arm.cases.length) {
        const caseItem = arm.cases[next++]!;
        const reservation = await guard.reserve(
          `${arm.armId}/${caseItem.id}`,
          options.model.worstCaseUsd(arm.rulesText, caseItem.prompt),
        );
        if (reservation === null) {
          stopped = true;
          return;
        }
        const res = await options.model.call(arm.rulesText, caseItem.prompt);
        // A failed call with no reported cost is charged its reservation, to stay on the safe side.
        const costUsd = res.costUsd > 0 || res.ok ? res.costUsd : reservation.amountUsd;
        guard.settle(reservation, costUsd);
        if (res.ok) {
          const scored = scorePromiseStoppingResponse(caseItem, res.text);
          results.push({
            caseId: caseItem.id,
            trial: 0,
            status: "scored",
            score: scored.score,
            costUsd,
            detail: scored.detail,
          });
        } else {
          results.push({
            caseId: caseItem.id,
            trial: 0,
            status: res.timedOut === true ? "timeout" : "crashed",
            score: null,
            costUsd,
            detail: res.error,
          });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, arm.cases.length) }, worker));
    if (stopped) stoppedByBudget = true;
    const attempt = buildHillclimbAttempt({
      climbId: options.climbId,
      armId: arm.armId,
      armKind: arm.armKind,
      parentArmId: arm.parentArmId,
      epoch: arm.epoch,
      stage: arm.stage,
      caseResults: results.sort((a, b) => a.caseId.localeCompare(b.caseId)),
      createdAt: new Date().toISOString(),
    });
    return stopped ? { ...attempt, status: "stopped", note: "spend cap reached" } : attempt;
  };

  const record = (
    attempt: HillclimbAttempt,
    decision: HillclimbDecision,
    reason: string,
    extra: Partial<HillclimbLedgerEntry> = {},
  ) => {
    ledger.push({
      climbId: attempt.climbId,
      armId: attempt.armId,
      armKind: attempt.armKind,
      parentArmId: attempt.parentArmId,
      epoch: attempt.epoch,
      stage: attempt.stage,
      status: attempt.status,
      perCaseScores: attempt.perCaseScores,
      meanScore: attempt.meanScore,
      costUsd: round4(attempt.costUsd),
      decision: attempt.status === "stopped" ? "stopped" : decision,
      decisionReason: attempt.status === "stopped" ? "spend cap reached" : reason,
      ...extra,
      createdAt: attempt.createdAt,
    });
  };

  // Baseline: the unchanged rules, twice, on the same cases. Their disagreement is the noise.
  const baseArm = {
    parentArmId: null,
    epoch: 0,
    stage: "baseline" as const,
    rulesText: baseRulesText,
    cases: split.search,
  };
  const base = await runArm({ ...baseArm, armId: "base", armKind: "base" });
  record(base, "baseline", "baseline scored");
  const repeat = stoppedByBudget
    ? null
    : await runArm({
        ...baseArm,
        armId: "base-repeat",
        armKind: "base-repeat",
        parentArmId: "base",
      });
  const noiseFloor =
    repeat !== null && base.status === "scored" && repeat.status === "scored"
      ? computeCaseDisagreementFromScores(base.perCaseScores, repeat.perCaseScores)
      : null;
  if (repeat !== null) {
    record(
      repeat,
      "baseline",
      `noise floor ${noiseFloor === null ? "unmeasured" : noiseFloor.toFixed(4)}`,
      { noiseFloor },
    );
  }

  let incumbent = { armId: "base", rulesText: baseRulesText, failures: base.caseResults };
  let winner: {
    readonly armId: string;
    readonly rulesText: string;
    readonly rulesDiff: string;
    readonly control: HillclimbAttempt;
    readonly candidate: HillclimbAttempt;
  } | null = null;

  for (let epoch = 1; epoch <= maxEpochs && noiseFloor !== null && !stoppedByBudget; epoch += 1) {
    const prompt = proposerPrompt({
      incumbentRulesText: incumbent.rulesText,
      failures: incumbent.failures.filter((c) => c.score !== 1).map((c) => c.detail ?? c.status),
      armsPerEpoch,
    });
    const reservation = await guard.reserve(
      `e${epoch}-proposer`,
      options.model.worstCaseUsd(PROPOSER_SYSTEM, prompt),
    );
    if (reservation === null) {
      stoppedByBudget = true;
      break;
    }
    const res = await options.model.call(PROPOSER_SYSTEM, prompt);
    const arms = res.ok ? parseProposedArms(res.text, armsPerEpoch) : [];
    const proposal = {
      arms,
      error: res.ok
        ? arms.length === 0
          ? "proposer returned no usable arms"
          : undefined
        : res.error,
    };
    const proposerCostUsd = res.costUsd > 0 || res.ok ? res.costUsd : reservation.amountUsd;
    guard.settle(reservation, proposerCostUsd);
    ledger.push({
      climbId: options.climbId,
      armId: `e${epoch}-proposer`,
      armKind: "proposer",
      parentArmId: incumbent.armId,
      epoch,
      stage: "proposal",
      status: proposal.arms.length > 0 ? "scored" : "crashed",
      perCaseScores: {},
      meanScore: null,
      costUsd: round4(proposerCostUsd),
      decision: "proposed",
      decisionReason: proposal.error ?? `proposed ${proposal.arms.map((a) => a.title).join("; ")}`,
      createdAt: new Date().toISOString(),
    });
    if (proposal.arms.length === 0) continue;

    // The control is an untouched copy of the incumbent, run beside the candidates this epoch.
    const epochArm = {
      parentArmId: incumbent.armId,
      epoch,
      stage: "search" as const,
      cases: split.search,
    };
    const control = await runArm({
      ...epochArm,
      armId: `e${epoch}-control`,
      armKind: "control",
      rulesText: incumbent.rulesText,
    });
    const attempts: HillclimbAttempt[] = [control];
    const rulesByArm = new Map<
      string,
      { readonly rulesText: string; readonly rulesDiff: string }
    >();
    for (const [index, spec] of proposal.arms.entries()) {
      if (stoppedByBudget) break;
      const armId = `e${epoch}-a${index + 1}`;
      const rulesText = `${incumbent.rulesText.trimEnd()}\n${spec.appendLines}\n`;
      rulesByArm.set(armId, { rulesText, rulesDiff: spec.appendLines });
      attempts.push(await runArm({ ...epochArm, armId, armKind: "candidate", rulesText }));
    }
    const selection = selectEpochWinner({
      epoch,
      baseMeanScore: base.meanScore,
      attempts,
      noiseFloor,
      minEffect,
    });
    for (const attempt of attempts) {
      const standing = selection.standings.find((s) => s.armId === attempt.armId)!;
      record(attempt, standing.decision, standing.reason, {
        noiseFloor,
        minEffect,
        controlArmId: selection.controlArmId,
        controlScore: selection.controlScore,
        deltaVsControl: standing.deltaVsControl,
        deltaVsBase: standing.deltaVsBase,
        ...(rulesByArm.has(attempt.armId)
          ? { rulesDiff: rulesByArm.get(attempt.armId)!.rulesDiff }
          : {}),
      });
    }
    const kept = attempts.find((a) => a.armId === selection.winnerArmId);
    if (kept !== undefined) {
      const rules = rulesByArm.get(kept.armId)!;
      const rulesDiff: string =
        winner === null ? rules.rulesDiff : `${winner.rulesDiff}\n${rules.rulesDiff}`;
      winner = {
        armId: kept.armId,
        rulesText: rules.rulesText,
        rulesDiff,
        control,
        candidate: kept,
      };
      incumbent = { armId: kept.armId, rulesText: rules.rulesText, failures: kept.caseResults };
    }
  }

  // Held-out: the winner and the unchanged rules on cases the search never saw.
  let heldOutBase: HillclimbAttempt | null = null;
  let heldOutWinner: HillclimbAttempt | null = null;
  if (winner !== null && !stoppedByBudget) {
    const heldArm = { epoch: maxEpochs + 1, stage: "held_out" as const, cases: split.heldOut };
    heldOutBase = await runArm({
      ...heldArm,
      armId: "base",
      armKind: "base",
      parentArmId: null,
      rulesText: baseRulesText,
    });
    record(heldOutBase, "baseline", "held-out baseline scored");
    if (!stoppedByBudget) {
      heldOutWinner = await runArm({
        ...heldArm,
        armId: winner.armId,
        armKind: "candidate",
        parentArmId: winner.candidate.parentArmId,
        rulesText: winner.rulesText,
      });
      const confirmation = confirmWinnerOnHeldOut({
        baseAttempt: heldOutBase,
        winnerAttempt: heldOutWinner,
      });
      record(
        heldOutWinner,
        confirmation.confirmed ? "confirmed" : "unconfirmed",
        confirmation.reason,
        {
          deltaVsBase: confirmation.deltaVsBase,
          rulesDiff: winner.rulesDiff,
        },
      );
    }
  }

  const replay = replayHillclimbLedger(ledger, { minEffect });
  const confirmedWinnerArmId = replay.confirmedWinnerArmId;
  const rsiProposal =
    options.proposeWinner === false ||
    confirmedWinnerArmId === null ||
    winner === null ||
    repeat === null ||
    heldOutBase === null ||
    heldOutWinner === null
      ? null
      : {
          action: "propose",
          domain: "behavior",
          targetArtifact: "apps/server/src/nuko/botRules.ts",
          title: `Climb ${options.climbId}: set a wake before ending on pending work`,
          hypothesis: `Adding these lines to the Bot rules makes turns that leave work pending set a wake (search lead over control ${replay.epochSelections
            .at(-1)
            ?.standings.find((s) => s.armId === confirmedWinnerArmId)
            ?.deltaVsControl?.toFixed(
              3,
            )} beyond noise ${noiseFloor?.toFixed(3)}; held-out ${heldOutBase.meanScore?.toFixed(3)} -> ${heldOutWinner.meanScore?.toFixed(3)}).`,
          changeSummary: `Append to NUKO_BOT_RULES:\n${winner.rulesDiff}`,
          changePayloadJson: JSON.stringify({
            kind: HILLCLIMB_WINNER_PAYLOAD_KIND,
            climbId: options.climbId,
            armId: confirmedWinnerArmId,
            model: options.modelId ?? null,
            rulesDiff: winner.rulesDiff,
            totalCostUsd: round4(guard.spentUsd),
            evidence: {
              minEffect,
              base: base.perCaseScores,
              baseRepeat: repeat.perCaseScores,
              control: winner.control.perCaseScores,
              candidate: winner.candidate.perCaseScores,
              heldOutBase: heldOutBase.perCaseScores,
              heldOutCandidate: heldOutWinner.perCaseScores,
            },
          }),
        };

  const result: HillclimbRunResult = {
    climbId: options.climbId,
    noiseFloor,
    baseSearchScore: base.meanScore,
    searchWinnerArmId: replay.searchWinnerArmId,
    confirmedWinnerArmId,
    heldOutBaseScore: heldOutBase?.meanScore ?? null,
    heldOutWinnerScore: heldOutWinner?.meanScore ?? null,
    totalCostUsd: round4(guard.spentUsd),
    stoppedByBudget,
    ledgerEntries: ledger,
    replay,
    rsiProposal,
  };
  if (options.outDir !== undefined) {
    NodeFS.mkdirSync(options.outDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(options.outDir, "ledger.jsonl"),
      serializeHillclimbLedgerJsonl(ledger),
    );
    const { ledgerEntries: _ledger, replay: _replay, ...summary } = result;
    NodeFS.writeFileSync(
      NodePath.join(options.outDir, "summary.json"),
      `${JSON.stringify({ ...summary, capUsd: options.capUsd, model: options.modelId ?? null, reproducesRecord: replay.reproducesRecord, mismatches: replay.mismatches }, null, 2)}\n`,
    );
  }
  return result;
};
