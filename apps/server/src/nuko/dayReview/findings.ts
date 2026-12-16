import { maskSecretsIn } from "../memory/secrets.ts";
import { findingFingerprint } from "./model.ts";
import { findUtcTime } from "./time.ts";
import type {
  DayReviewCollection,
  DayReviewFinding,
  DayReviewMachine,
  DayReviewSeverity,
  DayReviewThread,
  DayReviewWorkerThread,
} from "./types.ts";

/** A routine run still launching or running this long after it started is stuck. */
const STUCK_RUN_MS = 3 * 60 * 60_000;
const FINISHED_STATUSES = new Set(["completed", "failed", "interrupted", "cancelled"]);

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;

const make = (
  kind: string,
  severity: DayReviewSeverity,
  machine: string,
  thread: Pick<DayReviewThread, "threadId" | "title"> | null,
  evidence: string,
  suggestedAction: string,
): DayReviewFinding => ({
  kind,
  severity,
  machine,
  threadId: thread?.threadId ?? null,
  threadTitle: thread?.title ?? null,
  evidence: clip(maskSecretsIn(evidence).text, 300),
  suggestedAction,
  source: "mechanical",
  fingerprint: findingFingerprint(kind, machine, thread?.threadId ?? null),
});

// The brief asked for a PR: "open a PR", "file the pull request", "merge it", file-and-babysit.
const CODE_WORK =
  /\b(?:(?:open|file|create|raise|land|merge|ship)\s+(?:a |the |your |it as a )?(?:PR|pull request)|file-(?:and-babysit|pr)|commit and push|push (?:a|the|your) branch)\b/iu;

/** Unsettled routine and heartbeat runs, one finding per routine instead of one per run. */
const unsettledRoutineFindings = (
  machine: string,
  threads: ReadonlyArray<DayReviewThread>,
): Array<DayReviewFinding> => {
  const byRoutine = new Map<string, Array<DayReviewThread>>();
  for (const thread of threads) {
    if (thread.isBot || thread.launchedBy !== "routine" || thread.settled || !finished(thread)) {
      continue;
    }
    byRoutine.set(thread.title, [...(byRoutine.get(thread.title) ?? []), thread]);
  }
  return [...byRoutine.values()].map((runs) =>
    make(
      "unsettled_thread",
      1,
      machine,
      runs[0]!,
      `${runs.length} finished run${runs.length === 1 ? "" : "s"} of "${runs[0]!.title}" not settled by ${runs[0]!.launcherBotName ?? "its Bot"}.`,
      "Settle each run with t3_thread_organize when its result is read.",
    ),
  );
};

const finished = (thread: DayReviewThread) =>
  thread.runStatus !== null && FINISHED_STATUSES.has(thread.runStatus);

/**
 * Model and effort rules the owner wrote down, read from the Bot's standing rules text. Each
 * rule applies only when the text states it, so a Bot with other rules gets no such finding.
 */
export interface ModelRules {
  readonly neverMax: boolean;
  readonly xhighOnlyEscalation: boolean;
  readonly highMinimum: boolean;
  readonly fableRestricted: boolean;
}

const readModelRules = (standingRules: string): ModelRules => {
  const text = standingRules.toLowerCase();
  return {
    neverMax: /never (?:use )?max\b|skip using max|never request max/u.test(text),
    xhighOnlyEscalation: /xhigh only|x-?high only|extra high only/u.test(text),
    highMinimum: /start(?:s)? at high|high (?:is|it'?s) the bare minimum|bare minimum/u.test(text),
    fableRestricted: /fable[^.\n]*only/u.test(text),
  };
};

type ModelRuleThread = Pick<
  DayReviewThread,
  "threadId" | "title" | "isBot" | "launchedBy" | "instanceId" | "model" | "effort"
>;

const modelRuleFindings = (
  machine: string,
  thread: ModelRuleThread,
  rules: ModelRules,
): Array<DayReviewFinding> => {
  if (thread.isBot || thread.launchedBy !== "bot") return [];
  const effort = thread.effort?.toLowerCase() ?? null;
  const model = thread.model?.toLowerCase() ?? "";
  const out: Array<DayReviewFinding> = [];
  const where = `${thread.model ?? "unknown model"}${effort === null ? "" : ` at ${effort}`}`;
  // The effort rules are about Claude workers (Opus); Codex and OpenCode models keep their own
  // levels, such as Codex reviews at xhigh or a deliberate Flash run at low.
  const claude =
    /claude/iu.test(thread.instanceId ?? "") || /claude|opus|sonnet|haiku|fable/iu.test(model);
  if (!claude) return out;
  if (rules.neverMax && effort === "max") {
    out.push(
      make(
        "wrong_model_or_effort",
        2,
        machine,
        thread,
        `Worker ran ${where}; the rules say never max.`,
        "Relaunch such work at high.",
      ),
    );
  } else if (rules.xhighOnlyEscalation && effort === "xhigh") {
    out.push(
      make(
        "wrong_model_or_effort",
        1,
        machine,
        thread,
        `Worker ran ${where}; the rules allow xhigh only as an escalation.`,
        "Check this was an escalation after high made no progress.",
      ),
    );
  } else if (
    rules.highMinimum &&
    (effort === "low" || effort === "medium" || effort === "minimal")
  ) {
    out.push(
      make(
        "wrong_model_or_effort",
        1,
        machine,
        thread,
        `Worker ran ${where}; the rules start workers at high.`,
        "Start new workers at high unless the task is trivial.",
      ),
    );
  }
  if (rules.fableRestricted && model.includes("fable")) {
    out.push(
      make(
        "wrong_model_or_effort",
        2,
        machine,
        thread,
        `Worker ran on ${thread.model}; the rules keep Fable for the hardest tasks after Opus failed.`,
        "Confirm Opus was tried first; otherwise launch on Opus.",
      ),
    );
  }
  return out;
};

const threadFindings = (
  machine: string,
  thread: DayReviewThread,
  rules: ModelRules,
): Array<DayReviewFinding> => {
  const out: Array<DayReviewFinding> = [];
  if (!thread.isBot && thread.runStatus === "completed" && !thread.isCodexReview) {
    const open = thread.pullRequests.filter((pr) => pr.state === "open");
    if (thread.pullRequests.length === 0) {
      // Only a Bot's worker whose brief or report is about a code change is expected to end in
      // a PR; research, reports and checks are not.
      if (thread.launchedBy === "bot" && CODE_WORK.test(thread.brief)) {
        out.push(
          make(
            "no_merged_pr",
            1,
            machine,
            thread,
            "Finished worker has no linked pull request.",
            "Check whether the work needed a PR, or link the one it opened.",
          ),
        );
      }
    } else if (thread.pullRequests.every((pr) => pr.state === "closed")) {
      out.push(
        make(
          "no_merged_pr",
          2,
          machine,
          thread,
          `Its pull requests were closed without a merge: ${thread.pullRequests.map((pr) => pr.url).join(", ")}.`,
          "Check whether the work was dropped on purpose.",
        ),
      );
    } else {
      for (const pr of open) {
        out.push(
          make(
            pr.watched ? "pr_left_open" : "pr_open_unwatched",
            pr.watched ? 1 : 2,
            machine,
            thread,
            `${pr.url} is still open${pr.watched ? "" : " and nobody watches it"}.`,
            pr.watched ? "Land or close it." : "Watch it (babysit) or close it.",
          ),
        );
      }
    }
  }
  // A Bot settles its workers and its own routine and heartbeat runs.
  if (!thread.isBot && finished(thread) && !thread.settled && thread.launchedBy === "bot") {
    out.push(
      make(
        "unsettled_thread",
        1,
        machine,
        thread,
        `Finished ${thread.runStatus} but not settled by ${thread.launcherBotName ?? "the Bot that started it"}.`,
        "Settle it with t3_thread_organize.",
      ),
    );
  }
  for (const [label, text] of [
    ["brief", thread.brief],
    ["report", thread.finalReport],
  ] as const) {
    // A routine's brief is often a machine payload (webhook JSON, mail events) with raw timestamps.
    if (label === "brief" && (thread.launchedBy === "routine" || /^\s*[[{]/u.test(text))) continue;
    const utc = findUtcTime(text);
    if (utc !== null) {
      out.push(
        make(
          `utc_time_in_${label}`,
          1,
          machine,
          thread,
          `The ${label} shows "${utc}".`,
          "Give times in Miami time (ET).",
        ),
      );
    }
  }
  out.push(...modelRuleFindings(machine, thread, rules));
  return out;
};

const routineFindings = (machine: DayReviewMachine, nowMs: number): Array<DayReviewFinding> =>
  machine.routineRuns.flatMap((run) => {
    const thread = { threadId: run.threadId ?? run.taskId, title: run.title };
    if (run.resultKind === "failed" || run.state === "abandoned") {
      return [
        make(
          "routine_failed",
          2,
          machine.machine,
          thread,
          `Routine "${run.title}" (${run.kind}) ${run.state === "abandoned" ? "was abandoned" : "failed"}${run.skipReason === null ? "" : `: ${run.skipReason}`}.`,
          "Read the run and fix or pause the routine.",
        ),
      ];
    }
    if (
      (run.state === "launching" || run.state === "running") &&
      nowMs - Date.parse(run.startedAt) > STUCK_RUN_MS
    ) {
      return [
        make(
          "routine_stuck",
          2,
          machine.machine,
          thread,
          `Routine "${run.title}" (${run.kind}) has been ${run.state} for over 3 hours.`,
          "Check the worker; stop it if it is stuck.",
        ),
      ];
    }
    return [];
  });

export const botStandingRuleFindings = (
  workers: ReadonlyArray<DayReviewWorkerThread>,
  standingRules: string,
): ReadonlyArray<DayReviewFinding> => {
  if (standingRules.trim() === "") return [];
  const rules = readModelRules(standingRules);
  return workers.flatMap((worker) => modelRuleFindings(worker.machine, worker, rules));
};

/** Every finding computed in code, before any model call. */
export const mechanicalFindings = (
  collection: DayReviewCollection,
  standingRules: string,
  nowMs: number,
): ReadonlyArray<DayReviewFinding> => {
  const rules = readModelRules(standingRules);
  const out: Array<DayReviewFinding> = [];
  if (collection.previousFailure !== null) {
    out.push(
      make(
        "previous_day_review_failed",
        2,
        "this machine",
        null,
        `The previous day review did not finish: ${collection.previousFailure}`,
        "Check the day review's model settings and provider sign-in.",
      ),
    );
  }
  for (const machine of collection.machines) {
    if (!machine.reachable) {
      out.push(
        make(
          "machine_unreachable",
          2,
          machine.machine,
          null,
          `${machine.machine} did not answer${machine.error === null ? "" : `: ${machine.error}`}; it was not reviewed.`,
          "Check the machine is on and linked.",
        ),
      );
      continue;
    }
    for (const thread of machine.threads)
      out.push(...threadFindings(machine.machine, thread, rules));
    out.push(...unsettledRoutineFindings(machine.machine, machine.threads));
    out.push(...routineFindings(machine, nowMs));
    for (const leftover of machine.leftovers) {
      const thread = machine.threads.find((candidate) => candidate.threadId === leftover.threadId);
      out.push(
        make(
          "left_running",
          2,
          machine.machine,
          thread ?? { threadId: leftover.threadId, title: leftover.threadId },
          `${leftover.source} still running after the worker ended: ${leftover.detail}`,
          "Close it if nothing needs it.",
        ),
      );
    }
  }
  return out;
};
