// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses SHA-256 for deterministic sync save IDs.
import * as NodeCrypto from "node:crypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { type EnvironmentId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadTimelineItem } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { nukoBotRoster } from "../botRoster.ts";
import { isManagedBox } from "../boxes/registry.ts";
import { linkedWorkerScope } from "../linkedWorkerLaunches.ts";
import * as BotMemory from "./BotMemory.ts";
import { configuredSettings, type MemorySettings } from "./config.ts";
import { clipMemoryText } from "./hygiene.ts";
import {
  asksInWordsWhereNoBotDecides,
  detectIncognitoDirective,
  isOffTheRecord,
} from "./controlRules.ts";
import { botDecidesOffTheRecord } from "./offTheRecord/switch.ts";
import { keepsItsAnswerOut, runsOfTheTurn } from "./offTheRecord/turnRuns.ts";
import { wasNotRead } from "./offTheRecord/unread.ts";
import { stripInjectedMemoryBlocks } from "./provenance.ts";
import { formatMemoryWithScope } from "./scope.ts";
import { holdsSecret, maskSecretsIn } from "./secrets.ts";
import { hasDomainSubject } from "./stateTransition.ts";

/** Fallback interval when domain events are unavailable; local and linked lanes use slower safety cadences. */
const THREAD_STATE_SYNC_INTERVAL = "60 seconds";
const LOCAL_SYNC_SAFETY_INTERVAL = "15 minutes";
const LINKED_SYNC_SAFETY_INTERVAL = "5 minutes";
const EVENT_COALESCE_DELAY = "1 second";
const CONTINUATION_RETRY_DELAY = "5 seconds";
const CONTINUATION_RETRY_MAX_DELAY = "60 seconds";
const STREAM_RECONNECT_DELAY = "5 seconds";
const LINKED_LIST_CONCURRENCY = 4;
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
const PEER_BACKOFF_MAX_MS = 15 * 60_000;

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
  readonly offTheRecord?: boolean | undefined;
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
  readonly offTheRecord?: boolean | undefined;
  readonly finalAssistantMessage: string;
}): string | null {
  if (input.offTheRecord === true) return null;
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

export type ThreadStateSyncScope = "local" | "linked" | "all";

export interface ThreadStateSyncPassResult {
  readonly synced: number;
  readonly hasMoreLocal: boolean;
  readonly hasMoreLinked: boolean;
  readonly hasLinkedTargets: boolean;
}

export interface ThreadStateSyncLoopOptions {
  readonly domainEvents?:
    | Stream.Stream<OrchestrationV2DomainEvent, Orchestrator.OrchestratorV2Error>
    | undefined;
  readonly coalesceDelay?: Duration.Input | undefined;
  readonly localSafetyInterval?: Duration.Input | undefined;
  readonly linkedSafetyInterval?: Duration.Input | undefined;
  readonly fallbackPollInterval?: Duration.Input | undefined;
  readonly retryDelay?: Duration.Input | undefined;
  readonly maxRetryDelay?: Duration.Input | undefined;
  readonly reconnectDelay?: Duration.Input | undefined;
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
    readonly links: Pick<PeerLinks.PeerLinks["Service"], "names">;
  };
  readonly lookbackMs?: number;
  readonly linkedRpcTimeoutMs?: number;
  readonly maxLinkedListCallsPerPass?: number;
}

export interface ThreadStateSyncState {
  ensuredSql: SqlClient.SqlClient | null;
  lastHasLinkedTargets: boolean;
  readonly knownBotRouting: Map<ThreadId, string>;
  readonly peerBackoff: Map<string, { readonly next: number; readonly delay: number }>;
  openWorkCursor: number;
  readonly openWorkSweepVisited: Set<string>;
  projectListCursor: number;
  readonly projectPageCursors: Map<string, number>;
  /** Carries partial progress for unusually large truncated replies across passes so no tail is skipped. */
  readonly pendingTruncatedItems: Map<
    string,
    { readonly projectId: ProjectId | null; readonly text: string; readonly nextOffset: number }
  >;
  /** Carries backward-paging cursors and unread top gaps across passes when large replies exceed one pass's page budget. */
  readonly pendingBackfillPages: Map<
    string,
    {
      readonly projectId: ProjectId | null;
      readonly itemsById: Map<string, OrchestratorMcpThreadTimelineItem>;
      readonly earlierPosition: number | null;
      readonly newestCoveredPosition: number;
      readonly unreadGaps: ReadonlyArray<{ readonly before: number; readonly stopAt: number }>;
    }
  >;
}

export const makeThreadStateSyncState = (): ThreadStateSyncState => ({
  ensuredSql: null,
  lastHasLinkedTargets: false,
  knownBotRouting: new Map(),
  peerBackoff: new Map(),
  openWorkCursor: 0,
  openWorkSweepVisited: new Set(),
  projectListCursor: 0,
  projectPageCursors: new Map(),
  pendingTruncatedItems: new Map(),
  pendingBackfillPages: new Map(),
});

const botRoutingSignature = (botConfig: ThreadBotConfig): string =>
  JSON.stringify({
    chief: botConfig.chief === true,
    projects: (botConfig.projects ?? [])
      .map((project) => `${project.environmentId}\0${project.projectId}`)
      .toSorted(),
  });

const isMissingTableCause = (cause: Cause.Cause<unknown>): boolean =>
  /no such table:/iu.test(Cause.pretty(cause));

const keyEnvironmentId = (key: string): string => {
  const sep = key.indexOf("\0");
  return sep === -1 ? key : key.slice(0, sep);
};

function syncScopeForDomainEvent(
  event: OrchestrationV2DomainEvent,
  homeEnvironmentId: EnvironmentId,
  knownBotRouting: ReadonlyMap<ThreadId, string>,
): ThreadStateSyncScope | null {
  switch (event.type) {
    case "run.updated":
    case "run.created":
      return event.payload.status === "completed" ? "local" : null;
    case "thread.created":
    case "thread.unarchived":
    case "thread.metadata-updated": {
      if (nukoIsBot(event.payload)) {
        const nextSignature = botRoutingSignature(event.payload.botConfig);
        if (
          event.type === "thread.metadata-updated" &&
          knownBotRouting.get(event.payload.id) === nextSignature
        ) {
          return null;
        }
        const hasRemoteProject = (event.payload.botConfig.projects ?? []).some(
          (project) =>
            project.environmentId !== homeEnvironmentId && !isManagedBox(project.environmentId),
        );
        return hasRemoteProject ? "all" : "local";
      }
      if (
        shouldSkipSyncedThread({
          environmentId: "",
          threadId: event.payload.id,
          projectId: event.payload.projectId,
          title: event.payload.title,
          relationshipToParent: event.payload.lineage.relationshipToParent,
          archived: event.payload.archivedAt !== null,
          deletedAt:
            event.payload.deletedAt === null ? null : DateTime.formatIso(event.payload.deletedAt),
        })
      ) {
        return null;
      }
      return "local";
    }
    default:
      return null;
  }
}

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
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows[0] ?? null),
  );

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
    NodeSqliteClient.readOnly,
    Effect.map((rows): ReadonlySet<string> | null => new Set(rows.map((row) => row.thread_id))),
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.interrupt
        : isMissingTableCause(cause)
          ? Effect.succeed(new Set<string>() as ReadonlySet<string> | null)
          : Effect.succeed(null as ReadonlySet<string> | null),
    ),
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
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows): ReadonlyArray<OpenWorkOwnerRow> | null => rows),
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.interrupt
        : isMissingTableCause(cause)
          ? Effect.succeed([] as ReadonlyArray<OpenWorkOwnerRow> | null)
          : Effect.succeed(null as ReadonlyArray<OpenWorkOwnerRow> | null),
    ),
  );

const mayBeOffTheRecordThere = (item: OrchestratorMcpThreadTimelineItem) =>
  botDecidesOffTheRecord() &&
  item.type === "user_message" &&
  item.createdBy === "user" &&
  item.senderThreadId === undefined &&
  item.nukoOffTheRecord !== false;

interface LocalRunMessage {
  readonly id: string;
  readonly run_id: string;
  readonly role: string;
  readonly text: string;
  readonly keeps_answer_out: number;
  readonly not_read: number;
}

const readLocalTurnMessages = (sql: SqlClient.SqlClient, threadId: ThreadId, runId: string) =>
  sql<LocalRunMessage>`
    SELECT
      asked.message_id AS id,
      asked.run_id,
      asked.role,
      ${keepsItsAnswerOut(sql, "asked", "ending.run_id")} AS keeps_answer_out,
      ${sql.literal(wasNotRead("asked"))} AS not_read,
      COALESCE(json_extract(asked.payload_json, '$.text'), '') AS text
    FROM orchestration_v2_projection_messages asked
    CROSS JOIN orchestration_v2_projection_runs ending ON ending.run_id = ${runId}
    WHERE asked.thread_id = ${threadId}
      AND asked.run_id IN ${runsOfTheTurn(sql, sql`${runId}`)}
      AND asked.streaming = 0
      AND json_valid(asked.payload_json)
      AND asked.role IN ('user', 'assistant')
    ORDER BY asked.created_at ASC, asked.rowid ASC
  `.pipe(
    Effect.map((rows): ReadonlyArray<LocalRunMessage> | null => rows),
    Effect.orElseSucceed((): ReadonlyArray<LocalRunMessage> | null => null),
  );

/**
 * Runs one bounded, silent sync pass across local and linked project/orchestrator threads,
 * recording newly completed state changes directly into each owning Bot's memory without waking it.
 */
export const syncBotThreadStatesPass = Effect.fn("ThreadStateSync.pass")(function* (
  deps: ThreadStateSyncDeps,
  state: ThreadStateSyncState = makeThreadStateSyncState(),
  options?: { readonly scope?: ThreadStateSyncScope | undefined },
) {
  const passScope = options?.scope ?? "all";
  const runLocal = passScope === "all" || passScope === "local";
  const runLinked = passScope === "all" || passScope === "linked";

  if (state.ensuredSql !== deps.sql) {
    yield* ensureThreadStateSyncTable(deps.sql);
    state.ensuredSql = deps.sql;
  }
  const roster = yield* nukoBotRoster(deps.projections).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(null),
    ),
  );
  if (roster === null) {
    return {
      synced: 0,
      hasMoreLocal: runLocal,
      hasMoreLinked: runLinked && deps.linked !== undefined,
      hasLinkedTargets: deps.linked !== undefined && state.lastHasLinkedTargets,
    };
  }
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
  const nextBotIds = new Set(bots.map((bot) => bot.id));
  for (const existingId of state.knownBotRouting.keys()) {
    if (!nextBotIds.has(existingId)) state.knownBotRouting.delete(existingId);
  }
  for (const bot of bots) {
    state.knownBotRouting.set(bot.id, botRoutingSignature(bot.botConfig));
  }
  if (bots.length === 0) {
    state.projectPageCursors.clear();
    state.pendingBackfillPages.clear();
    state.pendingTruncatedItems.clear();
    state.openWorkSweepVisited.clear();
    state.lastHasLinkedTargets = false;
    return {
      synced: 0,
      hasMoreLocal: false,
      hasMoreLinked: false,
      hasLinkedTargets: false,
    };
  }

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
  const openWorkRowsResult = yield* loadOpenWorkRows(deps.sql, openWorkSinceIso);
  const openWorkReadFailed = openWorkRowsResult === null;
  const openWorkRows = openWorkRowsResult ?? [];

  const openWorkOwnersByKey = new Map<string, ThreadId[]>();
  for (const row of openWorkRows) {
    const key = `${row.environment_id}\0${row.thread_id}`;
    const owners = openWorkOwnersByKey.get(key) ?? [];
    owners.push(ThreadId.make(row.bot_thread_id));
    openWorkOwnersByKey.set(key, owners);
  }

  const eligibleRemoteProjects = new Set<string>();
  const eligibleRemoteEnvs = new Set<string>();
  for (const bot of bots) {
    for (const project of bot.botConfig.projects ?? []) {
      if (project.environmentId === homeEnvId || isManagedBox(project.environmentId)) continue;
      eligibleRemoteProjects.add(`${project.environmentId}\0${project.projectId}`);
      eligibleRemoteEnvs.add(project.environmentId);
    }
  }
  for (const row of openWorkRows) {
    if (row.environment_id !== "" && !isManagedBox(row.environment_id)) {
      eligibleRemoteEnvs.add(row.environment_id);
    }
  }
  if (!openWorkReadFailed) {
    const isPendingEntryEligible = (
      key: string,
      entry: { readonly projectId: ProjectId | null },
    ) => {
      const sep1 = key.indexOf("\0");
      if (sep1 === -1) return false;
      const envId = key.slice(0, sep1);
      if (!eligibleRemoteEnvs.has(envId)) return false;
      const rest = key.slice(sep1 + 1);
      const sep2 = rest.indexOf("\0");
      const threadId = sep2 === -1 ? rest : rest.slice(0, sep2);
      if (openWorkOwnersByKey.has(`${envId}\0${threadId}`)) return true;
      return entry.projectId !== null && eligibleRemoteProjects.has(`${envId}\0${entry.projectId}`);
    };
    for (const key of state.projectPageCursors.keys()) {
      if (!eligibleRemoteProjects.has(key)) state.projectPageCursors.delete(key);
    }
    for (const [key, entry] of state.pendingBackfillPages) {
      if (!isPendingEntryEligible(key, entry)) state.pendingBackfillPages.delete(key);
    }
    for (const [key, entry] of state.pendingTruncatedItems) {
      if (!isPendingEntryEligible(key, entry)) state.pendingTruncatedItems.delete(key);
    }
    for (const key of state.openWorkSweepVisited) {
      if (!eligibleRemoteEnvs.has(keyEnvironmentId(key))) state.openWorkSweepVisited.delete(key);
    }
  }
  const hasLinkedTargets =
    deps.linked !== undefined &&
    (eligibleRemoteEnvs.size > 0 || (openWorkReadFailed && state.lastHasLinkedTargets));
  state.lastHasLinkedTargets = hasLinkedTargets;

  let synced = 0;
  let hasMoreLocal = runLocal && openWorkReadFailed;
  let hasMoreLinked = runLinked && deps.linked !== undefined && openWorkReadFailed;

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
    let anyFailed = false;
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
                offTheRecord: run.offTheRecord,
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
            anyFailed = true;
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
    return anyFailed;
  });

  // 1. Local completed non-Bot threads (same machine as the owning Bot).
  // Filter to Bot-owned projects/parents/OpenWork threads in SQL with no premature row cap before
  // eligibility and watermark filtering, then process up to MAX_LOCAL_THREADS_PER_PASS eligible
  // threads with every unsynced run in ascending ordinal order.
  if (runLocal) {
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
      ...new Set(
        openWorkRows.filter((row) => row.environment_id === "").map((row) => row.thread_id),
      ),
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
    const localRunRows =
      routineThreadIds === null
        ? null
        : yield* deps.sql<LocalCandidateRunRow>`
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
    `.pipe(
            Effect.map((rows): ReadonlyArray<LocalCandidateRunRow> | null => rows),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.succeed(null as ReadonlyArray<LocalCandidateRunRow> | null),
            ),
          );

    const localRunsByThread = new Map<string, LocalCandidateRunRow[]>();
    if (localRunRows === null || routineThreadIds === null) {
      hasMoreLocal = true;
    } else {
      for (const row of localRunRows) {
        if (routineThreadIds.has(row.thread_id)) continue;
        const list = localRunsByThread.get(row.thread_id) ?? [];
        list.push(row);
        localRunsByThread.set(row.thread_id, list);
      }
    }

    let processedLocalThreads = 0;
    for (const [rawThreadId, threadRuns] of localRunsByThread) {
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

      if (processedLocalThreads >= MAX_LOCAL_THREADS_PER_PASS) {
        hasMoreLocal = true;
        break;
      }

      processedLocalThreads += 1;
      const runs: SyncCompletedRun[] = [];
      let allLocalRunsInspected = true;
      for (const runRow of orderedUnsynced) {
        const turn = yield* readLocalTurnMessages(deps.sql, threadId, runRow.run_id);
        if (turn === null) {
          allLocalRunsInspected = false;
          hasMoreLocal = true;
          break;
        }
        const msgs = turn.filter(({ run_id }) => run_id === runRow.run_id);
        const finalAssistant =
          msgs.findLast((m) => m.role === "assistant" && m.text.trim() !== "")?.text ?? "";
        runs.push({
          ordinal: runRow.ordinal,
          completedAt: runRow.completed_at,
          userMessages: msgs
            .filter((m) => m.role === "user" && m.not_read === 0 && m.text.trim() !== "")
            .map((m) => m.text),
          offTheRecord: turn.some(
            ({ id, role, text, keeps_answer_out }) =>
              keeps_answer_out === 1 ||
              isOffTheRecord(id) ||
              (localParents.length === 0 && role === "user" && asksInWordsWhereNoBotDecides(text)),
          ),
          finalAssistantMessage: finalAssistant,
        });
      }
      const commitFailed = yield* commitRunsForOwners({
        owners,
        environmentId: "",
        threadId,
        threadTitle: sample.title,
        threadUpdatedAt: allLocalRunsInspected ? sample.updated_at : null,
        runs,
        allRunsInspected: allLocalRunsInspected,
      });
      if (commitFailed) hasMoreLocal = true;
    }
  }

  // 2. Linked-machine threads (e.g. orchestrator or project threads steered by the owner on another Mac).
  if (!runLinked || deps.linked === undefined || !hasLinkedTargets) {
    return { synced, hasMoreLocal, hasMoreLinked, hasLinkedTargets };
  }
  const linked = deps.linked;
  const allLinks = yield* linked.links.names.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(null),
    ),
  );
  if (allLinks === null) {
    return { synced, hasMoreLocal, hasMoreLinked: true, hasLinkedTargets };
  }
  const activeNonBoxLinkEnvs = new Set(
    allLinks
      .filter((link) => !isManagedBox(link.environmentId))
      .map((link) => link.environmentId as string),
  );
  for (const key of state.projectPageCursors.keys()) {
    if (!activeNonBoxLinkEnvs.has(keyEnvironmentId(key))) state.projectPageCursors.delete(key);
  }
  for (const key of state.pendingBackfillPages.keys()) {
    if (!activeNonBoxLinkEnvs.has(keyEnvironmentId(key))) state.pendingBackfillPages.delete(key);
  }
  for (const key of state.pendingTruncatedItems.keys()) {
    if (!activeNonBoxLinkEnvs.has(keyEnvironmentId(key))) state.pendingTruncatedItems.delete(key);
  }
  for (const key of state.openWorkSweepVisited) {
    if (!activeNonBoxLinkEnvs.has(keyEnvironmentId(key))) state.openWorkSweepVisited.delete(key);
  }
  const reachableLinks = new Map(
    allLinks
      .filter(
        (link) =>
          !isManagedBox(link.environmentId) &&
          (state.peerBackoff.get(link.environmentId)?.next ?? 0) <= nowMs,
      )
      .map((link) => [link.environmentId, link]),
  );
  if (reachableLinks.size === 0) {
    return { synced, hasMoreLocal, hasMoreLinked, hasLinkedTargets };
  }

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
  const selectedQueries: Array<{
    readonly key: string;
    readonly envId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly scopeBot: SyncBotEntry;
  }> = [];
  for (let i = 0; i < projectQueryList.length && selectedQueries.length < listBudget; i += 1) {
    const idx = (state.projectListCursor + i) % projectQueryList.length;
    const query = projectQueryList[idx]!;
    if ((state.peerBackoff.get(query.envId)?.next ?? 0) > nowMs) continue;
    selectedQueries.push(query);
  }

  const listResults = yield* Effect.forEach(
    selectedQueries,
    (query) => {
      const cursor = state.projectPageCursors.get(query.key) ?? 0;
      const scope: McpInvocationScope = linkedWorkerScope(
        homeEnvId,
        query.scopeBot.id,
        query.scopeBot.providerInstanceId,
      );
      return linked.forwarding
        .call(scope, OrchestratorToolkit.tools.t3_thread_list, query.envId, {
          projectId: query.projectId,
          cursor,
          limit: MAX_LINKED_THREADS_PER_PROJECT,
        })
        .pipe(
          Effect.timeout(linkedRpcTimeoutMs),
          Effect.map((listed) => ({ query, listed })),
          Effect.catchCause(() => Effect.succeed({ query, listed: null })),
        );
    },
    { concurrency: LINKED_LIST_CONCURRENCY },
  );

  const peerBatchOutcome = new Map<string, { succeeded: boolean; failed: boolean }>();
  for (const { query, listed } of listResults) {
    const outcome = peerBatchOutcome.get(query.envId) ?? { succeeded: false, failed: false };
    if (listed === null) outcome.failed = true;
    else outcome.succeeded = true;
    peerBatchOutcome.set(query.envId, outcome);
  }
  for (const [envId, outcome] of peerBatchOutcome) {
    if (outcome.succeeded) notePeerSuccess(envId);
    else if (outcome.failed) notePeerFailure(envId);
  }

  for (const { query, listed } of listResults) {
    if (listed === null) continue;
    // Page forward only while the oldest item on this page is still inside the lookback window.
    const oldestOnPageMs = listed.threads.reduce(
      (min, item) => Math.min(min, Date.parse(item.updatedAt)),
      Number.POSITIVE_INFINITY,
    );
    if (listed.nextCursor !== null && oldestOnPageMs >= cutoffMs) {
      state.projectPageCursors.set(query.key, listed.nextCursor);
    } else {
      state.projectPageCursors.delete(query.key);
    }
    const machineLabel = reachableLinks.get(query.envId)?.label ?? query.envId;
    for (const thread of listed.threads) {
      if (Date.parse(thread.updatedAt) < cutoffMs) continue;
      if (
        shouldSkipSyncedThread({
          environmentId: query.envId,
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
        environmentId: query.envId,
        homeEnvironmentId: homeEnvId,
        projectId: thread.projectId,
        openWorkOwnerIds: openWorkOwnersByKey.get(`${query.envId}\0${thread.threadId}`),
      });
      if (owners.length === 0) continue;
      linkedCandidates.set(`${query.envId}\0${thread.threadId}`, {
        environmentId: query.envId,
        threadId: thread.threadId,
        title: thread.title,
        machineLabel,
        updatedAt: thread.updatedAt,
        owners,
        scopeBot: owners[0]!,
      });
    }
  }
  if (projectQueryList.length > 0 && selectedQueries.length > 0) {
    state.projectListCursor =
      (state.projectListCursor + selectedQueries.length) % projectQueryList.length;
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
    if (linkedCandidates.has(key) || state.openWorkSweepVisited.has(key)) continue;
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
  let hitLinkedReadCap = false;
  for (const candidate of linkedCandidates.values()) {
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

    if (linkedReads >= MAX_LINKED_READS_PER_PASS) {
      hitLinkedReadCap = true;
      hasMoreLinked = true;
      break;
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
      if (candidate.updatedAt === null) {
        state.openWorkSweepVisited.add(`${candidate.environmentId}\0${candidate.threadId}`);
      }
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
        projectId: read.thread.projectId,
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
            state.pendingTruncatedItems.set(progressKey, {
              projectId: read.thread.projectId,
              text: fullText,
              nextOffset,
            });
          }
          allRunsInspected = false;
          break;
        }
        if (truncated && nextOffset !== null) {
          // Still more chunks to fetch: preserve cursor across passes and do NOT checkpoint yet.
          state.pendingTruncatedItems.set(progressKey, {
            projectId: read.thread.projectId,
            text: fullText,
            nextOffset,
          });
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
          offTheRecord: runItems.some(mayBeOffTheRecordThere),
          finalAssistantMessage: fullText,
        });
      }
    }

    const hasActiveRun =
      read.thread.activeRunId != null ||
      read.recentRuns.some((run) => ACTIVE_LINKED_RUN_STATUSES.has(run.status));
    const commitFailed = yield* commitRunsForOwners({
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
    if (commitFailed) hasMoreLinked = true;
    else if (candidate.updatedAt === null && allRunsInspected) {
      state.openWorkSweepVisited.add(backfillKey);
    }
  }

  if (!hitLinkedReadCap) {
    state.openWorkSweepVisited.clear();
  }

  const hasActivePendingKey = (keys: Iterable<string>) => {
    for (const key of keys) {
      const envId = keyEnvironmentId(key);
      if (
        reachableLinks.has(envId as EnvironmentId) &&
        (state.peerBackoff.get(envId)?.next ?? 0) <= nowMs
      ) {
        return true;
      }
    }
    return false;
  };
  if (
    hasActivePendingKey(state.pendingBackfillPages.keys()) ||
    hasActivePendingKey(state.pendingTruncatedItems.keys()) ||
    hasActivePendingKey(state.projectPageCursors.keys())
  ) {
    hasMoreLinked = true;
  }

  return { synced, hasMoreLocal, hasMoreLinked, hasLinkedTargets };
});

export const startThreadStateSyncLoop = Effect.fn("ThreadStateSync.loop")(function* (
  deps: ThreadStateSyncDeps,
  state: ThreadStateSyncState = makeThreadStateSyncState(),
  options?: ThreadStateSyncLoopOptions,
) {
  const homeEnvId = yield* deps.environmentId;
  const coalesceDelayMs = Duration.toMillis(
    Duration.fromInputUnsafe(options?.coalesceDelay ?? EVENT_COALESCE_DELAY),
  );
  const localSafetyIntervalMs = Duration.toMillis(
    Duration.fromInputUnsafe(options?.localSafetyInterval ?? LOCAL_SYNC_SAFETY_INTERVAL),
  );
  const linkedSafetyIntervalMs = Duration.toMillis(
    Duration.fromInputUnsafe(options?.linkedSafetyInterval ?? LINKED_SYNC_SAFETY_INTERVAL),
  );
  const fallbackPollIntervalMs = Duration.toMillis(
    Duration.fromInputUnsafe(options?.fallbackPollInterval ?? THREAD_STATE_SYNC_INTERVAL),
  );
  const retryDelayMs = Duration.toMillis(
    Duration.fromInputUnsafe(options?.retryDelay ?? CONTINUATION_RETRY_DELAY),
  );
  const maxRetryDelayMs = Duration.toMillis(
    Duration.fromInputUnsafe(options?.maxRetryDelay ?? CONTINUATION_RETRY_MAX_DELAY),
  );
  const reconnectDelayMs = Duration.toMillis(
    Duration.fromInputUnsafe(options?.reconnectDelay ?? STREAM_RECONNECT_DELAY),
  );

  let linkedTargetsActive = false;

  const runPassSafe = (scope: "local" | "linked") =>
    syncBotThreadStatesPass(deps, state, { scope }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("Silent thread state memory sync pass failed.", { cause }).pipe(
              Effect.as({
                synced: 0,
                hasMoreLocal: scope === "local",
                hasMoreLinked: scope === "linked" && deps.linked !== undefined,
                hasLinkedTargets: deps.linked !== undefined && linkedTargetsActive,
              } satisfies ThreadStateSyncPassResult),
            ),
      ),
    );

  const makeLane = (config: {
    readonly scope: "local" | "linked";
    readonly getSafetyIntervalMs: () => number | null;
    readonly hasMore: (result: ThreadStateSyncPassResult) => boolean;
    readonly onResult: (result: ThreadStateSyncPassResult) => Effect.Effect<void>;
  }) => {
    let currentWake: Deferred.Deferred<void> | null = null;
    let pendingAtMs: number | null = null;
    let nextSafetyAtMs: number | null = null;
    let retryStreak = 0;

    const wakeNow = () => {
      const wake = currentWake;
      return wake === null ? Effect.void : Deferred.succeed(wake, undefined).pipe(Effect.asVoid);
    };

    const schedule = (delayMs: number) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((nowMs) => {
          const dueAt = nowMs + delayMs;
          pendingAtMs = pendingAtMs === null ? dueAt : Math.min(pendingAtMs, dueAt);
          return wakeNow();
        }),
      );

    const start = Effect.forever(
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        let shouldRun = false;
        let waitMs: number | null = null;

        if (pendingAtMs !== null) {
          if (pendingAtMs <= nowMs) {
            shouldRun = true;
            pendingAtMs = null;
          } else {
            waitMs = pendingAtMs - nowMs;
          }
        }

        const safetyInterval = config.getSafetyIntervalMs();
        if (safetyInterval === null) {
          nextSafetyAtMs = null;
        } else if (nextSafetyAtMs !== null) {
          if (nextSafetyAtMs <= nowMs) {
            shouldRun = true;
            nextSafetyAtMs = null;
          } else {
            const safetyWait = nextSafetyAtMs - nowMs;
            waitMs = waitMs === null ? safetyWait : Math.min(waitMs, safetyWait);
          }
        }

        if (shouldRun) {
          const result = yield* runPassSafe(config.scope);
          const afterMs = yield* Clock.currentTimeMillis;
          yield* config.onResult(result);

          const nextSafety = config.getSafetyIntervalMs();
          nextSafetyAtMs = nextSafety === null ? null : nowMs + nextSafety;

          if (config.hasMore(result)) {
            const delayMs = Math.min(retryDelayMs * 2 ** Math.min(retryStreak, 6), maxRetryDelayMs);
            retryStreak = result.synced > 0 ? 0 : retryStreak + 1;
            const retryAt = afterMs + delayMs;
            pendingAtMs = pendingAtMs === null ? retryAt : Math.min(pendingAtMs, retryAt);
          } else {
            retryStreak = 0;
          }
          return;
        }

        const wake = Deferred.makeUnsafe<void>();
        currentWake = wake;
        const timerFiber =
          waitMs === null
            ? null
            : yield* Effect.sleep(Duration.millis(waitMs)).pipe(
                Effect.andThen(Deferred.succeed(wake, undefined)),
                Effect.asVoid,
                Effect.forkChild({ startImmediately: true }),
              );
        yield* Deferred.await(wake).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              if (currentWake === wake) currentWake = null;
              return timerFiber === null ? Effect.void : Fiber.interrupt(timerFiber);
            }),
          ),
        );
      }),
    ).pipe(Effect.forkScoped({ startImmediately: true }));

    return { schedule, wakeNow, start };
  };

  const linkedLane =
    deps.linked === undefined
      ? null
      : makeLane({
          scope: "linked",
          getSafetyIntervalMs: () =>
            options?.domainEvents === undefined
              ? fallbackPollIntervalMs
              : linkedTargetsActive
                ? linkedSafetyIntervalMs
                : null,
          hasMore: (result) => result.hasMoreLinked,
          onResult: (result) =>
            Effect.sync(() => {
              linkedTargetsActive = result.hasLinkedTargets;
            }),
        });

  const localLane = makeLane({
    scope: "local",
    getSafetyIntervalMs: () =>
      options?.domainEvents === undefined ? fallbackPollIntervalMs : localSafetyIntervalMs,
    hasMore: (result) => result.hasMoreLocal,
    onResult: (result) =>
      Effect.suspend(() => {
        const wasLinkedActive = linkedTargetsActive;
        linkedTargetsActive = result.hasLinkedTargets;
        if (linkedLane === null) return Effect.void;
        if (!wasLinkedActive && linkedTargetsActive) {
          return linkedLane.schedule(0);
        }
        if (wasLinkedActive && !linkedTargetsActive) {
          return linkedLane.wakeNow();
        }
        return Effect.void;
      }),
  });

  const scheduleScope = Effect.fn("ThreadStateSync.scheduleScope")(function* (
    scope: ThreadStateSyncScope,
    delayMs: number,
  ) {
    if (scope === "all" || scope === "local") {
      yield* localLane.schedule(delayMs);
    }
    if ((scope === "all" || scope === "linked") && linkedLane !== null) {
      yield* linkedLane.schedule(delayMs);
    }
  });

  if (options?.domainEvents !== undefined) {
    const events = options.domainEvents;
    const listen = (): Effect.Effect<void> =>
      Stream.runForEach(events, (event) => {
        const scope = syncScopeForDomainEvent(event, homeEnvId, state.knownBotRouting);
        return scope === null ? Effect.void : scheduleScope(scope, coalesceDelayMs);
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("Thread state sync domain event stream failed; reconnecting.", {
                cause,
              }).pipe(
                Effect.andThen(Effect.sleep(Duration.millis(reconnectDelayMs))),
                Effect.andThen(scheduleScope(linkedTargetsActive ? "all" : "local", 0)),
                Effect.andThen(Effect.suspend(listen)),
              ),
        ),
      );
    yield* listen().pipe(Effect.forkScoped({ startImmediately: true }));
  }

  yield* localLane.schedule(0);
  if (linkedLane !== null) {
    yield* linkedLane.start;
  }
  yield* localLane.start;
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
      const orchestratorOpt = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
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
      yield* startThreadStateSyncLoop(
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
        Option.isSome(orchestratorOpt)
          ? { domainEvents: orchestratorOpt.value.streamReactorEvents("lifecycle") }
          : undefined,
      );
    }),
  );
}
