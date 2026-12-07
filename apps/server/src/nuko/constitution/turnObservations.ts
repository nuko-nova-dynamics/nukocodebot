import type { RunId, ThreadId } from "@t3tools/contracts";

import { maskSecretsIn } from "../memory/secrets.ts";

export interface PullRequestCheckObservation {
  readonly repo: string | null;
  readonly number: number | null;
  readonly state: "passing" | "pending" | "failing" | "unknown";
}

export interface TurnObservation {
  readonly toolName: string;
  readonly summary: string;
  readonly observedAtMs: number;
  readonly pullRequests?: ReadonlyArray<PullRequestCheckObservation> | undefined;
}

const MAX_OBSERVATION_RUNS = 200;
const MAX_OBSERVATIONS_PER_RUN = 32;
const MAX_OBSERVATION_SUMMARY_CHARS = 1_200;

const NUKO_OBSERVATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  "t3_thread_read",
  "t3_thread_list",
  "t3_bot_run",
  "t3_bot_linked_run",
  "t3_bot_linked_secret_run",
  "t3_bot_mcp_call",
  "t3_bot_nuko_status",
  "t3_bot_open_prs",
  "t3_bot_merge_check",
  "t3_bot_merge_recheck",
  "t3_bot_file_read",
  "t3_environment_read",
  "pull_request_read",
  "pull_request_get",
  "pull_request_list",
  "pull_request_checks",
  "ci_logs",
]);

const ZERO_RUNNING_RE =
  /\b(?:0\s+(?:of\s+\d+\s+)?(?:instabox\s+)?(?:boxes?|sandboxes?|workers?|instances?|shards?)(?:\s+(?:are\s+)?(?:running|active|online|available|ready|found))?(?!\s+(?:failed|failures?|errors?|errored|skipped|crashed|broken|remaining|left)\b)|0\s+running|no\s+(?:instabox\s+)?(?:boxes?|sandboxes?)(?:\s+(?:are\s+)?running)?(?!\s+(?:failed|failures?|errors?|errored|skipped|crashed|broken)\b))\b/iu;
const LOCAL_FALLBACK_RE =
  /\b(?:fell\s+back|fallback\s+to\s+local|running\s+locally|local\s+fallback|on\s+hopper\s+instead)\b/iu;
const FAILURE_RE =
  /\b(?:failed|failure|crashed|exit(?:ed)?\s+with\s+code\s+[1-9]\d*|exit\s*code\s*[=:]?\s*[1-9]\d*|timed\s+out|timedOut\s*=\s*true|error:)|"exitCode"\s*:\s*[1-9]\d*|"timedOut"\s*:\s*true/iu;

export const observationShowsExplicitFallback = (summary: string): boolean =>
  ZERO_RUNNING_RE.test(summary) || LOCAL_FALLBACK_RE.test(summary);

export const observationContradictsLiveClaim = (summary: string): boolean => {
  if (observationShowsExplicitFallback(summary)) return true;
  const withoutZeroFailures = summary
    .replace(/\b(?:0|no)\s+(?:[a-z]+\s+)?(?:failed|failures?|errors?|errored)\b/giu, "")
    .replace(/"(?:failed|failures?|errors?)"\s*:\s*(?:\[\s*\]|0|false|null)/giu, "");
  return FAILURE_RE.test(withoutZeroFailures);
};

// Bounded turn-local observation store keyed by `${threadId}:${runId}` (masked against secrets).
const turnObservations = new Map<string, Array<TurnObservation>>();

const asRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;

const unwrapPayload = (output: unknown): Readonly<Record<string, unknown>> | undefined => {
  const outer = asRecord(output);
  if (outer === undefined) return undefined;
  return asRecord(outer.structuredContent) ?? outer;
};

const PR_URL_REPO_NUM_RE =
  /https?:\/\/[^/\s]+\/(?:([a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+)\/-\/merge_requests\/(\d+)|([a-z0-9_.-]+\/[a-z0-9_.-]+)\/(?:pull|pull-requests)\/(\d+)|([a-z0-9_.-]+\/[a-z0-9_.-]+\/_git\/[a-z0-9_.-]+)\/pullrequest\/(\d+))\b/iu;

const repoFrom = (repoVal: unknown, urlVal: unknown): string | null => {
  if (typeof repoVal === "string" && repoVal.trim() !== "") {
    return repoVal.trim().toLowerCase();
  }
  if (typeof urlVal === "string") {
    const match = PR_URL_REPO_NUM_RE.exec(urlVal);
    const repo = match?.[1] ?? match?.[3] ?? match?.[5];
    if (repo !== undefined) return repo.toLowerCase();
  }
  return null;
};

const prNumberFrom = (numberVal: unknown, urlVal: unknown): number | null => {
  if (typeof numberVal === "number" && Number.isInteger(numberVal) && numberVal > 0) {
    return numberVal;
  }
  if (typeof urlVal === "string") {
    const match = PR_URL_REPO_NUM_RE.exec(urlVal);
    const numStr = match?.[2] ?? match?.[4] ?? match?.[6];
    if (numStr !== undefined) {
      const parsed = Number.parseInt(numStr, 10);
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
  }
  return null;
};

const stateFromChecksObject = (
  checks: Readonly<Record<string, unknown>>,
): PullRequestCheckObservation["state"] => {
  if (Array.isArray(checks.failed) && checks.failed.length > 0) return "failing";
  if (typeof checks.failed === "number" && checks.failed > 0) return "failing";
  if ((typeof checks.pending === "number" && checks.pending > 0) || checks.incomplete === true) {
    return "pending";
  }
  if (typeof checks.passed === "number" && checks.passed > 0) return "passing";
  return "unknown";
};

const stateFromChecksString = (value: unknown): PullRequestCheckObservation["state"] => {
  if (typeof value !== "string") return "unknown";
  const lower = value.toLowerCase();
  if (lower === "passing" || lower === "passed" || lower === "success" || lower === "green") {
    return "passing";
  }
  if (lower === "failing" || lower === "failed" || lower === "failure" || lower === "error") {
    return "failing";
  }
  if (lower === "pending" || lower === "in_progress" || lower === "running" || lower === "queued") {
    return "pending";
  }
  return "unknown";
};

const extractPullRequestObservations = (
  toolName: string,
  output: unknown,
): ReadonlyArray<PullRequestCheckObservation> | undefined => {
  const payload = unwrapPayload(output);
  if (payload === undefined) return undefined;

  if (toolName === "pull_request_read" || toolName === "pull_request_get") {
    const checks = asRecord(payload.checks);
    const state =
      checks !== undefined
        ? stateFromChecksObject(checks)
        : stateFromChecksString(payload.checksState);
    return [
      {
        repo: repoFrom(payload.repository ?? payload.repo, payload.url),
        number: prNumberFrom(payload.number, payload.url),
        state,
      },
    ];
  }

  if (toolName === "pull_request_list" || toolName === "t3_bot_open_prs") {
    if (!Array.isArray(payload.pullRequests)) return undefined;
    const entries: Array<PullRequestCheckObservation> = [];
    for (const rawEntry of payload.pullRequests) {
      const entry = asRecord(rawEntry);
      if (entry === undefined) continue;
      const checks = asRecord(entry.checks);
      let state: PullRequestCheckObservation["state"] =
        checks !== undefined
          ? stateFromChecksObject(checks)
          : stateFromChecksString(entry.checksState);
      if (state === "unknown" && toolName === "t3_bot_open_prs") {
        // "ready" can mean no checks exist; never treat it as proof of passing CI.
        if (entry.state === "working") state = "pending";
        else if (entry.state === "blocked") state = "failing";
        else continue;
      }
      entries.push({
        repo: repoFrom(entry.repository ?? entry.repo, entry.url),
        number: prNumberFrom(entry.number, entry.url),
        state,
      });
    }
    return entries;
  }

  if (toolName === "t3_bot_merge_check") {
    const pr = asRecord(payload.pullRequest);
    const repo = repoFrom(pr?.repository ?? pr?.repo, pr?.url);
    const number = prNumberFrom(pr?.number, pr?.url);
    const checks = asRecord(payload.checks);
    if (checks !== undefined) return [{ repo, number, state: stateFromChecksObject(checks) }];
    const reasons = Array.isArray(payload.reasons)
      ? payload.reasons.filter((r): r is string => typeof r === "string").join(" ")
      : "";
    if (/\b(?:fail|failed|failing|error|red)\b/iu.test(reasons)) {
      return [{ repo, number, state: "failing" }];
    }
    if (/\b(?:pending|running|in.progress|waiting)\b/iu.test(reasons)) {
      return [{ repo, number, state: "pending" }];
    }
    // autoMerge=true can be satisfied by local proof without CI checks; emit no CI proof.
    return [];
  }

  return undefined;
};

const structuredStatusPrefix = (output: unknown): string => {
  const outer = asRecord(output);
  if (outer === undefined) return "";
  const inner = asRecord(outer.structuredContent);
  const flags: Array<string> = [];
  if (outer.timedOut === true || inner?.timedOut === true) flags.push("timedOut=true");
  const exitCode = typeof inner?.exitCode === "number" ? inner.exitCode : outer.exitCode;
  if (typeof exitCode === "number" && exitCode !== 0) flags.push(`exitCode=${exitCode}`);
  if (
    outer.isError === true ||
    inner?.isError === true ||
    outer.ok === false ||
    inner?.ok === false
  ) {
    flags.push("error: tool failed");
  }
  return flags.length === 0 ? "" : `${flags.join(" ")} `;
};

const summarizeToolOutput = (output: unknown): string => {
  const prefix = structuredStatusPrefix(output);
  let raw = "";
  if (typeof output === "string") raw = output;
  else if (output !== null && output !== undefined) {
    try {
      raw = JSON.stringify(output);
    } catch {
      raw = String(output);
    }
  }
  const masked = `${prefix}${maskSecretsIn(raw).text.replace(/\s+/gu, " ").trim()}`.trim();
  return masked.length <= MAX_OBSERVATION_SUMMARY_CHARS
    ? masked
    : masked.slice(0, MAX_OBSERVATION_SUMMARY_CHARS);
};

export const recordTurnObservation = (
  threadId: ThreadId,
  runId: RunId,
  toolName: string,
  output: unknown,
  observedAtMs: number,
): void => {
  if (!NUKO_OBSERVATION_TOOL_NAMES.has(toolName)) return;
  const summary = summarizeToolOutput(output);
  if (summary === "") return;
  const pullRequests = extractPullRequestObservations(toolName, output);
  const key = `${threadId}:${runId}`;
  let list = turnObservations.get(key);
  if (list === undefined) {
    if (turnObservations.size >= MAX_OBSERVATION_RUNS) {
      const oldest = turnObservations.keys().next().value;
      if (oldest !== undefined) turnObservations.delete(oldest);
    }
    list = [];
    turnObservations.set(key, list);
  }
  if (list.length >= MAX_OBSERVATIONS_PER_RUN) list.shift();
  list.push(
    pullRequests === undefined
      ? { toolName, summary, observedAtMs }
      : { toolName, summary, observedAtMs, pullRequests },
  );
};

export const getTurnObservations = (
  threadId: ThreadId,
  runId: RunId,
): ReadonlyArray<TurnObservation> => turnObservations.get(`${threadId}:${runId}`) ?? [];

export const clearTurnObservationsForTest = (): void => {
  turnObservations.clear();
};
