// Adapted from auto-hillclimb (https://github.com/interstellarninja/auto-hillclimb, v0.1.0):
// the noise reading, paired control arm, keep rule, held-out confirmation, spend guard and replay.

/** `proposer` rows record the calls that wrote each epoch's candidates (stage `proposal`). */
export type HillclimbArmKind = "base" | "base-repeat" | "control" | "candidate" | "proposer";

export type HillclimbStage = "baseline" | "proposal" | "search" | "held_out";

export type HillclimbAttemptStatus = "scored" | "crashed" | "timeout" | "stopped";

export type HillclimbCellStatus = "scored" | "crashed" | "timeout";

export const DEFAULT_HILLCLIMB_MIN_EFFECT = 0.02;
const EPSILON = 1e-9;

export const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;

export interface HillclimbCaseResult {
  readonly caseId: string;
  readonly trial: number;
  readonly status: HillclimbCellStatus;
  readonly score: number | null;
  readonly costUsd: number;
  readonly detail?: string | undefined;
}

export interface HillclimbAttempt {
  readonly climbId: string;
  readonly armId: string;
  readonly armKind: HillclimbArmKind;
  readonly parentArmId: string | null;
  readonly epoch: number;
  readonly stage: HillclimbStage;
  readonly status: HillclimbAttemptStatus;
  readonly caseResults: ReadonlyArray<HillclimbCaseResult>;
  readonly perCaseScores: Readonly<Record<string, number>>;
  readonly meanScore: number | null;
  readonly costUsd: number;
  readonly note?: string | undefined;
  readonly createdAt: string;
}

export type HillclimbDecision =
  | "baseline"
  | "control"
  | "kept"
  | "rejected"
  | "confirmed"
  | "unconfirmed"
  | "proposed"
  | "stopped";

export interface HillclimbLedgerEntry {
  readonly climbId: string;
  readonly armId: string;
  readonly armKind: HillclimbArmKind;
  readonly parentArmId: string | null;
  readonly epoch: number;
  readonly stage: HillclimbStage;
  readonly status: HillclimbAttemptStatus;
  readonly perCaseScores: Readonly<Record<string, number>>;
  readonly meanScore: number | null;
  readonly costUsd: number;
  readonly decision: HillclimbDecision;
  readonly decisionReason: string;
  /** The arm's added rules text, so a decision can be read later without rerunning. */
  readonly rulesDiff?: string | undefined;
  readonly noiseFloor?: number | null | undefined;
  /** The keep rule's minimum effect, on search rows, so replay uses the climb's own threshold. */
  readonly minEffect?: number | undefined;
  readonly controlArmId?: string | null | undefined;
  readonly controlScore?: number | null | undefined;
  readonly deltaVsControl?: number | null | undefined;
  readonly deltaVsBase?: number | null | undefined;
  readonly createdAt: string;
}

const computePerCaseScores = (
  results: ReadonlyArray<HillclimbCaseResult>,
): Record<string, number> => {
  const byCase = new Map<string, number[]>();
  for (const result of results) {
    if (result.status !== "scored" || result.score === null || !Number.isFinite(result.score)) {
      continue;
    }
    const list = byCase.get(result.caseId);
    if (list === undefined) byCase.set(result.caseId, [result.score]);
    else list.push(result.score);
  }
  const out: Record<string, number> = {};
  for (const caseId of [...byCase.keys()].sort()) {
    const scores = byCase.get(caseId)!;
    out[caseId] = scores.reduce((sum, v) => sum + v, 0) / scores.length;
  }
  return out;
};

export const meanOfPerCaseScores = (
  perCaseScores: Readonly<Record<string, number>>,
): number | null => {
  const values = Object.values(perCaseScores).filter((v) => Number.isFinite(v));
  if (values.length === 0) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
};

/**
 * The noise reading: the mean of `|s_first(c) - s_second(c)|` over the cases both runs of the
 * unchanged setup scored, or `null` when they share none. Read case by case on purpose, so two
 * runs with equal means but flipped cases still show their disagreement.
 */
export const computeCaseDisagreementFromScores = (
  firstScores: Readonly<Record<string, number>>,
  secondScores: Readonly<Record<string, number>>,
): number | null => {
  const shared = Object.keys(firstScores).filter(
    (caseId) =>
      Object.hasOwn(secondScores, caseId) &&
      Number.isFinite(firstScores[caseId]) &&
      Number.isFinite(secondScores[caseId]),
  );
  if (shared.length === 0) return null;
  let totalDiff = 0;
  for (const caseId of shared) {
    totalDiff += Math.abs(firstScores[caseId]! - secondScores[caseId]!);
  }
  return totalDiff / shared.length;
};

export const buildHillclimbAttempt = (input: {
  readonly climbId: string;
  readonly armId: string;
  readonly armKind: HillclimbArmKind;
  readonly parentArmId: string | null;
  readonly epoch: number;
  readonly stage: HillclimbStage;
  readonly caseResults: ReadonlyArray<HillclimbCaseResult>;
  readonly createdAt: string;
}): HillclimbAttempt => {
  const failed = input.caseResults.filter((r) => r.status !== "scored");
  const status: HillclimbAttemptStatus =
    input.caseResults.length === 0
      ? "crashed"
      : failed.some((r) => r.status === "timeout")
        ? "timeout"
        : failed.length > 0
          ? "crashed"
          : "scored";
  const perCaseScores = computePerCaseScores(input.caseResults);
  return {
    climbId: input.climbId,
    armId: input.armId,
    armKind: input.armKind,
    parentArmId: input.parentArmId,
    epoch: input.epoch,
    stage: input.stage,
    status,
    caseResults: input.caseResults,
    perCaseScores,
    meanScore: meanOfPerCaseScores(perCaseScores),
    costUsd: input.caseResults.reduce(
      (sum, r) => sum + (Number.isFinite(r.costUsd) ? Math.max(0, r.costUsd) : 0),
      0,
    ),
    ...(input.caseResults.length === 0
      ? { note: "no cells recorded" }
      : failed.length > 0
        ? { note: `${failed.length} cell(s) failed: ${failed.map((r) => r.caseId).join(", ")}` }
        : {}),
    createdAt: input.createdAt,
  };
};

export interface HillclimbArmStanding {
  readonly armId: string;
  readonly armKind: HillclimbArmKind;
  readonly meanScore: number | null;
  readonly deltaVsControl: number | null;
  readonly deltaVsBase: number | null;
  readonly decision: HillclimbDecision;
  readonly reason: string;
}

export interface HillclimbEpochSelection {
  readonly epoch: number;
  readonly controlArmId: string | null;
  readonly controlScore: number | null;
  readonly noiseFloor: number | null;
  readonly requiredDelta: number | null;
  readonly winnerArmId: string | null;
  readonly standings: ReadonlyArray<HillclimbArmStanding>;
  readonly reason: string;
}

export type HillclimbScoredArmLike = Pick<
  HillclimbAttempt,
  "armId" | "armKind" | "status" | "perCaseScores" | "meanScore" | "costUsd"
>;

const fmt = (value: number): string => `${value >= 0 ? "+" : ""}${value.toFixed(4)}`;

/**
 * The keep rule for one epoch. A candidate is kept only when the noise reading was measured,
 * a paired control arm (an untouched copy of the incumbent on the same cases) scored, and the
 * candidate leads that control by more than the noise and by at least `noise + minEffect`.
 * The control is never a contender. Ties on the lead go to the cheaper arm, then the arm id.
 */
export const selectEpochWinner = (input: {
  readonly epoch: number;
  readonly baseMeanScore: number | null;
  readonly attempts: ReadonlyArray<HillclimbScoredArmLike>;
  readonly noiseFloor: number | null;
  readonly minEffect?: number | undefined;
}): HillclimbEpochSelection => {
  const minEffect = input.minEffect ?? DEFAULT_HILLCLIMB_MIN_EFFECT;
  const noise =
    input.noiseFloor !== null && Number.isFinite(input.noiseFloor) ? input.noiseFloor : null;
  const control =
    input.attempts.find(
      (a) => a.armKind === "control" && a.status === "scored" && a.meanScore !== null,
    ) ?? null;
  const controlScore = control?.meanScore ?? null;
  const requiredDelta = noise === null ? null : noise + minEffect;

  const blocker =
    noise === null
      ? "noise floor was not measured, so no gain can be told from noise"
      : control === null
        ? "epoch has no scored control arm to compare against"
        : null;

  const rows = input.attempts.map((attempt) => {
    const deltaVsControl =
      attempt.meanScore !== null && controlScore !== null ? attempt.meanScore - controlScore : null;
    const deltaVsBase =
      attempt.meanScore !== null && input.baseMeanScore !== null
        ? attempt.meanScore - input.baseMeanScore
        : null;
    let reason: string;
    let clears = false;
    if (attempt.armKind !== "candidate") {
      reason = "paired control arm (not a contender)";
    } else if (blocker !== null) {
      reason = blocker;
    } else if (attempt.status !== "scored" || deltaVsControl === null) {
      reason = `not comparable (${attempt.status})`;
    } else {
      clears = deltaVsControl > noise! + EPSILON && deltaVsControl >= requiredDelta! - EPSILON;
      reason = clears
        ? `leads ${control!.armId} by ${fmt(deltaVsControl)}, clearing noise ${noise!.toFixed(4)} + minEffect ${minEffect.toFixed(4)}`
        : `delta vs control ${fmt(deltaVsControl)} did not clear noise ${noise!.toFixed(4)} + minEffect ${minEffect.toFixed(4)}`;
    }
    return { attempt, deltaVsControl, deltaVsBase, clears, reason };
  });

  const winner =
    rows
      .filter((row) => row.clears)
      .sort(
        (a, b) =>
          b.deltaVsControl! - a.deltaVsControl! ||
          a.attempt.costUsd - b.attempt.costUsd ||
          a.attempt.armId.localeCompare(b.attempt.armId),
      )[0] ?? null;

  const standings = rows.map((row): HillclimbArmStanding => ({
    armId: row.attempt.armId,
    armKind: row.attempt.armKind,
    meanScore: row.attempt.meanScore,
    deltaVsControl: row.deltaVsControl,
    deltaVsBase: row.deltaVsBase,
    decision:
      row.attempt.armKind !== "candidate" ? "control" : row === winner ? "kept" : "rejected",
    reason:
      row.clears && row !== winner
        ? `cleared the bar (${fmt(row.deltaVsControl!)}) but trailed ${winner!.attempt.armId}`
        : row.reason,
  }));

  return {
    epoch: input.epoch,
    controlArmId: control?.armId ?? null,
    controlScore,
    noiseFloor: noise,
    requiredDelta,
    winnerArmId: winner?.attempt.armId ?? null,
    standings,
    reason:
      blocker !== null
        ? `${blocker}; no candidate selected`
        : winner !== null
          ? `${winner.attempt.armId} ${winner.reason}`
          : `no candidate beat ${control!.armId} by more than noise ${noise!.toFixed(4)} + minEffect ${minEffect.toFixed(4)}`,
  };
};

export interface HillclimbHeldOutConfirmation {
  readonly confirmed: boolean;
  readonly baseScore: number | null;
  readonly winnerScore: number | null;
  readonly deltaVsBase: number | null;
  readonly reason: string;
}

/**
 * Held-out confirmation: the search winner and `base` are scored on cases the search never saw,
 * and the winner must strictly beat `base` there.
 */
export const confirmWinnerOnHeldOut = (input: {
  readonly baseAttempt: HillclimbScoredArmLike | null;
  readonly winnerAttempt: HillclimbScoredArmLike | null;
}): HillclimbHeldOutConfirmation => {
  const base = input.baseAttempt;
  const winner = input.winnerAttempt;
  const baseScore = base?.meanScore ?? null;
  const winnerScore = winner?.meanScore ?? null;
  if (
    base === null ||
    winner === null ||
    base.status !== "scored" ||
    winner.status !== "scored" ||
    baseScore === null ||
    winnerScore === null
  ) {
    return {
      confirmed: false,
      baseScore,
      winnerScore,
      deltaVsBase: null,
      reason: "unconfirmed: base or winner has no scored held-out run",
    };
  }
  const deltaVsBase = winnerScore - baseScore;
  const confirmed = deltaVsBase > EPSILON;
  return {
    confirmed,
    baseScore,
    winnerScore,
    deltaVsBase,
    reason: confirmed
      ? `confirmed on held-out: ${winner.armId} ${winnerScore.toFixed(4)} > base ${baseScore.toFixed(4)}`
      : `unconfirmed: held-out ${winner.armId} ${winnerScore.toFixed(4)} did not beat base ${baseScore.toFixed(4)}`,
  };
};

export interface HillclimbSplittableCase {
  readonly id: string;
  readonly split: "search" | "held_out";
  readonly metadata: Readonly<Record<string, string>>;
}

export interface HillclimbSplitBy {
  /** No value of these keys may appear in both splits (e.g. the source thread). */
  readonly disjoint: ReadonlyArray<string>;
  /** Every held-out value of these keys must also appear in the search set. */
  readonly stratify: ReadonlyArray<string>;
}

/** Refuses a case set whose held-out cases leak into, or are unrepresented by, the search set. */
export const checkHillclimbSplit = (
  search: ReadonlyArray<HillclimbSplittableCase>,
  heldOut: ReadonlyArray<HillclimbSplittableCase>,
  splitBy: HillclimbSplitBy,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } => {
  for (const key of [...splitBy.disjoint, ...splitBy.stratify]) {
    const missing = [...search, ...heldOut].find((c) => (c.metadata[key] ?? "") === "");
    if (missing !== undefined) {
      return { ok: false, reason: `case ${missing.id} has no "${key}" in its metadata` };
    }
  }
  for (const key of splitBy.disjoint) {
    const searched = new Set(search.map((c) => c.metadata[key]));
    const leak = heldOut.find((c) => searched.has(c.metadata[key]));
    if (leak !== undefined) {
      return {
        ok: false,
        reason: `${key} "${leak.metadata[key]}" of held-out case ${leak.id} is also in the search set`,
      };
    }
  }
  for (const key of splitBy.stratify) {
    const searched = new Set(search.map((c) => c.metadata[key]));
    const orphan = heldOut.find((c) => !searched.has(c.metadata[key]));
    if (orphan !== undefined) {
      return {
        ok: false,
        reason: `${key} "${orphan.metadata[key]}" of held-out case ${orphan.id} is in no search case`,
      };
    }
  }
  return { ok: true };
};

export interface HillclimbBudgetReservation {
  readonly label: string;
  readonly amountUsd: number;
}

/**
 * The spend cap. A call starts only when its worst-case cost fits under the cap together with
 * what is spent and what calls in flight have reserved; after it ends, its reservation becomes its
 * real cost. The caller must bound each call to that worst case (here, by capping output tokens).
 */
export class HillclimbBudgetGuard {
  readonly capUsd: number;
  private spent = 0;
  private readonly inFlight = new Set<HillclimbBudgetReservation>();
  private settled: Array<() => void> = [];

  constructor(capUsd: number) {
    this.capUsd = Math.max(0, capUsd);
  }

  get spentUsd(): number {
    return this.spent;
  }

  get remainingUsd(): number {
    let reserved = 0;
    for (const r of this.inFlight) reserved += r.amountUsd;
    return Math.max(0, this.capUsd - this.spent - reserved);
  }

  /**
   * Reserves `worstCaseUsd` for one call. When it does not fit but calls are in flight, waits for
   * one to settle and tries again, so a climb stops only when even an idle guard cannot afford it.
   */
  async reserve(label: string, worstCaseUsd: number): Promise<HillclimbBudgetReservation | null> {
    while (worstCaseUsd > this.remainingUsd + EPSILON) {
      if (this.inFlight.size === 0) return null;
      await new Promise<void>((resolve) => this.settled.push(resolve));
    }
    const reservation = { label, amountUsd: worstCaseUsd };
    this.inFlight.add(reservation);
    return reservation;
  }

  settle(reservation: HillclimbBudgetReservation, actualUsd: number): void {
    this.inFlight.delete(reservation);
    this.spent += Number.isFinite(actualUsd) ? Math.max(0, actualUsd) : 0;
    const waiting = this.settled;
    this.settled = [];
    for (const resolve of waiting) resolve();
  }
}

export interface HillclimbReplayResult {
  readonly climbId: string;
  readonly noiseFloor: number | null;
  readonly baseSearchScore: number | null;
  readonly epochSelections: ReadonlyArray<HillclimbEpochSelection>;
  readonly searchWinnerArmId: string | null;
  readonly heldOutConfirmation: HillclimbHeldOutConfirmation | null;
  readonly confirmedWinnerArmId: string | null;
  readonly totalCostUsd: number;
  readonly reproducesRecord: boolean;
  readonly mismatches: ReadonlyArray<string>;
}

/**
 * Recomputes the noise reading, every epoch's keep decision and the held-out confirmation from
 * the ledger alone, with no model call, and lists every recorded decision the replay disagrees with.
 * The threshold is the one the climb recorded unless `options.minEffect` overrides it.
 */
export const replayHillclimbLedger = (
  entries: ReadonlyArray<HillclimbLedgerEntry>,
  options?: { readonly minEffect?: number | undefined },
): HillclimbReplayResult => {
  const scored = (e: HillclimbLedgerEntry | null) => e !== null && e.status === "scored";
  const base = entries.find((e) => e.stage === "baseline" && e.armKind === "base") ?? null;
  const repeat = entries.find((e) => e.stage === "baseline" && e.armKind === "base-repeat") ?? null;
  const noiseFloor =
    scored(base) && scored(repeat)
      ? computeCaseDisagreementFromScores(base!.perCaseScores, repeat!.perCaseScores)
      : null;
  const baseSearchScore = base?.meanScore ?? null;
  const search = entries.filter((e) => e.stage === "search");
  const minEffect = options?.minEffect ?? search.find((e) => e.minEffect !== undefined)?.minEffect;

  const expected = new Map<HillclimbLedgerEntry, HillclimbDecision>();
  const epochSelections: HillclimbEpochSelection[] = [];
  let searchWinnerArmId: string | null = null;
  for (const epoch of [...new Set(search.map((e) => e.epoch))].sort((a, b) => a - b)) {
    const rows = search.filter((e) => e.epoch === epoch);
    const selection = selectEpochWinner({
      epoch,
      baseMeanScore: baseSearchScore,
      attempts: rows,
      noiseFloor,
      minEffect,
    });
    epochSelections.push(selection);
    if (selection.winnerArmId !== null) searchWinnerArmId = selection.winnerArmId;
    for (const row of rows) {
      expected.set(row, selection.standings.find((s) => s.armId === row.armId)!.decision);
    }
  }

  const heldBase = entries.find((e) => e.stage === "held_out" && e.armKind === "base") ?? null;
  const heldWinner =
    entries.find((e) => e.stage === "held_out" && e.armKind === "candidate") ?? null;
  const heldOutConfirmation =
    heldWinner === null
      ? null
      : confirmWinnerOnHeldOut({ baseAttempt: heldBase, winnerAttempt: heldWinner });
  if (heldWinner !== null) {
    expected.set(heldWinner, heldOutConfirmation!.confirmed ? "confirmed" : "unconfirmed");
  }

  const mismatches: string[] = [];
  if (heldWinner !== null && heldWinner.armId !== searchWinnerArmId) {
    mismatches.push(
      `held-out arm ${heldWinner.armId} is not the replayed search winner ${searchWinnerArmId ?? "(none)"}`,
    );
  }
  for (const row of entries) {
    const want: HillclimbDecision =
      row.status === "stopped"
        ? "stopped"
        : row.stage === "proposal"
          ? "proposed"
          : (expected.get(row) ?? "baseline");
    if (row.decision !== want) {
      mismatches.push(
        `${row.stage} ${row.armId} (epoch ${row.epoch}): recorded "${row.decision}", replayed "${want}"`,
      );
    }
  }

  return {
    climbId: entries[0]?.climbId ?? "unknown",
    noiseFloor,
    baseSearchScore,
    epochSelections,
    searchWinnerArmId,
    heldOutConfirmation,
    confirmedWinnerArmId:
      heldOutConfirmation?.confirmed === true && heldWinner?.armId === searchWinnerArmId
        ? searchWinnerArmId
        : null,
    totalCostUsd: entries.reduce((sum, e) => sum + Math.max(0, e.costUsd), 0),
    reproducesRecord: mismatches.length === 0,
    mismatches,
  };
};

export const serializeHillclimbLedgerJsonl = (
  entries: ReadonlyArray<HillclimbLedgerEntry>,
): string => entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");

export const parseHillclimbLedgerJsonl = (raw: string): ReadonlyArray<HillclimbLedgerEntry> =>
  raw
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as HillclimbLedgerEntry);

/** The `changePayload.kind` of an RSI proposal that carries a climb winner. */
export const HILLCLIMB_WINNER_PAYLOAD_KIND = "hillclimb_rules_winner";

/** The scores an RSI evaluation needs to rerun the keep rule and the held-out check. */
export interface HillclimbEvidence {
  readonly minEffect?: number | undefined;
  readonly base: Readonly<Record<string, number>>;
  readonly baseRepeat: Readonly<Record<string, number>>;
  readonly control: Readonly<Record<string, number>>;
  readonly candidate: Readonly<Record<string, number>>;
  readonly heldOutBase: Readonly<Record<string, number>>;
  readonly heldOutCandidate: Readonly<Record<string, number>>;
}

export interface HillclimbGateResult {
  readonly noiseFloor: number | null;
  readonly controlScore: number | null;
  readonly candidateScore: number | null;
  readonly deltaVsControl: number | null;
  readonly beatNoise: boolean;
  readonly heldOutConfirmed: boolean;
  readonly heldOutBaseScore: number | null;
  readonly heldOutWinnerScore: number | null;
  readonly passed: boolean;
  readonly reason: string;
}

const readScores = (raw: unknown): Readonly<Record<string, number>> => {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [caseId, value] of Object.entries(raw)) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1) {
      out[caseId] = value;
    }
  }
  return out;
};

/**
 * Reads climb evidence from a proposal payload of kind {@link HILLCLIMB_WINNER_PAYLOAD_KIND}, or
 * `undefined` for any other payload. Missing or malformed scores read as empty, which fails the gate.
 */
export const hillclimbEvidenceFromPayload = (
  payload: Readonly<Record<string, unknown>>,
): HillclimbEvidence | undefined => {
  if (payload["kind"] !== HILLCLIMB_WINNER_PAYLOAD_KIND) return undefined;
  const raw = payload["evidence"];
  const ev = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const minEffect = ev["minEffect"];
  return {
    ...(typeof minEffect === "number" && Number.isFinite(minEffect) && minEffect >= 0
      ? { minEffect }
      : {}),
    base: readScores(ev["base"]),
    baseRepeat: readScores(ev["baseRepeat"]),
    control: readScores(ev["control"]),
    candidate: readScores(ev["candidate"]),
    heldOutBase: readScores(ev["heldOutBase"]),
    heldOutCandidate: readScores(ev["heldOutCandidate"]),
  };
};

const arm = (
  armId: string,
  armKind: HillclimbArmKind,
  perCaseScores: Readonly<Record<string, number>>,
): HillclimbScoredArmLike => ({
  armId,
  armKind,
  status: "scored",
  perCaseScores,
  meanScore: meanOfPerCaseScores(perCaseScores),
  costUsd: 0,
});

const caseKey = (scores: Readonly<Record<string, number>>): string =>
  Object.keys(scores).sort().join("\n");

/**
 * Reruns the keep rule and the held-out check on recorded climb evidence. Every search arm must
 * have scored the same cases, both held-out arms the same cases, and the two sets must not overlap.
 */
export const evaluateHillclimbGate = (evidence: HillclimbEvidence): HillclimbGateResult => {
  const searchKey = caseKey(evidence.base);
  const heldKey = caseKey(evidence.heldOutBase);
  const paired =
    searchKey !== "" &&
    heldKey !== "" &&
    [evidence.baseRepeat, evidence.control, evidence.candidate].every(
      (scores) => caseKey(scores) === searchKey,
    ) &&
    caseKey(evidence.heldOutCandidate) === heldKey &&
    !Object.keys(evidence.heldOutBase).some((caseId) => Object.hasOwn(evidence.base, caseId));
  if (!paired) {
    return {
      noiseFloor: null,
      controlScore: null,
      candidateScore: null,
      deltaVsControl: null,
      beatNoise: false,
      heldOutConfirmed: false,
      heldOutBaseScore: null,
      heldOutWinnerScore: null,
      passed: false,
      reason:
        "evidence is not paired: arms scored different cases, or held-out cases overlap the search cases",
    };
  }
  const noiseFloor = computeCaseDisagreementFromScores(evidence.base, evidence.baseRepeat);
  const candidate = arm("candidate", "candidate", evidence.candidate);
  const selection = selectEpochWinner({
    epoch: 1,
    baseMeanScore: meanOfPerCaseScores(evidence.base),
    attempts: [arm("control", "control", evidence.control), candidate],
    noiseFloor,
    minEffect: evidence.minEffect,
  });
  const standing = selection.standings.find((s) => s.armId === "candidate");
  const beatNoise = selection.winnerArmId === "candidate";
  const heldOut = confirmWinnerOnHeldOut({
    baseAttempt: arm("base", "base", evidence.heldOutBase),
    winnerAttempt: arm("candidate", "candidate", evidence.heldOutCandidate),
  });
  return {
    noiseFloor,
    controlScore: selection.controlScore,
    candidateScore: candidate.meanScore,
    deltaVsControl: standing?.deltaVsControl ?? null,
    beatNoise,
    heldOutConfirmed: heldOut.confirmed,
    heldOutBaseScore: heldOut.baseScore,
    heldOutWinnerScore: heldOut.winnerScore,
    passed: beatNoise && heldOut.confirmed,
    reason: beatNoise ? heldOut.reason : (standing?.reason ?? selection.reason),
  };
};
