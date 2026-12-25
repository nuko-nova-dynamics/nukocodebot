import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { NukoLinkedBot } from "@t3tools/contracts/bots";
import { nukoAgentText } from "@t3tools/contracts/nuko/botTurnNote";
import type { OrchestrationV2LinkedSender } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import type * as BotService from "../bots/BotService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { assertTargetWithinLimits } from "../mcp/threadAccess.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { nukoClosingTextFields } from "./botTurnNote.ts";
import { mcpFailure } from "./mcpHelpers.ts";
import { NukoPeerCoalescedProbe, NukoPeerIdleProbe } from "./peerDownGate.ts";
import { nukoTellRelayLost } from "./undeliveredAnswer.ts";
import { NUKO_RELAYED } from "./usageLimitSend.ts";

/** Stale roster entries and undelivered queued sends expire after 24 hours. */
export const BOT_RELAY_TTL_MS = 24 * 60 * 60_000;
/** Per-RPC cap so a stalled peer never blocks relay sync for other peers or worker watches. */
const RELAY_CALL_TIMEOUT = "15 seconds";
/** Keep pulling briefly after a watch ends so a worker's final t3_bot_message is still collected. */
export const BOT_RELAY_WATCH_GRACE_MS = 60_000;
export const BOT_RELAY_DRAIN_REFRESH_MS = 30_000;
export const BOT_RELAY_ROSTER_CACHE_TTL_MS = 60_000;
export const BOT_RELAY_DRAIN_POLL_INITIAL_MS = 30_000;
export const BOT_RELAY_DRAIN_POLL_MAX_MS = 5 * 60_000;
const PEER_STATE_REFRESH_MS = 60 * 60_000;
const MAX_ROSTER_BOTS_PER_PEER = 200;
const MAX_AUTHORIZED_WORKERS_PER_PEER = 500;
const MAX_PENDING_OUTBOX_PER_PEER = 200;
const MAX_PULL_BATCH = 25;
const MAX_ACK_IDS = 100;
const MAX_TITLE_CHARS = 200;
const MAX_MESSAGE_CHARS = 200_000;

/** One live Bot advertised by a linked peer that connects into this server. */
export const RelayBotEntry = Schema.Struct({
  threadId: ThreadId,
  name: TrimmedNonEmptyString,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
export type RelayBotEntry = typeof RelayBotEntry.Type;

/**
 * One queued `t3_bot_message` waiting for its destination peer to pull and deliver.
 * Never carries Bot turn attestation: one-way relay has no home-side grant for verified claims.
 */
export const RelayOutboxItem = Schema.Struct({
  id: Schema.String,
  botThreadId: ThreadId,
  botName: Schema.String,
  senderThreadId: ThreadId,
  senderTitle: Schema.String,
  senderRuntimeMode: RuntimeMode,
  senderInteractionMode: ProviderInteractionMode,
  senderBot: Schema.optional(NukoLinkedBot),
  message: Schema.String,
  mode: Schema.Literals(["auto", "queue"]),
  createdAt: Schema.Number,
});
export type RelayOutboxItem = typeof RelayOutboxItem.Type;

const RelayRejectionCode = Schema.Literals(["mode_ceiling", "bot_unavailable", "not_authorized"]);
type RelayRejectionCode = typeof RelayRejectionCode.Type;

const RelayRejection = Schema.Struct({
  id: Schema.String,
  code: RelayRejectionCode,
});
type RelayRejection = typeof RelayRejection.Type;

const sanitizeSingleLine = (value: string) =>
  value
    .replace(/[\r\n]+/gu, " ")
    .trim()
    .slice(0, MAX_TITLE_CHARS);

const renderRejectionNotice = (code: RelayRejectionCode): string => {
  switch (code) {
    case "mode_ceiling":
      return "A relayed Bot message was not delivered because the target Bot now runs in a mode above this thread's limit.";
    case "bot_unavailable":
      return "A relayed Bot message was not delivered because the target Bot is no longer available.";
    case "not_authorized":
      return "A relayed Bot message was not delivered because this thread is not authorized to relay to that Bot.";
  }
};

const RelayParameters = Schema.Struct({
  bots: Schema.Array(RelayBotEntry),
  authorizedWorkers: Schema.optional(Schema.Array(ThreadId)),
  addAuthorizedWorker: Schema.optional(ThreadId),
  ackIds: Schema.optional(Schema.Array(Schema.String)),
  rejections: Schema.optional(Schema.Array(RelayRejection)),
});
export type NukoPeerBotRelayParameters = typeof RelayParameters.Type;

const RelayResult = Schema.Struct({
  pending: Schema.Array(RelayOutboxItem),
});
export type NukoPeerBotRelayResult = typeof RelayResult.Type;

/** Authenticated peer link caller (never a local thread or regular OAuth client). */
const peerCaller = (scope: McpInvocationContext.McpInvocationScope | undefined) => {
  const client = scope?.client;
  return scope?.thread === undefined &&
    client?.linked === true &&
    client.peerEnvironmentId !== undefined
    ? client
    : undefined;
};

/**
 * Internal peer sync for one-way linked environments: the Bot-hosting machine pushes its live Bot
 * roster and pulls queued `t3_bot_message` sends from watched workers on peers without a link back.
 */
export const NukoPeerBotRelay = Tool.make("t3_peer_bot_relay", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
  ],
  description:
    "Sync this linked machine's Bot roster and pull queued Bot messages destined for it.",
  parameters: RelayParameters,
  success: RelayResult,
}).annotate(McpSchema.EnabledWhen, () => {
  const fiber = Fiber.getCurrent();
  return (
    peerCaller(
      fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext),
    ) !== undefined
  );
});

const initLock = Semaphore.makeUnsafe(1);
const initializedDbs = new WeakSet<SqlClient.SqlClient>();

interface PeerWriteCacheEntry {
  rosterSig?: string;
  rosterWrittenAtMs?: number;
  workersSig?: string;
  workersWrittenAtMs?: number;
}
const peerWriteCaches = new WeakMap<SqlClient.SqlClient, Map<string, PeerWriteCacheEntry>>();

const getPeerWriteCache = (sql: SqlClient.SqlClient) => {
  let cache = peerWriteCaches.get(sql);
  if (cache === undefined) {
    cache = new Map<string, PeerWriteCacheEntry>();
    peerWriteCaches.set(sql, cache);
  }
  return cache;
};

const clearPeerWriteCacheSession = (sql: SqlClient.SqlClient, sessionId: string) => {
  const cache = peerWriteCaches.get(sql);
  if (cache === undefined) return;
  const suffix = `\0${sessionId}`;
  for (const key of cache.keys()) {
    if (key.endsWith(suffix)) cache.delete(key);
  }
};

const rosterSignature = (bots: ReadonlyArray<RelayBotEntry>, machineLabel = ""): string =>
  JSON.stringify([
    machineLabel,
    ...bots
      .map((bot) => [bot.threadId, bot.name, bot.runtimeMode, bot.interactionMode] as const)
      .toSorted((left, right) => left[0].localeCompare(right[0])),
  ]);

const workersSignature = (workers: Iterable<ThreadId>): string =>
  JSON.stringify([...new Set(workers)].toSorted());

const ensureBotRelayTables = (sql: SqlClient.SqlClient) =>
  initializedDbs.has(sql)
    ? Effect.void
    : initLock.withPermit(
        Effect.gen(function* () {
          if (initializedDbs.has(sql)) return;
          yield* sql`
            CREATE TABLE IF NOT EXISTS nuko_peer_bot_roster (
              peer_environment_id TEXT NOT NULL,
              session_id TEXT NOT NULL,
              bot_thread_id TEXT NOT NULL,
              machine_label TEXT NOT NULL,
              bot_name TEXT NOT NULL,
              bot_runtime_mode TEXT NOT NULL,
              bot_interaction_mode TEXT NOT NULL,
              updated_at INTEGER NOT NULL,
              PRIMARY KEY (peer_environment_id, session_id, bot_thread_id)
            )
          `;
          yield* sql`
            CREATE INDEX IF NOT EXISTS idx_nuko_peer_bot_roster_session_updated
            ON nuko_peer_bot_roster (session_id, updated_at)
          `;
          yield* sql`
            CREATE TABLE IF NOT EXISTS nuko_peer_bot_outbox (
              id TEXT PRIMARY KEY,
              peer_environment_id TEXT NOT NULL,
              session_id TEXT NOT NULL,
              request_key TEXT,
              bot_thread_id TEXT NOT NULL,
              bot_name TEXT NOT NULL,
              sender_thread_id TEXT NOT NULL,
              sender_title TEXT NOT NULL,
              sender_runtime_mode TEXT NOT NULL,
              sender_interaction_mode TEXT NOT NULL,
              sender_bot_json TEXT,
              message TEXT NOT NULL,
              mode TEXT NOT NULL,
              created_at INTEGER NOT NULL
            )
          `;
          yield* sql`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_nuko_peer_bot_outbox_session_request_key
            ON nuko_peer_bot_outbox (peer_environment_id, session_id, request_key)
            WHERE request_key IS NOT NULL
          `;
          yield* sql`
            CREATE INDEX IF NOT EXISTS idx_nuko_peer_bot_outbox_session_created
            ON nuko_peer_bot_outbox (peer_environment_id, session_id, created_at)
          `;
          yield* sql`
            CREATE TABLE IF NOT EXISTS nuko_peer_bot_authorized_workers (
              peer_environment_id TEXT NOT NULL,
              session_id TEXT NOT NULL,
              worker_thread_id TEXT NOT NULL,
              updated_at INTEGER NOT NULL,
              PRIMARY KEY (peer_environment_id, session_id, worker_thread_id)
            )
          `;
          yield* sql`
            CREATE INDEX IF NOT EXISTS idx_nuko_peer_bot_authorized_workers_session_worker
            ON nuko_peer_bot_authorized_workers (session_id, worker_thread_id, updated_at)
          `;
          yield* sql`
            CREATE TABLE IF NOT EXISTS nuko_bot_relay_drain (
              peer_environment_id TEXT NOT NULL,
              worker_thread_id TEXT NOT NULL,
              active INTEGER NOT NULL DEFAULT 1,
              last_seen_ms INTEGER NOT NULL,
              PRIMARY KEY (peer_environment_id, worker_thread_id)
            )
          `;
          initializedDbs.add(sql);
        }),
      );

const decodeLinkedBot = Schema.decodeUnknownOption(Schema.fromJsonString(NukoLinkedBot));
const encodeLinkedBot = Schema.encodeEffect(Schema.fromJsonString(NukoLinkedBot));
const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
const decodeInteractionMode = Schema.decodeUnknownOption(ProviderInteractionMode);

const stripLinkPrefix = (label: string) => {
  const trimmed = label.startsWith(PeerLinks.LINK_CLIENT_NAME_PREFIX)
    ? label.slice(PeerLinks.LINK_CLIENT_NAME_PREFIX.length)
    : label;
  const clean = trimmed.trim().slice(0, MAX_TITLE_CHARS);
  return clean === "" ? label.trim().slice(0, MAX_TITLE_CHARS) : clean;
};

interface RosterRow {
  readonly peer_environment_id: string;
  readonly session_id: string;
  readonly bot_thread_id: string;
  readonly machine_label: string;
  readonly bot_name: string;
  readonly bot_runtime_mode: string;
  readonly bot_interaction_mode: string;
  readonly updated_at: number;
}

interface OutboxRow {
  readonly id: string;
  readonly bot_thread_id: string;
  readonly bot_name: string;
  readonly sender_thread_id: string;
  readonly sender_title: string;
  readonly sender_runtime_mode: string;
  readonly sender_interaction_mode: string;
  readonly sender_bot_json: string | null;
  readonly message: string;
  readonly mode: string;
  readonly created_at: number;
}

export interface InboundPeerBotEntry {
  readonly name: string;
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly sessionId: string;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

const storageFailure = () =>
  mcpFailure("Bot relay storage could not be read or saved.", "orchestration_error");

/**
 * Checks whether `sessionId` is still live in `auth_sessions` when that table exists.
 * Returns `false` and purges that session's relay rows when revoked or expired.
 */
const isSessionActiveOrUnchecked = Effect.fn("Nuko.isRelaySessionActive")(function* (
  sql: SqlClient.SqlClient,
  sessionId: string,
  nowMs: number,
) {
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'auth_sessions' LIMIT 1
  `.pipe(Effect.orElseSucceed(() => []));
  if (tables.length === 0) return true;
  const rows = yield* sql<{
    readonly revoked_at: string | null;
    readonly expires_at: string;
  }>`
    SELECT revoked_at, expires_at FROM auth_sessions WHERE session_id = ${sessionId} LIMIT 1
  `.pipe(Effect.orElseSucceed(() => []));
  const session = rows[0];
  if (session === undefined) return false;
  if (session.revoked_at !== null) return false;
  const expiresAt = Date.parse(session.expires_at);
  return Number.isFinite(expiresAt) && expiresAt > nowMs;
});

const purgeSessionRelayState = (sql: SqlClient.SqlClient, sessionId: string) =>
  Effect.sync(() => clearPeerWriteCacheSession(sql, sessionId)).pipe(
    Effect.andThen(
      Effect.all(
        [
          sql`DELETE FROM nuko_peer_bot_roster WHERE session_id = ${sessionId}`.pipe(Effect.ignore),
          sql`DELETE FROM nuko_peer_bot_authorized_workers WHERE session_id = ${sessionId}`.pipe(
            Effect.ignore,
          ),
        ],
        { discard: true },
      ),
    ),
  );

const relayNoticeId = (
  peerEnvironmentId: string,
  sessionId: string,
  { id, created_at }: Pick<OutboxRow, "id" | "created_at">,
) =>
  Effect.map(
    hashHex(`${peerEnvironmentId}\n${sessionId}\n${id}\n${created_at}`),
    (key) => `nuko-bot-relay-refused:${key}`,
  );

interface LostRow extends Pick<
  OutboxRow,
  "id" | "bot_thread_id" | "bot_name" | "sender_thread_id" | "created_at"
> {
  readonly peer_environment_id: string;
  readonly session_id: string;
  readonly start: string;
}

export const nukoTellLostRelays = Effect.fn("Nuko.tellLostRelays")(function* (
  sql: SqlClient.SqlClient,
  threads: ThreadManagement.ThreadManagementServiceShape,
) {
  yield* ensureBotRelayTables(sql);
  const now = yield* Clock.currentTimeMillis;
  const cutoff = now - BOT_RELAY_TTL_MS;
  const lost = yield* sql<LostRow>`
    SELECT waiting.id, waiting.peer_environment_id, waiting.session_id, waiting.bot_thread_id,
      waiting.bot_name, waiting.sender_thread_id, waiting.created_at,
      substr(waiting.message, 1, 200) AS start
    FROM nuko_peer_bot_outbox AS waiting
    LEFT JOIN auth_sessions AS link ON link.session_id = waiting.session_id
    WHERE waiting.created_at < ${cutoff} OR link.session_id IS NULL
      OR link.revoked_at IS NOT NULL OR unixepoch(link.expires_at, 'subsec') * 1000 <= ${now}
  `;
  for (const row of lost) {
    const told = yield* nukoTellRelayLost(threads, {
      id: yield* relayNoticeId(row.peer_environment_id, row.session_id, row),
      sender: ThreadId.make(row.sender_thread_id),
      bot: ThreadId.make(row.bot_thread_id),
      botName: row.bot_name,
      environmentId: EnvironmentId.make(row.peer_environment_id),
      start: row.start,
      expired: row.created_at < cutoff,
    });
    if (told)
      yield* sql`
        DELETE FROM nuko_peer_bot_outbox
        WHERE id = ${row.id} AND session_id = ${row.session_id}
          AND peer_environment_id = ${row.peer_environment_id} AND created_at = ${row.created_at}
      `;
  }
});

/** Lists non-stale Bots advertised by the specific inbound link session that launched the caller. */
export const listInboundPeerBots = Effect.fn("Nuko.listInboundPeerBots")(function* (options: {
  readonly sessionId: string;
  readonly excludeEnvironments?: ReadonlySet<EnvironmentId> | undefined;
}) {
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(sqlOpt)) return [] as ReadonlyArray<InboundPeerBotEntry>;
  const sql = sqlOpt.value;
  yield* ensureBotRelayTables(sql).pipe(Effect.mapError(storageFailure));
  const now = yield* Clock.currentTimeMillis;
  const active = yield* isSessionActiveOrUnchecked(sql, options.sessionId, now);
  if (!active) {
    yield* purgeSessionRelayState(sql, options.sessionId);
    return [] as ReadonlyArray<InboundPeerBotEntry>;
  }
  const cutoff = now - BOT_RELAY_TTL_MS;
  const rows = yield* sql<RosterRow>`
    SELECT
      peer_environment_id, session_id, bot_thread_id, machine_label,
      bot_name, bot_runtime_mode, bot_interaction_mode, updated_at
    FROM nuko_peer_bot_roster
    WHERE session_id = ${options.sessionId}
      AND updated_at >= ${cutoff}
    ORDER BY peer_environment_id ASC, bot_name ASC
  `.pipe(Effect.mapError(storageFailure));
  const entries: Array<InboundPeerBotEntry> = [];
  for (const row of rows) {
    const environmentId = EnvironmentId.make(row.peer_environment_id);
    if (options.excludeEnvironments?.has(environmentId) === true) continue;
    const runtimeMode = decodeRuntimeMode(row.bot_runtime_mode);
    const interactionMode = decodeInteractionMode(row.bot_interaction_mode);
    if (Option.isNone(runtimeMode) || Option.isNone(interactionMode)) continue;
    entries.push({
      name: row.bot_name,
      threadId: ThreadId.make(row.bot_thread_id),
      environmentId,
      machine: row.machine_label,
      sessionId: row.session_id,
      runtimeMode: runtimeMode.value,
      interactionMode: interactionMode.value,
    });
  }
  return entries;
});

/** Checks whether `workerThreadId` is in the active watched-worker set synced by `sessionId`. */
export const isAuthorizedRelayWorker = Effect.fn("Nuko.isAuthorizedRelayWorker")(function* (
  sessionId: string,
  workerThreadId: ThreadId,
) {
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(sqlOpt)) return false;
  const sql = sqlOpt.value;
  yield* ensureBotRelayTables(sql).pipe(Effect.mapError(storageFailure));
  const now = yield* Clock.currentTimeMillis;
  const active = yield* isSessionActiveOrUnchecked(sql, sessionId, now);
  if (!active) {
    yield* purgeSessionRelayState(sql, sessionId);
    return false;
  }
  const cutoff = now - BOT_RELAY_TTL_MS;
  const rows = yield* sql<{ readonly worker_thread_id: string }>`
    SELECT worker_thread_id
    FROM nuko_peer_bot_authorized_workers
    WHERE session_id = ${sessionId}
      AND worker_thread_id = ${workerThreadId}
      AND updated_at >= ${cutoff}
    LIMIT 1
  `.pipe(Effect.orElseSucceed(() => []));
  return rows.length > 0;
});

const hashHex = (input: string) =>
  Effect.serviceOption(Digest.Digest).pipe(
    Effect.flatMap((digest) =>
      Option.isSome(digest)
        ? digest.value
            .digest(Digest.sha256, new TextEncoder().encode(input))
            .pipe(Effect.map(Hex.encode), Effect.orDie)
        : Effect.sync(() => {
            // Fallback for unit tests that do not provide Digest.
            let h1 = 0x811c9dc5;
            let h2 = 0x9e3779b9;
            for (let i = 0; i < input.length; i++) {
              const c = input.charCodeAt(i);
              h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
              h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
            }
            return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
          }),
    ),
  );

let fallbackRelaySeq = 0;

const newRelayId = () =>
  Effect.serviceOption(SecureRandom.SecureRandom).pipe(
    Effect.flatMap((random) =>
      Option.isSome(random)
        ? random.value.uuidV4().pipe(Effect.orDie)
        : Clock.currentTimeMillis.pipe(Effect.map((now) => `${now}-${++fallbackRelaySeq}`)),
    ),
  );

export interface EnqueueRelayMessageInput {
  readonly peerEnvironmentId: EnvironmentId;
  readonly sessionId: string;
  readonly machine: string;
  readonly botThreadId: ThreadId;
  readonly botName: string;
  readonly senderThreadId: ThreadId;
  readonly senderTitle: string;
  readonly senderRuntimeMode: RuntimeMode;
  readonly senderInteractionMode: ProviderInteractionMode;
  readonly senderBot?: NukoLinkedBot | undefined;
  readonly message: string;
  readonly mode: "auto" | "queue";
  readonly requestNamespace: string;
  readonly clientRequestId?: string | undefined;
}

const isMcpFailure = Schema.is(OrchestratorMcpFailure);

/** Queues a `t3_bot_message` bound to the authenticated pairing session for pull delivery. */
export const enqueueBotRelayMessage = Effect.fn("Nuko.enqueueBotRelayMessage")(function* (
  input: EnqueueRelayMessageInput,
) {
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(sqlOpt)) {
    return yield* mcpFailure(
      "This server cannot queue relayed Bot messages.",
      "orchestration_error",
    );
  }
  const sql = sqlOpt.value;
  yield* ensureBotRelayTables(sql).pipe(Effect.mapError(storageFailure));
  const now = yield* Clock.currentTimeMillis;
  const active = yield* isSessionActiveOrUnchecked(sql, input.sessionId, now);
  if (!active) {
    yield* purgeSessionRelayState(sql, input.sessionId);
    return yield* mcpFailure(
      `The link from ${input.machine} is no longer active, so ${input.botName} cannot be reached through it.`,
      "capability_denied",
    );
  }
  const cutoff = now - BOT_RELAY_TTL_MS;
  const requestKey =
    input.clientRequestId === undefined
      ? null
      : yield* hashHex(`${input.requestNamespace}\n${input.clientRequestId}`);
  const id = requestKey !== null ? `req:${requestKey.slice(0, 32)}` : `msg:${yield* newRelayId()}`;
  const senderBotJson =
    input.senderBot === undefined
      ? null
      : yield* encodeLinkedBot(input.senderBot).pipe(Effect.mapError(storageFailure));
  const senderTitle = input.senderTitle.slice(0, MAX_TITLE_CHARS);
  const message = input.message.slice(0, MAX_MESSAGE_CHARS);

  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        if (requestKey !== null) {
          yield* sql`
            DELETE FROM nuko_peer_bot_outbox
            WHERE peer_environment_id = ${input.peerEnvironmentId}
              AND session_id = ${input.sessionId}
              AND request_key = ${requestKey} AND created_at < ${cutoff}
          `;
          const existing = yield* sql<{ readonly id: string }>`
            SELECT id FROM nuko_peer_bot_outbox
            WHERE peer_environment_id = ${input.peerEnvironmentId}
              AND session_id = ${input.sessionId}
              AND request_key = ${requestKey}
            LIMIT 1
          `;
          if (existing[0] !== undefined) {
            return { id: existing[0].id };
          }
        }
        const [countRow] = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM nuko_peer_bot_outbox
          WHERE peer_environment_id = ${input.peerEnvironmentId}
            AND session_id = ${input.sessionId} AND created_at >= ${cutoff}
        `;
        if ((countRow?.count ?? 0) >= MAX_PENDING_OUTBOX_PER_PEER) {
          return yield* mcpFailure(
            `Too many queued messages are waiting for ${input.machine}. Wait for it to pick them up.`,
            "orchestration_error",
          );
        }
        yield* sql`
          INSERT INTO nuko_peer_bot_outbox (
            id, peer_environment_id, session_id, request_key, bot_thread_id, bot_name,
            sender_thread_id, sender_title, sender_runtime_mode, sender_interaction_mode,
            sender_bot_json, message, mode, created_at
          ) VALUES (
            ${id}, ${input.peerEnvironmentId}, ${input.sessionId}, ${requestKey},
            ${input.botThreadId}, ${input.botName}, ${input.senderThreadId}, ${senderTitle},
            ${input.senderRuntimeMode}, ${input.senderInteractionMode}, ${senderBotJson},
            ${message}, ${input.mode}, ${now}
          )
        `;
        return { id };
      }),
    )
    .pipe(
      Effect.catchIf(
        (error) => !isMcpFailure(error),
        () => Effect.fail(storageFailure()),
      ),
    );
});

const decodeOutboxRow = (row: OutboxRow): RelayOutboxItem | undefined => {
  const runtimeMode = decodeRuntimeMode(row.sender_runtime_mode);
  const interactionMode = decodeInteractionMode(row.sender_interaction_mode);
  if (Option.isNone(runtimeMode) || Option.isNone(interactionMode)) return undefined;
  const senderBot =
    row.sender_bot_json === null ? Option.none() : decodeLinkedBot(row.sender_bot_json);
  return {
    id: row.id,
    botThreadId: ThreadId.make(row.bot_thread_id),
    botName: row.bot_name,
    senderThreadId: ThreadId.make(row.sender_thread_id),
    senderTitle: row.sender_title,
    senderRuntimeMode: runtimeMode.value,
    senderInteractionMode: interactionMode.value,
    ...(Option.isSome(senderBot) ? { senderBot: senderBot.value } : {}),
    message: row.message,
    mode: row.mode === "queue" ? "queue" : "auto",
    createdAt: row.created_at,
  };
};

/** Handles `t3_peer_bot_relay` on the peer machine: scoped strictly to `(peerEnvironmentId, sessionId)`. */
export const nukoPeerBotRelayAction = Effect.fn("Nuko.peerBotRelay")(function* (
  input: NukoPeerBotRelayParameters,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const peer = peerCaller(scope);
  if (peer === undefined || peer.access === "read-only" || peer.peerEnvironmentId === undefined) {
    return yield* mcpFailure(
      "Only a linked machine with write access may sync Bot messages here.",
      "capability_denied",
    );
  }
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(sqlOpt)) {
    return { pending: [] as ReadonlyArray<RelayOutboxItem> };
  }
  const sql = sqlOpt.value;
  yield* ensureBotRelayTables(sql).pipe(Effect.mapError(storageFailure));

  const peerEnvironmentId = peer.peerEnvironmentId;
  const sessionId = peer.sessionId;
  const machineLabel = stripLinkPrefix(peer.label);
  const now = yield* Clock.currentTimeMillis;
  const cutoff = now - BOT_RELAY_TTL_MS;

  const bots = input.bots.slice(0, MAX_ROSTER_BOTS_PER_PEER);
  const ackIds = (input.ackIds ?? []).slice(0, MAX_ACK_IDS);
  const rejections = (input.rejections ?? []).slice(0, MAX_ACK_IDS);

  // Record refusal notices into each sender thread locally before deleting rejected outbox rows.
  const recordedRejectionIds: Array<string> = [];
  if (rejections.length > 0) {
    const threads = yield* ThreadManagement.ThreadManagementService;
    for (const rejection of rejections) {
      const [row] = yield* sql<{
        readonly id: string;
        readonly sender_thread_id: string;
        readonly created_at: number;
      }>`
        SELECT id, sender_thread_id, created_at
        FROM nuko_peer_bot_outbox
        WHERE peer_environment_id = ${peerEnvironmentId}
          AND session_id = ${sessionId}
          AND id = ${rejection.id}
        LIMIT 1
      `.pipe(Effect.mapError(storageFailure));
      if (row === undefined) {
        recordedRejectionIds.push(rejection.id);
        continue;
      }
      const senderId = ThreadId.make(row.sender_thread_id);
      const shell = yield* threads
        .getThreadShell(senderId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (shell === undefined) continue;
      if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) {
        recordedRejectionIds.push(rejection.id);
        continue;
      }
      const noticeId = yield* relayNoticeId(peerEnvironmentId, sessionId, row);
      const noticeMessageId = MessageId.make(noticeId);
      const noticeText = renderRejectionNotice(rejection.code);
      const delivered = yield* threads
        .sendToThread({
          projectId: shell.projectId,
          commandId: CommandId.make(noticeId),
          threadId: senderId,
          messageId: noticeMessageId,
          text: noticeText,
          notification: {
            source: { kind: "system" },
            outcome: "failed",
            summary: "Relayed Bot message was not delivered",
            detail: noticeText,
          },
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.as(true),
          Effect.catch((error) =>
            typeof error === "object" &&
            error !== null &&
            "_tag" in error &&
            (error as { readonly _tag: unknown })._tag ===
              "ThreadManagementDurableRunProjectionError"
              ? threads
                  .getThreadRecords(senderId, ["messages"], { messageIds: [noticeMessageId] })
                  .pipe(
                    Effect.map((records) =>
                      records.messages.some((message) => message.id === noticeMessageId),
                    ),
                    Effect.orElseSucceed(() => false),
                  )
              : Effect.succeed(false),
          ),
        );
      if (delivered) recordedRejectionIds.push(rejection.id);
    }
  }
  const deleteIds = [...new Set([...ackIds, ...recordedRejectionIds])];
  const dedupedBots: Array<RelayBotEntry> = [];
  const seenBots = new Set<string>();
  for (const bot of bots) {
    if (seenBots.has(bot.threadId)) continue;
    const cleanName = sanitizeSingleLine(bot.name);
    if (cleanName === "") continue;
    seenBots.add(bot.threadId);
    dedupedBots.push({
      threadId: bot.threadId,
      name: cleanName as RelayBotEntry["name"],
      runtimeMode: bot.runtimeMode,
      interactionMode: bot.interactionMode,
    });
  }
  const dedupedWorkers =
    input.authorizedWorkers === undefined
      ? undefined
      : [...new Set(input.authorizedWorkers.slice(0, MAX_AUTHORIZED_WORKERS_PER_PEER))];

  const writeCache = getPeerWriteCache(sql);
  const cacheKey = `${peerEnvironmentId}\0${sessionId}`;
  const cached = writeCache.get(cacheKey);
  const nextRosterSig = rosterSignature(dedupedBots, machineLabel);
  const nextWorkersSig =
    dedupedWorkers === undefined ? undefined : workersSignature(dedupedWorkers);
  const needsRosterWrite =
    cached === undefined ||
    cached.rosterSig !== nextRosterSig ||
    cached.rosterWrittenAtMs === undefined ||
    now < cached.rosterWrittenAtMs ||
    now - cached.rosterWrittenAtMs >= PEER_STATE_REFRESH_MS;
  const needsWorkersWrite =
    dedupedWorkers !== undefined &&
    (cached === undefined ||
      cached.workersSig !== nextWorkersSig ||
      cached.workersWrittenAtMs === undefined ||
      now < cached.workersWrittenAtMs ||
      now - cached.workersWrittenAtMs >= PEER_STATE_REFRESH_MS);

  const selectOutbox = () =>
    sql<OutboxRow>`
      SELECT
        id, bot_thread_id, bot_name, sender_thread_id, sender_title,
        sender_runtime_mode, sender_interaction_mode,
        sender_bot_json, message, mode, created_at
      FROM nuko_peer_bot_outbox
      WHERE peer_environment_id = ${peerEnvironmentId}
        AND session_id = ${sessionId} AND created_at >= ${cutoff}
      ORDER BY created_at ASC, rowid ASC
      LIMIT ${MAX_PULL_BATCH}
    `;

  const needsWrite =
    deleteIds.length > 0 ||
    needsRosterWrite ||
    needsWorkersWrite ||
    input.addAuthorizedWorker !== undefined;

  const rows = yield* (
    !needsWrite
      ? selectOutbox()
      : sql.withTransaction(
          Effect.gen(function* () {
            if (deleteIds.length > 0) {
              yield* sql`
                DELETE FROM nuko_peer_bot_outbox
                WHERE peer_environment_id = ${peerEnvironmentId}
                  AND session_id = ${sessionId}
                  AND id IN ${sql.in(deleteIds)}
              `;
            }
            if (needsRosterWrite) {
              yield* sql`
                DELETE FROM nuko_peer_bot_roster
                WHERE peer_environment_id = ${peerEnvironmentId}
                  AND session_id = ${sessionId}
              `;
              for (const bot of dedupedBots) {
                yield* sql`
                  INSERT INTO nuko_peer_bot_roster (
                    peer_environment_id, session_id, bot_thread_id, machine_label,
                    bot_name, bot_runtime_mode, bot_interaction_mode, updated_at
                  ) VALUES (
                    ${peerEnvironmentId}, ${sessionId}, ${bot.threadId}, ${machineLabel},
                    ${bot.name}, ${bot.runtimeMode}, ${bot.interactionMode}, ${now}
                  )
                `;
              }
            }
            if (needsWorkersWrite && dedupedWorkers !== undefined) {
              yield* sql`
                DELETE FROM nuko_peer_bot_authorized_workers
                WHERE peer_environment_id = ${peerEnvironmentId}
                  AND session_id = ${sessionId}
              `;
              for (const workerId of dedupedWorkers) {
                yield* sql`
                  INSERT INTO nuko_peer_bot_authorized_workers (
                    peer_environment_id, session_id, worker_thread_id, updated_at
                  ) VALUES (
                    ${peerEnvironmentId}, ${sessionId}, ${workerId}, ${now}
                  )
                `;
              }
            }
            if (input.addAuthorizedWorker !== undefined) {
              yield* sql`
                INSERT INTO nuko_peer_bot_authorized_workers (
                  peer_environment_id, session_id, worker_thread_id, updated_at
                ) VALUES (
                  ${peerEnvironmentId}, ${sessionId}, ${input.addAuthorizedWorker}, ${now}
                )
                ON CONFLICT(peer_environment_id, session_id, worker_thread_id)
                DO UPDATE SET updated_at = excluded.updated_at
              `;
            }
            return yield* selectOutbox();
          }),
        )
  ).pipe(Effect.mapError(storageFailure));

  if (needsWrite) {
    const nextEntry: PeerWriteCacheEntry = { ...cached };
    if (needsRosterWrite) {
      nextEntry.rosterSig = nextRosterSig;
      nextEntry.rosterWrittenAtMs = now;
    }
    if (needsWorkersWrite && nextWorkersSig !== undefined) {
      nextEntry.workersSig = nextWorkersSig;
      nextEntry.workersWrittenAtMs = now;
    }
    if (input.addAuthorizedWorker !== undefined) {
      delete nextEntry.workersSig;
      delete nextEntry.workersWrittenAtMs;
    }
    writeCache.set(cacheKey, nextEntry);
  }

  const pending: Array<RelayOutboxItem> = [];
  for (const row of rows) {
    const item = decodeOutboxRow(row);
    if (item !== undefined) pending.push(item);
  }
  return { pending };
});

export const nukoPeerBotRelayHandler = McpToolAccess.writes(nukoPeerBotRelayAction, {
  linkedCallers: "allowed",
});

export interface DeliverRelayedBotMessageDeps {
  readonly homeEnvironmentId: EnvironmentId;
  readonly bots: Pick<BotService.BotService["Service"], "isBot">;
  readonly threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getThreadShell" | "getThreadRecords" | "sendToThread"
  >;
}

export interface RelayedPeerContext {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly access: AuthMcpClientAccess;
}

export type RelayDeliveryOutcome =
  | { readonly status: "delivered" }
  | {
      readonly status: "rejected";
      readonly code: RelayRejectionCode;
      readonly notifySender: boolean;
    }
  | { readonly status: "retry" };

/**
 * Delivers one pulled outbox item to a live local Bot if its sender is watched on home, modes fit,
 * and without attaching `nukoBotTurn` (one-way relay has no home-side grant for Bot attestation).
 */
export const deliverRelayedBotMessage = Effect.fn("Nuko.deliverRelayedBotMessage")(function* (
  deps: DeliverRelayedBotMessageDeps,
  peer: RelayedPeerContext,
  authorizedSenders: ReadonlySet<ThreadId>,
  item: RelayOutboxItem,
): Effect.fn.Return<RelayDeliveryOutcome> {
  if (peer.access === "read-only") {
    return { status: "rejected", code: "not_authorized", notifySender: false };
  }
  if (!authorizedSenders.has(item.senderThreadId)) {
    return { status: "rejected", code: "not_authorized", notifySender: true };
  }
  if (!(yield* deps.bots.isBot(item.botThreadId))) {
    return { status: "rejected", code: "bot_unavailable", notifySender: true };
  }
  const target = yield* deps.threads
    .getThreadShell(item.botThreadId)
    .pipe(Effect.orElseSucceed(() => undefined));
  if (target === undefined) return { status: "retry" };
  if (target === null || target.deletedAt !== null) {
    return { status: "rejected", code: "bot_unavailable", notifySender: true };
  }

  // Sender environmentId is always stamped from this server's verified peer link, never from item.
  // Never trust Bot turn attestation over a one-way relay (no home-side inbound full-access grant).
  const linkedSender: OrchestrationV2LinkedSender = {
    environmentId: peer.environmentId,
    threadId: item.senderThreadId,
    title: item.senderTitle.slice(0, MAX_TITLE_CHARS),
    ...(item.senderBot === undefined ? {} : { nukoBot: item.senderBot }),
  };

  const client: McpInvocationContext.McpClientCaller = {
    sessionId: `peer-relay:${peer.environmentId}`,
    label: peer.label,
    access: peer.access,
    linked: true,
    peerEnvironmentId: peer.environmentId,
    narrowedTo: {
      runtimeMode: item.senderRuntimeMode,
      interactionMode: item.senderInteractionMode,
    },
    senderThread: linkedSender,
  };
  const limits = McpInvocationContext.clientModeCeiling(client);

  const withinLimits = yield* assertTargetWithinLimits(limits, target, client).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (!withinLimits) {
    return { status: "rejected", code: "mode_ceiling", notifySender: true };
  }

  const key = yield* hashHex(`${peer.environmentId}\n${item.id}`);
  const commandId = CommandId.make(`nuko-bot-relay:${key}`);
  const messageId = MessageId.make(`${NUKO_RELAYED}${key}`);
  const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);

  const { nukoOwnWorker } = yield* nukoClosingTextFields(undefined, linkedSender, target);
  const send = (mode: "steer" | "queue") =>
    deps.threads.sendToThread({
      projectId: target.projectId,
      commandId,
      threadId: item.botThreadId,
      linkedSender,
      ...(nukoOwnWorker === undefined ? {} : { nukoOwnWorker }),
      messageId,
      text: nukoAgentText(item.message),
      attachments: [],
      mode,
      createdBy: "agent",
      creationSource: "mcp",
    });
  return yield* (
    item.mode === "queue"
      ? send("queue")
      : send("steer").pipe(
          Effect.catchTags({
            OrchestratorSteerBlockedByQuestionError: () => send("queue"),
          }),
        )
  ).pipe(
    Effect.provideService(DispatchModeLimit, { ...limits, refused }),
    Effect.as<RelayDeliveryOutcome>({ status: "delivered" }),
    Effect.catch((error) =>
      Ref.get(refused).pipe(
        Effect.map((refusal): RelayDeliveryOutcome => {
          if (refusal !== undefined) {
            return { status: "rejected", code: "mode_ceiling", notifySender: true };
          }
          const tag =
            typeof error === "object" && error !== null && "_tag" in error
              ? String((error as { readonly _tag: unknown })._tag)
              : "";
          if (tag === "ThreadManagementThreadNotFoundError") {
            return { status: "rejected", code: "bot_unavailable", notifySender: true };
          }
          if (tag === "OrchestratorRuntimeModeAboveCeilingError") {
            return { status: "rejected", code: "mode_ceiling", notifySender: true };
          }
          return { status: "retry" };
        }),
      ),
    ),
  );
});

/** Older peers without `t3_peer_bot_relay` return tool-not-found; skip them until retry window. */
const UNSUPPORTED_PEER_RETRY_MS = 60 * 60_000;

const isUnsupportedRelayFailure = (failure: OrchestratorMcpFailure) =>
  failure.code === "capability_denied" ||
  (failure.code === "invalid_request" && /not found|unknown tool/iu.test(failure.message));

const botRelaySyncScope = (
  environmentId: EnvironmentId,
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `nuko-bot-relay:${environmentId}`,
  thread: undefined,
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

export interface BotRelayPollerDeps {
  readonly homeEnvironmentId: EnvironmentId;
  readonly sql?: SqlClient.SqlClient | undefined;
  readonly forwarding: {
    readonly call: <T extends Tool.Any>(
      scope: McpInvocationContext.McpInvocationScope,
      tool: T,
      environmentId: EnvironmentId,
      params: Tool.Parameters<T>,
    ) => Effect.Effect<Tool.Success<T>, OrchestratorMcpFailure>;
  };
  readonly bots: Pick<BotService.BotService["Service"], "isBot" | "otherBots">;
  readonly threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getThreadShell" | "getThreadRecords" | "sendToThread"
  >;
}

const NO_THREAD_ID = ThreadId.make("nuko:no-calling-thread");

/**
 * Stateful coordinator for syncing this home server's live Bot roster to peers with active
 * Bot-launched workers and draining their queued one-way messages into local Bots.
 */
export const makeBotRelaySyncer = (deps: BotRelayPollerDeps) => {
  const inFlight = new Set<EnvironmentId>();
  const unsupportedUntil = new Map<EnvironmentId, number>();
  const pendingAcks = new Map<EnvironmentId, Set<string>>();
  const pendingRejections = new Map<EnvironmentId, Map<string, RelayRejectionCode>>();

  interface DrainRowState {
    readonly env: EnvironmentId;
    readonly threadId: ThreadId;
    active: boolean;
    lastSeenMs: number;
  }
  interface PeerSyncState {
    lastRosterSig?: string;
    lastWorkersSig?: string;
    lastAttemptAtMs: number;
    nextSyncAtMs: number;
    backoffMs: number;
  }

  let rosterCache:
    | {
        readonly entries: ReadonlyArray<RelayBotEntry>;
        readonly botIds: ReadonlySet<ThreadId>;
        readonly loadedAtMs: number;
      }
    | undefined;
  let rosterGeneration = 0;
  let rosterLoadsInFlight = 0;
  let drainRows: Map<string, DrainRowState> | undefined;
  let lastActiveRefreshMs = -Infinity;
  let hasRecordedWatches = false;
  const peerSyncState = new Map<EnvironmentId, PeerSyncState>();
  // In-memory fallback when no SqlClient is provided (unit tests).
  const watchedUntil = new Map<
    string,
    {
      readonly env: EnvironmentId;
      readonly threadId: ThreadId;
      active: boolean;
      lastSeenMs: number;
      until: number;
    }
  >();

  const drainKey = (env: EnvironmentId, threadId: ThreadId) => `${env}\0${threadId}`;

  const resetPeerBackoff = (peerEnvironmentId: EnvironmentId) => {
    const state = peerSyncState.get(peerEnvironmentId);
    if (state !== undefined) {
      state.nextSyncAtMs = 0;
      state.backoffMs = 0;
    }
  };

  const buildByEnv = (
    rows: Iterable<{ readonly env: EnvironmentId; readonly threadId: ThreadId }>,
  ) => {
    const byEnv = new Map<EnvironmentId, Set<ThreadId>>();
    for (const row of rows) {
      const set = byEnv.get(row.env) ?? new Set<ThreadId>();
      set.add(row.threadId);
      byEnv.set(row.env, set);
    }
    return byEnv;
  };

  const peerDrainInfo = (peerEnvironmentId: EnvironmentId) => {
    if (!hasRecordedWatches) {
      return {
        drainingOnly: false,
        hasDraining: false,
        oldestDrainingLastSeenMs: undefined as number | undefined,
      };
    }
    const source:
      | Iterable<{
          readonly env: EnvironmentId;
          readonly active: boolean;
          readonly lastSeenMs: number;
        }>
      | undefined = deps.sql !== undefined ? drainRows?.values() : watchedUntil.values();
    if (source === undefined) {
      return {
        drainingOnly: false,
        hasDraining: true,
        oldestDrainingLastSeenMs: undefined as number | undefined,
      };
    }
    let activeCount = 0;
    let drainingCount = 0;
    let oldestDrainingLastSeenMs: number | undefined;
    for (const row of source) {
      if (row.env !== peerEnvironmentId) continue;
      if (row.active) {
        activeCount++;
      } else {
        drainingCount++;
        oldestDrainingLastSeenMs =
          oldestDrainingLastSeenMs === undefined
            ? row.lastSeenMs
            : Math.min(oldestDrainingLastSeenMs, row.lastSeenMs);
      }
    }
    return {
      drainingOnly: activeCount === 0 && drainingCount > 0,
      hasDraining: drainingCount > 0,
      oldestDrainingLastSeenMs,
    };
  };

  const invalidateRoster = () => {
    rosterGeneration++;
    rosterCache = undefined;
  };

  const noteBotLifecycle = (threadId: ThreadId, botEnabled: boolean) => {
    if (botEnabled || rosterLoadsInFlight > 0 || (rosterCache?.botIds.has(threadId) ?? false)) {
      invalidateRoster();
    }
  };

  const loadRoster = Effect.fn("Nuko.loadBotRelayRoster")(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (
      rosterCache !== undefined &&
      now >= rosterCache.loadedAtMs &&
      now - rosterCache.loadedAtMs < BOT_RELAY_ROSTER_CACHE_TTL_MS
    ) {
      return rosterCache.entries;
    }
    const generation = rosterGeneration;
    let incomplete = false;
    rosterLoadsInFlight++;
    return yield* Effect.gen(function* () {
      const listed = yield* deps.bots.otherBots(NO_THREAD_ID);
      const entries = yield* Effect.forEach(
        listed,
        (bot) =>
          deps.threads.getThreadShell(bot.threadId).pipe(
            Effect.catch(() => {
              incomplete = true;
              return Effect.succeed(null);
            }),
            Effect.map((shell): RelayBotEntry | undefined =>
              shell === null || shell.deletedAt !== null
                ? undefined
                : {
                    threadId: bot.threadId,
                    name: bot.name,
                    runtimeMode: shell.runtimeMode,
                    interactionMode: shell.interactionMode,
                  },
            ),
          ),
        { concurrency: 8 },
      );
      const resolved = entries.filter((entry): entry is RelayBotEntry => entry !== undefined);
      if (!incomplete && generation === rosterGeneration) {
        rosterCache = {
          entries: resolved,
          botIds: new Set(listed.map((bot) => bot.threadId)),
          loadedAtMs: now,
        };
      }
      return resolved;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          rosterLoadsInFlight--;
        }),
      ),
    );
  });

  const ensureDrainLoaded = (sql: SqlClient.SqlClient) =>
    drainRows !== undefined
      ? Effect.succeed(drainRows)
      : Effect.gen(function* () {
          yield* ensureBotRelayTables(sql).pipe(Effect.ignore);
          const loaded = yield* sql<{
            readonly peer_environment_id: string;
            readonly worker_thread_id: string;
            readonly active: number;
            readonly last_seen_ms: number;
          }>`
            SELECT peer_environment_id, worker_thread_id, active, last_seen_ms
            FROM nuko_bot_relay_drain
          `.pipe(Effect.option);
          if (Option.isNone(loaded)) return undefined;
          const map = new Map<string, DrainRowState>();
          let minActiveLastSeen = Infinity;
          for (const row of loaded.value) {
            const env = EnvironmentId.make(row.peer_environment_id);
            const threadId = ThreadId.make(row.worker_thread_id);
            const active = row.active !== 0;
            map.set(drainKey(env, threadId), {
              env,
              threadId,
              active,
              lastSeenMs: row.last_seen_ms,
            });
            if (active && row.last_seen_ms < minActiveLastSeen) {
              minActiveLastSeen = row.last_seen_ms;
            }
          }
          drainRows = map;
          lastActiveRefreshMs = minActiveLastSeen === Infinity ? -Infinity : minActiveLastSeen;
          return map;
        });

  const recordWatched = Effect.fn("Nuko.recordBotRelayWatches")(function* (
    active: ReadonlyArray<readonly [EnvironmentId, ThreadId]>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const expiryCutoff = now - BOT_RELAY_TTL_MS;
    hasRecordedWatches = true;
    const nextActive = new Map<string, readonly [EnvironmentId, ThreadId]>();
    for (const [env, threadId] of active) {
      nextActive.set(drainKey(env, threadId), [env, threadId]);
    }
    if (deps.sql !== undefined) {
      const sql = deps.sql;
      const rows = yield* ensureDrainLoaded(sql);
      if (rows === undefined) {
        return new Map<EnvironmentId, Set<ThreadId>>();
      }
      const addedOrReactivated: Array<readonly [EnvironmentId, ThreadId]> = [];
      for (const [key, pair] of nextActive) {
        const existing = rows.get(key);
        if (existing === undefined || !existing.active) {
          addedOrReactivated.push(pair);
        }
      }
      const deactivated: Array<DrainRowState> = [];
      let hasExpiredDraining = false;
      for (const [key, existing] of rows) {
        if (existing.active && !nextActive.has(key)) {
          deactivated.push(existing);
        } else if (!existing.active && existing.lastSeenMs < expiryCutoff) {
          hasExpiredDraining = true;
        }
      }
      const needsActiveRefresh =
        nextActive.size > 0 &&
        (now < lastActiveRefreshMs || now - lastActiveRefreshMs >= BOT_RELAY_DRAIN_REFRESH_MS);

      if (
        addedOrReactivated.length === 0 &&
        deactivated.length === 0 &&
        !hasExpiredDraining &&
        !needsActiveRefresh
      ) {
        return buildByEnv(rows.values());
      }

      if (
        addedOrReactivated.length === 0 &&
        deactivated.length === 0 &&
        !hasExpiredDraining &&
        needsActiveRefresh
      ) {
        const refreshed = yield* sql`
          UPDATE nuko_bot_relay_drain
          SET last_seen_ms = ${now}
          WHERE active = 1
        `.pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (refreshed) {
          for (const existing of rows.values()) {
            if (existing.active) existing.lastSeenMs = now;
          }
          lastActiveRefreshMs = now;
        } else {
          drainRows = undefined;
        }
        return buildByEnv(rows.values());
      }

      const saved = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            for (const row of deactivated) {
              yield* sql`
                UPDATE nuko_bot_relay_drain
                SET active = 0, last_seen_ms = ${now}
                WHERE peer_environment_id = ${row.env}
                  AND worker_thread_id = ${row.threadId}
              `;
            }
            for (const [env, threadId] of addedOrReactivated) {
              yield* sql`
                INSERT INTO nuko_bot_relay_drain (peer_environment_id, worker_thread_id, active, last_seen_ms)
                VALUES (${env}, ${threadId}, 1, ${now})
                ON CONFLICT(peer_environment_id, worker_thread_id)
                DO UPDATE SET active = 1, last_seen_ms = excluded.last_seen_ms
              `;
            }
            if (needsActiveRefresh && nextActive.size > addedOrReactivated.length) {
              yield* sql`
                UPDATE nuko_bot_relay_drain
                SET last_seen_ms = ${now}
                WHERE active = 1
              `;
            }
            if (hasExpiredDraining) {
              yield* sql`
                DELETE FROM nuko_bot_relay_drain
                WHERE active = 0 AND last_seen_ms < ${expiryCutoff}
              `;
            }
          }),
        )
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      if (!saved) {
        drainRows = undefined;
        return new Map<EnvironmentId, Set<ThreadId>>();
      }
      for (const row of deactivated) {
        row.active = false;
        row.lastSeenMs = now;
      }
      for (const [env, threadId] of addedOrReactivated) {
        rows.set(drainKey(env, threadId), { env, threadId, active: true, lastSeenMs: now });
        resetPeerBackoff(env);
      }
      if (needsActiveRefresh) {
        for (const row of rows.values()) {
          if (row.active) row.lastSeenMs = now;
        }
        lastActiveRefreshMs = now;
      } else if (nextActive.size === 0) {
        lastActiveRefreshMs = -Infinity;
      } else if (lastActiveRefreshMs === -Infinity) {
        lastActiveRefreshMs = now;
      }
      if (hasExpiredDraining) {
        for (const [key, row] of rows) {
          if (!row.active && row.lastSeenMs < expiryCutoff) rows.delete(key);
        }
      }
      const livePeers = new Set<EnvironmentId>();
      for (const row of rows.values()) livePeers.add(row.env);
      for (const peerId of peerSyncState.keys()) {
        if (!livePeers.has(peerId)) peerSyncState.delete(peerId);
      }
      return buildByEnv(rows.values());
    }
    const until = now + BOT_RELAY_WATCH_GRACE_MS;
    for (const [key, entry] of watchedUntil) {
      if (!nextActive.has(key) && entry.active) {
        entry.active = false;
        entry.lastSeenMs = now;
        entry.until = until;
      }
    }
    for (const [key, [env, threadId]] of nextActive) {
      const existing = watchedUntil.get(key);
      if (existing === undefined || !existing.active) resetPeerBackoff(env);
      watchedUntil.set(key, { env, threadId, active: true, lastSeenMs: now, until });
    }
    const byEnv = new Map<EnvironmentId, Set<ThreadId>>();
    for (const [key, entry] of watchedUntil) {
      if (!entry.active && entry.until < now) {
        watchedUntil.delete(key);
        continue;
      }
      const set = byEnv.get(entry.env) ?? new Set<ThreadId>();
      set.add(entry.threadId);
      byEnv.set(entry.env, set);
    }
    for (const peerId of peerSyncState.keys()) {
      if (!byEnv.has(peerId)) peerSyncState.delete(peerId);
    }
    return byEnv;
  });

  const noteWatched = Effect.fn("Nuko.noteBotRelayWatch")(function* (
    peerEnvironmentId: EnvironmentId,
    workerThreadId: ThreadId,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const key = drainKey(peerEnvironmentId, workerThreadId);
    if (deps.sql !== undefined) {
      const sql = deps.sql;
      yield* ensureBotRelayTables(sql).pipe(Effect.ignore);
      const saved = yield* sql`
        INSERT INTO nuko_bot_relay_drain (peer_environment_id, worker_thread_id, active, last_seen_ms)
        VALUES (${peerEnvironmentId}, ${workerThreadId}, 1, ${now})
        ON CONFLICT(peer_environment_id, worker_thread_id)
        DO UPDATE SET active = 1, last_seen_ms = excluded.last_seen_ms
      `.pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (saved && drainRows !== undefined) {
        drainRows.set(key, {
          env: peerEnvironmentId,
          threadId: workerThreadId,
          active: true,
          lastSeenMs: now,
        });
        if (lastActiveRefreshMs === -Infinity) lastActiveRefreshMs = now;
      } else if (!saved) {
        drainRows = undefined;
      }
    } else {
      watchedUntil.set(key, {
        env: peerEnvironmentId,
        threadId: workerThreadId,
        active: true,
        lastSeenMs: now,
        until: now + BOT_RELAY_WATCH_GRACE_MS,
      });
    }
    resetPeerBackoff(peerEnvironmentId);
  });

  const inspectDrainState = Effect.fn("Nuko.inspectBotRelayDrain")(function* (
    peerEnvironmentId: EnvironmentId,
    nowMs: number,
  ) {
    if (deps.sql === undefined) {
      return { drainedCount: 0, remaining: [] as ReadonlyArray<ThreadId> };
    }
    if (drainRows !== undefined && !peerDrainInfo(peerEnvironmentId).hasDraining) {
      return { drainedCount: 0, remaining: [] as ReadonlyArray<ThreadId> };
    }
    const cutoff = nowMs - BOT_RELAY_WATCH_GRACE_MS;
    const rows = yield* deps.sql<{
      readonly worker_thread_id: string;
      readonly active: number;
      readonly last_seen_ms: number;
    }>`
      SELECT worker_thread_id, active, last_seen_ms
      FROM nuko_bot_relay_drain
      WHERE peer_environment_id = ${peerEnvironmentId}
    `.pipe(Effect.orElseSucceed(() => []));
    let drainedCount = 0;
    const remaining: Array<ThreadId> = [];
    for (const row of rows) {
      if (row.active === 0 && row.last_seen_ms < cutoff) {
        drainedCount++;
      } else {
        remaining.push(ThreadId.make(row.worker_thread_id));
      }
    }
    return { drainedCount, remaining };
  });

  const deleteDrainedRows = (peerEnvironmentId: EnvironmentId, nowMs: number) =>
    deps.sql === undefined
      ? Effect.void
      : deps.sql`
          DELETE FROM nuko_bot_relay_drain
          WHERE peer_environment_id = ${peerEnvironmentId}
            AND active = 0
            AND last_seen_ms < ${nowMs - BOT_RELAY_WATCH_GRACE_MS}
        `.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              drainRows = undefined;
            }),
          ),
          Effect.asVoid,
          Effect.ignore,
        );

  /** Records a newly watched worker and pushes the Bot roster + its grant to `peer`. */
  const authorizeWorker = Effect.fn("Nuko.authorizeBotRelayWorker")(function* (
    peer: RelayedPeerContext,
    workerThreadId: ThreadId,
    roster?: ReadonlyArray<RelayBotEntry>,
  ) {
    if (peer.access === "read-only") return;
    const now = yield* Clock.currentTimeMillis;
    yield* noteWatched(peer.environmentId, workerThreadId);
    const skipUntil = unsupportedUntil.get(peer.environmentId);
    if (skipUntil !== undefined && now < skipUntil) return;
    const bots = roster ?? (yield* loadRoster());
    if (bots.length === 0) return;
    const scope = botRelaySyncScope(deps.homeEnvironmentId);
    yield* deps.forwarding
      .call(scope, NukoPeerBotRelay, peer.environmentId, {
        bots,
        addAuthorizedWorker: workerThreadId,
      })
      .pipe(
        Effect.timeoutOrElse({
          duration: "5 seconds",
          orElse: () =>
            Effect.fail(
              mcpFailure(
                `${peer.label} did not answer the Bot roster push in time.`,
                "orchestration_error",
              ),
            ),
        }),
        Effect.catch((failure: OrchestratorMcpFailure) => {
          if (isUnsupportedRelayFailure(failure)) {
            unsupportedUntil.set(peer.environmentId, now + UNSUPPORTED_PEER_RETRY_MS);
          }
          return Effect.void;
        }),
      );
  });

  const isPeerSyncDue = (
    peerEnvironmentId: EnvironmentId,
    authorizedSenders: ReadonlySet<ThreadId>,
    roster: ReadonlyArray<RelayBotEntry> | undefined,
    now: number,
  ): boolean => {
    if (authorizedSenders.size === 0 || inFlight.has(peerEnvironmentId)) return false;
    const skipUntil = unsupportedUntil.get(peerEnvironmentId);
    if (skipUntil !== undefined && now < skipUntil) return false;
    const { drainingOnly } = peerDrainInfo(peerEnvironmentId);
    if (!drainingOnly) return true;
    if (pendingAcks.has(peerEnvironmentId) || pendingRejections.has(peerEnvironmentId)) return true;
    const state = peerSyncState.get(peerEnvironmentId);
    if (state === undefined) return true;
    if (now < state.lastAttemptAtMs) return true;
    if (roster !== undefined && rosterSignature(roster) !== state.lastRosterSig) return true;
    if (workersSignature(authorizedSenders) !== state.lastWorkersSig) return true;
    if (now - state.lastAttemptAtMs >= BOT_RELAY_DRAIN_POLL_MAX_MS) return true;
    return now >= state.nextSyncAtMs;
  };

  const shouldSyncPeer = (
    peerEnvironmentId: EnvironmentId,
    authorizedSenders: ReadonlySet<ThreadId>,
    roster?: ReadonlyArray<RelayBotEntry>,
  ) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => isPeerSyncDue(peerEnvironmentId, authorizedSenders, roster, now)),
    );

  const syncPeer = Effect.fn("Nuko.syncBotRelayPeer")(function* (
    peer: RelayedPeerContext,
    authorizedSenders: ReadonlySet<ThreadId>,
    roster?: ReadonlyArray<RelayBotEntry>,
  ) {
    if (peer.access === "read-only" || authorizedSenders.size === 0) return;
    if (inFlight.has(peer.environmentId)) return;
    const now = yield* Clock.currentTimeMillis;
    const skipUntil = unsupportedUntil.get(peer.environmentId);
    if (skipUntil !== undefined && now < skipUntil) return;
    if (roster !== undefined && !isPeerSyncDue(peer.environmentId, authorizedSenders, roster, now))
      return;

    const bots = roster ?? (yield* loadRoster());
    if (roster === undefined && !isPeerSyncDue(peer.environmentId, authorizedSenders, bots, now))
      return;
    const currentRosterSig = rosterSignature(bots);
    const currentWorkersSig = workersSignature(authorizedSenders);
    const ackSet = pendingAcks.get(peer.environmentId);
    const rejMap = pendingRejections.get(peer.environmentId);

    inFlight.add(peer.environmentId);
    const scope = botRelaySyncScope(deps.homeEnvironmentId);

    const authorizedWorkers = [...authorizedSenders].slice(0, MAX_AUTHORIZED_WORKERS_PER_PEER);

    const callPeer = (
      ackIds: ReadonlyArray<string>,
      rejections: ReadonlyArray<RelayRejection>,
      override?: {
        readonly bots: ReadonlyArray<RelayBotEntry>;
        readonly authorizedWorkers: ReadonlyArray<ThreadId>;
      },
    ) => {
      const idleCheck =
        peerDrainInfo(peer.environmentId).drainingOnly &&
        ackIds.length === 0 &&
        rejections.length === 0 &&
        override === undefined;
      return deps.forwarding
        .call(scope, NukoPeerBotRelay, peer.environmentId, {
          bots: override?.bots ?? bots,
          authorizedWorkers: override?.authorizedWorkers ?? authorizedWorkers,
          ...(ackIds.length === 0 ? {} : { ackIds }),
          ...(rejections.length === 0 ? {} : { rejections }),
        })
        .pipe(
          Effect.provideService(NukoPeerCoalescedProbe, true),
          idleCheck ? Effect.provideService(NukoPeerIdleProbe, true) : (effect) => effect,
          Effect.timeoutOrElse({
            duration: RELAY_CALL_TIMEOUT,
            orElse: () =>
              Effect.fail(
                mcpFailure(
                  `${peer.label} did not answer the Bot relay sync in time.`,
                  "orchestration_error",
                ),
              ),
          }),
        );
    };

    return yield* Effect.gen(function* () {
      const initialAcks = ackSet === undefined ? [] : [...ackSet].slice(0, MAX_ACK_IDS);
      const initialRejs: Array<RelayRejection> =
        rejMap === undefined
          ? []
          : [...rejMap.entries()].slice(0, MAX_ACK_IDS).map(([id, code]) => ({ id, code }));
      const response = yield* callPeer(initialAcks, initialRejs);
      if (ackSet !== undefined) {
        for (const id of initialAcks) ackSet.delete(id);
        if (ackSet.size === 0) pendingAcks.delete(peer.environmentId);
      }
      if (rejMap !== undefined) {
        for (const { id } of initialRejs) rejMap.delete(id);
        if (rejMap.size === 0) pendingRejections.delete(peer.environmentId);
      }
      if (response.pending.length === 0) {
        if (!pendingAcks.has(peer.environmentId) && !pendingRejections.has(peer.environmentId)) {
          const drain = yield* inspectDrainState(peer.environmentId, now);
          if (drain.drainedCount > 0) {
            const cleared = yield* callPeer([], [], {
              bots: drain.remaining.length === 0 ? [] : bots,
              authorizedWorkers: drain.remaining.slice(0, MAX_AUTHORIZED_WORKERS_PER_PEER),
            }).pipe(
              Effect.map((clearResponse) => clearResponse.pending.length === 0),
              Effect.orElseSucceed(() => false),
            );
            if (cleared) {
              yield* deleteDrainedRows(peer.environmentId, now);
              if (drain.remaining.length === 0) {
                peerSyncState.delete(peer.environmentId);
              } else {
                peerSyncState.set(peer.environmentId, {
                  lastRosterSig: currentRosterSig,
                  lastWorkersSig: workersSignature(drain.remaining),
                  lastAttemptAtMs: now,
                  nextSyncAtMs: 0,
                  backoffMs: 0,
                });
              }
              return;
            }
            peerSyncState.set(peer.environmentId, {
              lastRosterSig: currentRosterSig,
              lastWorkersSig: currentWorkersSig,
              lastAttemptAtMs: now,
              nextSyncAtMs: 0,
              backoffMs: 0,
            });
            return;
          }
        }
        const { drainingOnly, oldestDrainingLastSeenMs } = peerDrainInfo(peer.environmentId);
        if (drainingOnly) {
          const prev = peerSyncState.get(peer.environmentId);
          const nextBackoff =
            prev !== undefined && prev.backoffMs > 0
              ? Math.min(prev.backoffMs * 2, BOT_RELAY_DRAIN_POLL_MAX_MS)
              : BOT_RELAY_DRAIN_POLL_INITIAL_MS;
          const drainReadyAtMs =
            oldestDrainingLastSeenMs === undefined
              ? Infinity
              : oldestDrainingLastSeenMs + BOT_RELAY_WATCH_GRACE_MS + 1;
          const nextSyncAtMs =
            drainReadyAtMs > now ? Math.min(now + nextBackoff, drainReadyAtMs) : now + nextBackoff;
          peerSyncState.set(peer.environmentId, {
            lastRosterSig: currentRosterSig,
            lastWorkersSig: currentWorkersSig,
            lastAttemptAtMs: now,
            nextSyncAtMs,
            backoffMs: nextBackoff,
          });
        } else {
          peerSyncState.set(peer.environmentId, {
            lastRosterSig: currentRosterSig,
            lastWorkersSig: currentWorkersSig,
            lastAttemptAtMs: now,
            nextSyncAtMs: 0,
            backoffMs: 0,
          });
        }
        return;
      }

      const nextAcks: Array<string> = [];
      const nextRejs: Array<RelayRejection> = [];
      for (const item of response.pending) {
        const outcome = yield* deliverRelayedBotMessage(deps, peer, authorizedSenders, item);
        if (outcome.status === "delivered") {
          nextAcks.push(item.id);
        } else if (outcome.status === "rejected") {
          if (outcome.notifySender) {
            nextRejs.push({ id: item.id, code: outcome.code });
          } else {
            nextAcks.push(item.id);
          }
        }
      }
      peerSyncState.set(peer.environmentId, {
        lastRosterSig: currentRosterSig,
        lastWorkersSig: currentWorkersSig,
        lastAttemptAtMs: now,
        nextSyncAtMs: 0,
        backoffMs: 0,
      });
      if (nextAcks.length === 0 && nextRejs.length === 0) return;

      const flushed = yield* callPeer(nextAcks, nextRejs).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!flushed) {
        if (nextAcks.length > 0) {
          const set = pendingAcks.get(peer.environmentId) ?? new Set<string>();
          for (const id of nextAcks) {
            if (set.size < MAX_PENDING_OUTBOX_PER_PEER) set.add(id);
          }
          pendingAcks.set(peer.environmentId, set);
        }
        if (nextRejs.length > 0) {
          const map =
            pendingRejections.get(peer.environmentId) ?? new Map<string, RelayRejectionCode>();
          for (const { id, code } of nextRejs) {
            if (map.size < MAX_PENDING_OUTBOX_PER_PEER) map.set(id, code);
          }
          pendingRejections.set(peer.environmentId, map);
        }
      }
    }).pipe(
      Effect.catch((failure: OrchestratorMcpFailure) => {
        if (isUnsupportedRelayFailure(failure)) {
          unsupportedUntil.set(peer.environmentId, now + UNSUPPORTED_PEER_RETRY_MS);
        } else if (peerDrainInfo(peer.environmentId).drainingOnly) {
          const prev = peerSyncState.get(peer.environmentId);
          const nextBackoff =
            prev !== undefined && prev.backoffMs > 0
              ? Math.min(prev.backoffMs * 2, BOT_RELAY_DRAIN_POLL_MAX_MS)
              : BOT_RELAY_DRAIN_POLL_INITIAL_MS;
          peerSyncState.set(peer.environmentId, {
            lastRosterSig: currentRosterSig,
            lastWorkersSig: currentWorkersSig,
            lastAttemptAtMs: now,
            nextSyncAtMs: now + nextBackoff,
            backoffMs: nextBackoff,
          });
        }
        return Effect.void;
      }),
      Effect.ensuring(Effect.sync(() => inFlight.delete(peer.environmentId))),
    );
  });

  return {
    loadRoster,
    invalidateRoster,
    noteBotLifecycle,
    recordWatched,
    noteWatched,
    authorizeWorker,
    shouldSyncPeer,
    syncPeer,
  };
};
