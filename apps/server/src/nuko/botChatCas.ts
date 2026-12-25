import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { NukoBotGroupMember } from "@t3tools/contracts/nuko/botGroupChat";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import { nukoClip } from "./botChat/clip.ts";
import { maskSecretsIn } from "./memory/secrets.ts";
import { mcpFailure } from "./mcpHelpers.ts";

/** Maximum recent CAS messages retained per group conversation. */
const MAX_ENTRIES_PER_CHANNEL = 50;
/** Maximum newer messages rendered inline in a `newer_message` conflict error. */
const MAX_NEWER_IN_ERROR = 5;
const MAX_TEXT_STORED = 1_000;
const MAX_TEXT_IN_ERROR = 500;

export interface BotChatCasEntry {
  readonly messageId: string;
  readonly senderName: string;
  readonly text: string;
  readonly createdAt: string;
  readonly callerKey?: string | undefined;
  readonly idempotencyKey?: string | undefined;
}

export interface GroupCasConversationRef {
  readonly conversationId: string;
  readonly groupId: string;
  readonly authorityEnvironmentId: EnvironmentId;
  readonly members: ReadonlyArray<NukoBotGroupMember>;
}

export interface GroupCasCommitInput {
  readonly conversationId: string;
  readonly groupId: string;
  readonly groupName: string;
  readonly authorityEnvironmentId: EnvironmentId;
  readonly callerKey: string;
  readonly memberKeys: ReadonlyArray<string>;
  readonly members?: ReadonlyArray<NukoBotGroupMember> | undefined;
  readonly expectedLatestMessageId?: string | undefined;
  /** True when the caller explicitly supplied `ifLatestMessageId` (an empty history must not match). */
  readonly requireMatchOnEmpty: boolean;
  /** Optional legacy fallback entry when a pre-CAS group has no stored history yet. */
  readonly fallbackEntries?: ReadonlyArray<BotChatCasEntry> | undefined;
  readonly messageId: string;
  readonly senderName: string;
  readonly text: string;
  readonly createdAt: string;
  readonly idempotencyKey?: string | undefined;
  /**
   * Without an `expectedLatestMessageId`, the message the caller answers: the post commits anyway,
   * and the result lists what other Bots posted after it.
   */
  readonly sinceMessageId?: string | undefined;
}

export interface GroupCasCommitResult {
  readonly committed: true;
  readonly alreadyCommitted: boolean;
  /** Other Bots' posts after `sinceMessageId`, oldest first. */
  readonly newer?: ReadonlyArray<BotChatCasEntry> | undefined;
}

const MembersJson = Schema.fromJsonString(Schema.Array(NukoBotGroupMember));
const decodeMembers = Schema.decodeUnknownOption(MembersJson);
const encodeMembers = Schema.encodeEffect(MembersJson);
const MemberKeysJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeMemberKeys = Schema.decodeUnknownOption(MemberKeysJson);
const encodeMemberKeys = Schema.encodeEffect(MemberKeysJson);

/** Redacts webhook URL tokens and secrets before storing or displaying conflict text. */
const redactCasSnippet = (text: string, maxChars: number): string =>
  nukoClip(maskSecretsIn(withoutWebhookUrlToken(text)).text.replace(/\s+/gu, " ").trim(), maxChars);

/** Redacted lines for the newest `max` messages, as a conflict or a crossing post shows them. */
export const formatNewerEntries = (
  entries: ReadonlyArray<BotChatCasEntry>,
  max = MAX_NEWER_IN_ERROR,
): string =>
  entries
    .slice(-max)
    .map(
      (entry) =>
        `- [${entry.messageId}] ${entry.senderName}: ${redactCasSnippet(entry.text, MAX_TEXT_IN_ERROR)}`,
    )
    .join("\n");

/**
 * What other callers posted after `sinceMessageId`, every retained one; nothing when that message
 * is not stored.
 */
const newerThan = (
  entries: ReadonlyArray<BotChatCasEntry>,
  sinceMessageId: string,
  callerKey: string,
) => {
  const since = entries.findLastIndex((entry) => entry.messageId === sinceMessageId);
  return since < 0 ? [] : entries.slice(since + 1).filter((entry) => entry.callerKey !== callerKey);
};

/** Formats an actionable `newer_message` error showing redacted newer message(s). */
export function formatNewerMessageDetail(input: {
  readonly entries: ReadonlyArray<BotChatCasEntry>;
  readonly ifLatestMessageId: string;
  readonly targetLabel: string;
  readonly retryTool: "t3_bot_message" | "t3_thread_send" | "t3_bot_group_message";
}): string {
  const latest = input.entries.at(-1);
  if (latest === undefined) {
    return `No messages exist in ${input.targetLabel} matching ifLatestMessageId ${JSON.stringify(input.ifLatestMessageId)}. Your message was not sent. Read the conversation and retry with the current latest messageId (or without ifLatestMessageId to start it).`;
  }
  const matchIdx = input.entries.findLastIndex(
    (entry) => entry.messageId === input.ifLatestMessageId,
  );
  const newerAll = matchIdx >= 0 ? input.entries.slice(matchIdx + 1) : input.entries;
  const header = `Newer message arrived in ${input.targetLabel} after ${input.ifLatestMessageId} (latest: ${latest.messageId}). Your message was not sent. Read what arrived and decide whether you still need to reply; if so, call ${input.retryTool} again with ifLatestMessageId: ${JSON.stringify(latest.messageId)}.`;
  return `${header}\n\n${formatNewerEntries(newerAll)}`;
}

interface CasRow {
  readonly seq: number;
  readonly channel_key: string;
  readonly message_id: string;
  readonly sender_name: string;
  readonly text: string;
  readonly created_at: string;
  readonly caller_key: string | null;
  readonly idempotency_key: string | null;
  readonly active_attempts?: number;
  readonly delivered?: number;
  readonly members_json?: string | null;
  readonly member_keys_json?: string | null;
}

interface ConversationRow {
  readonly channel_key: string;
  readonly group_id: string;
  readonly authority_environment_id: string;
  readonly members_json: string;
}

const fromRow = (row: CasRow): BotChatCasEntry => ({
  messageId: row.message_id,
  senderName: row.sender_name,
  text: row.text,
  createdAt: row.created_at,
  ...(row.caller_key === null ? {} : { callerKey: row.caller_key }),
  ...(row.idempotency_key === null ? {} : { idempotencyKey: row.idempotency_key }),
});

const fromConversationRow = (row: ConversationRow): GroupCasConversationRef | null => {
  const members = decodeMembers(row.members_json);
  if (Option.isNone(members)) return null;
  return {
    conversationId: row.channel_key,
    groupId: row.group_id,
    authorityEnvironmentId: EnvironmentId.make(row.authority_environment_id),
    members: members.value,
  };
};

const ensureCasTables = Effect.fn("BotChatCas.ensureTables")(function* (sql: SqlClient.SqlClient) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_bot_chat_cas (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_key TEXT NOT NULL,
      message_id TEXT NOT NULL,
      sender_name TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      caller_key TEXT,
      idempotency_key TEXT,
      active_attempts INTEGER NOT NULL DEFAULT 1,
      delivered INTEGER NOT NULL DEFAULT 0,
      members_json TEXT,
      member_keys_json TEXT,
      UNIQUE(channel_key, message_id)
    )
  `;
  const columns = new Set(
    (yield* sql<{ readonly name: string }>`PRAGMA table_info(nuko_bot_chat_cas)`).map(
      (col) => col.name,
    ),
  );
  if (!columns.has("caller_key")) {
    yield* sql`ALTER TABLE nuko_bot_chat_cas ADD COLUMN caller_key TEXT`;
  }
  if (!columns.has("active_attempts")) {
    yield* sql`ALTER TABLE nuko_bot_chat_cas ADD COLUMN active_attempts INTEGER NOT NULL DEFAULT 1`;
  }
  if (!columns.has("delivered")) {
    yield* sql`ALTER TABLE nuko_bot_chat_cas ADD COLUMN delivered INTEGER NOT NULL DEFAULT 0`;
  }
  if (!columns.has("members_json")) {
    yield* sql`ALTER TABLE nuko_bot_chat_cas ADD COLUMN members_json TEXT`;
  }
  if (!columns.has("member_keys_json")) {
    yield* sql`ALTER TABLE nuko_bot_chat_cas ADD COLUMN member_keys_json TEXT`;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_bot_chat_cas_channel
    ON nuko_bot_chat_cas (channel_key, seq)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_bot_chat_cas_members (
      channel_key TEXT NOT NULL,
      member_key TEXT NOT NULL,
      PRIMARY KEY (channel_key, member_key)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_bot_chat_cas_conversations (
      channel_key TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      authority_environment_id TEXT NOT NULL,
      members_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
});

const makeLockManager = () => {
  const locks = new Map<string, { readonly semaphore: Semaphore.Semaphore; users: number }>();
  return <A, E, R>(channelKey: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        let entry = locks.get(channelKey);
        if (entry === undefined) {
          entry = { semaphore: Semaphore.makeUnsafe(1), users: 0 };
          locks.set(channelKey, entry);
        }
        entry.users += 1;
        return entry;
      }),
      (entry) => entry.semaphore.withPermits(1)(effect),
      (entry) =>
        Effect.sync(() => {
          entry.users -= 1;
          if (entry.users === 0 && locks.get(channelKey) === entry) {
            locks.delete(channelKey);
          }
        }),
    );
};

export interface BotChatCasServiceShape {
  /** Atomically verifies membership + CAS precondition and commits a group post before delivery. */
  readonly commitGroupMessage: (
    input: GroupCasCommitInput,
  ) => Effect.Effect<GroupCasCommitResult, OrchestratorMcpFailure>;
  /** Rolls back a committed group post once all active attempts definitively fail without delivery. */
  readonly rollbackIfLatest: (
    conversationId: string,
    messageId: string,
    callerKey: string,
  ) => Effect.Effect<void>;
  /** Marks a committed post as delivered (or unknown outcome) so overlapping retries cannot roll it back. */
  readonly confirmAttempt: (
    conversationId: string,
    messageId: string,
    callerKey: string,
  ) => Effect.Effect<void>;
  /** Finds a conversation this Bot belongs to by one of its committed message IDs (for opener follow-ups). */
  readonly findConversationByMessageId: (
    callerKey: string,
    groupId: string,
    messageId: string,
  ) => Effect.Effect<GroupCasConversationRef | null>;
  /** Finds the latest conversation for `groupId` that this Bot belongs to (for opener follow-ups without `members`). */
  readonly findLatestConversationForMember: (
    callerKey: string,
    groupId: string,
  ) => Effect.Effect<GroupCasConversationRef | null>;
}

export class BotChatCasService extends Context.Service<BotChatCasService, BotChatCasServiceShape>()(
  "t3/nuko/botChatCas/BotChatCasService",
) {}

const evaluateGroupCommit = (
  input: GroupCasCommitInput,
  existingMembers: ReadonlyArray<string>,
  storedEntries: ReadonlyArray<BotChatCasEntry>,
):
  | { readonly action: "replay" }
  | { readonly action: "commit"; readonly newer: ReadonlyArray<BotChatCasEntry> }
  | { readonly action: "reject"; readonly failure: OrchestratorMcpFailure } => {
  if (existingMembers.length > 0 && !existingMembers.includes(input.callerKey)) {
    return {
      action: "reject",
      failure: mcpFailure(
        "You are not a member of this group chat conversation.",
        "capability_denied",
      ),
    };
  }
  if (
    input.idempotencyKey !== undefined &&
    storedEntries.some((entry) => entry.idempotencyKey === input.idempotencyKey)
  ) {
    return { action: "replay" };
  }
  if (input.expectedLatestMessageId === undefined) {
    const since = input.sinceMessageId;
    return {
      action: "commit",
      newer: since === undefined ? [] : newerThan(storedEntries, since, input.callerKey),
    };
  }
  const entries =
    storedEntries.length === 0 &&
    !input.requireMatchOnEmpty &&
    (input.fallbackEntries?.length ?? 0) > 0
      ? input.fallbackEntries!
      : storedEntries;
  const latest = entries.at(-1);
  if (latest === undefined) {
    if (!input.requireMatchOnEmpty) {
      return { action: "commit", newer: [] };
    }
    return {
      action: "reject",
      failure: mcpFailure(
        formatNewerMessageDetail({
          entries: [],
          ifLatestMessageId: input.expectedLatestMessageId,
          targetLabel: `group chat "${input.groupName}"`,
          retryTool: "t3_bot_group_message",
        }),
        "newer_message",
      ),
    };
  }
  if (latest.messageId === input.expectedLatestMessageId) {
    return { action: "commit", newer: [] };
  }
  return {
    action: "reject",
    failure: mcpFailure(
      formatNewerMessageDetail({
        entries,
        ifLatestMessageId: input.expectedLatestMessageId,
        targetLabel: `group chat "${input.groupName}"`,
        retryTool: "t3_bot_group_message",
      }),
      "newer_message",
    ),
  };
};

const committed = (newer: ReadonlyArray<BotChatCasEntry>): GroupCasCommitResult => ({
  committed: true,
  alreadyCommitted: false,
  ...(newer.length === 0 ? {} : { newer }),
});

const makeSqlite = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureCasTables(sql);
  const withChannelLock = makeLockManager();

  const commitGroupMessage: BotChatCasServiceShape["commitGroupMessage"] = Effect.fn(
    "BotChatCas.commitGroupMessage",
  )(function* (input: GroupCasCommitInput) {
    const channelKey = input.conversationId;
    return yield* withChannelLock(
      channelKey,
      Effect.gen(function* () {
        const storageError = (error: unknown) =>
          mcpFailure(`Could not verify group chat state: ${String(error)}`, "orchestration_error");
        const memberRows = yield* sql<{ readonly member_key: string }>`
          SELECT member_key FROM nuko_bot_chat_cas_members
          WHERE channel_key = ${channelKey}
        `.pipe(Effect.mapError(storageError));
        const entryRows = yield* sql<CasRow>`
          SELECT seq, channel_key, message_id, sender_name, text, created_at, caller_key, idempotency_key
          FROM nuko_bot_chat_cas
          WHERE channel_key = ${channelKey}
          ORDER BY seq ASC
        `.pipe(Effect.mapError(storageError));

        const decision = evaluateGroupCommit(
          input,
          memberRows.map((row) => row.member_key),
          entryRows.map(fromRow),
        );
        if (decision.action === "reject") {
          return yield* decision.failure;
        }
        if (decision.action === "replay") {
          // Track concurrent overlapping retries via active_attempts so a failing attempt cannot
          // roll back while another retry is running, yet if every attempt fails definitively the
          // last one still rolls back the undelivered head.
          if (input.idempotencyKey !== undefined) {
            yield* sql`
              UPDATE nuko_bot_chat_cas
              SET active_attempts = active_attempts + 1
              WHERE channel_key = ${channelKey}
                AND idempotency_key = ${input.idempotencyKey}
            `.pipe(Effect.mapError(storageError));
          }
          return { committed: true as const, alreadyCommitted: true };
        }

        const safeText = redactCasSnippet(input.text, MAX_TEXT_STORED);
        const safeSender = nukoClip(input.senderName, 160);
        const effectiveMemberKeys = [
          ...new Set([
            ...memberRows.map((row) => row.member_key),
            input.callerKey,
            ...input.memberKeys,
          ]),
        ];
        const existingConvRows = yield* sql<{ readonly members_json: string }>`
          SELECT members_json FROM nuko_bot_chat_cas_conversations
          WHERE channel_key = ${channelKey}
          LIMIT 1
        `.pipe(Effect.mapError(storageError));
        const nextMembersJson =
          input.members !== undefined && input.members.length > 0
            ? yield* encodeMembers(input.members).pipe(Effect.mapError(storageError))
            : (existingConvRows[0]?.members_json ?? null);
        const nextMemberKeysJson = yield* encodeMemberKeys(effectiveMemberKeys).pipe(
          Effect.mapError(storageError),
        );
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
                INSERT OR IGNORE INTO nuko_bot_chat_cas
                  (channel_key, message_id, sender_name, text, created_at, caller_key, idempotency_key, active_attempts, delivered, members_json, member_keys_json)
                VALUES
                  (${channelKey}, ${input.messageId}, ${safeSender},
                   ${safeText}, ${input.createdAt}, ${input.callerKey}, ${input.idempotencyKey ?? null},
                   1, 0, ${nextMembersJson}, ${nextMemberKeysJson})
              `;
              for (const memberKey of effectiveMemberKeys) {
                yield* sql`
                  INSERT OR IGNORE INTO nuko_bot_chat_cas_members (channel_key, member_key)
                  VALUES (${channelKey}, ${memberKey})
                `;
              }
              if (nextMembersJson !== null) {
                yield* sql`
                  INSERT INTO nuko_bot_chat_cas_conversations
                    (channel_key, group_id, authority_environment_id, members_json, updated_at)
                  VALUES
                    (${channelKey}, ${input.groupId}, ${input.authorityEnvironmentId},
                     ${nextMembersJson}, ${input.createdAt})
                  ON CONFLICT(channel_key) DO UPDATE SET
                    members_json = excluded.members_json,
                    updated_at = excluded.updated_at
                `;
              }
              yield* sql`
                DELETE FROM nuko_bot_chat_cas
                WHERE channel_key = ${channelKey}
                  AND seq NOT IN (
                    SELECT seq FROM nuko_bot_chat_cas
                    WHERE channel_key = ${channelKey}
                    ORDER BY seq DESC
                    LIMIT ${MAX_ENTRIES_PER_CHANNEL}
                  )
              `;
            }),
          )
          .pipe(Effect.mapError(storageError));
        return committed(decision.newer);
      }),
    );
  });

  const rollbackIfLatest: BotChatCasServiceShape["rollbackIfLatest"] = Effect.fn(
    "BotChatCas.rollbackIfLatest",
  )(function* (conversationId: string, messageId: string, callerKey: string) {
    yield* withChannelLock(
      conversationId,
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
              UPDATE nuko_bot_chat_cas
              SET active_attempts = CASE WHEN active_attempts > 0 THEN active_attempts - 1 ELSE 0 END
              WHERE channel_key = ${conversationId}
                AND message_id = ${messageId}
                AND caller_key = ${callerKey}
            `;
            const deleted = yield* sql<{ readonly message_id: string }>`
              DELETE FROM nuko_bot_chat_cas
              WHERE channel_key = ${conversationId}
                AND message_id = ${messageId}
                AND caller_key = ${callerKey}
                AND active_attempts = 0
                AND delivered = 0
                AND seq = (
                  SELECT MAX(seq) FROM nuko_bot_chat_cas WHERE channel_key = ${conversationId}
                )
              RETURNING message_id
            `;
            if (deleted.length === 0) return;

            const prevRows = yield* sql<{
              readonly members_json: string | null;
              readonly member_keys_json: string | null;
              readonly created_at: string;
            }>`
              SELECT members_json, member_keys_json, created_at
              FROM nuko_bot_chat_cas
              WHERE channel_key = ${conversationId}
              ORDER BY seq DESC
              LIMIT 1
            `;
            const prev = prevRows[0];
            if (prev === undefined) {
              yield* sql`
                DELETE FROM nuko_bot_chat_cas_conversations WHERE channel_key = ${conversationId}
              `;
              yield* sql`
                DELETE FROM nuko_bot_chat_cas_members WHERE channel_key = ${conversationId}
              `;
              return;
            }
            if (prev.members_json !== null) {
              yield* sql`
                UPDATE nuko_bot_chat_cas_conversations
                SET members_json = ${prev.members_json}, updated_at = ${prev.created_at}
                WHERE channel_key = ${conversationId}
              `;
            } else {
              yield* sql`
                DELETE FROM nuko_bot_chat_cas_conversations WHERE channel_key = ${conversationId}
              `;
            }
            if (prev.member_keys_json !== null) {
              const prevKeys = decodeMemberKeys(prev.member_keys_json);
              if (Option.isSome(prevKeys)) {
                yield* sql`
                  DELETE FROM nuko_bot_chat_cas_members WHERE channel_key = ${conversationId}
                `;
                for (const key of prevKeys.value) {
                  yield* sql`
                    INSERT OR IGNORE INTO nuko_bot_chat_cas_members (channel_key, member_key)
                    VALUES (${conversationId}, ${key})
                  `;
                }
              }
            }
          }),
        )
        .pipe(
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not roll back undelivered Bot group CAS head", {
              conversationId,
              messageId,
              cause,
            }),
          ),
        ),
    );
  });

  const confirmAttempt: BotChatCasServiceShape["confirmAttempt"] = Effect.fn(
    "BotChatCas.confirmAttempt",
  )(function* (conversationId: string, messageId: string, callerKey: string) {
    yield* withChannelLock(
      conversationId,
      sql`
        UPDATE nuko_bot_chat_cas
        SET delivered = 1,
            active_attempts = CASE WHEN active_attempts > 0 THEN active_attempts - 1 ELSE 0 END
        WHERE channel_key = ${conversationId}
          AND message_id = ${messageId}
          AND caller_key = ${callerKey}
      `.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not confirm Bot group CAS delivery", {
            conversationId,
            messageId,
            cause,
          }),
        ),
      ),
    );
  });

  const findConversationByMessageId: BotChatCasServiceShape["findConversationByMessageId"] =
    Effect.fn("BotChatCas.findConversationByMessageId")(function* (
      callerKey: string,
      groupId: string,
      messageId: string,
    ) {
      const rows = yield* sql<ConversationRow>`
        SELECT c.channel_key, c.group_id, c.authority_environment_id, c.members_json
        FROM nuko_bot_chat_cas_conversations AS c
        JOIN nuko_bot_chat_cas AS m ON m.channel_key = c.channel_key
        JOIN nuko_bot_chat_cas_members AS mem
          ON mem.channel_key = c.channel_key AND mem.member_key = ${callerKey}
        WHERE c.group_id = ${groupId} AND m.message_id = ${messageId}
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ConversationRow>));
      const row = rows[0];
      return row === undefined ? null : fromConversationRow(row);
    });

  const findLatestConversationForMember: BotChatCasServiceShape["findLatestConversationForMember"] =
    Effect.fn("BotChatCas.findLatestConversationForMember")(function* (
      callerKey: string,
      groupId: string,
    ) {
      const rows = yield* sql<ConversationRow>`
        SELECT c.channel_key, c.group_id, c.authority_environment_id, c.members_json
        FROM nuko_bot_chat_cas_conversations AS c
        JOIN nuko_bot_chat_cas_members AS mem
          ON mem.channel_key = c.channel_key AND mem.member_key = ${callerKey}
        WHERE c.group_id = ${groupId}
        ORDER BY c.updated_at DESC
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ConversationRow>));
      const row = rows[0];
      return row === undefined ? null : fromConversationRow(row);
    });

  return BotChatCasService.of({
    commitGroupMessage,
    rollbackIfLatest,
    confirmAttempt,
    findConversationByMessageId,
    findLatestConversationForMember,
  });
});

export const layer = Layer.effect(BotChatCasService, makeSqlite);

interface MemoryCasEntry extends BotChatCasEntry {
  activeAttempts: number;
  delivered: boolean;
  readonly memberKeys: ReadonlyArray<string>;
  readonly members?: ReadonlyArray<NukoBotGroupMember> | undefined;
}

export const makeMemory = (): BotChatCasServiceShape => {
  const entriesByChannel = new Map<string, Array<MemoryCasEntry>>();
  const membersByChannel = new Map<string, Set<string>>();
  const conversationsByChannel = new Map<
    string,
    GroupCasConversationRef & { readonly updatedAt: string }
  >();
  const withChannelLock = makeLockManager();

  const commitGroupMessage: BotChatCasServiceShape["commitGroupMessage"] = Effect.fn(
    "BotChatCasService.commitGroupMessage",
  )(function* (input: GroupCasCommitInput) {
    const channelKey = input.conversationId;
    return yield* withChannelLock(
      channelKey,
      Effect.suspend(() => {
        const existingMembers = [...(membersByChannel.get(channelKey) ?? [])];
        const existingEntries = [...(entriesByChannel.get(channelKey) ?? [])];
        const decision = evaluateGroupCommit(input, existingMembers, existingEntries);
        if (decision.action === "reject") {
          return Effect.fail(decision.failure);
        }
        if (decision.action === "replay") {
          if (input.idempotencyKey !== undefined) {
            for (const entry of entriesByChannel.get(channelKey) ?? []) {
              if (entry.idempotencyKey === input.idempotencyKey) {
                entry.activeAttempts += 1;
              }
            }
          }
          return Effect.succeed({ committed: true as const, alreadyCommitted: true });
        }
        const members = new Set<string>(existingMembers);
        members.add(input.callerKey);
        for (const memberKey of input.memberKeys) members.add(memberKey);
        membersByChannel.set(channelKey, members);
        const existingConv = conversationsByChannel.get(channelKey);
        const nextMembers =
          input.members !== undefined && input.members.length > 0
            ? input.members
            : existingConv?.members;
        if (nextMembers !== undefined) {
          conversationsByChannel.set(channelKey, {
            conversationId: channelKey,
            groupId: input.groupId,
            authorityEnvironmentId: input.authorityEnvironmentId,
            members: nextMembers,
            updatedAt: input.createdAt,
          });
        }
        const list = entriesByChannel.get(channelKey) ?? [];
        if (!list.some((existing) => existing.messageId === input.messageId)) {
          list.push({
            messageId: input.messageId,
            senderName: nukoClip(input.senderName, 160),
            text: redactCasSnippet(input.text, MAX_TEXT_STORED),
            createdAt: input.createdAt,
            callerKey: input.callerKey,
            idempotencyKey: input.idempotencyKey,
            activeAttempts: 1,
            delivered: false,
            memberKeys: [...members],
            members: nextMembers,
          });
          if (list.length > MAX_ENTRIES_PER_CHANNEL) {
            list.splice(0, list.length - MAX_ENTRIES_PER_CHANNEL);
          }
          entriesByChannel.set(channelKey, list);
        }
        return Effect.succeed(committed(decision.newer));
      }),
    );
  });

  const rollbackIfLatest: BotChatCasServiceShape["rollbackIfLatest"] = Effect.fn(
    "BotChatCasService.rollbackIfLatest",
  )((conversationId: string, messageId: string, callerKey: string) =>
    withChannelLock(
      conversationId,
      Effect.sync(() => {
        const list = entriesByChannel.get(conversationId);
        if (list === undefined) return;
        const target = list.find(
          (entry) => entry.messageId === messageId && entry.callerKey === callerKey,
        );
        if (target === undefined) return;
        target.activeAttempts = Math.max(0, target.activeAttempts - 1);
        const latest = list.at(-1);
        if (latest === target && target.activeAttempts === 0 && !target.delivered) {
          list.pop();
          if (list.length === 0) {
            entriesByChannel.delete(conversationId);
            conversationsByChannel.delete(conversationId);
            membersByChannel.delete(conversationId);
          } else {
            const prev = list.at(-1)!;
            membersByChannel.set(conversationId, new Set(prev.memberKeys));
            const existingConv = conversationsByChannel.get(conversationId);
            if (prev.members !== undefined && existingConv !== undefined) {
              conversationsByChannel.set(conversationId, {
                ...existingConv,
                members: prev.members,
                updatedAt: prev.createdAt,
              });
            } else if (prev.members === undefined) {
              conversationsByChannel.delete(conversationId);
            }
          }
        }
      }),
    ),
  );

  const confirmAttempt: BotChatCasServiceShape["confirmAttempt"] = Effect.fn(
    "BotChatCasService.confirmAttempt",
  )((conversationId: string, messageId: string, callerKey: string) =>
    withChannelLock(
      conversationId,
      Effect.sync(() => {
        const target = entriesByChannel
          .get(conversationId)
          ?.find((entry) => entry.messageId === messageId && entry.callerKey === callerKey);
        if (target !== undefined) {
          target.delivered = true;
          target.activeAttempts = Math.max(0, target.activeAttempts - 1);
        }
      }),
    ),
  );

  const findConversationByMessageId: BotChatCasServiceShape["findConversationByMessageId"] =
    Effect.fn("BotChatCasService.findConversationByMessageId")(
      (callerKey: string, groupId: string, messageId: string) =>
        Effect.sync(() => {
          for (const [channelKey, conv] of conversationsByChannel) {
            if (conv.groupId !== groupId) continue;
            if (!membersByChannel.get(channelKey)?.has(callerKey)) continue;
            if (entriesByChannel.get(channelKey)?.some((entry) => entry.messageId === messageId)) {
              return conv;
            }
          }
          return null;
        }),
    );

  const findLatestConversationForMember: BotChatCasServiceShape["findLatestConversationForMember"] =
    Effect.fn("BotChatCasService.findLatestConversationForMember")(
      (callerKey: string, groupId: string) =>
        Effect.sync(() => {
          let best: (GroupCasConversationRef & { readonly updatedAt: string }) | null = null;
          for (const [channelKey, conv] of conversationsByChannel) {
            if (conv.groupId !== groupId) continue;
            if (!membersByChannel.get(channelKey)?.has(callerKey)) continue;
            if (best === null || conv.updatedAt > best.updatedAt) best = conv;
          }
          return best;
        }),
    );

  return BotChatCasService.of({
    commitGroupMessage,
    rollbackIfLatest,
    confirmAttempt,
    findConversationByMessageId,
    findLatestConversationForMember,
  });
};
