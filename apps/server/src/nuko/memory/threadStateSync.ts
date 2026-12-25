// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses SHA-256 for deterministic sync save IDs.
import * as NodeCrypto from "node:crypto";

import { type EnvironmentId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { OrchestratorMcpThreadTimelineItem } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { nukoBotRoster } from "../botRoster.ts";
import { linkedWorkerScope } from "../linkedWorkerLaunches.ts";
import * as BotMemory from "./BotMemory.ts";
import { configuredSettings, type MemorySettings } from "./config.ts";
import { clipMemoryText } from "./hygiene.ts";
import { detectIncognitoDirective } from "./controlRules.ts";
import { stripInjectedMemoryBlocks } from "./provenance.ts";
import { formatMemoryWithScope } from "./scope.ts";
import { holdsSecret, maskSecretsIn } from "./secrets.ts";
import { hasDomainSubject } from "./stateTransition.ts";

/** How often silent project/orchestrator thread state sync checks for newly completed runs. */
const THREAD_STATE_SYNC_INTERVAL = "60 seconds";
/** Only sync runs completed within this window so deploys never backfill ancient history. */
const THREAD_STATE_SYNC_LOOKBACK_MS = 6 * 60 * 60_000;
/** Recent OpenWork window for unwatched orchestrator threads whose project is not explicitly mapped. */
const OPEN_WORK_RECENT_WINDOW_MS = 24 * 60 * 60_000;
const MAX_LINKED_THREADS_PER_PROJECT = 15;
const MAX_LINKED_LIST_CALLS_PER_PASS = 6;
const MAX_LINKED_READS_PER_PASS = 12;
const MAX_LINKED_BACK_PAGES = 3;
const MAX_LINKED_ITEM_CONTINUATIONS = 4;
const MAX_LINKED_RUN_LIMIT = 50;
const MAX_LINKED_ITEM_CHARS = 20_000;
const MAX_ACCUMULATED_REPLY_CHARS = 200_000;
const LINKED_RPC_TIMEOUT_MS = 10_000;
const MAX_LOCAL_THREADS_PER_PASS = 24;
const MAX_SUMMARY_CHARS = 480;
const PEER_BACKOFF_BASE_MS = 60_000;
const PEER_BACKOFF_MAX_MS = 10 * 60_000;

const SKIP_TITLE_RE =
  /^(?:sol\s+review\b|code\s+review\b|review\s+round\b|nightly\s+dream\b|\[dream\b)/iu;

const SLASH_COMMAND_RE = /^\/(?:compact|clear|new|goal\b)/iu;

// Concrete state transitions, deployments, purchases, approvals, merges, or resolutions worth remembering.
const STATE_CHANGE_SIGNAL_RE =
  /\b(?:(?:is|are|now|went)\s+live\b|live\s+on\b|now\s+work(?:s|ing)?\b|works?\s+from\s+start\s+to\s+finish\b|end\s+to\s+end\b|deployed\b|redeployed\b|purchased\b|bought\b|upgraded\b|paid\b|approved\b|confirmed\b|merged(?:\s+as|\s+pr|\s+#|\s+into)?\b|shipped\b|published\b|enabled\b|turned\s+on\b|configured\b|set\s+up\b|valid\s+let's\s+encrypt\b|certificate\b[^.!?\n]*\b(?:valid|issued|installed|renews?|good\s+until)\b|rotated\b|migrated\b|switched\s+to\b|moved\s+to\b|removed\b|resolved\b|closed\s+#\d+|submitted\s+to\b)/iu;

// Pure mid-flight polling, waiting, or future-intent chatter that is not a confirmed outcome.
const PURE_WAITING_RE =
  /^(?:still\s+(?:building|running|waiting|deploying|working)|checking\b|let\s+me\s+(?:check|verify|see|look)\b|i(?:'ll|\s+will)\s+(?:check|verify|see|look|deploy|buy|purchase|set\s+up|configure|enable|merge|ship)\b|retrying\b|waiting\s+(?:for|on|two|a\s+few)\b|the\s+live\s+test\s+isn't\s+finished\s+yet)/iu;

// Non-affirmative framing (questions, conditionals, hypotheses, negations, pending checks) must
// never be persisted as a confirmed state change.
const NON_AFFIRMATIVE_SENTENCE_RE =
  /\b(?:whether|if|when|whenever|unless|would|could|should|might|may\s+(?:be|not|have|need)|maybe|probably|likely|perhaps|possibly|seems?\s+to|appears?\s+to|going\s+to\s+(?:check|verify|deploy|buy|purchase|set\s+up)|will\s+(?:check|verify|deploy|buy|purchase|set\s+up|not)|no\s+longer|not\s+yet|not\s+been|not\s+(?:live|deployed|redeployed|purchased|bought|paid|approved|confirmed|enabled|configured|set\s+up|merged|shipped|working|ready|resolved)|(?:has|have|had|is|are|was|were|do|does|did)\s+not|isn't|aren't|wasn't|weren't|didn't|doesn't|don't|hasn't|haven't|hadn't|won't|cannot|can't|failed\s+to|never|none|nothing|neither|still\s+waiting|waiting\s+(?:on|for)|pending\s+(?:approval|confirmation|payment|purchase|setup|deploy)|no\s+(?!(?:errors?|issues?|problems?|downtime|warnings?|failures?)\b)\w+)\b/iu;

const AFFIRMATIVE_CONFIRMATION_RE =
  /^(?:yes\b|yep\b|yeah\b|done\b|confirmed\b|completed\b|all\s+set\b|live\s+now\b|shipped\b|merged\b|deployed\b|approved\b|purchased\b|bought\b|paid\b|enabled\b|set\s+up\b|it\s+is\b|it's\s+(?:done|live|up|ready|set\s+up|deployed|purchased|bought|approved)\b)/iu;

const NEGATION_WORD_RE =
  /\b(?:no|not|never|none|didn't|doesn't|don't|isn't|aren't|wasn't|weren't|hasn't|haven't|hadn't|won't|cannot|can't|failed|unable)\b/iu;

const HEDGED_CONFIRMATION_RE =
  /\b(?:i'll|i\s+will|let\s+me|checking|waiting|soon|later|tomorrow|next|about\s+to|plan\s+to|trying|attempting|maybe|probably|likely|hopefully|think\s+so)\b/iu;

const CONDITIONAL_USER_RE = /^(?:if|when|whenever|unless|should|would|could|might|suppose)\b/iu;

export function syncSaveId(
  botThreadId: ThreadId,
  environmentId: string,
  threadId: ThreadId,
  ordinal: number,
): string {
  const hash = NodeCrypto.createHash("sha256")
    .update(`${botThreadId}\0${environmentId}\0${threadId}\0${ordinal}`)
    .digest("hex");
  return `tsync-${hash.slice(0, 24)}`;
}

export interface SyncBotEntry {
  readonly id: ThreadId;
  readonly title: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly botConfig: ThreadBotConfig;
}

export interface SyncThreadCandidate {
  readonly environmentId: string;
  readonly threadId: ThreadId;
  readonly projectId?: ProjectId | null | undefined;
  readonly title?: string | null | undefined;
  readonly updatedAt?: string | null | undefined;
  readonly botConfig?: unknown;
  readonly nukoBot?: boolean | undefined;
  readonly relationshipToParent?: string | null | undefined;
  readonly groupedUnderThreadId?: ThreadId | null | undefined;
  readonly parentThreadId?: ThreadId | null | undefined;
  readonly archived?: boolean | undefined;
  readonly deletedAt?: string | null | undefined;
}

export interface SyncRunMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export interface SyncCompletedRun {
  readonly ordinal: number;
  readonly completedAt: string;
  readonly userMessages: ReadonlyArray<string>;
  readonly finalAssistantMessage: string;
}

interface SyncWatermarkRow {
  readonly bot_thread_id: string;
  readonly environment_id: string;
  readonly thread_id: string;
  readonly last_run_ordinal: number;
  readonly last_thread_updated_at: string | null;
  readonly last_synced_at: string;
}

const ensureThreadStateSyncTable = Effect.fn("ThreadStateSync.ensureTable")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_bot_thread_memory_sync (
      bot_thread_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      last_run_ordinal INTEGER NOT NULL DEFAULT 0,
      last_thread_updated_at TEXT,
      last_synced_at TEXT NOT NULL,
      PRIMARY KEY (bot_thread_id, environment_id, thread_id)
    )
  `;
});

export function shouldSkipSyncedThread(thread: SyncThreadCandidate): boolean {
  if (thread.botConfig != null || thread.nukoBot === true) return true;
  if (thread.relationshipToParent === "subagent") return true;
  if (thread.archived === true || thread.deletedAt != null) return true;
  const title = (thread.title ?? "").trim();
  if (title !== "" && SKIP_TITLE_RE.test(title)) return true;
  return false;
}

/**
 * Resolves which Bot(s) own a non-Bot thread for silent memory sync.
 * Prefers explicit worker/OpenWork owners; falls back to project ownership.
 * When a non-chief specialist Bot owns the thread, skips the chief Bot (who searches all Bots' banks).
 */
export function resolveOwningBotsForThread(input: {
  readonly bots: ReadonlyArray<SyncBotEntry>;
  readonly environmentId: string;
  readonly homeEnvironmentId: string;
  readonly projectId?: ProjectId | null | undefined;
  readonly openWorkOwnerIds?: ReadonlyArray<ThreadId> | undefined;
  readonly localParentBotIds?: ReadonlyArray<ThreadId> | undefined;
}): ReadonlyArray<SyncBotEntry> {
  const botById = new Map(input.bots.map((bot) => [bot.id, bot]));
  const pickPreferred = (candidates: ReadonlyArray<SyncBotEntry>): ReadonlyArray<SyncBotEntry> => {
    const unique = [...new Map(candidates.map((bot) => [bot.id, bot])).values()];
    const specialists = unique.filter((bot) => bot.botConfig.chief !== true);
    return specialists.length > 0 ? specialists : unique;
  };

  const directOwners: SyncBotEntry[] = [];
  for (const id of input.openWorkOwnerIds ?? []) {
    const bot = botById.get(id);
    if (bot !== undefined) directOwners.push(bot);
  }
  for (const id of input.localParentBotIds ?? []) {
    const bot = botById.get(id);
    if (bot !== undefined) directOwners.push(bot);
  }
  if (directOwners.length > 0) return pickPreferred(directOwners);

  if (input.projectId == null) return [];
  const targetEnv = input.environmentId === "" ? input.homeEnvironmentId : input.environmentId;
  const projectOwners = input.bots.filter((bot) =>
    (bot.botConfig.projects ?? []).some(
      (project) => project.projectId === input.projectId && project.environmentId === targetEnv,
    ),
  );
  return pickPreferred(projectOwners);
}

const stripMarkdownFormatting = (raw: string): string =>
  raw
    .replace(/```[\s\S]*?```/gu, "\n")
    .replace(/^\|.*\|$/gmu, "\n")
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/^\s*#{1,6}\s+/gmu, "")
    .replace(/[*_`]+/gu, "")
    .replace(/^\s*[-•]\s+/gmu, "")
    .replace(/’/gu, "'")
    .replace(/[ \t]+/gu, " ")
    .replace(/\s*\r?\n\s*/gu, "\n")
    .trim();

const isAffirmativeStateChangeSentence = (sentence: string): boolean => {
  if (sentence.endsWith("?")) return false;
  if (PURE_WAITING_RE.test(sentence)) return false;
  if (NON_AFFIRMATIVE_SENTENCE_RE.test(sentence)) return false;
  if (HEDGED_CONFIRMATION_RE.test(sentence)) return false;
  return STATE_CHANGE_SIGNAL_RE.test(sentence);
};

const selectStateChangeSentences = (cleaned: string): string | null => {
  const sentences = cleaned
    .split(/(?:(?<=[.!?])(?:\s+|$)|[\n;]+)/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
  if (sentences.length === 0) return null;

  const signalSentences = sentences.filter(isAffirmativeStateChangeSentence);
  if (signalSentences.length === 0) return null;

  const kept: string[] = [];
  let total = 0;
  for (const sentence of signalSentences) {
    const next = total === 0 ? sentence.length : total + 1 + sentence.length;
    if (next > MAX_SUMMARY_CHARS && kept.length > 0) break;
    kept.push(sentence);
    total = next;
  }
  return clipMemoryText(kept.join(" "), MAX_SUMMARY_CHARS);
};

const isTerseConfirmationNeedingUserContext = (cleanAssistant: string): boolean => {
  if (cleanAssistant === "" || cleanAssistant.length > 160 || cleanAssistant.endsWith("?")) {
    return false;
  }
  if (
    !AFFIRMATIVE_CONFIRMATION_RE.test(cleanAssistant) ||
    NEGATION_WORD_RE.test(cleanAssistant) ||
    NON_AFFIRMATIVE_SENTENCE_RE.test(cleanAssistant) ||
    PURE_WAITING_RE.test(cleanAssistant) ||
    HEDGED_CONFIRMATION_RE.test(cleanAssistant)
  ) {
    return false;
  }
  return !hasDomainSubject(cleanAssistant);
};

/**
 * Deterministically extracts a concise, secret-free, affirmative state-change memory from a
 * completed thread run. Returns null when the run has no confirmed state change or carries secrets.
 */
export function extractRunStateChange(input: {
  readonly threadTitle: string;
  readonly machineLabel?: string | undefined;
  readonly completedAt: string;
  readonly userMessages: ReadonlyArray<string>;
  readonly finalAssistantMessage: string;
}): string | null {
  if (input.userMessages.some((msg) => detectIncognitoDirective(msg))) return null;
  const rawAssistant = stripInjectedMemoryBlocks(input.finalAssistantMessage).trim();
  if (rawAssistant === "" || holdsSecret(rawAssistant)) return null;

  const cleanAssistant = stripMarkdownFormatting(maskSecretsIn(rawAssistant).text);
  if (cleanAssistant === "") return null;

  const needsUserContext = isTerseConfirmationNeedingUserContext(cleanAssistant);
  let summary = needsUserContext ? null : selectStateChangeSentences(cleanAssistant);
  if (summary !== null && !hasDomainSubject(summary)) {
    summary = null;
  }
  if (summary === null) {
    // Handle unqualified terse affirmative confirmations ("Yes, done.", "Confirmed.",
    // "Yes, deployed.") paired with a clean user request or status question.
    if (!needsUserContext) return null;
    const cleanUsers = input.userMessages
      .map((msg) => stripInjectedMemoryBlocks(msg).trim())
      .filter((msg) => msg !== "" && !SLASH_COMMAND_RE.test(msg) && !holdsSecret(msg))
      .map((msg) => stripMarkdownFormatting(maskSecretsIn(msg).text))
      .filter((msg) => msg.length > 0);
    const lastUser = cleanUsers.at(-1);
    if (
      lastUser === undefined ||
      CONDITIONAL_USER_RE.test(lastUser) ||
      NEGATION_WORD_RE.test(lastUser) ||
      !STATE_CHANGE_SIGNAL_RE.test(lastUser) ||
      !hasDomainSubject(lastUser)
    ) {
      return null;
    }
    const normalizedUser = lastUser.replace(/\s+/gu, " ").replace(/\?+$/u, "").trim();
    const normalizedAssistant = cleanAssistant.replace(/\s+/gu, " ").trim();
    summary = clipMemoryText(`${normalizedUser}: ${normalizedAssistant}`, MAX_SUMMARY_CHARS);
  }

  if (holdsSecret(summary)) return null;

  const cleanTitle = clipMemoryText(
    maskSecretsIn(input.threadTitle.trim() || "Thread").text.replace(/\s+/gu, " "),
    90,
  );
  const source =
    input.machineLabel !== undefined && input.machineLabel.trim() !== ""
      ? `Thread "${cleanTitle}" on ${input.machineLabel.trim()}`
      : `Thread "${cleanTitle}"`;
  return formatMemoryWithScope(summary, { source });
}

interface LocalCandidateRunRow {
  readonly thread_id: string;
  readonly project_id: string | null;
  readonly title: string;
  readonly updated_at: string;
  readonly grouped_under: string | null;
  readonly parent_thread_id: string | null;
  readonly relationship_to_parent: string | null;
  readonly ordinal: number;
  readonly completed_at: string;
  readonly run_id: string;
}

interface OpenWorkOwnerRow {
  readonly bot_thread_id: string;
  readonly environment_id: string;
  readonly thread_id: string;
  readonly title: string;
  readonly machine: string | null;
  readonly changed_at: string;
}

export interface SyncRememberInput {
  readonly botThreadId: ThreadId;
  readonly text: string;
  readonly saveId: string;
  readonly occurredAt: string;
}

export interface ThreadStateSyncDeps {
  readonly sql: SqlClient.SqlClient;
  readonly projections: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "listBots" | "findThread"
  >;
  readonly environmentId: Effect.Effect<EnvironmentId>;
  /** Persists a synced fact to the Bot's own memory; returns false on transient failure to retry next pass. */
  readonly remember: (input: SyncRememberInput) => Effect.Effect<boolean>;
  readonly linked?: {
    readonly forwarding: Pick<PeerForwarding.PeerForwarding["Service"], "call" | "readThread">;
    readonly links: Pick<PeerLinks.PeerLinks["Service"], "list">;
  };
  readonly lookbackMs?: number;
  readonly linkedRpcTimeoutMs?: number;
  readonly maxLinkedListCallsPerPass?: number;
}

export interface ThreadStateSyncState {
  readonly peerBackoff: Map<string, { readonly next: number; readonly delay: number }>;
  openWorkCursor: number;
  projectListCursor: number;
  readonly projectPageCursors: Map<string, number>;
  /** Carries partial progress for unusually large truncated replies across passes so no tail is skipped. */
  readonly pendingTruncatedItems: Map<
    string,
    { readonly text: string; readonly nextOffset: number }
  >;
  /** Carries backward-paging cursors and unread top gaps across passes when large replies exceed one pass's page budget. */
  readonly pendingBackfillPages: Map<
    string,
    {
      readonly itemsById: Map<string, OrchestratorMcpThreadTimelineItem>;
      readonly earlierPosition: number | null;
      readonly newestCoveredPosition: number;
      readonly unreadGaps: ReadonlyArray<{ readonly before: number; readonly stopAt: number }>;
    }
  >;
}

export const makeThreadStateSyncState = (): ThreadStateSyncState => ({
  peerBackoff: new Map(),
  openWorkCursor: 0,
  projectListCursor: 0,
  projectPageCursors: new Map(),
  pendingTruncatedItems: new Map(),
  pendingBackfillPages: new Map(),
});

const readWatermark = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  environmentId: string,
  threadId: ThreadId,
) =>
  sql<SyncWatermarkRow>`
    SELECT * FROM nuko_bot_thread_memory_sync
    WHERE bot_thread_id = ${botThreadId}
      AND environment_id = ${environmentId}
      AND thread_id = ${threadId}
    LIMIT 1
  `.pipe(Effect.map((rows) => rows[0] ?? null));

const upsertWatermark = (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly environmentId: string;
    readonly threadId: ThreadId;
    readonly lastRunOrdinal: number;
    readonly lastThreadUpdatedAt: string | null;
    readonly syncedAt: string;
  },
) =>
  sql`
    INSERT INTO nuko_bot_thread_memory_sync (
      bot_thread_id, environment_id, thread_id, last_run_ordinal, last_thread_updated_at, last_synced_at
    ) VALUES (
      ${input.botThreadId}, ${input.environmentId}, ${input.threadId},
      ${input.lastRunOrdinal}, ${input.lastThreadUpdatedAt}, ${input.syncedAt}
    )
    ON CONFLICT (bot_thread_id, environment_id, thread_id) DO UPDATE SET
      last_run_ordinal = MAX(nuko_bot_thread_memory_sync.last_run_ordinal, excluded.last_run_ordinal),
      last_thread_updated_at = COALESCE(excluded.last_thread_updated_at, nuko_bot_thread_memory_sync.last_thread_updated_at),
      last_synced_at = excluded.last_synced_at
  `.pipe(Effect.asVoid);

const loadRoutineThreadIds = (sql: SqlClient.SqlClient) =>
  sql<{ readonly thread_id: string }>`
    SELECT thread_id FROM nuko_routine_runs WHERE thread_id IS NOT NULL
  `.pipe(
    Effect.map((rows) => new Set(rows.map((row) => row.thread_id))),
    Effect.orElseSucceed(() => new Set<string>()),
  );

const ACTIVE_LINKED_RUN_STATUSES = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);
const loadOpenWorkRows = (sql: SqlClient.SqlClient, sinceIso: string) =>
  sql<OpenWorkOwnerRow>`
    SELECT bot_thread_id, environment_id, thread_id, title, machine, changed_at
    FROM nuko_open_work
    WHERE changed_at >= ${sinceIso}
      AND state IN ('running', 'needsInput', 'ended', 'reported', 'closed')
    ORDER BY changed_at DESC
  `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<OpenWorkOwnerRow>));

const readLocalRunMessages = (sql: SqlClient.SqlClient, threadId: ThreadId, runId: string) =>
  sql<{ readonly role: string; readonly text: string }>`
    SELECT
      role,
      COALESCE(json_extract(payload_json, '$.text'), '') AS text
    FROM orchestration_v2_projection_messages
    WHERE thread_id = ${threadId}
      AND run_id = ${runId}
      AND streaming = 0
      AND json_valid(payload_json)
      AND role IN ('user', 'assistant')
    ORDER BY created_at ASC, rowid ASC
  `.pipe(
    Effect.map(
      (rows): ReadonlyArray<{ readonly role: string; readonly text: string }> | null => rows,
    ),
    Effect.orElseSucceed(
      (): ReadonlyArray<{ readonly role: string; readonly text: string }> | null => null,
    ),
  );

/**
 * Runs one bounded, silent sync pass across local and linked project/orchestrator threads,
 * recording newly completed state changes directly into each owning Bot's memory without waking it.
 */
export const syncBotThreadStatesPass = Effect.fn("ThreadStateSync.pass")(function* (
  deps: ThreadStateSyncDeps,
  state: ThreadStateSyncState = makeThreadStateSyncState(),
) {
  yield* ensureThreadStateSyncTable(deps.sql);
  const roster = yield* nukoBotRoster(deps.projections).pipe(Effect.orElseSucceed(() => []));
  const bots: SyncBotEntry[] = roster.flatMap((thread) =>
    nukoIsBot(thread) && thread.deletedAt === null && thread.archivedAt === null
      ? [
          {
            id: thread.id,
            title: thread.title,
            providerInstanceId: thread.providerInstanceId,
            botConfig: thread.botConfig,
          },
        ]
      : [],
  );
  if (bots.length === 0) return { synced: 0 };

  const nowMs = yield* Clock.currentTimeMillis;
  const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
  const lookbackMs = deps.lookbackMs ?? THREAD_STATE_SYNC_LOOKBACK_MS;
  const linkedRpcTimeoutMs = deps.linkedRpcTimeoutMs ?? LINKED_RPC_TIMEOUT_MS;
  const maxLinkedListCalls = deps.maxLinkedListCallsPerPass ?? MAX_LINKED_LIST_CALLS_PER_PASS;
  const cutoffMs = nowMs - lookbackMs;
  const cutoffIso = DateTime.formatIso(DateTime.makeUnsafe(cutoffMs));
  const openWorkSinceIso = DateTime.formatIso(
    DateTime.makeUnsafe(nowMs - Math.max(lookbackMs, OPEN_WORK_RECENT_WINDOW_MS)),
  );
  const homeEnvId = yield* deps.environmentId;
  const openWorkRows = yield* loadOpenWorkRows(deps.sql, openWorkSinceIso);

  const openWorkOwnersByKey = new Map<string, ThreadId[]>();
  for (const row of openWorkRows) {
    const key = `${row.environment_id}\0${row.thread_id}`;
    const owners = openWorkOwnersByKey.get(key) ?? [];
    owners.push(ThreadId.make(row.bot_thread_id));
    openWorkOwnersByKey.set(key, owners);
  }

  let synced = 0;

  const commitRunsForOwners = Effect.fn("ThreadStateSync.commitRuns")(function* (input: {
    readonly owners: ReadonlyArray<SyncBotEntry>;
    readonly environmentId: string;
    readonly threadId: ThreadId;
    readonly threadTitle: string;
    readonly machineLabel?: string | undefined;
    readonly threadUpdatedAt: string | null;
    /** Runs whose final reply was actually inspected (in ascending ordinal order). */
    readonly runs: ReadonlyArray<SyncCompletedRun>;
    /** Highest completed ordinal strictly older than the lookback window (never skips in-window runs). */
    readonly skipBelowCutoffOrdinal?: number | undefined;
    /** True only when every in-window completed run was inspected (so updatedAt may be checkpointed). */
    readonly allRunsInspected: boolean;
  }) {
    for (const owner of input.owners) {
      const watermark = yield* readWatermark(
        deps.sql,
        owner.id,
        input.environmentId,
        input.threadId,
      );
      const afterOrdinal = watermark?.last_run_ordinal ?? 0;
      const pendingRuns = input.runs
        .filter((run) => run.ordinal > afterOrdinal)
        .toSorted((left, right) => left.ordinal - right.ordinal);
      let advancedTo = Math.max(afterOrdinal, input.skipBelowCutoffOrdinal ?? 0);
      let failed = false;
      for (const run of pendingRuns) {
        const fact =
          run.finalAssistantMessage.trim() === ""
            ? null
            : extractRunStateChange({
                threadTitle: input.threadTitle,
                machineLabel: input.machineLabel,
                completedAt: run.completedAt,
                userMessages: run.userMessages,
                finalAssistantMessage: run.finalAssistantMessage,
              });
        if (fact !== null) {
          const saved = yield* deps
            .remember({
              botThreadId: owner.id,
              text: fact,
              saveId: syncSaveId(owner.id, input.environmentId, input.threadId, run.ordinal),
              occurredAt: run.completedAt,
            })
            .pipe(Effect.catchCause(() => Effect.succeed(false)));
          if (!saved) {
            failed = true;
            break;
          }
          synced += 1;
        }
        advancedTo = Math.max(advancedTo, run.ordinal);
      }
      if (!failed && input.allRunsInspected) {
        if (
          advancedTo > afterOrdinal ||
          (input.threadUpdatedAt !== null &&
            input.threadUpdatedAt !== watermark?.last_thread_updated_at)
        ) {
          yield* upsertWatermark(deps.sql, {
            botThreadId: owner.id,
            environmentId: input.environmentId,
            threadId: input.threadId,
            lastRunOrdinal: advancedTo,
            lastThreadUpdatedAt: input.threadUpdatedAt,
            syncedAt: nowIso,
          });
        }
      } else if (advancedTo > afterOrdinal) {
        yield* upsertWatermark(deps.sql, {
          botThreadId: owner.id,
          environmentId: input.environmentId,
          threadId: input.threadId,
          lastRunOrdinal: advancedTo,
          lastThreadUpdatedAt: watermark?.last_thread_updated_at ?? null,
          syncedAt: nowIso,
        });
      }
    }
  });

  // 1. Local completed non-Bot threads (same machine as the owning Bot).
  // Filter to Bot-owned projects/parents/OpenWork threads in SQL with no premature row cap before
  // eligibility and watermark filtering, then process up to MAX_LOCAL_THREADS_PER_PASS eligible
  // threads with every unsynced run in ascending ordinal order.
  const routineThreadIds = yield* loadRoutineThreadIds(deps.sql);
  const localBotIds = bots.map((bot) => bot.id);
  const localOwnedProjectIds = [
    ...new Set(
      bots.flatMap((bot) =>
        (bot.botConfig.projects ?? [])
          .filter((project) => project.environmentId === homeEnvId)
          .map((project) => project.projectId),
      ),
    ),
  ];
  const localOpenWorkThreadIds = [
    ...new Set(openWorkRows.filter((row) => row.environment_id === "").map((row) => row.thread_id)),
  ];
  const localOwnershipFilters = [
    ...(localOwnedProjectIds.length > 0
      ? [deps.sql`t.project_id IN ${deps.sql.in(localOwnedProjectIds)}`]
      : []),
    ...(localOpenWorkThreadIds.length > 0
      ? [deps.sql`t.thread_id IN ${deps.sql.in(localOpenWorkThreadIds)}`]
      : []),
    deps.sql`json_extract(t.payload_json, '$.groupedUnderThreadId') IN ${deps.sql.in(localBotIds)}`,
    deps.sql`json_extract(t.payload_json, '$.lineage.parentThreadId') IN ${deps.sql.in(localBotIds)}`,
  ];
  const localRunRows = yield* deps.sql<LocalCandidateRunRow>`
    SELECT
      t.thread_id,
      t.project_id,
      t.title,
      t.updated_at,
      json_extract(t.payload_json, '$.groupedUnderThreadId') AS grouped_under,
      json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent_thread_id,
      json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationship_to_parent,
      r.ordinal,
      r.completed_at,
      r.run_id
    FROM orchestration_v2_projection_threads AS t
    INNER JOIN orchestration_v2_projection_runs AS r
      ON r.thread_id = t.thread_id
    WHERE t.deleted_at IS NULL
      AND t.archived_at IS NULL
      AND json_valid(t.payload_json)
      AND json_extract(t.payload_json, '$.botConfig') IS NULL
      AND COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
      AND r.status = 'completed'
      AND r.completed_at IS NOT NULL
      AND r.completed_at >= ${cutoffIso}
      AND (${deps.sql.or(localOwnershipFilters)})
    ORDER BY r.completed_at ASC, r.ordinal ASC
  `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<LocalCandidateRunRow>));

  const localRunsByThread = new Map<string, LocalCandidateRunRow[]>();
  for (const row of localRunRows) {
    if (routineThreadIds.has(row.thread_id)) continue;
    const list = localRunsByThread.get(row.thread_id) ?? [];
    list.push(row);
    localRunsByThread.set(row.thread_id, list);
  }

  let processedLocalThreads = 0;
  for (const [rawThreadId, threadRuns] of localRunsByThread) {
    if (processedLocalThreads >= MAX_LOCAL_THREADS_PER_PASS) break;
    const sample = threadRuns[0];
    if (sample === undefined) continue;
    const threadId = ThreadId.make(rawThreadId);
    if (
      shouldSkipSyncedThread({
        environmentId: "",
        threadId,
        projectId: sample.project_id === null ? null : (sample.project_id as ProjectId),
        title: sample.title,
        relationshipToParent: sample.relationship_to_parent,
      })
    ) {
      continue;
    }
    const localParents = [sample.grouped_under, sample.parent_thread_id]
      .filter((id): id is string => id !== null && id !== "")
      .map((id) => ThreadId.make(id));
    const owners = resolveOwningBotsForThread({
      bots,
      environmentId: "",
      homeEnvironmentId: homeEnvId,
      projectId: sample.project_id === null ? null : (sample.project_id as ProjectId),
      openWorkOwnerIds: openWorkOwnersByKey.get(`\0${rawThreadId}`),
      localParentBotIds: localParents,
    });
    if (owners.length === 0) continue;

    const ownerWatermarks = yield* Effect.forEach(owners, (owner) =>
      readWatermark(deps.sql, owner.id, "", threadId).pipe(
        Effect.map((wm) => wm?.last_run_ordinal ?? 0),
      ),
    );
    const minAfterOrdinal = Math.min(...ownerWatermarks);
    const orderedUnsynced = threadRuns
      .filter((run) => run.ordinal > minAfterOrdinal)
      .toSorted((left, right) => left.ordinal - right.ordinal);
    if (orderedUnsynced.length === 0) continue;

    processedLocalThreads += 1;
    const runs: SyncCompletedRun[] = [];
    let allLocalRunsInspected = true;
    for (const runRow of orderedUnsynced) {
      const msgs = yield* readLocalRunMessages(deps.sql, threadId, runRow.run_id);
      if (msgs === null) {
        allLocalRunsInspected = false;
        break;
      }
      const finalAssistant =
        msgs.findLast((m) => m.role === "assistant" && m.text.trim() !== "")?.text ?? "";
      runs.push({
        ordinal: runRow.ordinal,
        completedAt: runRow.completed_at,
        userMessages: msgs
          .filter((m) => m.role === "user" && m.text.trim() !== "")
          .map((m) => m.text),
        finalAssistantMessage: finalAssistant,
      });
    }
    yield* commitRunsForOwners({
      owners,
      environmentId: "",
      threadId,
      threadTitle: sample.title,
      threadUpdatedAt: allLocalRunsInspected ? sample.updated_at : null,
      runs,
      allRunsInspected: allLocalRunsInspected,
    });
  }

  // 2. Linked-machine threads (e.g. orchestrator or project threads steered by the owner on another Mac).
  if (deps.linked === undefined) return { synced };
  const linked = deps.linked;
  const allLinks = yield* linked.links.list.pipe(Effect.orElseSucceed(() => []));
  const reachableLinks = new Map(
    allLinks
      .filter(
        (link) =>
          DateTime.toEpochMillis(link.expiresAt) > nowMs &&
          (state.peerBackoff.get(link.environmentId)?.next ?? 0) <= nowMs,
      )
      .map((link) => [link.environmentId, link]),
  );
  if (reachableLinks.size === 0) return { synced };

  const notePeerFailure = (envId: string) => {
    const prev = state.peerBackoff.get(envId);
    const delay = Math.min((prev?.delay ?? PEER_BACKOFF_BASE_MS / 2) * 2, PEER_BACKOFF_MAX_MS);
    state.peerBackoff.set(envId, { next: nowMs + delay, delay });
  };
  const notePeerSuccess = (envId: string) => {
    state.peerBackoff.delete(envId);
  };

  interface LinkedCandidate {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly title: string;
    readonly machineLabel: string;
    readonly updatedAt: string | null;
    readonly owners: ReadonlyArray<SyncBotEntry>;
    readonly scopeBot: SyncBotEntry;
  }

  const linkedCandidates = new Map<string, LinkedCandidate>();

  // 2a. Discover recently updated threads in each Bot's linked projects with a bounded rotating
  // budget across projects and pages, plus a per-RPC timeout so one hung peer never stalls sync.
  const projectQueries = new Map<
    string,
    {
      readonly key: string;
      readonly envId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly scopeBot: SyncBotEntry;
    }
  >();
  for (const bot of bots) {
    for (const project of bot.botConfig.projects ?? []) {
      if (project.environmentId === homeEnvId || !reachableLinks.has(project.environmentId)) {
        continue;
      }
      const key = `${project.environmentId}\0${project.projectId}`;
      if (!projectQueries.has(key)) {
        projectQueries.set(key, {
          key,
          envId: project.environmentId,
          projectId: project.projectId,
          scopeBot: bot,
        });
      }
    }
  }

  const projectQueryList = [...projectQueries.values()];
  const listBudget = Math.min(projectQueryList.length, Math.max(1, maxLinkedListCalls));
  let listVisited = 0;
  for (let i = 0; i < projectQueryList.length && listVisited < listBudget; i += 1) {
    const idx = (state.projectListCursor + i) % projectQueryList.length;
    const { key, envId, projectId, scopeBot } = projectQueryList[idx]!;
    if ((state.peerBackoff.get(envId)?.next ?? 0) > nowMs) continue;
    listVisited += 1;
    const cursor = state.projectPageCursors.get(key) ?? 0;
    const scope: McpInvocationScope = linkedWorkerScope(
      homeEnvId,
      scopeBot.id,
      scopeBot.providerInstanceId,
    );
    const listed = yield* linked.forwarding
      .call(scope, OrchestratorToolkit.tools.t3_thread_list, envId, {
        projectId,
        cursor,
        limit: MAX_LINKED_THREADS_PER_PROJECT,
      })
      .pipe(
        Effect.timeout(linkedRpcTimeoutMs),
        Effect.tap(() => Effect.sync(() => notePeerSuccess(envId))),
        Effect.catchCause(() =>
          Effect.sync(() => {
            notePeerFailure(envId);
            return null;
          }),
        ),
      );
    if (listed === null) continue;
    // Page forward only while the oldest item on this page is still inside the lookback window.
    const oldestOnPageMs = listed.threads.reduce(
      (min, item) => Math.min(min, Date.parse(item.updatedAt)),
      Number.POSITIVE_INFINITY,
    );
    if (listed.nextCursor !== null && oldestOnPageMs >= cutoffMs) {
      state.projectPageCursors.set(key, listed.nextCursor);
    } else {
      state.projectPageCursors.delete(key);
    }
    const machineLabel = reachableLinks.get(envId)?.label ?? envId;
    for (const thread of listed.threads) {
      if (Date.parse(thread.updatedAt) < cutoffMs) continue;
      if (
        shouldSkipSyncedThread({
          environmentId: envId,
          threadId: thread.threadId,
          projectId: thread.projectId,
          title: thread.title,
          nukoBot: thread.nukoBot,
          relationshipToParent: thread.relationshipToParent,
        })
      ) {
        continue;
      }
      const owners = resolveOwningBotsForThread({
        bots,
        environmentId: envId,
        homeEnvironmentId: homeEnvId,
        projectId: thread.projectId,
        openWorkOwnerIds: openWorkOwnersByKey.get(`${envId}\0${thread.threadId}`),
      });
      if (owners.length === 0) continue;
      linkedCandidates.set(`${envId}\0${thread.threadId}`, {
        environmentId: envId,
        threadId: thread.threadId,
        title: thread.title,
        machineLabel,
        updatedAt: thread.updatedAt,
        owners,
        scopeBot: owners[0]!,
      });
    }
  }
  if (projectQueryList.length > 0 && listVisited > 0) {
    state.projectListCursor = (state.projectListCursor + listVisited) % projectQueryList.length;
  }

  // 2b. Include recent linked OpenWork threads even if the Bot has no project mapping for them.
  const linkedOpenWork = openWorkRows.filter(
    (row) => row.environment_id !== "" && reachableLinks.has(row.environment_id as EnvironmentId),
  );
  for (let i = 0; i < linkedOpenWork.length; i += 1) {
    const row = linkedOpenWork[(state.openWorkCursor + i) % linkedOpenWork.length]!;
    const envId = row.environment_id as EnvironmentId;
    const threadId = ThreadId.make(row.thread_id);
    const key = `${envId}\0${threadId}`;
    if (linkedCandidates.has(key)) continue;
    if (shouldSkipSyncedThread({ environmentId: envId, threadId, title: row.title })) continue;
    const owners = resolveOwningBotsForThread({
      bots,
      environmentId: envId,
      homeEnvironmentId: homeEnvId,
      openWorkOwnerIds: openWorkOwnersByKey.get(key),
    });
    if (owners.length === 0) continue;
    linkedCandidates.set(key, {
      environmentId: envId,
      threadId,
      title: row.title,
      machineLabel: row.machine ?? reachableLinks.get(envId)?.label ?? envId,
      updatedAt: null,
      owners,
      scopeBot: owners[0]!,
    });
  }
  if (linkedOpenWork.length > 0) {
    state.openWorkCursor =
      (state.openWorkCursor + MAX_LINKED_READS_PER_PASS) % linkedOpenWork.length;
  }

  const readLinkedPage = (
    scope: McpInvocationScope,
    envId: EnvironmentId,
    input: Parameters<PeerForwarding.PeerForwarding["Service"]["readThread"]>[2],
  ) =>
    linked.forwarding.readThread(scope, envId, input).pipe(
      Effect.timeout(linkedRpcTimeoutMs),
      Effect.tap(() => Effect.sync(() => notePeerSuccess(envId))),
      Effect.catchCause(() =>
        Effect.sync(() => {
          notePeerFailure(envId);
          return null;
        }),
      ),
    );

  let linkedReads = 0;
  for (const candidate of linkedCandidates.values()) {
    if (linkedReads >= MAX_LINKED_READS_PER_PASS) break;
    if ((state.peerBackoff.get(candidate.environmentId)?.next ?? 0) > nowMs) continue;

    // Skip reading when we know the thread's updatedAt has not moved since our last sync.
    if (candidate.updatedAt !== null) {
      const anyChanged = yield* Effect.forEach(candidate.owners, (owner) =>
        readWatermark(deps.sql, owner.id, candidate.environmentId, candidate.threadId).pipe(
          Effect.map(
            (wm) =>
              wm === null ||
              wm.last_thread_updated_at === null ||
              candidate.updatedAt! > wm.last_thread_updated_at,
          ),
        ),
      );
      if (!anyChanged.some(Boolean)) continue;
    }

    linkedReads += 1;
    const scope = linkedWorkerScope(
      homeEnvId,
      candidate.scopeBot.id,
      candidate.scopeBot.providerInstanceId,
    );
    const read = yield* readLinkedPage(scope, candidate.environmentId, {
      threadId: candidate.threadId,
      view: "messages",
      limit: 40,
      runLimit: MAX_LINKED_RUN_LIMIT,
      maxCharsPerItem: MAX_LINKED_ITEM_CHARS,
    });
    if (read === null) continue;
    if (
      shouldSkipSyncedThread({
        environmentId: candidate.environmentId,
        threadId: candidate.threadId,
        projectId: read.thread.projectId,
        title: read.thread.title,
        nukoBot: read.thread.nukoBot,
        relationshipToParent: read.thread.relationshipToParent,
        archived: read.thread.archived,
      })
    ) {
      continue;
    }

    const minAfterOrdinal = Math.min(
      ...(yield* Effect.forEach(candidate.owners, (owner) =>
        readWatermark(deps.sql, owner.id, candidate.environmentId, candidate.threadId).pipe(
          Effect.map((wm) => wm?.last_run_ordinal ?? 0),
        ),
      )),
    );

    const pendingCompletedRuns = read.recentRuns
      .filter(
        (run) =>
          run.status === "completed" &&
          run.ordinal > minAfterOrdinal &&
          run.completedAt != null &&
          Date.parse(run.completedAt) >= cutoffMs,
      )
      .toSorted((left, right) => left.ordinal - right.ordinal);

    const skipBelowCutoffOrdinal = read.recentRuns.reduce(
      (max, run) =>
        run.status === "completed" &&
        run.completedAt != null &&
        Date.parse(run.completedAt) < cutoffMs
          ? Math.max(max, run.ordinal)
          : max,
      0,
    );

    // Collect items across pages; when resuming a carried backward backfill, first close any gap
    // between the newest page and the previously covered range so runs arriving between passes are
    // never skipped, then continue backward from the carried cursor.
    const backfillKey = `${candidate.environmentId}\0${candidate.threadId}`;
    const priorBackfill = state.pendingBackfillPages.get(backfillKey);
    const itemsById = new Map<string, OrchestratorMcpThreadTimelineItem>(
      priorBackfill === undefined ? [] : priorBackfill.itemsById,
    );
    const addItems = (items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>) => {
      for (const item of items) itemsById.set(item.itemId, item);
    };
    addItems(read.items);
    const maxPosIn = (items: Iterable<OrchestratorMcpThreadTimelineItem>) => {
      let max = -1;
      for (const item of items) {
        if (item.position > max) max = item.position;
      }
      return max;
    };

    const runHasCompleteContext = (runId: string) => {
      const runItems = [...itemsById.values()]
        .filter((item) => item.runId === runId)
        .toSorted((a, b) => a.position - b.position);
      const finalAssistant = runItems
        .filter((item) => item.type === "assistant_message" && (item.text ?? "").trim() !== "")
        .at(-1);
      if (finalAssistant === undefined) return false;
      const clean = stripMarkdownFormatting(finalAssistant.text ?? "");
      if (isTerseConfirmationNeedingUserContext(clean)) {
        return runItems.some(
          (item) => item.type === "user_message" && (item.text ?? "").trim() !== "",
        );
      }
      return true;
    };

    const hasContextForAllPending = () =>
      pendingCompletedRuns.every((run) => runHasCompleteContext(run.runId));

    let pagesLeft = MAX_LINKED_BACK_PAGES;
    let pagingFailed = false;
    const pendingGaps: Array<{ before: number; stopAt: number }> =
      priorBackfill === undefined ? [] : priorBackfill.unreadGaps.map((gap) => ({ ...gap }));
    if (
      priorBackfill !== undefined &&
      read.earlierPosition != null &&
      read.earlierPosition > priorBackfill.newestCoveredPosition + 1
    ) {
      pendingGaps.unshift({
        before: read.earlierPosition,
        stopAt: priorBackfill.newestCoveredPosition,
      });
    }

    while (pendingGaps.length > 0 && pagesLeft > 0 && pendingCompletedRuns.length > 0) {
      const gap = pendingGaps[0]!;
      pagesLeft -= 1;
      const gapPage = yield* readLinkedPage(scope, candidate.environmentId, {
        threadId: candidate.threadId,
        view: "messages",
        beforePosition: gap.before,
        limit: 40,
        runLimit: MAX_LINKED_RUN_LIMIT,
        maxCharsPerItem: MAX_LINKED_ITEM_CHARS,
      });
      if (gapPage === null) {
        pagingFailed = true;
        break;
      }
      addItems(gapPage.items);
      const nextEarlier = gapPage.earlierPosition ?? null;
      if (nextEarlier !== null && nextEarlier >= gap.before) {
        pagingFailed = true;
        break;
      }
      if (nextEarlier === null || nextEarlier <= gap.stopAt + 1) {
        pendingGaps.shift();
      } else {
        gap.before = nextEarlier;
      }
    }

    const topGapClosed = !pagingFailed && pendingGaps.length === 0;
    let earlierPosition: number | null =
      priorBackfill !== undefined ? priorBackfill.earlierPosition : (read.earlierPosition ?? null);

    if (topGapClosed) {
      while (
        pagesLeft > 0 &&
        earlierPosition !== null &&
        pendingCompletedRuns.length > 0 &&
        !hasContextForAllPending()
      ) {
        pagesLeft -= 1;
        const olderPage = yield* readLinkedPage(scope, candidate.environmentId, {
          threadId: candidate.threadId,
          view: "messages",
          beforePosition: earlierPosition,
          limit: 40,
          runLimit: MAX_LINKED_RUN_LIMIT,
          maxCharsPerItem: MAX_LINKED_ITEM_CHARS,
        });
        if (olderPage === null) {
          pagingFailed = true;
          break;
        }
        addItems(olderPage.items);
        const nextEarlier = olderPage.earlierPosition ?? null;
        if (nextEarlier !== null && nextEarlier >= earlierPosition) {
          pagingFailed = true;
          break;
        }
        earlierPosition = nextEarlier;
      }
    }

    const newestCoveredPosition = Math.max(
      priorBackfill?.newestCoveredPosition ?? -1,
      maxPosIn(itemsById.values()),
    );
    const hasUnreadPages = pendingGaps.length > 0 || earlierPosition !== null;
    if ((!topGapClosed || !hasContextForAllPending()) && hasUnreadPages) {
      state.pendingBackfillPages.set(backfillKey, {
        itemsById,
        earlierPosition,
        newestCoveredPosition,
        unreadGaps: pendingGaps,
      });
    } else if (topGapClosed && (hasContextForAllPending() || earlierPosition === null)) {
      state.pendingBackfillPages.delete(backfillKey);
    }

    const reachedThreadStart = topGapClosed && !pagingFailed && earlierPosition === null;
    const allItems = [...itemsById.values()].toSorted((a, b) => a.position - b.position);

    // Inspect pending completed runs in ordinal order; stop before any run whose reply (or terse
    // confirmation's user context) could not be read completely so the watermark never skips it.
    const inspectedRuns: SyncCompletedRun[] = [];
    let allRunsInspected = topGapClosed && !pagingFailed;
    if (allRunsInspected) {
      for (const run of pendingCompletedRuns) {
        const runItems = allItems.filter((item) => item.runId === run.runId);
        const assistantItems = runItems.filter(
          (item) => item.type === "assistant_message" && (item.text ?? "").trim() !== "",
        );
        const finalItem = assistantItems.at(-1);
        if (finalItem === undefined) {
          if (!reachedThreadStart) {
            allRunsInspected = false;
            break;
          }
          inspectedRuns.push({
            ordinal: run.ordinal,
            completedAt: run.completedAt!,
            userMessages: [],
            finalAssistantMessage: "",
          });
          continue;
        }
        if (!reachedThreadStart && !runHasCompleteContext(run.runId)) {
          allRunsInspected = false;
          break;
        }
        const progressKey = `${candidate.environmentId}\0${candidate.threadId}\0${finalItem.itemId}`;
        const priorProgress = state.pendingTruncatedItems.get(progressKey);
        let fullText = priorProgress?.text ?? finalItem.text ?? "";
        let truncated = priorProgress !== undefined ? true : finalItem.textTruncated;
        let nextOffset = priorProgress?.nextOffset ?? finalItem.nextTextOffset ?? null;
        let continuationFailed = false;
        for (
          let cont = 0;
          cont < MAX_LINKED_ITEM_CONTINUATIONS && truncated && nextOffset !== null;
          cont += 1
        ) {
          const contPage = yield* readLinkedPage(scope, candidate.environmentId, {
            threadId: candidate.threadId,
            itemId: finalItem.itemId,
            textOffset: nextOffset,
            maxCharsPerItem: MAX_LINKED_ITEM_CHARS,
          });
          if (contPage === null) {
            continuationFailed = true;
            break;
          }
          const chunk = contPage.items.find((item) => item.itemId === finalItem.itemId);
          if (chunk === undefined) {
            continuationFailed = true;
            break;
          }
          fullText += chunk.text ?? "";
          truncated = chunk.textTruncated;
          const nextCandidate = chunk.nextTextOffset ?? null;
          if (truncated && (nextCandidate === null || nextCandidate <= nextOffset)) {
            continuationFailed = true;
            break;
          }
          nextOffset = nextCandidate;
          if (fullText.length >= MAX_ACCUMULATED_REPLY_CHARS) {
            truncated = false;
            break;
          }
        }
        if (continuationFailed) {
          if (nextOffset !== null && fullText.length > (finalItem.text?.length ?? 0)) {
            state.pendingTruncatedItems.set(progressKey, { text: fullText, nextOffset });
          }
          allRunsInspected = false;
          break;
        }
        if (truncated && nextOffset !== null) {
          // Still more chunks to fetch: preserve cursor across passes and do NOT checkpoint yet.
          state.pendingTruncatedItems.set(progressKey, { text: fullText, nextOffset });
          allRunsInspected = false;
          break;
        }
        state.pendingTruncatedItems.delete(progressKey);
        const userMessages = runItems
          .filter((item) => item.type === "user_message" && (item.text ?? "").trim() !== "")
          .map((item) => item.text ?? "");
        inspectedRuns.push({
          ordinal: run.ordinal,
          completedAt: run.completedAt!,
          userMessages,
          finalAssistantMessage: fullText,
        });
      }
    }

    const hasActiveRun =
      read.thread.activeRunId != null ||
      read.recentRuns.some((run) => ACTIVE_LINKED_RUN_STATUSES.has(run.status));
    yield* commitRunsForOwners({
      owners: candidate.owners,
      environmentId: candidate.environmentId,
      threadId: candidate.threadId,
      threadTitle: read.thread.title,
      machineLabel: candidate.machineLabel,
      threadUpdatedAt: hasActiveRun || !allRunsInspected ? null : read.thread.updatedAt,
      runs: inspectedRuns,
      skipBelowCutoffOrdinal: pendingCompletedRuns.length === 0 ? skipBelowCutoffOrdinal : 0,
      allRunsInspected,
    });
  }

  return { synced };
});

/** Background layer running silent thread state sync into each owning Bot's memory. */
export function threadStateSyncLayer(settings: MemorySettings = configuredSettings) {
  if (
    settings.hindsight === undefined &&
    settings.honcho === undefined &&
    settings.graphiti === undefined
  ) {
    return Layer.empty;
  }
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const environment = yield* ServerEnvironment.ServerEnvironment;
      const forwardingOpt = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
      const linksOpt = yield* Effect.serviceOption(PeerLinks.PeerLinks);
      const memory = BotMemory.make(
        settings,
        Effect.fn("ThreadStateSync.findBotConfig")(function* (
          threadId: ThreadId,
          includeArchived = false,
        ) {
          const thread = yield* projections
            .findThread(threadId)
            .pipe(Effect.orElseSucceed(() => null));
          return nukoIsBot(thread) &&
            thread.deletedAt === null &&
            (includeArchived || thread.archivedAt === null)
            ? (thread.botConfig ?? undefined)
            : undefined;
        }),
        {
          listBots: () =>
            nukoBotRoster(projections).pipe(
              Effect.map((bots) => bots.map(({ id }) => id)),
              Effect.orElseSucceed(() => []),
            ),
          botName: (threadId) =>
            projections.findThread(threadId).pipe(
              Effect.map((thread) => thread?.title),
              Effect.orElseSucceed(() => undefined),
            ),
        },
      );
      const state = makeThreadStateSyncState();
      const linked =
        Option.isSome(forwardingOpt) && Option.isSome(linksOpt)
          ? { forwarding: forwardingOpt.value, links: linksOpt.value }
          : undefined;
      const runPass = syncBotThreadStatesPass(
        {
          sql,
          projections,
          environmentId: environment.getEnvironmentId,
          remember: ({ botThreadId, text, saveId, occurredAt }) =>
            memory
              .remember(botThreadId, text, saveId, undefined, { occurredAt, durable: true })
              .pipe(
                Effect.as(true),
                Effect.catchCause(() => Effect.succeed(false)),
              ),
          ...(linked === undefined ? {} : { linked }),
        },
        state,
      ).pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("Silent thread state memory sync pass failed.", { cause }),
        ),
      );
      yield* Effect.forever(Effect.andThen(Effect.sleep(THREAD_STATE_SYNC_INTERVAL), runPass)).pipe(
        Effect.forkScoped,
      );
    }),
  );
}
