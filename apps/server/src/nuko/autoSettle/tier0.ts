import { nukoOwner } from "../owner.ts";
import type { BotWorkerSettlementCandidate, SettlementDecision } from "./types.ts";

/** Quiet period (10 min): clears all active handoffs (<=4.3m) and settles well before 58m /compact. */
export const BOT_AUTO_SETTLE_QUIET_MS = 10 * 60_000;

/** Quiet period safety net for already-settled routine runs (NOTHING TO REPORT settles at source). */
const ROUTINE_AUTO_SETTLE_QUIET_MS = 60_000;

/**
 * Phrases in a completed worker's final assistant message that indicate the thread may still be
 * waiting, paused, mid-flight, or awaiting a human/Bot decision — escalated to Tier 1.
 */
const GRAY_SIGNAL_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  { label: "waiting_on", re: /\bwaiting\s+(?:on|for)\b/iu },
  { label: "awaiting", re: /\bawaiting\b/iu },
  {
    label: "will_continue",
    re: /\b(?:will|i['’]?ll)\s+(?:continue|resume|follow\s+up|report|check\s+back)\s+(?:once|when|after)\b/iu,
  },
  {
    label: "report_when_done",
    re: /\b(?:report|update|reply|message)\b[^.!?\n]{0,40}\b(?:goes?\s+out\s+)?(?:when|once)\s+(?:it|they|the\s+\w+)\s+(?:finishes?|completes?|passes?|ends?)\b/iu,
  },
  {
    label: "still_running",
    re: /\b(?:still\s+(?:running|building|deploying|testing|working|in\s+progress)|running\s+in\s+the\s+background)\b/iu,
  },
  {
    label: "on_hold_or_paused",
    re: /\b(?:i'?m\s+holding\b|holding:|on\s+hold\b|paused\s+for)\b/iu,
  },
  {
    label: "blocked_on_reply",
    re: /\b(?:until\s+(?:you|the\s+bot|\w+)\s+(?:replies?|responds?|answers?|confirms?|approves?|sends?\s+the\s+next))\b/iu,
  },
];

const ASKS_SOMETHING = /\?[\s"'”’)*_`]*(?:$|\n)/u;
const NOTHING_FAILED =
  /\b(?:0|no|none|zero|nothing|never|without|any)\s+(?:\w+\s+){0,2}(?:fail\w*|errors?)/giu;
const WHAT_FAILS = String.raw`\b(?:deploy(?:ment)?|build|merge|push|install|migration|publish|release|upload|update|rollback|restart|sign-?in|login|job|run|checks?|CI|suite|tests?)\s+(?:(?:has|have|is|are|still|just|also|then|now)\s+){0,2}`;
const BEFORE_THE_FIX = String.raw`\s+(?:before(?=\s*(?:$|[.,;:)]|(?:the|this|my|our)\s+(?:fix|change|patch|update)\b))|without|earlier|at\s+first|the\s+same|as\s+(?:expected|intended|before)|and\s+(?:is|was|now|then)\s+(?:fixed|passed|passes)|(?:on|with)\s+(?:the\s+)?["'\x60]?(?:origin\/)?(?:main|master|base|upstream|old|previous|original|unpatched|unchanged)\b)`;
const FAILED_NOW = new RegExp(
  [
    `${WHAT_FAILS}(?:failed|failing|broke|crashed)\\b(?!${BEFORE_THE_FIX})`,
    `${WHAT_FAILS}fails?\\b(?!${BEFORE_THE_FIX}|\\s+(?:when|if|until|unless)\\b)`,
    String.raw`\bstill\s+(?:fail\w*|broken|blocked)`,
    String.raw`\b(?:I|we)\s+(?:could\s*n(?:o|['’])t|can(?:no|['’])t|was\s*n(?:o|['’])t\s+able\s+to|am\s+unable\s+to|am\s+blocked|am\s+stuck)\b`,
    String.raw`\b(?:I|we)['’](?:m|re)\s+(?:unable\s+to|blocked|stuck)\b`,
    String.raw`\bblocked\s+(?:on|by)\b`,
  ].join("|"),
  "iu",
);
const NEEDS_A_YES =
  /\bplease\s+(?:approve|confirm|decide|choose|pick|review|answer|reply|tell\s+me|let\s+me\s+know)\b|\blet\s+me\s+know\s+(?:if|whether|which|what|when|how)\b|\b(?:needs?|awaits?|requires?|wants?)\s+(?!no\b)(?:\w+\s+){0,2}(?:approval|permission|confirmation|decision|go-ahead|sign-?off)\b/iu;
const NUMBER_OR_VERSION = String.raw`(?:#?\d+|v?\d+(?:\.\d+)+|[0-9a-f]{7,40})`;
const CHECKS = String.raw`(?:tests?|checks?|suite|ci|build)`;
const WORK = String.raw`(?:everything|it|prs?|pull\s+requests?|deploy(?:ment)?|release|changes?|fix(?:es)?|branch|work|task|migration)`;
const SUCCEEDED = String.raw`(?:passed|passing|green|clean|fixed)`;
const finishedStatement = (what: string, state: string) =>
  [
    String.raw`(?:(?:the|this|all|both|my)\s+){0,2}(?:${NUMBER_OR_VERSION}\s+)?${what}`,
    String.raw`(?:(?:is|are|was|were|has\s+been|have\s+been|has|have)\s+)?(?:(?:now|all|both|successfully)\s+){0,2}${state}`,
    String.raw`(?:\s+(?:to|into|in|as|on)\s+(?:main|master|production|(?:pr\s+)?${NUMBER_OR_VERSION})){0,2}`,
  ].join("");
const FINISHED_STATEMENT = new RegExp(
  `^(?:and\\s+)?(?:${finishedStatement(String.raw`${CHECKS}\s+`, SUCCEEDED)}|${finishedStatement(
    String.raw`(?:${WORK}\s+(?:${NUMBER_OR_VERSION}\s+)?)?`,
    String.raw`(?:${SUCCEEDED}|done|finished|completed?|merged|shipped|deployed|published|released|resolved|live|good|set)`,
  )})$`,
  "iu",
);
const saysOnlyFinished = (report: string) => {
  const statements = report
    .replace(/\[([^\]]*)\]\([^)\s]*\)/gu, "$1")
    .replace(/[`*"✅🎉👍]/gu, "")
    .split(/[.,;:!()—–](?:\s+|$)|\s[-—–]\s|\n+|\s+and\s+/iu)
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "");
  return statements.length > 0 && statements.every((said) => FINISHED_STATEMENT.test(said));
};

const openSignalOf = (report: string) =>
  ASKS_SOMETHING.test(report)
    ? "asks_something"
    : NEEDS_A_YES.test(report)
      ? "needs_a_yes"
      : FAILED_NOW.test(report.replace(NOTHING_FAILED, " "))
        ? "reports_a_failure"
        : undefined;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const needsDecisionPatterns = new Map<string, RegExp>();

/**
 * "needs your / the owner's / <owner's full or first name>'s / a decision", or a pending approval
 * or answer.
 */
const needsDecisionPattern = (ownerName: string): RegExp => {
  const cached = needsDecisionPatterns.get(ownerName);
  if (cached !== undefined) return cached;
  // The full name, and the first name alone ("needs Alex's approval" for "Alex Chen").
  const names = [...new Set([ownerName, ownerName.split(/\s+/u)[0] ?? ""])].filter((n) => n !== "");
  const name = names.map((n) => `|${escapeRegExp(n)}(?:['’]s?)?`).join("");
  const pattern = new RegExp(
    String.raw`\b(?:you\s+need\s+to\s+decide|need(?:s)?\s+(?:your|owner'?s?|the\s+owner'?s?|a${name})\s+(?:decision|approval|confirmation|input|go-ahead)|pending\s+(?:approval|decision|confirmation|reply|answer|response))\b`,
    "iu",
  );
  needsDecisionPatterns.set(ownerName, pattern);
  return pattern;
};

const parseMs = (iso: string | null | undefined): number | null => {
  if (iso === null || iso === undefined || iso === "") return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
};

const isCompactUserMessage = (message: {
  readonly role: string;
  readonly text?: string | null | undefined;
  readonly createdBy?: string | null | undefined;
  readonly creationSource?: string | null | undefined;
}): boolean =>
  message.role === "user" &&
  (message.createdBy === "agent" || message.createdBy === "system") &&
  message.creationSource === "server" &&
  (message.text ?? "").trim().toLowerCase() === "/compact";

const isAutoBotReplyUserMessage = (message: {
  readonly role: string;
  readonly text?: string | null | undefined;
  readonly createdBy?: string | null | undefined;
}): boolean => {
  if (message.role !== "user" || message.createdBy !== "agent") return false;
  const text = (message.text ?? "").trim();
  return (
    /^[^\r\n]+'s answer to your message(?:, cut at \d+ characters \([^)]+\))?:\r?\n\r?\n/u.test(
      text,
    ) || /^[^\r\n]+ (?:finished|ended) the turn your message (?:started|joined)\b/u.test(text)
  );
};

export interface SubstantiveRunExtraction {
  readonly substantiveCompletedAt: string | null;
  readonly finalReportText: string;
  readonly unclearFollowUp?: true;
}

/**
 * The worker's newest report, past `/compact` runs. A turn its Bot's automatic answer started counts
 * too. Unless that turn's report is nothing but finished statements, the report before it comes
 * along, so neither hides the other.
 */
export const extractLastSubstantiveReport = (
  runs: ReadonlyArray<{
    readonly id: string;
    readonly ordinal: number;
    readonly status: string;
    readonly completedAt: string | null;
    readonly userMessageId?: string | null | undefined;
  }>,
  messages: ReadonlyArray<{
    readonly id: string;
    readonly runId: string | null;
    readonly role: string;
    readonly text: string;
    readonly createdBy?: string | null | undefined;
    readonly creationSource?: string | null | undefined;
  }>,
): SubstantiveRunExtraction => {
  const userMsgById = new Map<string, (typeof messages)[number]>();
  const userMsgByRun = new Map<string, (typeof messages)[number]>();
  const assistantTextByRun = new Map<string, Array<string>>();

  for (const msg of messages) {
    if (msg.role === "user") {
      userMsgById.set(msg.id, msg);
      if (msg.runId !== null && !userMsgByRun.has(msg.runId)) {
        userMsgByRun.set(msg.runId, msg);
      }
    } else if (msg.role === "assistant" && msg.runId !== null && msg.text.trim() !== "") {
      const list = assistantTextByRun.get(msg.runId) ?? [];
      list.push(msg.text.trim());
      assistantTextByRun.set(msg.runId, list);
    }
  }

  const orderedRuns = [...runs].toSorted((a, b) => b.ordinal - a.ordinal);
  const completedRuns = orderedRuns.filter((run) => run.status === "completed");
  if (completedRuns.length === 0) {
    const lastAssistant = [...messages]
      .reverse()
      .find((msg) => msg.role === "assistant" && msg.text.trim() !== "");
    return {
      substantiveCompletedAt: null,
      finalReportText: lastAssistant?.text.trim() ?? "",
    };
  }

  let followUp: { readonly completedAt: string | null; readonly text: string } | undefined;
  for (const run of completedRuns) {
    const starter =
      (run.userMessageId != null ? userMsgById.get(run.userMessageId) : undefined) ??
      userMsgByRun.get(run.id);
    if (starter !== undefined && isCompactUserMessage(starter)) continue;
    const texts = assistantTextByRun.get(run.id) ?? [];
    if (followUp !== undefined) {
      return {
        substantiveCompletedAt: followUp.completedAt,
        finalReportText: [texts.at(-1) ?? "", followUp.text].join("\n\n").trim(),
        unclearFollowUp: true,
      };
    }
    if (starter !== undefined && isAutoBotReplyUserMessage(starter)) {
      const text = texts.at(-1) ?? "";
      if (saysOnlyFinished(text))
        return { substantiveCompletedAt: run.completedAt, finalReportText: text };
      followUp = { completedAt: run.completedAt, text };
      continue;
    }
    if (texts.length > 0) {
      return {
        substantiveCompletedAt: run.completedAt,
        finalReportText: texts.at(-1)!,
      };
    }
    // Completed substantive run whose assistant message wasn't in the window: still use its timestamp,
    // falling back to the newest assistant message before it.
    const fallbackAssistant = [...messages]
      .reverse()
      .find((msg) => msg.role === "assistant" && msg.text.trim() !== "");
    return {
      substantiveCompletedAt: run.completedAt,
      finalReportText: fallbackAssistant?.text.trim() ?? "",
    };
  }

  if (followUp !== undefined) {
    return {
      substantiveCompletedAt: followUp.completedAt,
      finalReportText: followUp.text,
      unclearFollowUp: true,
    };
  }

  // Every completed run was `/compact`; fall back to the newest completed run.
  const newest = completedRuns[0]!;
  const fallbackAssistant = [...messages]
    .reverse()
    .find((msg) => msg.role === "assistant" && msg.text.trim() !== "");
  return {
    substantiveCompletedAt: newest.completedAt,
    finalReportText: fallbackAssistant?.text.trim() ?? "",
  };
};

export interface Tier0Options {
  /** Only settle threads owned by this Bot threadId. */
  readonly sweepBotThreadId: string | null;
  readonly botQuietMs?: number | undefined;
  readonly routineQuietMs?: number | undefined;
}

/** Zero-token Tier 0 detector: hard guards return `leave`; ambiguous reports escalate to `gray`. */
export const evaluateTier0 = (
  candidate: BotWorkerSettlementCandidate,
  nowMs: number,
  options: Tier0Options,
): SettlementDecision => {
  const leave = (reason: string): SettlementDecision => ({ action: "leave", tier: 0, reason });

  if (candidate.deleted || candidate.archived || candidate.settled) {
    return leave("already_settled_or_archived");
  }
  if (candidate.isBot) {
    return leave("is_bot_thread");
  }
  // Never settle threads the owner / a human started himself, including user-created forks.
  if (candidate.createdBy === "user" && candidate.deliveryKind !== "routine") {
    return leave("user_started");
  }
  if (candidate.relationshipToParent === "fork" && candidate.createdBy === "user") {
    return leave("user_fork");
  }
  const launch = candidate.deliveryKind === "launch";
  if (
    launch &&
    (candidate.createdBy !== "agent" ||
      candidate.creationSource !== "mcp" ||
      candidate.relationshipToParent !== null ||
      options.sweepBotThreadId !== null)
  )
    return leave("not_worker_launch");
  if (
    !launch &&
    (candidate.ownerBotThreadId === null || candidate.ownerBotThreadId !== options.sweepBotThreadId)
  ) {
    return leave("not_owned_by_sweeping_bot");
  }
  if (candidate.relationshipToParent === "subagent" && candidate.deliveryKind === "none") {
    return leave("delegated_subagent_not_bot_owned");
  }
  if (candidate.pinned) {
    return leave("pinned");
  }
  if (candidate.autoSettleDisabled) {
    return leave("auto_settle_disabled");
  }
  const snoozedUntilMs = parseMs(candidate.snoozedUntil);
  if (snoozedUntilMs !== null && snoozedUntilMs > nowMs) {
    return leave("snoozed");
  }
  if (candidate.activeRunId !== null || candidate.latestRunStatus !== "completed") {
    return leave(`last_run_not_completed:${candidate.latestRunStatus ?? "none"}`);
  }
  if (
    candidate.pendingRequestCount > 0 ||
    candidate.hasOpenBotQuestion ||
    candidate.pendingGuestMessageCount > 0
  ) {
    return leave("pending_approval_or_question");
  }
  if (
    candidate.hasPendingBackgroundTasks ||
    candidate.blockedOnThreadWait ||
    candidate.hasHeldEnd ||
    candidate.hasPendingBotWait ||
    candidate.hasPendingReminder
  ) {
    return leave("pending_background_or_wait");
  }
  if (candidate.hasHumanFollowUp) {
    return leave("human_posted_followup");
  }
  if (candidate.pullRequests.some((pr) => pr.watched)) {
    return leave("watched_pr");
  }
  if (
    candidate.pullRequests.some((pr) => pr.state === "unknown" || (!launch && pr.state === "open"))
  ) {
    return leave("open_or_unknown_pr");
  }
  if (candidate.deliveryKind === "none") {
    return leave("no_delivery_record");
  }
  if (candidate.deliveryKind === "routine" && candidate.routineHandedOff) {
    return leave("routine_handed_off");
  }
  if (!launch && !candidate.reportDeliveredToBot) {
    return leave("report_not_delivered_to_bot");
  }

  const quietMs =
    candidate.deliveryKind === "routine"
      ? (options.routineQuietMs ?? ROUTINE_AUTO_SETTLE_QUIET_MS)
      : (options.botQuietMs ?? BOT_AUTO_SETTLE_QUIET_MS);

  const lastWorkMs =
    parseMs(candidate.substantiveCompletedAt) ?? parseMs(candidate.latestRunCompletedAt);
  const deliveredMs = parseMs(candidate.deliveredAt);
  const anchorMs =
    lastWorkMs !== null && deliveredMs !== null
      ? Math.max(lastWorkMs, deliveredMs)
      : (lastWorkMs ?? deliveredMs);

  if (anchorMs === null) {
    return leave("missing_completion_timestamp");
  }
  if (nowMs - anchorMs < quietMs) {
    return leave("quiet_period_not_elapsed");
  }

  // Deterministic quiet routine runs (`NOTHING TO REPORT`) need no Tier 1 text check.
  if (candidate.deliveryKind === "routine" && candidate.routineResultKind === "nothing") {
    return {
      action: "settle",
      tier: 0,
      reason: "routine_nothing_to_report_settled",
    };
  }

  const report = candidate.finalReportText.trim();
  if (report === "") {
    return {
      action: "gray",
      tier: 0,
      reason: "gray:empty_final_report",
      matchedSignal: "empty_final_report",
    };
  }

  // needs_decision is checked where it always was: just before blocked_on_reply.
  const patterns = [
    ...GRAY_SIGNAL_PATTERNS.slice(0, -1),
    { label: "needs_decision", re: needsDecisionPattern(nukoOwner().name.trim()) },
    ...GRAY_SIGNAL_PATTERNS.slice(-1),
  ];
  for (const pattern of patterns) {
    if (pattern.re.test(report)) {
      return {
        action: "gray",
        tier: 0,
        reason: `gray:${pattern.label}`,
        matchedSignal: pattern.label,
      };
    }
  }

  const openSignal =
    openSignalOf(report) ?? (candidate.unclearFollowUp === true ? "unclear_follow_up" : undefined);
  if (openSignal !== undefined) {
    return {
      action: "gray",
      tier: 0,
      reason: `gray:${openSignal}`,
      matchedSignal: openSignal,
    };
  }

  return {
    action: "settle",
    tier: 0,
    reason:
      candidate.deliveryKind === "routine"
        ? "routine_handled_and_quiet"
        : launch
          ? "launch_completed_and_quiet"
          : "worker_reported_and_quiet",
  };
};

// Both the wait and the sweep must check the same assignment. A check-back
// on an earlier run cannot satisfy a promise on a later follow-up.
export const receivedLaunchCheck = (
  messages: ReadonlyArray<{ readonly id: string; readonly runId?: string | null | undefined }>,
  runId: string,
) => messages.some((m) => m.runId === runId && m.id.startsWith("message:launch-check:"));

export const promisesCheckBack = (text: string) =>
  /\bI(?:['’]ll| will)\s+(?:report|check back|follow up|resume|continue)\s+(?:once|when|after)\b/iu.test(
    text,
  );
