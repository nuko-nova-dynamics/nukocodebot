import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { sourceControlDefinitions } from "../../sourceControl/sourceControlDefinitions.ts";
import { normalizeThreadPullRequestKey } from "../../sourceControl/threadPullRequests.ts";
import { ownMachineNames } from "../machineNames.ts";
import { maskSecretsIn } from "../memory/secrets.ts";

export interface PullRequestCheckObservation {
  readonly host: string | null;
  readonly repo: string | null;
  readonly number: number | null;
  readonly state: "passing" | "pending" | "failing" | "unknown";
}

export interface MergeGateObservation {
  readonly host: string | null;
  readonly repo: string | null;
  readonly number: number | null;
  readonly outcome:
    | "auto_merge"
    | "fix_first"
    | "unreadable"
    | "waits_for_owner"
    | "recheck_unsafe";
}

export interface TurnObservation {
  readonly toolName: string;
  readonly summary: string;
  readonly observedAtMs: number;
  readonly pullRequests?: ReadonlyArray<PullRequestCheckObservation> | undefined;
  readonly mergeGate?: MergeGateObservation | undefined;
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
  /\b(?:fell\s+back|fallback\s+to\s+local|running\s+locally|local\s+fallback)\b/iu;
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** "on <machine> instead" names one of the owner's machines, such as a linked one, not a box. */
const ranOnOtherMachine = (summary: string): boolean => {
  for (const name of ownMachineNames()) {
    const label = name.split(" ").map(escapeRegExp).join("\\s+");
    const onLabelInstead = new RegExp(
      `(?<![\\p{L}\\p{N}])on\\s+(?:the\\s+)?${label}\\s+instead(?![\\p{L}\\p{N}])`,
      "iu",
    );
    if (onLabelInstead.test(summary)) return true;
  }
  return false;
};
const FAILURE_RE =
  /\b(?:failed|failure|crashed|exit(?:ed)?\s+with\s+code\s+[1-9]\d*|exit\s*code\s*[=:]?\s*[1-9]\d*|timed\s+out|timedOut\s*=\s*true|error:)|"exitCode"\s*:\s*[1-9]\d*|"timedOut"\s*:\s*true/iu;

export const observationShowsExplicitFallback = (summary: string): boolean =>
  ZERO_RUNNING_RE.test(summary) || LOCAL_FALLBACK_RE.test(summary) || ranOnOtherMachine(summary);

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

const FALLBACK_PR_URL_RE =
  /^https?:\/\/([^/\s?#]+)\/([^\s?#]+?)\/(?:-\/merge_requests|pull|pull-requests|pullrequest)\/(\d+)(?:[/?#].*)?$/iu;

export const parseCanonicalPullRequestUrl = (
  rawUrl: string,
): { readonly host: string; readonly repo: string; readonly number: number } | null => {
  const trimmed = rawUrl.trim().replace(/^_+|[.,;:!?)}\]*`~_]+$/gu, "");
  if (trimmed === "") return null;
  const withScheme = /^https?:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsedUrl = URL.parse(withScheme);
  const explicitPort = parsedUrl !== null && parsedUrl.port !== "" ? parsedUrl.port : null;
  const withExplicitPort = (canonicalHost: string): string => {
    const lower = canonicalHost.toLowerCase();
    if (explicitPort === null) return lower;
    const stripped = URL.parse(`https://${lower}`)?.hostname.toLowerCase() ?? lower;
    return `${stripped}:${explicitPort}`;
  };
  const parsed = sourceControlDefinitions.parseChangeRequestUrl(withScheme)?.link;
  if (parsed !== undefined) {
    const authority =
      explicitPort !== null && parsedUrl !== null ? parsedUrl.host.toLowerCase() : undefined;
    const key = normalizeThreadPullRequestKey(
      authority === undefined ? parsed : { ...parsed, authority },
    );
    return {
      host: withExplicitPort(key.host),
      repo: key.repository.toLowerCase(),
      number: key.number,
    };
  }
  const fallback = FALLBACK_PR_URL_RE.exec(withScheme);
  if (fallback === null) return null;
  const host = fallback[1]?.toLowerCase() ?? "";
  const rawRepo = fallback[2] ?? "";
  const parsedNum = Number.parseInt(fallback[3] ?? "", 10);
  if (host === "" || rawRepo === "" || !Number.isInteger(parsedNum) || parsedNum <= 0) {
    return null;
  }
  let decodedRepo = rawRepo;
  try {
    decodedRepo = rawRepo
      .split("/")
      .map((segment) => decodeURIComponent(segment))
      .join("/");
  } catch {
    decodedRepo = rawRepo;
  }
  const key = normalizeThreadPullRequestKey({
    host,
    repository: decodedRepo,
    number: parsedNum,
  });
  return {
    host: withExplicitPort(key.host),
    repo: key.repository.toLowerCase(),
    number: key.number,
  };
};

const parsePrIdentity = (input: {
  readonly host?: unknown;
  readonly repo?: unknown;
  readonly number?: unknown;
  readonly url?: unknown;
}): {
  readonly host: string | null;
  readonly repo: string | null;
  readonly number: number | null;
} => {
  if (typeof input.url === "string") {
    const fromUrl = parseCanonicalPullRequestUrl(input.url);
    if (fromUrl !== null) return fromUrl;
  }
  const host =
    typeof input.host === "string" && input.host.trim() !== ""
      ? input.host.trim().toLowerCase()
      : null;
  const repo =
    typeof input.repo === "string" && input.repo.trim() !== ""
      ? input.repo.trim().toLowerCase()
      : null;
  const number =
    typeof input.number === "number" && Number.isInteger(input.number) && input.number > 0
      ? input.number
      : null;
  if (host !== null && repo !== null && number !== null) {
    const parsedHost = URL.parse(`https://${host}`);
    const port = parsedHost !== null && parsedHost.port !== "" ? parsedHost.port : undefined;
    const key = normalizeThreadPullRequestKey({
      host,
      ...(port !== undefined ? { authority: host } : {}),
      repository: repo,
      number,
    });
    const canonicalHost = key.host.toLowerCase();
    const baseHost = URL.parse(`https://${canonicalHost}`)?.hostname.toLowerCase() ?? canonicalHost;
    return {
      host: port !== undefined ? `${baseHost}:${port}` : canonicalHost,
      repo: key.repository.toLowerCase(),
      number: key.number,
    };
  }
  return { host, repo, number };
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
        ...parsePrIdentity({
          host: payload.host,
          repo: payload.repository ?? payload.repo,
          number: payload.number,
          url: payload.url,
        }),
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
        // Only treat check/CI reasons as CI state; ignore draft, merge conflicts, review requests, and "ready".
        const why = typeof entry.why === "string" ? entry.why : "";
        const aboutChecks = /\b(?:check|ci\b|workflow|build|test)/iu.test(why);
        if (entry.state === "working" && aboutChecks) state = "pending";
        else if (entry.state === "blocked" && aboutChecks) state = "failing";
        else continue;
      }
      entries.push({
        ...parsePrIdentity({
          host: entry.host,
          repo: entry.repository ?? entry.repo,
          number: entry.number,
          url: entry.url,
        }),
        state,
      });
    }
    return entries;
  }

  if (toolName === "t3_bot_merge_check") {
    const pr = asRecord(payload.pullRequest);
    const identity = parsePrIdentity({
      host: pr?.host,
      repo: pr?.repository ?? pr?.repo,
      number: pr?.number,
      url: pr?.url,
    });
    const checks = asRecord(payload.checks);
    if (checks !== undefined) return [{ ...identity, state: stateFromChecksObject(checks) }];
    const reasons = Array.isArray(payload.reasons)
      ? payload.reasons.filter((r): r is string => typeof r === "string").join(" ")
      : "";
    if (/\b(?:fail|failed|failing|error|red)\b/iu.test(reasons)) {
      return [{ ...identity, state: "failing" }];
    }
    if (/\b(?:pending|running|in.progress|waiting)\b/iu.test(reasons)) {
      return [{ ...identity, state: "pending" }];
    }
    // autoMerge=true can be satisfied by local proof without CI checks; emit no CI proof.
    return [];
  }

  return undefined;
};

const extractMergeGateObservation = (
  toolName: string,
  output: unknown,
): MergeGateObservation | undefined => {
  const payload = unwrapPayload(output);
  if (payload === undefined) return undefined;
  if (toolName === "t3_bot_merge_check") {
    const pr = asRecord(payload.pullRequest);
    const identity = parsePrIdentity({
      host: pr?.host,
      repo: pr?.repository ?? pr?.repo,
      number: pr?.number,
      url: pr?.url,
    });
    return {
      ...identity,
      outcome:
        payload.autoMerge === true
          ? "auto_merge"
          : Array.isArray(payload.toFix) && payload.toFix.length > 0
            ? "fix_first"
            : pr?.headSha === ""
              ? "unreadable"
              : "waits_for_owner",
    };
  }
  if (toolName === "t3_bot_merge_recheck") {
    const next = typeof payload.next === "string" ? payload.next : "";
    const unsafe =
      (payload.baseMoved === true && payload.baseMoveDisjoint !== true) ||
      /\b(?:do\s+not\s+revert\s+it\s+yourself|unverified)\b/iu.test(next);
    if (unsafe) {
      const identity = parsePrIdentity({
        host: payload.host,
        repo: payload.repository ?? payload.repo,
        number: payload.number,
        url: payload.pullRequestUrl ?? payload.url,
      });
      return { ...identity, outcome: "recheck_unsafe" };
    }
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
  const mergeGate = extractMergeGateObservation(toolName, output);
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
  list.push({
    toolName,
    summary,
    observedAtMs,
    ...(pullRequests === undefined ? {} : { pullRequests }),
    ...(mergeGate === undefined ? {} : { mergeGate }),
  });
};

export const getTurnObservations = (
  threadId: ThreadId,
  runId: RunId,
): ReadonlyArray<TurnObservation> => turnObservations.get(`${threadId}:${runId}`) ?? [];

export const clearTurnObservationsForTest = (): void => {
  turnObservations.clear();
};
