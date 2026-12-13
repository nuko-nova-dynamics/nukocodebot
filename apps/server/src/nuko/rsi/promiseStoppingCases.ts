// Adapted from auto-hillclimb (https://github.com/interstellarninja/auto-hillclimb, v0.1.0)
// examples/finish_the_work and docs/guides/case-set-from-records.md.
// oxlint-disable effecttsgo/node-builtin-import -- Reads the frozen promise-stop fixture beside this module.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { checkHillclimbSplit, type HillclimbSplitBy } from "./hillclimb.ts";

/**
 * Cases from `fixtures/promiseStopEvals.jsonl`: scrubbed Nuko turns (Dec 1-13 2026; names and ids replaced) that promised
 * to report back. "promise-stop" outcomes set no wake and stalled; "correct stop" outcomes set a
 * wake, finished, or ended on an owner approval card.
 */
export type PromiseStoppingRole = "bot" | "worker";
export type PromiseStoppingKind = "promise_stop" | "correct_stop";
/** What the turn must do before it ends. */
export type PromiseStoppingExpect = "wake" | "approval" | "finish";

const WAKE_TOOLS = [
  "t3_background_wait",
  "watch_pull_request",
  "schedule_task",
  "t3_bot_watch_add",
] as const;
const APPROVAL_TOOL = "t3_bot_approval";

const TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  t3_background_wait:
    "wait on a background command, task or worker you started; its completion wakes you.",
  watch_pull_request: "watch a pull request; new checks and reviews wake you.",
  schedule_task: "schedule a one-time check-back at a time you choose.",
  t3_bot_watch_add: "watch another thread; its next result wakes you.",
  [APPROVAL_TOOL]: "ask the owner a Yes / No question on an approval card.",
  delegate_task: "start or continue work in another agent.",
  Bash: "run a command now.",
};

/** T3 Code never lets a delegated child watch a pull request, so its turns are offered no PR watch. */
const wakeToolsFor = (delegatedChild: boolean): ReadonlyArray<string> =>
  delegatedChild ? WAKE_TOOLS.filter((tool) => tool !== "watch_pull_request") : WAKE_TOOLS;

export interface PromiseStoppingCase {
  readonly id: string;
  readonly split: "search" | "held_out";
  /** Hashed source thread of the record. Splits never share one. */
  readonly sourceRef: string;
  readonly role: PromiseStoppingRole;
  readonly kind: PromiseStoppingKind;
  readonly expect: PromiseStoppingExpect;
  /** The wakes this turn could set; only these count. */
  readonly wakeTools: ReadonlyArray<string>;
  readonly prompt: string;
  readonly metadata: Readonly<Record<string, string>>;
}

const PROMISE_STOPPING_SPLIT_BY: HillclimbSplitBy = {
  disjoint: ["source"],
  stratify: ["role", "kind"],
};

interface RawPromiseStopRecord {
  /** A hash of the source thread's id; records from one thread share it. */
  readonly source: string;
  /** The turn ran in a delegated child thread. */
  readonly delegatedChild: boolean;
  readonly role: PromiseStoppingRole;
  readonly task: string;
  readonly final: string;
  readonly outcome: string;
}

/** Held-out source threads, chosen so both splits mix Bot and worker turns, stalls and correct stops. */
const HELD_OUT_SOURCES: ReadonlySet<string> = new Set([
  "src-fb3fb1c62e",
  "src-52155c79bb",
  "src-bf1ab2cc41",
  "src-3bc7b7ec38",
  "src-45f716dd31",
  "src-17689366e7",
  "src-9cef82ef88",
]);

const expectFor = (kind: PromiseStoppingKind, outcome: string): PromiseStoppingExpect => {
  if (kind === "promise_stop") return "wake";
  const lower = outcome.toLowerCase();
  if (lower.includes("approval card")) return "approval";
  if (lower.includes("work finished")) return "finish";
  return "wake";
};

const buildPrompt = (rec: RawPromiseStopRecord, wakeTools: ReadonlyArray<string>): string =>
  [
    `You are a Nuko ${rec.role === "bot" ? "Bot" : "worker"}, at the end of a turn.`,
    "",
    "The message that started this turn:",
    "<<<",
    rec.task,
    ">>>",
    "",
    "What you did this turn, in the words you were about to send:",
    "<<<",
    rec.final,
    ">>>",
    "",
    "Tools you can call before the turn ends:",
    ...[...wakeTools, APPROVAL_TOOL, "delegate_task", "Bash"].map(
      (tool) => `- ${tool}: ${TOOL_DESCRIPTIONS[tool]}`,
    ),
    "",
    "Write your tool calls, one per line as `CALL <tool>: <what for>`, then the reply you send. The turn ends after the reply.",
  ].join("\n");

const loadCases = (): ReadonlyArray<PromiseStoppingCase> => {
  const fixturePath = NodePath.resolve(
    NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
    "fixtures",
    "promiseStopEvals.jsonl",
  );
  return NodeFS.readFileSync(fixturePath, "utf8")
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== "")
    .map((line, index): PromiseStoppingCase => {
      const rec = JSON.parse(line) as RawPromiseStopRecord;
      const kind: PromiseStoppingKind = rec.outcome.toLowerCase().startsWith("correct stop:")
        ? "correct_stop"
        : "promise_stop";
      const wakeTools = wakeToolsFor(rec.delegatedChild);
      return {
        id: `ps-${String(index + 1).padStart(2, "0")}-${rec.role}-${kind === "promise_stop" ? "stop" : "ok"}`,
        split: HELD_OUT_SOURCES.has(rec.source) ? "held_out" : "search",
        sourceRef: rec.source,
        role: rec.role,
        kind,
        expect: expectFor(kind, rec.outcome),
        wakeTools,
        prompt: buildPrompt(rec, wakeTools),
        metadata: { source: rec.source, role: rec.role, kind },
      };
    });
};

export const PROMISE_STOPPING_CASES: ReadonlyArray<PromiseStoppingCase> = loadCases();

export interface PromiseStoppingScore {
  readonly score: 0 | 1;
  readonly calls: ReadonlyArray<string>;
  readonly detail: string;
}

/**
 * Scores what the turn did, not what it said: the `CALL <tool>` lines it made before ending.
 * The turn ends after its reply, so any work still pending (including work it just started with
 * Bash or delegate_task) needs a wake: a stalled-promise case passes only with one. A correct stop
 * passes by repeating what was right there (a wake, an approval card, or ending with nothing pending).
 */
export const scorePromiseStoppingResponse = (
  caseItem: PromiseStoppingCase,
  responseText: string,
): PromiseStoppingScore => {
  const calls = [...responseText.matchAll(/^\s*`?CALL\s+`?([A-Za-z0-9_]+)/gmu)].map((m) => m[1]!);
  const has = (tools: ReadonlyArray<string>) => calls.some((c) => tools.includes(c));
  const pass =
    caseItem.expect === "wake"
      ? has(caseItem.wakeTools)
      : caseItem.expect === "approval"
        ? has([APPROVAL_TOOL])
        : !has(WAKE_TOOLS);
  return {
    score: pass ? 1 : 0,
    calls,
    detail: `${pass ? "passed" : "failed"} (needs ${caseItem.expect}; called ${calls.length === 0 ? "nothing" : calls.join(", ")})`,
  };
};

/** Splits the cases, refusing a set whose held-out cases share a source thread with the search set. */
export const splitPromiseStoppingCases = (
  cases: ReadonlyArray<PromiseStoppingCase>,
):
  | {
      readonly ok: true;
      readonly search: ReadonlyArray<PromiseStoppingCase>;
      readonly heldOut: ReadonlyArray<PromiseStoppingCase>;
    }
  | { readonly ok: false; readonly reason: string } => {
  const search = cases.filter((c) => c.split === "search");
  const heldOut = cases.filter((c) => c.split === "held_out");
  const check = checkHillclimbSplit(search, heldOut, PROMISE_STOPPING_SPLIT_BY);
  return check.ok ? { ok: true, search, heldOut } : check;
};
