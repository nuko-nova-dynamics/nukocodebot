// oxlint-disable effecttsgo/node-builtin-import -- Uses Node crypto/fs/path for HMAC key generation and synchronous preferences reads.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { type MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { memoryFolderName } from "../memoryFolder.ts";
import * as ServerConfig from "../../config.ts";
import { lineDiff, lines } from "../lineDiff.ts";
import { holdsSecret } from "../memory/secrets.ts";
import { ownerWords } from "../owner.ts";
import { orderBehindMessages } from "./carriedOrder.ts";
import type { OwnerText } from "./handedOrder.ts";
import { ensurePassedOnTable, savePassedOn } from "./passedOn.ts";
import { privateMessagesOf } from "./mergeHold.ts";
import {
  type AttestationSource,
  type AttestedRuleRecord,
  type AttestedRuleScope,
  cardRules,
  carriesText,
  clipRuleEntry,
  extractPreferenceRules,
  isRuleLine,
  type LineageBundlePayload,
  type LineageRuleEntry,
  type LineageTaskGrant,
  type LineageTombstoneEntry,
  MAX_BUNDLE_RULES,
  MAX_BUNDLE_TOMBSTONES,
  MAX_LINEAGE_HOP,
  mergeTaskGrants,
  type PreferenceLine,
  preferenceTextLines,
  ruleIdFor,
  tombstonesForBundle,
  ruleKey,
  type SignedLineageBundle,
  signLineageBundle,
  verifyLineageBundle,
} from "./lineage.ts";

const SIGNING_KEY_ID = "lineage-hmac-v1";
// A tombstone's default reason, shown in session rules as "(Reason: Retired by the owner)".
const retiredByOwner = () => `Retired by ${ownerWords().name}`;

interface StoredThreadBundle {
  readonly parentThreadId: ThreadId | null;
  readonly bundle: SignedLineageBundle;
  /** The sender's capture time for a bundle that came from a linked peer; orders its updates. */
  readonly peerIssuedAtMs: number | null;
}

export interface ConstitutionStoreOptions {
  readonly sql?: SqlClient.SqlClient | undefined;
  readonly baseDir?: string | undefined;
  readonly signingKey?: Buffer | undefined;
  readonly readPreferences?: ((botThreadId: ThreadId) => string | null) | undefined;
}

export interface PreferenceDifference {
  readonly retired: number;
  readonly unreadable: boolean;
}

export interface ConstitutionStore {
  readonly recordAttestedRule: (input: {
    readonly scope: AttestedRuleScope;
    readonly botThreadId?: ThreadId | null | undefined;
    readonly text: string;
    readonly attestation: AttestationSource;
  }) => Effect.Effect<AttestedRuleRecord | null, SqlError.SqlError>;
  /** Records a server-attested tombstone (for example after repeated owner corrections). */
  readonly recordTombstone: (input: {
    readonly scope: AttestedRuleScope;
    readonly botThreadId?: ThreadId | null | undefined;
    readonly text: string;
    readonly reason: string;
  }) => Effect.Effect<AttestedRuleRecord | null, SqlError.SqlError>;
  /** The owner saved preferences.md directly: attest it and tombstone the lines he removed. */
  readonly attestPreferencesSnapshot: (
    botThreadId: ThreadId,
    beforeText: string,
    afterText: string,
  ) => Effect.Effect<void, SqlError.SqlError>;
  /**
   * The owner picked Update on an instructions card: apply only the card's diff to the attested
   * snapshot (so earlier unapproved Bot edits never become his), share or retire shared rules when
   * the card is for all Bots, and run `onCommitInTransaction` in the same transaction.
   */
  readonly commitInstructionCardApproval: (input: {
    readonly botThreadId: ThreadId;
    readonly baseText: string;
    readonly proposedText: string;
    readonly forAllBots: boolean;
    readonly onCommitInTransaction?: Effect.Effect<void, SqlError.SqlError> | undefined;
  }) => Effect.Effect<void, SqlError.SqlError>;
  /** Without a record yet, record the text as attested only if the owner created the Bot with it. */
  readonly freezeAttestedPreferencesIfUnset: (
    botThreadId: ThreadId,
    preEditText: string,
  ) => Effect.Effect<void, SqlError.SqlError>;
  readonly pinUnrecordedPreferences: (
    botThreadId: ThreadId,
  ) => Effect.Effect<void, SqlError.SqlError>;
  readonly readPreferenceLines: (
    botThreadId: ThreadId,
    file?: string | null,
  ) => ReadonlyArray<PreferenceLine>;
  readonly readAttestedPreferences: (botThreadId: ThreadId) => string;
  readonly comparePreferences: (botThreadId: ThreadId) => PreferenceDifference;
  readonly listActiveSharedRules: () => ReadonlyArray<LineageRuleEntry>;
  /** The newest tombstones (shared, plus this Bot's), capped at the lineage bundle limit. */
  readonly listTombstones: (
    botThreadId?: ThreadId | undefined,
  ) => ReadonlyArray<LineageTombstoneEntry>;
  readonly isAttestedSharedRule: (text: string) => boolean;
  readonly isRetiredRuleCopy: (text: string) => boolean;
  readonly retiresAttestedSharedRule: (removedLines: ReadonlyArray<string>) => boolean;
  /** True only for an active the owner-attested shared rule or a line of the Bot's attested preferences. */
  readonly hasOwnerAttestedRule: (text: string, botThreadId?: ThreadId | undefined) => boolean;
  readonly isTombstonedRule: (text: string, botThreadId?: ThreadId | undefined) => boolean;
  /** A strictly increasing capture time for a bundle sent to a linked peer. */
  readonly nextSnapshotIssuedAtMs: (nowMs: number) => number;
  readonly buildForwardedBundlePayload: (input: {
    readonly callerThreadId: ThreadId;
    readonly callerIsBot: boolean;
    readonly callerName: string;
    readonly taskGrant?: LineageTaskGrant | undefined;
  }) => LineageBundlePayload | null;
  readonly issueChildBundle: (input: {
    readonly childThreadId: ThreadId;
    readonly parentThreadId?: ThreadId | undefined;
    readonly parentIsBot: boolean;
    readonly parentName?: string | undefined;
    readonly taskGrant?: LineageTaskGrant | undefined;
    readonly incomingPeerBundle?: LineageBundlePayload | undefined;
    readonly incomingPeerIssuedAtMs?: number | undefined;
  }) => Effect.Effect<SignedLineageBundle | null, SqlError.SqlError>;
  /** Updates a linked worker and its local descendants from a newer peer bundle; older ones are ignored. */
  readonly reconcilePeerThreadBundle: (
    threadId: ThreadId,
    incomingPeerBundle: LineageBundlePayload,
    incomingPeerIssuedAtMs: number,
  ) => Effect.Effect<SignedLineageBundle | null, SqlError.SqlError>;
  /** Synchronously reconciles a local worker's (and its descendants') task grant when its Bot sends a follow-up. */
  readonly orderBehind: (
    botThreadId: ThreadId,
    messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  ) => Effect.Effect<LineageTaskGrant | undefined>;
  readonly ownerTexts: (
    botThreadId: ThreadId,
    before: number,
  ) => Effect.Effect<ReadonlyArray<OwnerText>, SqlError.SqlError>;
  readonly savePassedOn: (
    botThreadId: ThreadId,
    workerThreadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<void, SqlError.SqlError>;
  readonly privateMessages: (
    botThreadId: ThreadId,
  ) => Effect.Effect<(message: Pick<OrchestrationV2ConversationMessage, "id" | "text">) => boolean>;
  readonly reconcileLocalTaskGrant: (
    threadId: ThreadId,
    originBotThreadId: ThreadId,
    incomingGrant: LineageTaskGrant,
  ) => Effect.Effect<SignedLineageBundle | null, SqlError.SqlError>;
  readonly replaceTaskApproval: (
    threadId: ThreadId,
    originBotThreadId: ThreadId,
    approval: LineageTaskGrant | undefined,
  ) => Effect.Effect<void, SqlError.SqlError>;
  /** Claims a peer bundle signature for one worker, durably, so a replay cannot reuse it. */
  readonly claimPeerBundleSignature: (
    signature: string,
    workerThreadId: ThreadId,
    expiresAtMs: number,
  ) => Effect.Effect<boolean, SqlError.SqlError>;
  /** The thread's verified bundle with current shared rules added and every retired rule removed. */
  readonly getVerifiedThreadBundle: (threadId: ThreadId) => SignedLineageBundle | null;
  readonly deleteThreadBundle: (threadId: ThreadId) => Effect.Effect<void, SqlError.SqlError>;
}

const readOwnerTexts = (sql: SqlClient.SqlClient, botThreadId: ThreadId, before: number) =>
  sql<{ readonly id: MessageId; readonly text: string; readonly created_at: string }>`
    SELECT message_id AS id, json_extract(payload_json, '$.text') AS text, created_at
    FROM orchestration_v2_projection_messages
    WHERE thread_id = ${botThreadId} AND role = 'user'
      AND json_extract(payload_json, '$.createdBy') = 'user'
      AND created_at < ${DateTime.formatIso(DateTime.makeUnsafe(before))}
  `.pipe(
    Effect.map((rows) =>
      rows.map(({ id, text, created_at }) => ({ id, text, sentAtMs: Date.parse(created_at) })),
    ),
  );

const ensureTables = Effect.fn("NukoConstitution.ensureTables")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* ensurePassedOnTable(sql);
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_attested_rules (
      rule_id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      bot_thread_id TEXT,
      text TEXT NOT NULL,
      status TEXT NOT NULL,
      attestation TEXT NOT NULL,
      tombstone_reason TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )
  `;
  // Rules from before the owner setting name the owner after the first owner.
  yield* sql`
    UPDATE nuko_attested_rules SET attestation = 'owner_' || substr(attestation, 7)
    WHERE attestation IN ('julio_card_update', 'julio_preferences', 'julio_tombstone')
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_attested_preferences (
      bot_thread_id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_thread_rule_bundles (
      thread_id TEXT PRIMARY KEY,
      root_bot_thread_id TEXT NOT NULL,
      parent_thread_id TEXT,
      hop INTEGER NOT NULL,
      bundle_json TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      peer_issued_at_ms INTEGER
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_seen_peer_bundles (
      signature TEXT PRIMARY KEY,
      worker_thread_id TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_constitution_keys (
      key_id TEXT PRIMARY KEY,
      secret_hex TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    )
  `;
});

/** A signed bundle as it is stored. Normalized bundles are plain JSON, so this never throws. */
const bundleJson = (bundle: SignedLineageBundle): string => JSON.stringify(bundle);

const loadOrCreateSigningKey = Effect.fn("NukoConstitution.loadOrCreateSigningKey")(function* (
  sql: SqlClient.SqlClient,
  nowMs: number,
) {
  yield* sql`
    INSERT INTO nuko_constitution_keys (key_id, secret_hex, created_at_ms)
    VALUES (${SIGNING_KEY_ID}, ${NodeCrypto.randomBytes(32).toString("hex")}, ${nowMs})
    ON CONFLICT (key_id) DO NOTHING
  `;
  const rows = yield* sql<{ readonly secret_hex: string }>`
    SELECT secret_hex FROM nuko_constitution_keys WHERE key_id = ${SIGNING_KEY_ID}
  `;
  return Buffer.from(rows[0]?.secret_hex ?? "", "hex");
});

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};

const SAME_OPENING_WORDS = 4;
const MIN_WORDS_TO_COMPARE = 8;
const SAME_RULE_SHARED_WORDS = 0.7;

const ruleWords = (text: string): ReadonlyArray<string> =>
  text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

const sharedWordsOfReworded = (left: string, right: string): number => {
  const [a, b] = [ruleWords(left), ruleWords(right)];
  const opening = (words: ReadonlyArray<string>) => words.slice(0, SAME_OPENING_WORDS).join(" ");
  const [wordsA, wordsB] = [new Set(a), new Set(b)];
  const shorter = Math.min(wordsA.size, wordsB.size);
  if (opening(a) !== opening(b) || shorter < MIN_WORDS_TO_COMPARE) return 0;
  const shared = [...wordsA].filter((word) => wordsB.has(word)).length;
  return shared / shorter < SAME_RULE_SHARED_WORDS
    ? 0
    : shared / (wordsA.size + wordsB.size - shared);
};

const sameOrReworded = (text: string, candidates: ReadonlyArray<string>): string | undefined =>
  candidates.find((candidate) => ruleKey(candidate) === ruleKey(text)) ??
  candidates
    .map((candidate) => ({ candidate, overlap: sharedWordsOfReworded(candidate, text) }))
    .filter(({ overlap }) => overlap > 0)
    .toSorted((left, right) => right.overlap - left.overlap)[0]?.candidate;

const firstById = <T extends { readonly id: string }>(entries: ReadonlyArray<T>): Array<T> => {
  const kept = new Map<string, T>();
  for (const entry of entries) if (!kept.has(entry.id)) kept.set(entry.id, entry);
  return [...kept.values()];
};

interface InternalConstitutionStore extends ConstitutionStore {
  readonly loadFromSql: () => Effect.Effect<void, SqlError.SqlError>;
}

function makeInternalConstitutionStore(
  options: ConstitutionStoreOptions = {},
): InternalConstitutionStore {
  const { sql, baseDir } = options;
  let key = options.signingKey ?? NodeCrypto.randomBytes(32);
  const rules = new Map<string, AttestedRuleRecord>();
  const attestedPreferences = new Map<ThreadId, string>();
  const rulesByEarlierCopy = new Map<string, ReadonlyArray<string>>();
  const bundles = new Map<ThreadId, StoredThreadBundle>();
  const seenPeerSignatures = new Map<string, { workerThreadId: ThreadId; expiresAtMs: number }>();
  const bundleLock = Semaphore.makeUnsafe(1);
  let lastSnapshotIssuedAtMs = 0;

  // Writes go to SQLite first; memory changes only after they commit.
  const write = (
    statement: (db: SqlClient.SqlClient) => Effect.Effect<unknown, SqlError.SqlError>,
  ) => (sql === undefined ? Effect.void : Effect.asVoid(statement(sql)));
  const inTransaction = <A>(effect: Effect.Effect<A, SqlError.SqlError>) =>
    sql === undefined ? effect : sql.withTransaction(effect);

  const persistRule = (r: AttestedRuleRecord) =>
    write(
      (db) => db`
      INSERT INTO nuko_attested_rules (
        rule_id, scope, bot_thread_id, text, status, attestation, tombstone_reason, created_at_ms, updated_at_ms
      ) VALUES (
        ${r.ruleId}, ${r.scope}, ${r.botThreadId}, ${r.text}, ${r.status}, ${r.attestation},
        ${r.tombstoneReason}, ${r.createdAtMs}, ${r.updatedAtMs}
      )
      ON CONFLICT (rule_id) DO UPDATE SET
        status = excluded.status,
        attestation = excluded.attestation,
        tombstone_reason = excluded.tombstone_reason,
        updated_at_ms = excluded.updated_at_ms
    `,
    );
  const deleteRule = (ruleId: string) =>
    write((db) => db`DELETE FROM nuko_attested_rules WHERE rule_id = ${ruleId}`);
  const persistPreferences = (botThreadId: ThreadId, text: string, nowMs: number) =>
    write(
      (db) => db`
      INSERT INTO nuko_attested_preferences (bot_thread_id, text, updated_at_ms)
      VALUES (${botThreadId}, ${text}, ${nowMs})
      ON CONFLICT (bot_thread_id) DO UPDATE SET
        text = excluded.text,
        updated_at_ms = excluded.updated_at_ms
    `,
    );
  const persistBundle = (threadId: ThreadId, stored: StoredThreadBundle, nowMs: number) =>
    write(
      (db) => db`
      INSERT INTO nuko_thread_rule_bundles (
        thread_id, root_bot_thread_id, parent_thread_id, hop, bundle_json, created_at_ms, peer_issued_at_ms
      ) VALUES (
        ${threadId}, ${stored.bundle.payload.rootBotThreadId}, ${stored.parentThreadId},
        ${stored.bundle.payload.hop}, ${JSON.stringify(stored.bundle)}, ${nowMs}, ${stored.peerIssuedAtMs}
      )
      ON CONFLICT (thread_id) DO UPDATE SET
        root_bot_thread_id = excluded.root_bot_thread_id,
        parent_thread_id = excluded.parent_thread_id,
        hop = excluded.hop,
        bundle_json = excluded.bundle_json,
        created_at_ms = excluded.created_at_ms,
        peer_issued_at_ms = excluded.peer_issued_at_ms
    `,
    );

  const saveBundles = Effect.fn("NukoConstitution.saveBundles")(function* (
    entries: ReadonlyArray<readonly [ThreadId, StoredThreadBundle]>,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    yield* inTransaction(
      Effect.forEach(entries, ([id, stored]) => persistBundle(id, stored, nowMs), {
        discard: true,
      }),
    );
    for (const [id, stored] of entries) bundles.set(id, stored);
  });

  const readDiskPreferences = (botThreadId: ThreadId): string | null => {
    if (options.readPreferences !== undefined) return options.readPreferences(botThreadId);
    if (baseDir === undefined) return null;
    try {
      return NodeFS.readFileSync(
        NodePath.join(
          NodePath.resolve(baseDir, "bots"),
          memoryFolderName(botThreadId),
          "preferences.md",
        ),
        "utf8",
      );
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      const approved = attestedPreferences.get(botThreadId) ?? "";
      return missing && approved.trim() === "" ? "" : null;
    }
  };

  const appliesTo = (record: AttestedRuleRecord, botThreadId: ThreadId | undefined) =>
    record.scope === "shared" || (botThreadId !== undefined && record.botThreadId === botThreadId);

  const isTombstonedRule = (text: string, botThreadId?: ThreadId): boolean => {
    const k = ruleKey(text);
    if (k === "") return false;
    for (const record of rules.values()) {
      if (record.status === "tombstoned" && appliesTo(record, botThreadId) && record.text === k) {
        return true;
      }
    }
    return false;
  };

  const isAttestedSharedRule = (text: string): boolean => {
    const k = ruleKey(text);
    if (k === "") return false;
    for (const record of rules.values()) {
      if (record.scope === "shared" && record.status === "active" && record.text === k) return true;
    }
    return false;
  };

  const isRetiredRuleCopy = (text: string): boolean =>
    isTombstonedRule(text) ||
    rulesByEarlierCopy.get(ruleKey(text))?.some((rule) => isTombstonedRule(rule)) === true;

  const readPreferenceLines = (
    botThreadId: ThreadId,
    file = readDiskPreferences(botThreadId),
  ): ReadonlyArray<PreferenceLine> => {
    const attested = attestedPreferences.get(botThreadId) ?? "";
    const approved = new Set(preferenceTextLines(attested).map(ruleKey));
    return preferenceTextLines(file ?? attested)
      .filter((text) => !isRuleLine(text) || !isTombstonedRule(text))
      .map((text) => ({
        text,
        byOwner: approved.has(ruleKey(text)) && !isTombstonedRule(text, botThreadId),
      }));
  };

  /** The current preferences.md lines the owner attested, without retired lines. */
  const readAttestedPreferences = (botThreadId: ThreadId): string => {
    const kept = readPreferenceLines(botThreadId)
      .filter(({ text, byOwner }) => byOwner || text.trim() === "")
      .map(({ text }) => text)
      .join("\n")
      .trim();
    return kept === "" ? "" : `${kept}\n`;
  };

  const comparePreferences = (botThreadId: ThreadId): PreferenceDifference => {
    const file = readDiskPreferences(botThreadId);
    if (file === null) return { retired: 0, unreadable: true };
    const keys = [...new Set(preferenceTextLines(file).filter(carriesText).map(ruleKey))];
    return { retired: keys.filter((rule) => isTombstonedRule(rule)).length, unreadable: false };
  };

  const listActiveSharedRules = (): ReadonlyArray<LineageRuleEntry> =>
    [...rules.values()]
      .filter((record) => record.scope === "shared" && record.status === "active")
      .map((record) => ({
        id: record.ruleId,
        scope: "shared" as const,
        origin: "owner" as const,
        text: record.text,
      }))
      .toSorted((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));

  /** Every tombstone that applies, newest first. */
  const allTombstones = (botThreadId?: ThreadId): ReadonlyArray<LineageTombstoneEntry> =>
    [...rules.values()]
      .filter((record) => record.status === "tombstoned" && appliesTo(record, botThreadId))
      .toSorted((left, right) => right.updatedAtMs - left.updatedAtMs)
      .map((record) => ({
        id: record.ruleId,
        text: record.text,
        reason: record.tombstoneReason ?? retiredByOwner(),
      }));

  const hasOwnerAttestedRule = (text: string, botThreadId?: ThreadId): boolean => {
    if (isAttestedSharedRule(text)) return true;
    const k = ruleKey(text);
    return (
      botThreadId !== undefined &&
      k !== "" &&
      readAttestedPreferences(botThreadId)
        .split("\n")
        .some((line) => isRuleLine(line) && ruleKey(line) === k)
    );
  };

  const recordAttestedRule: ConstitutionStore["recordAttestedRule"] = Effect.fn(
    "NukoConstitution.recordAttestedRule",
  )(function* (input) {
    const text = ruleKey(input.text);
    if (text === "" || holdsSecret(text)) return null;
    const botThreadId = input.scope === "bot" ? (input.botThreadId ?? null) : null;
    const ruleId = ruleIdFor(input.scope, botThreadId, text);
    const nowMs = yield* Clock.currentTimeMillis;
    const record: AttestedRuleRecord = {
      ruleId,
      scope: input.scope,
      botThreadId,
      text,
      status: "active",
      attestation: input.attestation,
      tombstoneReason: null,
      createdAtMs: rules.get(ruleId)?.createdAtMs ?? nowMs,
      updatedAtMs: nowMs,
    };
    yield* persistRule(record);
    rules.set(ruleId, record);
    return record;
  });

  const recordTombstone: ConstitutionStore["recordTombstone"] = Effect.fn(
    "NukoConstitution.recordTombstone",
  )(function* (input) {
    const text = ruleKey(input.text);
    if (text === "" || holdsSecret(text)) return null;
    const botThreadId = input.scope === "bot" ? (input.botThreadId ?? null) : null;
    const ruleId = ruleIdFor(input.scope, botThreadId, text);
    const nowMs = yield* Clock.currentTimeMillis;
    const record: AttestedRuleRecord = {
      ruleId,
      scope: input.scope,
      botThreadId,
      text,
      status: "tombstoned",
      attestation: "owner_tombstone",
      tombstoneReason: input.reason.trim() || retiredByOwner(),
      createdAtMs: rules.get(ruleId)?.createdAtMs ?? nowMs,
      updatedAtMs: nowMs,
    };
    yield* persistRule(record);
    rules.set(ruleId, record);
    return record;
  });

  /** Attests `nextText` as the Bot's preferences and applies the added and removed lines to the rules. */
  const attestPreferences = Effect.fn("NukoConstitution.attestPreferences")(function* (input: {
    readonly botThreadId: ThreadId;
    readonly nextText: string;
    readonly removed: ReadonlyArray<string>;
    readonly added: ReadonlyArray<string>;
    readonly shareAdded: boolean;
    readonly retireShared: boolean;
    readonly onCommitInTransaction?: Effect.Effect<void, SqlError.SqlError> | undefined;
  }) {
    const nowMs = yield* Clock.currentTimeMillis;
    const upserts = new Map<string, AttestedRuleRecord>();
    const deletes = new Set<string>();
    const upsert = (
      scope: AttestedRuleScope,
      text: string,
      status: AttestedRuleRecord["status"],
      reason: string | null,
    ) => {
      const botThreadId = scope === "bot" ? input.botThreadId : null;
      const ruleId = ruleIdFor(scope, botThreadId, text);
      upserts.set(ruleId, {
        ruleId,
        scope,
        botThreadId,
        text,
        status,
        attestation: status === "active" ? "owner_card_update" : "owner_tombstone",
        tombstoneReason: reason,
        createdAtMs: rules.get(ruleId)?.createdAtMs ?? nowMs,
        updatedAtMs: nowMs,
      });
    };

    for (const line of input.added.filter(isRuleLine)) {
      const text = ruleKey(line);
      if (holdsSecret(text)) continue;
      // The owner adding a line back un-retires it.
      const botTombstone = ruleIdFor("bot", input.botThreadId, text);
      if (rules.has(botTombstone)) deletes.add(botTombstone);
      if (input.shareAdded) upsert("shared", text, "active", null);
    }
    const kept = new Set(lines(input.nextText).filter(isRuleLine).map(ruleKey));
    const replacedBy = (text: string) =>
      `Replaced by rule ${ruleIdFor("bot", input.botThreadId, text)}`;
    const earlierWordings = (text: string): ReadonlyArray<string> =>
      [...rules.values()].flatMap((rule) =>
        rule.status === "tombstoned" && rule.tombstoneReason === replacedBy(text)
          ? [rule.text, ...earlierWordings(rule.text)]
          : [],
      );
    const added = [...new Set(input.added.filter(isRuleLine).map(ruleKey))];
    const removed = [...new Set(input.removed.filter(isRuleLine).map(ruleKey))];
    const successor = removed.length === 1 && added.length === 1 ? added[0] : undefined;
    for (const text of removed) {
      if (kept.has(text) || holdsSecret(text)) continue;
      upsert(
        "bot",
        text,
        "tombstoned",
        successor === undefined ? "Removed from preferences.md" : replacedBy(successor),
      );
      if (!input.retireShared) continue;
      for (const shared of [text, ...earlierWordings(text)])
        if (isAttestedSharedRule(shared) && !kept.has(shared))
          upsert("shared", shared, "tombstoned", retiredByOwner());
    }

    yield* inTransaction(
      Effect.gen(function* () {
        yield* persistPreferences(input.botThreadId, input.nextText, nowMs);
        for (const id of deletes) yield* deleteRule(id);
        for (const record of upserts.values()) yield* persistRule(record);
        if (input.onCommitInTransaction !== undefined) yield* input.onCommitInTransaction;
      }),
    );
    attestedPreferences.set(input.botThreadId, input.nextText);
    for (const id of deletes) rules.delete(id);
    for (const record of upserts.values()) rules.set(record.ruleId, record);
  });

  const attestPreferencesSnapshot: ConstitutionStore["attestPreferencesSnapshot"] = (
    botThreadId,
    beforeText,
    afterText,
  ) => {
    const baseline = attestedPreferences.get(botThreadId) ?? beforeText;
    const { removed, added } = lineDiff(lines(baseline), lines(afterText));
    return attestPreferences({
      botThreadId,
      nextText: afterText,
      removed,
      added,
      shareAdded: false,
      retireShared: true,
    });
  };

  /** Applies a card's removed and added lines to the attested text, leaving other lines alone. */
  const applyCardDiff = (
    attested: string,
    removed: ReadonlyArray<string>,
    added: ReadonlyArray<string>,
    cardText: string,
  ): { readonly nextText: string; readonly removedAttested: ReadonlyArray<string> } => {
    const before = lines(attested);
    const removedAttested: Array<string> = [];
    const keptByCard = new Set(lines(cardText).map(ruleKey));
    const isFirstCopy = (line: string, idx: number, all: ReadonlyArray<string>) =>
      !isRuleLine(line) || all.findIndex((other) => ruleKey(other) === ruleKey(line)) === idx;
    const addedKeys = new Set(added.filter(isRuleLine).map(ruleKey));
    let remaining = before.filter((candidate) => !addedKeys.has(ruleKey(candidate)));
    for (const line of removed) {
      const key = ruleKey(line);
      const copies = before.filter((candidate) => ruleKey(candidate) === key);
      if (copies.length > 0) {
        if (keptByCard.has(key)) {
          remaining = remaining.filter(
            (candidate, idx, all) => ruleKey(candidate) !== key || isFirstCopy(candidate, idx, all),
          );
          continue;
        }
        removedAttested.push(...copies);
        remaining = remaining.filter((candidate) => ruleKey(candidate) !== key);
        continue;
      }
      const old = sameOrReworded(
        line,
        remaining.filter((candidate) => !keptByCard.has(ruleKey(candidate))),
      );
      if (old !== undefined) removedAttested.push(...remaining.splice(remaining.indexOf(old), 1));
    }
    const next = [...remaining, ...added.filter(isFirstCopy)].join("\n").trim();
    return { nextText: next === "" ? "" : `${next}\n`, removedAttested };
  };

  const commitInstructionCardApproval: ConstitutionStore["commitInstructionCardApproval"] = (
    input,
  ) => {
    const { removed, added } = lineDiff(lines(input.baseText), lines(input.proposedText));
    const attested = attestedPreferences.get(input.botThreadId) ?? "";
    const applied = applyCardDiff(attested, removed, added, input.proposedText);
    return attestPreferences({
      botThreadId: input.botThreadId,
      nextText: applied.nextText,
      removed: [...removed, ...applied.removedAttested],
      added,
      shareAdded: input.forAllBots,
      retireShared: input.forAllBots,
      onCommitInTransaction: input.onCommitInTransaction,
    });
  };

  const instructionsAuthor = Effect.fn("NukoConstitution.instructionsAuthor")(function* (
    botThreadId: ThreadId,
  ) {
    if (sql === undefined) return undefined;
    const [created] = yield* sql<{
      readonly command_id: string | null;
      readonly reports_to: string | null;
      readonly started_blank: number | null;
    }>`
      SELECT command_id,
        json_extract(payload_json, '$.botConfig.reportsTo') AS reports_to,
        json_extract(payload_json, '$.botConfig.greets') AS started_blank
      FROM orchestration_events
      WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        AND event_type = 'thread.created' AND stream_id = ${botThreadId}
      ORDER BY sequence LIMIT 1
    `;
    if (created === undefined) return undefined;
    if (created.reports_to !== null) return "bot" as const;
    return created.command_id?.startsWith("bot-create:") === true && created.started_blank !== 1
      ? ("owner" as const)
      : undefined;
  });

  const freezeAttestedPreferencesIfUnset: ConstitutionStore["freezeAttestedPreferencesIfUnset"] =
    Effect.fn("NukoConstitution.freezeAttestedPreferencesIfUnset")(
      function* (botThreadId, preEditText) {
        if (attestedPreferences.has(botThreadId)) return;
        const author = preEditText.trim() === "" ? "bot" : yield* instructionsAuthor(botThreadId);
        if (author === undefined) return;
        const approved = author === "owner" ? preEditText : "";
        const nowMs = yield* Clock.currentTimeMillis;
        yield* write(
          (db) => db`
          INSERT INTO nuko_attested_preferences (bot_thread_id, text, updated_at_ms)
          VALUES (${botThreadId}, ${approved}, ${nowMs})
          ON CONFLICT (bot_thread_id) DO NOTHING
        `,
        );
        if (!attestedPreferences.has(botThreadId)) attestedPreferences.set(botThreadId, approved);
      },
    );

  const pinUnrecordedPreferences: ConstitutionStore["pinUnrecordedPreferences"] = (botThreadId) =>
    Effect.suspend(() => {
      if (attestedPreferences.has(botThreadId)) return Effect.void;
      const current = readDiskPreferences(botThreadId);
      return current === null
        ? Effect.void
        : freezeAttestedPreferencesIfUnset(botThreadId, current);
    });

  /**
   * Adds the current shared rules and strips every rule a tombstone retires: local ones for the
   * origin Bot plus the bundle's own (filtering stale bundle tombstones for locally reapproved rules).
   */
  const reconcile = (
    payload: LineageBundlePayload,
    fromPeer = false,
    includeLocalTombstones = true,
  ): LineageBundlePayload => {
    const activeShared = listActiveSharedRules();
    const reapproved = new Set<string>();
    if (!fromPeer) {
      for (const rule of activeShared) {
        const key = ruleKey(rule.text);
        reapproved.add(key);
        reapproved.add(clipRuleEntry(key));
      }
      for (const rule of extractPreferenceRules(
        payload.rootBotThreadId,
        readAttestedPreferences(payload.rootBotThreadId),
      )) {
        const key = ruleKey(rule.text);
        reapproved.add(key);
        reapproved.add(clipRuleEntry(key));
      }
    }
    const localTombstones = allTombstones(payload.rootBotThreadId);
    const peerTombstones = fromPeer ? firstById(payload.tombstones) : [];
    const allRaw = firstById(
      fromPeer
        ? [...peerTombstones, ...localTombstones]
        : [...localTombstones, ...payload.tombstones],
    );
    const tombstones = fromPeer
      ? allRaw
      : allRaw.filter((tomb) => {
          const key = ruleKey(tomb.text);
          return !reapproved.has(key) && !reapproved.has(clipRuleEntry(key));
        });
    const retired = new Set(
      tombstones.flatMap((tomb) => {
        const key = ruleKey(tomb.text);
        return [key, clipRuleEntry(key)];
      }),
    );
    // Workers inherit shared owner rules only; a Bot's own preference lines (its role and jobs)
    // stay with the Bot. Dropping "bot" entries also cleans bundles stored or sent before this.
    const active = firstById([
      ...activeShared,
      ...payload.rules.filter((rule) => rule.scope === "shared"),
    ])
      .filter((rule) => !retired.has(ruleKey(rule.text)))
      .slice(0, MAX_BUNDLE_RULES);
    const keptTombstones = tombstonesForBundle(
      fromPeer && !includeLocalTombstones ? peerTombstones : tombstones,
    );
    // An empty bundle is still kept: it binds the worker to its origin Bot, so a later merge hold
    // or task grant from that Bot can attach to it (see reconcileLocalTaskGrant).
    return { ...payload, rules: active, tombstones: keptTombstones };
  };

  const verifiedPayload = (threadId: ThreadId): LineageBundlePayload | null => {
    const stored = bundles.get(threadId);
    if (stored === undefined) return null;
    const verified = verifyLineageBundle(stored.bundle, key);
    return verified.valid ? verified.payload : null;
  };

  const getVerifiedThreadBundle = (threadId: ThreadId): SignedLineageBundle | null => {
    const stored = bundles.get(threadId);
    const payload = verifiedPayload(threadId);
    return payload === null
      ? null
      : signLineageBundle(reconcile(payload, stored?.peerIssuedAtMs != null), key);
  };

  const botPayload = (
    botThreadId: ThreadId,
    botName: string,
    taskGrant?: LineageTaskGrant | undefined,
  ) =>
    reconcile({
      version: 1,
      rootBotThreadId: botThreadId,
      rootBotName: botName,
      parentThreadId: botThreadId,
      hop: 1,
      rules: [],
      tombstones: [],
      ...(taskGrant === undefined ? {} : { taskGrant }),
    });

  const childPayload = (parentThreadId: ThreadId, includeLocalTombstones = false) => {
    const parent = verifiedPayload(parentThreadId);
    const fromPeer = bundles.get(parentThreadId)?.peerIssuedAtMs != null;
    return parent === null
      ? null
      : reconcile(
          {
            ...parent,
            parentThreadId,
            hop: Math.min(parent.hop + 1, MAX_LINEAGE_HOP),
          },
          fromPeer,
          includeLocalTombstones,
        );
  };

  const issueChildBundle: ConstitutionStore["issueChildBundle"] = Effect.fn(
    "NukoConstitution.issueChildBundle",
  )(function* (input) {
    const payload =
      input.parentThreadId !== undefined
        ? input.parentIsBot
          ? botPayload(
              input.parentThreadId,
              input.parentName ?? input.parentThreadId,
              input.taskGrant,
            )
          : childPayload(input.parentThreadId)
        : input.incomingPeerBundle !== undefined
          ? reconcile(input.incomingPeerBundle, true, false)
          : null;
    if (payload === null) return null;
    const peerIssuedAtMs =
      input.incomingPeerIssuedAtMs ??
      (input.parentThreadId === undefined
        ? null
        : (bundles.get(input.parentThreadId)?.peerIssuedAtMs ?? null));
    const existing = bundles.get(input.childThreadId)?.peerIssuedAtMs ?? null;
    if (peerIssuedAtMs !== null && existing !== null && peerIssuedAtMs <= existing) {
      return getVerifiedThreadBundle(input.childThreadId);
    }
    const bundle = signLineageBundle(payload, key);
    yield* saveBundles([
      [
        input.childThreadId,
        { parentThreadId: input.parentThreadId ?? null, bundle, peerIssuedAtMs },
      ],
    ]);
    return getVerifiedThreadBundle(input.childThreadId);
  }, bundleLock.withPermits(1));

  const reconcilePeerThreadBundle: ConstitutionStore["reconcilePeerThreadBundle"] = Effect.fn(
    "NukoConstitution.reconcilePeerThreadBundle",
  )(function* (threadId, incoming, issuedAtMs) {
    const target = verifiedPayload(threadId);
    if (target === null || target.rootBotThreadId !== incoming.rootBotThreadId) return null;
    const lastIssuedAtMs = bundles.get(threadId)?.peerIssuedAtMs ?? null;
    if (lastIssuedAtMs !== null && issuedAtMs <= lastIssuedAtMs) {
      return getVerifiedThreadBundle(threadId);
    }
    // The addressed worker, then every local worker launched under it.
    const ids = [threadId];
    for (let idx = 0; idx < ids.length; idx += 1) {
      for (const [id, stored] of bundles) {
        if (stored.parentThreadId === ids[idx] && !ids.includes(id)) ids.push(id);
      }
    }
    const updates: Array<readonly [ThreadId, StoredThreadBundle]> = [];
    for (const id of ids) {
      const current = verifiedPayload(id);
      const stored = bundles.get(id);
      if (current === null || stored === undefined) continue;
      if (stored.peerIssuedAtMs !== null && issuedAtMs <= stored.peerIssuedAtMs) continue;
      const mergedGrant = mergeTaskGrants(current.taskGrant, incoming.taskGrant);
      const next = reconcile(
        {
          ...current,
          rules: incoming.rules,
          tombstones: incoming.tombstones,
          ...(mergedGrant === undefined ? {} : { taskGrant: mergedGrant }),
        },
        true,
        false,
      );
      updates.push([
        id,
        {
          parentThreadId: stored.parentThreadId,
          bundle: signLineageBundle(next, key),
          peerIssuedAtMs: issuedAtMs,
        },
      ]);
    }
    yield* saveBundles(updates);
    return getVerifiedThreadBundle(threadId);
  }, bundleLock.withPermits(1));

  const replaceTaskApproval: ConstitutionStore["replaceTaskApproval"] = Effect.fn(
    "NukoConstitution.replaceTaskApproval",
  )(function* (threadId, originBotThreadId, approval) {
    const current = verifiedPayload(threadId);
    const stored = bundles.get(threadId);
    if (stored === undefined || current?.parentThreadId !== originBotThreadId) return;
    const { taskGrant, ...kept } = current;
    if (taskGrant === undefined || taskGrant.mergeWithheld) return;
    const next = approval === undefined ? kept : { ...kept, taskGrant: approval };
    yield* saveBundles([[threadId, { ...stored, bundle: signLineageBundle(next, key) }]]);
  }, bundleLock.withPermits(1));

  const reconcileLocalTaskGrant: ConstitutionStore["reconcileLocalTaskGrant"] = Effect.fn(
    "NukoConstitution.reconcileLocalTaskGrant",
  )(function* (threadId, originBotThreadId, incomingGrant) {
    const target = verifiedPayload(threadId);
    if (target === null || target.rootBotThreadId !== originBotThreadId) return null;
    const ids = [threadId];
    for (let idx = 0; idx < ids.length; idx += 1) {
      for (const [id, stored] of bundles) {
        if (stored.parentThreadId === ids[idx] && !ids.includes(id)) ids.push(id);
      }
    }
    const updates: Array<readonly [ThreadId, StoredThreadBundle]> = [];
    for (const id of ids) {
      const current = verifiedPayload(id);
      const stored = bundles.get(id);
      if (current === null || stored === undefined) continue;
      const mergedGrant = mergeTaskGrants(current.taskGrant, incomingGrant);
      if (mergedGrant === undefined) continue;
      const next = reconcile(
        { ...current, taskGrant: mergedGrant },
        stored.peerIssuedAtMs != null,
        false,
      );
      updates.push([
        id,
        {
          parentThreadId: stored.parentThreadId,
          bundle: signLineageBundle(next, key),
          peerIssuedAtMs: stored.peerIssuedAtMs,
        },
      ]);
    }
    if (updates.length > 0) yield* saveBundles(updates);
    return getVerifiedThreadBundle(threadId);
  }, bundleLock.withPermits(1));

  const claimPeerBundleSignature: ConstitutionStore["claimPeerBundleSignature"] = Effect.fn(
    "NukoConstitution.claimPeerBundleSignature",
  )(function* (signature, workerThreadId, expiresAtMs) {
    const nowMs = yield* Clock.currentTimeMillis;
    if (sql === undefined) {
      for (const [sig, entry] of seenPeerSignatures) {
        if (entry.expiresAtMs <= nowMs) seenPeerSignatures.delete(sig);
      }
      const claimed = seenPeerSignatures.get(signature);
      if (claimed !== undefined) return claimed.workerThreadId === workerThreadId;
      seenPeerSignatures.set(signature, { workerThreadId, expiresAtMs });
      return true;
    }
    yield* sql`DELETE FROM nuko_seen_peer_bundles WHERE expires_at_ms <= ${nowMs}`;
    yield* sql`
      INSERT INTO nuko_seen_peer_bundles (signature, worker_thread_id, expires_at_ms)
      VALUES (${signature}, ${workerThreadId}, ${expiresAtMs})
      ON CONFLICT (signature) DO NOTHING
    `;
    const rows = yield* sql<{ readonly worker_thread_id: string }>`
      SELECT worker_thread_id FROM nuko_seen_peer_bundles WHERE signature = ${signature}
    `;
    return rows[0]?.worker_thread_id === workerThreadId;
  });

  const deleteThreadBundle: ConstitutionStore["deleteThreadBundle"] = Effect.fn(
    "NukoConstitution.deleteThreadBundle",
  )(function* (threadId) {
    yield* write((db) => db`DELETE FROM nuko_thread_rule_bundles WHERE thread_id = ${threadId}`);
    bundles.delete(threadId);
  }, bundleLock.withPermits(1));

  const loadFromSql = Effect.fn("NukoConstitution.loadFromSql")(function* () {
    if (sql === undefined) return;
    yield* ensureTables(sql);
    if (options.signingKey === undefined) {
      key = yield* loadOrCreateSigningKey(sql, yield* Clock.currentTimeMillis);
    }
    const ruleRows = yield* sql<{
      readonly rule_id: string;
      readonly scope: string;
      readonly bot_thread_id: string | null;
      readonly text: string;
      readonly status: string;
      readonly attestation: string;
      readonly tombstone_reason: string | null;
      readonly created_at_ms: number;
      readonly updated_at_ms: number;
    }>`SELECT * FROM nuko_attested_rules`;
    rules.clear();
    for (const row of ruleRows) {
      if (row.scope !== "shared" && row.scope !== "bot") continue;
      if (row.status !== "active" && row.status !== "tombstoned") continue;
      rules.set(row.rule_id, {
        ruleId: row.rule_id,
        scope: row.scope,
        botThreadId: row.bot_thread_id === null ? null : ThreadId.make(row.bot_thread_id),
        text: row.text,
        status: row.status,
        attestation: row.attestation as AttestationSource,
        tombstoneReason: row.tombstone_reason,
        createdAtMs: row.created_at_ms,
        updatedAtMs: row.updated_at_ms,
      });
    }
    const sharedCards = yield* sql<{ readonly base_text: string; readonly proposed_text: string }>`
      SELECT base_text, proposed_text FROM nuko_instruction_proposals
      WHERE for_all_bots = 1 AND status = 'applied'
    `.pipe(Effect.orElseSucceed(() => []));
    rulesByEarlierCopy.clear();
    for (const card of sharedCards) {
      const { added } = lineDiff(lines(card.base_text), lines(card.proposed_text));
      const { rules: ofCard, asOneText } = cardRules(added);
      rulesByEarlierCopy.set(ruleKey(asOneText), ofCard);
    }
    const prefRows = yield* sql<{ readonly bot_thread_id: string; readonly text: string }>`
      SELECT bot_thread_id, text FROM nuko_attested_preferences
    `;
    attestedPreferences.clear();
    for (const row of prefRows) attestedPreferences.set(ThreadId.make(row.bot_thread_id), row.text);
    const bundleRows = yield* sql<{
      readonly thread_id: string;
      readonly parent_thread_id: string | null;
      readonly bundle_json: string;
      readonly peer_issued_at_ms: number | null;
    }>`SELECT thread_id, parent_thread_id, bundle_json, peer_issued_at_ms FROM nuko_thread_rule_bundles`;
    bundles.clear();
    for (const row of bundleRows) {
      const parsed = parseJson(row.bundle_json);
      const verified = verifyLineageBundle(parsed, key);
      if (!verified.valid) continue;
      // A bundle signed before the owner setting names the owner after the first owner: re-sign it.
      const bundle = signLineageBundle(verified.payload, key);
      if (bundle.signature !== (parsed as SignedLineageBundle).signature)
        yield* sql`
          UPDATE nuko_thread_rule_bundles SET bundle_json = ${bundleJson(bundle)}
          WHERE thread_id = ${row.thread_id}
        `;
      bundles.set(ThreadId.make(row.thread_id), {
        parentThreadId: row.parent_thread_id === null ? null : ThreadId.make(row.parent_thread_id),
        bundle,
        peerIssuedAtMs: row.peer_issued_at_ms,
      });
    }
  });

  return {
    recordAttestedRule,
    recordTombstone,
    attestPreferencesSnapshot,
    commitInstructionCardApproval,
    freezeAttestedPreferencesIfUnset,
    pinUnrecordedPreferences,
    readPreferenceLines,
    readAttestedPreferences,
    comparePreferences,
    listActiveSharedRules,
    listTombstones: (botThreadId) => allTombstones(botThreadId).slice(0, MAX_BUNDLE_TOMBSTONES),
    isAttestedSharedRule,
    isRetiredRuleCopy,
    retiresAttestedSharedRule: (removedLines) =>
      removedLines.some((line) => isRuleLine(line) && isAttestedSharedRule(line)),
    hasOwnerAttestedRule,
    isTombstonedRule,
    nextSnapshotIssuedAtMs: (nowMs) => {
      lastSnapshotIssuedAtMs = Math.max(nowMs, lastSnapshotIssuedAtMs + 1);
      return lastSnapshotIssuedAtMs;
    },
    buildForwardedBundlePayload: ({ callerThreadId, callerIsBot, callerName, taskGrant }) =>
      callerIsBot
        ? botPayload(callerThreadId, callerName, taskGrant)
        : childPayload(callerThreadId, true),
    issueChildBundle,
    reconcilePeerThreadBundle,
    orderBehind: (botThreadId, messages) =>
      sql === undefined
        ? Effect.undefined
        : orderBehindMessages(sql, botThreadId, messages).pipe(
            Effect.catchCause(() => Effect.undefined),
          ),
    ownerTexts: (botThreadId, before) =>
      sql === undefined ? Effect.succeed([]) : readOwnerTexts(sql, botThreadId, before),
    savePassedOn: (botThreadId, workerThreadId, messageIds) =>
      sql === undefined
        ? Effect.void
        : savePassedOn(sql, botThreadId, workerThreadId, messageIds).pipe(Effect.asVoid),
    privateMessages: (botThreadId) =>
      sql === undefined ? Effect.succeed(() => true) : privateMessagesOf(sql, botThreadId),
    reconcileLocalTaskGrant,
    replaceTaskApproval,
    claimPeerBundleSignature,
    getVerifiedThreadBundle,
    deleteThreadBundle,
    loadFromSql,
  };
}

export const createConstitutionStore = (
  options: ConstitutionStoreOptions = {},
): ConstitutionStore => makeInternalConstitutionStore(options);

/** Creates a SQLite-backed store and loads its state. */
export const createHydratedConstitutionStore = Effect.fn("NukoConstitution.hydrate")(function* (
  options: ConstitutionStoreOptions & { readonly sql: SqlClient.SqlClient },
) {
  const store = makeInternalConstitutionStore(options);
  yield* store.loadFromSql();
  return store as ConstitutionStore;
});

let attachedStore: ConstitutionStore = createConstitutionStore();

export const activeConstitutionStore = (): ConstitutionStore => attachedStore;

export const attachConstitutionStore = Effect.fn("NukoConstitution.attachStore")(function* (
  sql: SqlClient.SqlClient,
  baseDir?: string | undefined,
) {
  attachedStore = yield* createHydratedConstitutionStore({ sql, baseDir });
  return attachedStore;
});

export const setConstitutionStoreForTest = (store: ConstitutionStore): void => {
  attachedStore = store;
};

export const resetConstitutionStoreForTest = (): void => {
  attachedStore = createConstitutionStore();
};

/** Attaches Nuko's attested rule store and HMAC lineage signer at server startup. */
export const nukoConstitutionLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    yield* attachConstitutionStore(
      sql,
      config._tag === "Some" ? config.value.baseDir : undefined,
    ).pipe(Effect.ignoreCause({ log: true }));
  }),
);
