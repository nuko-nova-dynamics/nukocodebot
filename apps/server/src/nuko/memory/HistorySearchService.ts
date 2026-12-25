import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import {
  nonPlaceholderMessageCondition,
  plainSearchText,
  searchableThreadCondition,
} from "../../orchestration-v2/messageSearchIndex.ts";
import { nukoIsQuestionAnswerMessage } from "../botChat/answerMessage.ts";
import { readLegacyTypedAnswers } from "../botChat/legacyAnswerEvidence.ts";
import { deliveredAnswerMessageIds } from "../botChat/store.ts";
import {
  isMessageSuppressedByControlRules,
  isOffTheRecord,
  loadActiveControlRulesReadOnly,
} from "./controlRules.ts";
import { messageIsDecided } from "./offTheRecord/decided.ts";
import { maskSecretsIn } from "./secrets.ts";

export const HISTORY_SEARCH_MAX_CHARS = 2_000;
const MAX_SNIPPET_CHARS = 360;
const FTS_BATCH_SIZE = 200;
const MAX_FTS_CANDIDATES = 10_000;
const SCAN_BATCH_SIZE = 500;
const MAX_SCOPED_SCAN = 50_000;
const MAX_TERMS = 6;

export const HistoryHit = Schema.Struct({
  messageId: Schema.String,
  threadId: ThreadId,
  role: Schema.Literals(["owner", "assistant"]),
  createdAt: Schema.String,
  automated: Schema.Boolean,
  snippet: Schema.String,
});
export type HistoryHit = typeof HistoryHit.Type;

export class HistorySearchError extends Schema.TaggedError<HistorySearchError>()(
  "NukoHistorySearchError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface HistorySearchInput {
  readonly botThreadId: ThreadId;
  readonly query: string;
  readonly scope?: "this_bot" | "own_threads" | undefined;
  readonly role?: "all" | "owner" | "assistant" | undefined;
  readonly limit?: number | undefined;
}

export class BotHistorySearchService extends Context.Service<
  BotHistorySearchService,
  {
    readonly search: (input: HistorySearchInput) => Effect.Effect<
      {
        readonly hits: ReadonlyArray<HistoryHit>;
        readonly truncated: boolean;
      },
      HistorySearchError
    >;
  }
>()("t3/nuko/memory/HistorySearchService/BotHistorySearchService") {}

// Exact 25 combining marks stripped on Latin by SQLite FTS5 `trigram remove_diacritics 1`.
const FTS5_LATIN_DIACRITIC =
  /[\u0300-\u0304\u0306-\u030c\u030f\u0311\u031b\u0323-\u0328\u032d\u032e\u0330\u0331]/gu;

const foldLatinSegment = (segment: string) => {
  if (segment.startsWith("Ǡ") || segment.startsWith("ǡ")) {
    return segment[0]! + segment.slice(1).replace(FTS5_LATIN_DIACRITIC, "");
  }
  return segment.normalize("NFD").replace(FTS5_LATIN_DIACRITIC, "");
};

/**
 * Matches SQLite FTS5 `trigram remove_diacritics 1` and `messageSearchIndex.ts`: folds FTS5's
 * Latin diacritics before NFC (so marks like U+0340 on `Ǡ`/`ǡ` are not converted to U+0300 and
 * stripped), composes NFC for Hangul/kana, folds `‘`/`’` to `'`, and lowercases.
 */
const normalizeExact = (text: string) =>
  text
    .replace(/\p{Script=Latin}\p{M}*/gu, foldLatinSegment)
    .normalize("NFC")
    .replace(/[’‘]/gu, "'")
    .toLowerCase();

/** UTF-8 byte-order comparator matching SQLite's default BINARY collation (handles astral code points). */
const compareUtf8 = (a: string, b: string) =>
  a === b ? 0 : Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

interface ParsedQueryTerm {
  readonly raw: string;
  readonly value: string;
  readonly phrase: boolean;
}

const parseHistoryQuery = (raw: string): ReadonlyArray<ParsedQueryTerm> => {
  const seen = new Set<string>();
  const terms: Array<ParsedQueryTerm> = [];
  const push = (rawTerm: string, phrase: boolean) => {
    const kept = phrase ? rawTerm : rawTerm.trim();
    const normalized = phrase ? normalizeExact(kept) : normalizeExact(kept).trim();
    if (normalized.trim().length === 0) return;
    const key = `${phrase ? "p:" : "w:"}${normalized}`;
    if (seen.has(key) || terms.length >= MAX_TERMS) return;
    seen.add(key);
    terms.push({ raw: kept, value: normalized, phrase });
  };

  // Extract quoted phrases verbatim first, then tokenize remaining bare words.
  const remainder = raw.replace(/"([^"]+)"/gu, (_match, inner: string) => {
    push(inner, true);
    return " ";
  });
  for (const part of remainder.split(/[\s,.;:!?()[\]{}"<>]+/u)) {
    push(part, false);
  }
  return terms;
};

/**
 * FTS5 MATCH for printable-ASCII >=3-char terms (folding `‘`/`’` to `'`, excluding `;`/`` ` ``
 * which have non-ASCII NFC equivalents). Other queries route to the Bot-scoped keyset scan.
 */
const toPureFtsMatch = (terms: ReadonlyArray<ParsedQueryTerm>): string | null => {
  const clauses: Array<string> = [];
  for (const term of terms) {
    const folded = term.raw.replace(/[’‘]/gu, "'");
    if (!/^[\x20-\x7E]+$/u.test(folded) || /[;`]/u.test(folded)) return null;
    if (folded.length < 3) return null;
    clauses.push(`"${folded.replaceAll('"', '""')}"`);
  }
  return clauses.length === 0 ? null : clauses.join(" AND ");
};

/**
 * Maps a match offset in `normalizeExact(display)` back to the exact UTF-16 offset in `display`.
 * Strips Latin diacritics per cluster first, then lowercases the whole string at once so
 * context-sensitive casing (such as Greek final sigma `ΚΟΣΜΟΣ` -> `κοσμος`) matches identically.
 */
const findFirstMatchOffset = (display: string, terms: ReadonlyArray<ParsedQueryTerm>): number => {
  const dfChars: string[] = [];
  const dfToDisplay: number[] = [];
  for (const match of display.matchAll(/\p{Script=Latin}\p{M}*|[\s\S]/gu)) {
    const start = match.index;
    const piece = match[0];
    const folded = /^\p{Script=Latin}/u.test(piece)
      ? foldLatinSegment(piece).normalize("NFC")
      : piece.normalize("NFC").replace(/[’‘]/gu, "'");
    for (let j = 0; j < folded.length; j += 1) {
      dfChars.push(folded[j]!);
      dfToDisplay.push(start);
    }
  }
  const normalized = dfChars.join("").toLowerCase();
  let firstIdx = -1;
  for (const term of terms) {
    const needle = term.value.replace(/\s+/gu, " ").trim();
    if (needle === "") continue;
    const idx = normalized.indexOf(needle);
    if (idx !== -1) {
      const mapped = dfToDisplay[Math.min(idx, dfToDisplay.length - 1)]!;
      if (firstIdx === -1 || mapped < firstIdx) firstIdx = mapped;
    }
  }
  return firstIdx;
};

/** Detaches a clipped substring from its V8 parent SlicedString so large bodies can be GC'd. */
const copyFlatString = (value: string) => Buffer.from(value, "utf8").toString("utf8");

const buildHistorySnippet = (
  redactedText: string,
  terms: ReadonlyArray<ParsedQueryTerm>,
  maxChars: number,
): string => {
  // Collapse whitespace and compose non-Latin sequences (with their combining marks, e.g.
  // decomposed kana `か\u3099`) without converting U+0340 on `Ǡ`/`ǡ` ahead of offset mapping.
  const display = redactedText
    .replace(
      /(\p{Script=Latin}\p{M}*)|(?:[^\p{Script=Latin}\p{M}]\p{M}*)+/gu,
      (seg, latin: string | undefined) => (latin !== undefined ? seg : seg.normalize("NFC")),
    )
    .replace(/\s+/gu, " ")
    .trim();
  if (display.length <= maxChars) return copyFlatString(display);
  const firstIdx = findFirstMatchOffset(display, terms);
  if (firstIdx === -1) {
    return copyFlatString(`${display.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`);
  }
  const lead = Math.floor(maxChars * 0.35);
  const start = Math.max(0, firstIdx - lead);
  const end = Math.min(display.length, start + maxChars);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < display.length ? "…" : "";
  const innerBudget = Math.max(1, maxChars - prefix.length - suffix.length);
  const slice = display.slice(start, start + innerBudget).trim();
  return copyFlatString(`${prefix}${slice}${suffix}`);
};

const parseTriggerMessages = (
  raw: string | null,
): ReadonlyArray<{ readonly id: string; readonly text: string; readonly waits: boolean }> => {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.flatMap((item: unknown) =>
          typeof item === "object" && item !== null && "id" in item && typeof item.id === "string"
            ? [
                {
                  id: item.id,
                  text: "text" in item && typeof item.text === "string" ? item.text : "",
                  waits: "waits" in item && item.waits === 1,
                },
              ]
            : [],
        )
      : [];
  } catch {
    return [];
  }
};

interface CandidateRow {
  readonly rowid: number;
  readonly messageId: string;
  readonly threadId: string;
  readonly role: string;
  readonly text: string;
  readonly createdAt: string;
  readonly automated: number;
  /** For an assistant reply, a JSON array of the user messages (id and text) in its turn. */
  readonly triggerMessageIdsJson: string | null;
}

const searchBotHistoryInSnapshot = Effect.fn("Nuko.searchBotHistory")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly query: string;
    readonly scope?: "this_bot" | "own_threads" | undefined;
    readonly role?: "all" | "owner" | "assistant" | undefined;
    readonly limit?: number | undefined;
  },
) {
  const terms = parseHistoryQuery(input.query);
  if (terms.length === 0) return { hits: [] as ReadonlyArray<HistoryHit>, truncated: false };

  const scope = input.scope ?? "this_bot";
  const roleFilter = input.role ?? "all";
  const limit = input.limit ?? 8;

  const hasFts = yield* sql<{ readonly present: number }>`
    SELECT 1 AS present FROM sqlite_master
    WHERE type = 'table' AND name = 'orchestration_v2_message_search'
    LIMIT 1
  `.pipe(
    Effect.map((rows) => rows.length > 0),
    Effect.orElseSucceed(() => false),
  );

  // A card answer is the owner's words once it reached the Bot; one no provider took waits on Send
  // again. Unknown: leave every card answer out.
  const deliveredAnswers = yield* deliveredAnswerMessageIds(sql, input.botThreadId).pipe(
    Effect.orElseSucceed((): ReadonlyMap<string, string | null> => new Map()),
  );
  const activeControlRules = yield* loadActiveControlRulesReadOnly(sql, input.botThreadId).pipe(
    Effect.orElseSucceed(() => []),
  );

  const ftsMatchExpr = hasFts ? toPureFtsMatch(terms) : null;
  const canUseFts = ftsMatchExpr !== null;
  // The stored text; a message is matched as it reads, decoded below as thread search does.
  const textExpr = sql.literal("json_extract(messages.payload_json, '$.text')");

  // A worker of this Bot: a child by lineage, or grouped under it (create_threads, routines), and
  // neither a Bot nor a subagent. Keep the expressions identical to Nuko's two parent indexes.
  const isBotWorker = sql`(
    json_valid(child.payload_json)
    AND (
      json_extract(child.payload_json, '$.lineage.parentThreadId') = ${input.botThreadId}
      OR json_extract(child.payload_json, '$.groupedUnderThreadId') = ${input.botThreadId}
    )
    AND json_extract(child.payload_json, '$.botConfig') IS NULL
    AND COALESCE(json_extract(child.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
  )`;
  const threadFilter =
    scope === "own_threads"
      ? sql`(
          messages.thread_id = ${input.botThreadId}
          OR EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads AS child
            WHERE child.thread_id = messages.thread_id AND ${isBotWorker}
          )
        )`
      : sql`messages.thread_id = ${input.botThreadId}`;

  // Apply nukoIsOwnerMessage (the owner's-message check) to the stored provenance before either search spends its candidate
  // budget. The projection codec omits absent optional fields; an explicit JSON null is invalid.
  // A missing source alone is allowed for legacy rows that explicitly record the owner.
  const ownerMessage = sql`(
    messages.role = 'user'
    AND json_extract(messages.payload_json, '$.createdBy') = 'user'
    AND (
      json_type(messages.payload_json, '$.creationSource') IS NULL
      OR json_extract(messages.payload_json, '$.creationSource') IN ('web', 'mobile', 'mcp', 'provider')
    )
    AND json_type(messages.payload_json, '$.scheduledTaskId') IS NULL
    AND json_type(messages.payload_json, '$.senderThreadId') IS NULL
    AND json_type(messages.payload_json, '$.linkedSender') IS NULL
    AND (
      json_type(messages.payload_json, '$.context') IS NULL
      OR (
        json_type(messages.payload_json, '$.context') = 'object'
        AND json_type(messages.payload_json, '$.context.version') IN ('integer', 'real')
        AND json_extract(messages.payload_json, '$.context.version') = 1
        AND json_type(messages.payload_json, '$.context.records') = 'array'
        AND json_type(messages.payload_json, '$.context.guest') IS NULL
      )
    )
  )`;
  const roleClause =
    roleFilter === "owner"
      ? ownerMessage
      : roleFilter === "assistant"
        ? sql`messages.role = 'assistant'`
        : sql`(messages.role = 'assistant' OR ${ownerMessage})`;

  // Flag worker/routine threads, server wakes, and assistant replies to automated wakes so they demote below the owner's interactive turns.
  const automatedExpr = sql`
    CASE
      WHEN messages.thread_id <> ${input.botThreadId} THEN 1
      WHEN json_extract(messages.payload_json, '$.scheduledTaskId') IS NOT NULL THEN 1
      WHEN json_extract(messages.payload_json, '$.notification') IS NOT NULL THEN 1
      WHEN messages.role = 'user' AND (
        COALESCE(json_extract(messages.payload_json, '$.createdBy'), 'user') <> 'user'
        OR COALESCE(json_extract(messages.payload_json, '$.creationSource'), 'web') IN ('server', 'mcp', 'scheduled_task')
      ) THEN 1
      WHEN messages.role = 'assistant' AND messages.run_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages AS trigger_msg
        WHERE trigger_msg.thread_id = messages.thread_id
          AND trigger_msg.run_id = messages.run_id
          AND trigger_msg.role = 'user'
          AND json_valid(trigger_msg.payload_json)
          AND (
            COALESCE(json_extract(trigger_msg.payload_json, '$.createdBy'), 'user') <> 'user'
            OR COALESCE(json_extract(trigger_msg.payload_json, '$.creationSource'), 'web') IN ('server', 'mcp', 'scheduled_task')
            OR json_extract(trigger_msg.payload_json, '$.scheduledTaskId') IS NOT NULL
            OR json_extract(trigger_msg.payload_json, '$.notification') IS NOT NULL
          )
      ) THEN 1
      ELSE 0
    END
  `;

  // A reply is withheld with the owner message it answers (an incognito or forgotten turn).
  // Every user message in the run counts, so a steer sent while incognito also withholds the reply,
  // and so do those of the runs it continues, so a reply after a restart or Resume is withheld too.
  const continuedRunExpr = sql`
    COALESCE(
      json_extract(continued.payload_json, '$.restartContinuationOfRunId'),
      json_extract(continued.payload_json, '$.usageLimitContinuationOfRunId'),
      json_extract(continued.payload_json, '$.manualContinuationOfRunId')
    )
  `;
  const triggerMessageIdsExpr = sql`
    CASE WHEN messages.role = 'assistant' AND messages.run_id IS NOT NULL THEN (
      WITH RECURSIVE turn_runs(run_id) AS (
        SELECT messages.run_id
        UNION
        SELECT ${continuedRunExpr}
        FROM orchestration_v2_projection_runs AS continued
        INNER JOIN turn_runs ON continued.run_id = turn_runs.run_id
        WHERE ${continuedRunExpr} IS NOT NULL
      )
      SELECT json_group_array(json_object(
        'id', trigger_msg.message_id,
        'text', CASE WHEN json_valid(trigger_msg.payload_json)
          THEN json_extract(trigger_msg.payload_json, '$.text') END,
        'waits', json_valid(trigger_msg.payload_json) AND NOT ${messageIsDecided(sql, "trigger_msg")}
      ))
      FROM orchestration_v2_projection_messages AS trigger_msg
      WHERE trigger_msg.thread_id = messages.thread_id
        AND trigger_msg.run_id IN (SELECT run_id FROM turn_runs)
        AND trigger_msg.role = 'user'
    ) END
  `;

  const baseFilters = sql`
    messages.streaming = 0
    AND json_valid(messages.payload_json)
    AND ${textExpr} IS NOT NULL
    AND ${nonPlaceholderMessageCondition(sql, "messages")}
    AND messages.message_id NOT LIKE 'async-answer:%'
    AND ${roleClause}
    AND ${messageIsDecided(sql, "messages")}
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs AS runs
      WHERE runs.run_id = messages.run_id AND runs.status = 'rolled_back'
    )
  `;
  const commonFilters = sql`${baseFilters} AND ${threadFilter}`;

  // Mask secrets BEFORE verifying query terms so hit IDs can never reveal matches inside secret spans.
  // Retain at most `limit` ranked hits with pre-clipped snippets so full message bodies are never
  // accumulated across pages.
  interface RankedHit {
    readonly hit: HistoryHit;
    readonly occurrences: number;
  }
  const compareRanked = (a: RankedHit, b: RankedHit) => {
    if (a.hit.automated !== b.hit.automated) return a.hit.automated ? 1 : -1;
    if (a.occurrences !== b.occurrences) return b.occurrences - a.occurrences;
    const byTime = b.hit.createdAt.localeCompare(a.hit.createdAt);
    return byTime !== 0 ? byTime : b.hit.messageId.localeCompare(a.hit.messageId);
  };
  const topMatches: Array<RankedHit> = [];
  let overflowedMatches = false;
  const pageLegacyAnswers = (batch: ReadonlyArray<CandidateRow>) =>
    readLegacyTypedAnswers(
      sql,
      input.botThreadId,
      batch
        .filter(
          (row) =>
            row.threadId === input.botThreadId &&
            row.role === "user" &&
            !deliveredAnswers.has(row.messageId),
        )
        .map((row) => row.messageId),
    );
  const evaluateBatch = (
    batch: ReadonlyArray<CandidateRow>,
    legacyAnswers: ReadonlyMap<string, string>,
  ) => {
    for (const row of batch) {
      const text =
        nukoIsQuestionAnswerMessage(row.messageId) && !deliveredAnswers.has(row.messageId)
          ? legacyAnswers.get(row.messageId)
          : plainSearchText(row.text);
      if (text === undefined) continue;
      const redacted = maskSecretsIn(text).text;
      const askedBy = parseTriggerMessages(row.triggerMessageIdsJson);
      const isPrivate =
        isOffTheRecord(row.messageId) ||
        askedBy.some(({ id, waits }) => waits || isOffTheRecord(id));
      if (isPrivate) continue;
      if (
        activeControlRules.length > 0 &&
        (isMessageSuppressedByControlRules(activeControlRules, row.messageId, redacted) ||
          askedBy.some((trigger) =>
            isMessageSuppressedByControlRules(
              activeControlRules,
              trigger.id,
              maskSecretsIn(trigger.text).text,
            ),
          ))
      ) {
        continue;
      }
      const normalized = normalizeExact(redacted);
      let allPresent = true;
      let occurrences = 0;
      for (const term of terms) {
        if (!normalized.includes(term.value)) {
          allPresent = false;
          break;
        }
        occurrences += 1;
      }
      if (!allPresent) continue;
      const candidate: RankedHit = {
        occurrences,
        hit: {
          messageId: row.messageId,
          threadId: ThreadId.make(row.threadId),
          role: row.role === "user" ? "owner" : "assistant",
          createdAt: row.createdAt,
          automated: row.automated === 1,
          snippet: buildHistorySnippet(redacted, terms, MAX_SNIPPET_CHARS),
        },
      };
      if (topMatches.length < limit) {
        topMatches.push(candidate);
        topMatches.sort(compareRanked);
      } else if (compareRanked(candidate, topMatches[topMatches.length - 1]!) < 0) {
        topMatches[topMatches.length - 1] = candidate;
        topMatches.sort(compareRanked);
        overflowedMatches = true;
      } else {
        overflowedMatches = true;
      }
    }
  };

  // Every live thread in scope (the Bot, plus its workers for own_threads), flagged with whether the
  // message-search index holds it; FTS search scans the ones the index leaves out. Deleted threads
  // stay out even when a fork keeps their rows, so Delete removes them from search.
  const bot = yield* sql<{ readonly searchable: number }>`
    SELECT CASE WHEN ${searchableThreadCondition(sql, "bot")} THEN 1 ELSE 0 END AS searchable
    FROM orchestration_v2_projection_threads AS bot
    WHERE bot.thread_id = ${input.botThreadId} AND bot.deleted_at IS NULL
  `;
  // One indexed lookup per owner field; SQLite won't split the OR in `isBotWorker` across them.
  // The path is a literal so it matches the index expression.
  const workersBy = (ownerField: "$.lineage.parentThreadId" | "$.groupedUnderThreadId") => sql`
    SELECT
      child.thread_id AS "threadId",
      CASE WHEN ${searchableThreadCondition(sql, "child")} THEN 1 ELSE 0 END AS searchable
    FROM orchestration_v2_projection_threads AS child
    WHERE json_valid(child.payload_json)
      AND json_extract(child.payload_json, ${sql.literal(`'${ownerField}'`)}) = ${input.botThreadId}
      AND child.deleted_at IS NULL
      AND ${isBotWorker}
  `;
  const children =
    scope === "own_threads"
      ? (yield* sql<{ readonly threadId: string; readonly searchable: number }>`
          ${workersBy("$.lineage.parentThreadId")}
          UNION
          ${workersBy("$.groupedUnderThreadId")}
        `).filter((child) => child.threadId !== input.botThreadId)
      : [];
  const scopedThreads = [
    ...(bot[0] === undefined
      ? []
      : [{ threadId: input.botThreadId, searchable: bot[0].searchable }]),
    ...children,
  ];

  // Walk each listed thread individually with `messages.thread_id = ?` so every scan uses
  // `(thread_id, created_at, message_id)` backward with zero temp sort. Reads at most
  // MAX_SCOPED_SCAN message bodies; returns whether eligible messages were left unread.
  const scanThreadsNewestFirst = Effect.fn("Nuko.historySearchScanThreads")(function* (
    scopedThreadIds: ReadonlyArray<string>,
  ) {
    let inspected = 0;
    // Lazy k-way merge across each eligible thread's reverse `(thread_id, created_at, message_id)`
    // stream: peek only `(created_at, message_id)` headers (no bodies) to order threads, then fetch
    // full `SCAN_BATCH_SIZE` pages only for threads that actually reach the front of the merge.
    interface ThreadCursor {
      readonly threadId: string;
      peekCreatedAt: string | null;
      peekMessageId: string | null;
      cursorCreatedAt: string | null;
      cursorMessageId: string | null;
      buffer: ReadonlyArray<CandidateRow>;
      legacyAnswers: ReadonlyMap<string, string>;
      offset: number;
      exhausted: boolean;
    }
    const compareKeysDesc = (
      aCreatedAt: string,
      aMessageId: string,
      bCreatedAt: string,
      bMessageId: string,
    ) => {
      const byTime = compareUtf8(aCreatedAt, bCreatedAt);
      return byTime !== 0 ? byTime : compareUtf8(aMessageId, bMessageId);
    };
    const noLegacyAnswers = new Map<string, string>();
    const peekNextHeader = (
      threadId: string,
      before: { readonly createdAt: string; readonly messageId: string } | null,
    ) =>
      sql<{ readonly createdAt: string; readonly messageId: string }>`
        SELECT
          messages.created_at AS "createdAt",
          messages.message_id AS "messageId"
        FROM orchestration_v2_projection_messages AS messages
        WHERE messages.thread_id = ${threadId}
          AND ${baseFilters}
          AND ${
            before === null
              ? sql`1 = 1`
              : sql`(messages.created_at, messages.message_id) < (${before.createdAt}, ${before.messageId})`
          }
        ORDER BY messages.created_at DESC, messages.message_id DESC
        LIMIT 1
      `.pipe(Effect.map((rows) => rows[0]));
    const advancePeek = Effect.fn("Nuko.historySearchAdvancePeek")(function* (
      cursor: ThreadCursor,
    ) {
      const next = yield* peekNextHeader(
        cursor.threadId,
        cursor.cursorCreatedAt === null || cursor.cursorMessageId === null
          ? null
          : { createdAt: cursor.cursorCreatedAt, messageId: cursor.cursorMessageId },
      );
      if (next === undefined) {
        cursor.exhausted = true;
        cursor.peekCreatedAt = null;
        cursor.peekMessageId = null;
      } else {
        cursor.peekCreatedAt = next.createdAt;
        cursor.peekMessageId = next.messageId;
      }
    });
    const cursors: Array<ThreadCursor> = [];
    for (const threadId of scopedThreadIds) {
      const first = yield* peekNextHeader(threadId, null);
      if (first === undefined) continue;
      cursors.push({
        threadId,
        peekCreatedAt: first.createdAt,
        peekMessageId: first.messageId,
        cursorCreatedAt: null,
        cursorMessageId: null,
        buffer: [],
        legacyAnswers: noLegacyAnswers,
        offset: 0,
        exhausted: false,
      });
    }
    const refill = Effect.fn("Nuko.historySearchRefill")(function* (
      cursor: ThreadCursor,
      pageSize: number,
      lowerBound: { readonly createdAt: string; readonly messageId: string } | null,
    ) {
      if (cursor.exhausted || cursor.offset < cursor.buffer.length) return;
      const cursorClause =
        cursor.cursorCreatedAt === null || cursor.cursorMessageId === null
          ? sql`1 = 1`
          : sql`(messages.created_at, messages.message_id) < (${cursor.cursorCreatedAt}, ${cursor.cursorMessageId})`;
      const lowerClause =
        lowerBound === null
          ? sql`1 = 1`
          : sql`(messages.created_at, messages.message_id) >= (${lowerBound.createdAt}, ${lowerBound.messageId})`;
      const batch: ReadonlyArray<CandidateRow> = yield* sql<CandidateRow>`
        SELECT
          messages.rowid AS rowid,
          messages.message_id AS "messageId",
          messages.thread_id AS "threadId",
          messages.role AS role,
          ${textExpr} AS text,
          messages.created_at AS "createdAt",
          ${automatedExpr} AS automated,
          ${triggerMessageIdsExpr} AS "triggerMessageIdsJson"
        FROM orchestration_v2_projection_messages AS messages
        WHERE messages.thread_id = ${cursor.threadId}
          AND ${baseFilters}
          AND ${cursorClause}
          AND ${lowerClause}
        ORDER BY messages.created_at DESC, messages.message_id DESC
        LIMIT ${pageSize}
      `;
      cursor.buffer = batch;
      cursor.legacyAnswers = yield* pageLegacyAnswers(batch);
      cursor.offset = 0;
      if (batch.length === 0) {
        if (lowerBound === null) {
          cursor.exhausted = true;
          cursor.peekCreatedAt = null;
          cursor.peekMessageId = null;
        }
        return;
      }
      cursor.peekCreatedAt = batch[0]!.createdAt;
      cursor.peekMessageId = batch[0]!.messageId;
      const last = batch.at(-1)!;
      cursor.cursorCreatedAt = last.createdAt;
      cursor.cursorMessageId = last.messageId;
      if (lowerBound === null && batch.length < pageSize) cursor.exhausted = true;
    });

    while (inspected < MAX_SCOPED_SCAN) {
      let best: ThreadCursor | null = null;
      let runnerUp: ThreadCursor | null = null;
      for (const cursor of cursors) {
        if (cursor.peekCreatedAt === null || cursor.peekMessageId === null) continue;
        if (
          best === null ||
          compareKeysDesc(
            cursor.peekCreatedAt,
            cursor.peekMessageId,
            best.peekCreatedAt!,
            best.peekMessageId!,
          ) > 0
        ) {
          runnerUp = best;
          best = cursor;
        } else if (
          runnerUp === null ||
          compareKeysDesc(
            cursor.peekCreatedAt,
            cursor.peekMessageId,
            runnerUp.peekCreatedAt!,
            runnerUp.peekMessageId!,
          ) > 0
        ) {
          runnerUp = cursor;
        }
      }
      if (best === null) break;
      if (best.offset >= best.buffer.length) {
        if (best.exhausted) {
          best.peekCreatedAt = null;
          best.peekMessageId = null;
          continue;
        }
        // Bounding the page at `runnerUp`'s peek key guarantees `best` drains its entire buffer
        // before another thread can win, so at most one page is buffered and <= MAX_SCOPED_SCAN
        // bodies are ever fetched even across 200 interleaved threads.
        const lowerBound =
          runnerUp !== null && runnerUp.peekCreatedAt !== null && runnerUp.peekMessageId !== null
            ? { createdAt: runnerUp.peekCreatedAt, messageId: runnerUp.peekMessageId }
            : null;
        yield* refill(best, Math.min(SCAN_BATCH_SIZE, MAX_SCOPED_SCAN - inspected), lowerBound);
        if (best.buffer.length === 0) {
          if (lowerBound !== null) yield* advancePeek(best);
          continue;
        }
        continue;
      }
      const row = best.buffer[best.offset]!;
      best.offset += 1;
      inspected += 1;
      evaluateBatch([row], best.legacyAnswers);
      if (best.offset < best.buffer.length) {
        const nextRow = best.buffer[best.offset]!;
        best.peekCreatedAt = nextRow.createdAt;
        best.peekMessageId = nextRow.messageId;
      } else {
        best.buffer = [];
        best.legacyAnswers = noLegacyAnswers;
        best.offset = 0;
        if (best.exhausted) {
          best.peekCreatedAt = null;
          best.peekMessageId = null;
        } else if (inspected < MAX_SCOPED_SCAN) {
          yield* advancePeek(best);
        }
      }
    }
    if (
      inspected >= MAX_SCOPED_SCAN &&
      cursors.some(
        (cursor) =>
          cursor.offset < cursor.buffer.length ||
          cursor.peekCreatedAt !== null ||
          !cursor.exhausted,
      )
    ) {
      let moreExist = cursors.some(
        (cursor) =>
          cursor.offset < cursor.buffer.length ||
          (cursor.peekCreatedAt !== null && cursor.cursorCreatedAt === null),
      );
      if (!moreExist) {
        for (const cursor of cursors) {
          if (cursor.exhausted) continue;
          const cursorClause =
            cursor.cursorCreatedAt === null || cursor.cursorMessageId === null
              ? sql`1 = 1`
              : sql`(messages.created_at, messages.message_id) < (${cursor.cursorCreatedAt}, ${cursor.cursorMessageId})`;
          // Key-only check (no message body fetched) so at most MAX_SCOPED_SCAN bodies are read.
          const probe = yield* sql<{ readonly one: number }>`
            SELECT 1 AS one
            FROM orchestration_v2_projection_messages AS messages
            WHERE messages.thread_id = ${cursor.threadId}
              AND ${baseFilters}
              AND ${cursorClause}
            ORDER BY messages.created_at DESC, messages.message_id DESC
            LIMIT 1
          `;
          if (probe.length > 0) {
            moreExist = true;
            break;
          }
        }
      }
      return moreExist;
    }
    return false;
  });

  let scanCapped = false;
  if (canUseFts) {
    // Scanned threads stay out of the FTS read, so a message the index still holds for one (a
    // thread inserted already archived, or a race with the exclusion trigger) is counted once.
    const scannedThreadIds = scopedThreads
      .filter((thread) => thread.searchable !== 1)
      .map((thread) => thread.threadId);
    const notScannedClause =
      scannedThreadIds.length === 0
        ? sql`1 = 1`
        : sql`messages.thread_id NOT IN ${sql.in(scannedThreadIds)}`;
    let cursorRowid: number | null = null;
    let inspected = 0;
    while (inspected < MAX_FTS_CANDIDATES) {
      const remaining = Math.min(FTS_BATCH_SIZE, MAX_FTS_CANDIDATES - inspected);
      // Keyset cursor and ORDER BY both use the FTS table's rowid so SQLite avoids rescanning
      // and temporary sorting across pages.
      const ftsCursorClause =
        cursorRowid === null
          ? sql`1 = 1`
          : sql`orchestration_v2_message_search.rowid < ${cursorRowid}`;
      const batch: ReadonlyArray<CandidateRow> = yield* sql<CandidateRow>`
        SELECT
          orchestration_v2_message_search.rowid AS rowid,
          messages.message_id AS "messageId",
          messages.thread_id AS "threadId",
          messages.role AS role,
          ${textExpr} AS text,
          messages.created_at AS "createdAt",
          ${automatedExpr} AS automated,
          ${triggerMessageIdsExpr} AS "triggerMessageIdsJson"
        FROM orchestration_v2_message_search
        INNER JOIN orchestration_v2_projection_messages AS messages
          ON messages.rowid = orchestration_v2_message_search.rowid
        WHERE orchestration_v2_message_search MATCH ${ftsMatchExpr}
          AND ${ftsCursorClause}
          AND ${commonFilters}
          AND ${notScannedClause}
        ORDER BY orchestration_v2_message_search.rowid DESC
        LIMIT ${remaining}
      `;
      if (batch.length === 0) break;
      inspected += batch.length;
      cursorRowid = batch.at(-1)!.rowid;
      evaluateBatch(batch, yield* pageLegacyAnswers(batch));
      if (batch.length < remaining) break;
      if (inspected >= MAX_FTS_CANDIDATES) scanCapped = true;
    }
    // Hits from both reads go through the same evaluateBatch into one ranked top-`limit` list.
    if (scannedThreadIds.length > 0 && (yield* scanThreadsNewestFirst(scannedThreadIds))) {
      scanCapped = true;
    }
  } else {
    scanCapped = yield* scanThreadsNewestFirst(scopedThreads.map((thread) => thread.threadId));
  }

  const hits: Array<HistoryHit> = [];
  let usedChars = 0;
  let truncated = overflowedMatches;
  for (const item of topMatches) {
    const remaining = HISTORY_SEARCH_MAX_CHARS - usedChars;
    if (remaining < 40) {
      truncated = true;
      break;
    }
    const snippet =
      item.hit.snippet.length <= remaining
        ? item.hit.snippet
        : buildHistorySnippet(item.hit.snippet, terms, remaining);
    usedChars += snippet.length;
    hits.push({ ...item.hit, snippet });
  }

  return { hits, truncated: truncated || scanCapped };
});

/**
 * One read snapshot for the whole search: a thread that changes state mid-search is classified
 * and read on the same side, so archiving a worker can't hide its messages from both reads.
 */
export const searchBotHistory = (
  sql: SqlClient.SqlClient,
  input: Parameters<typeof searchBotHistoryInSnapshot>[1],
) => sql.withTransaction(searchBotHistoryInSnapshot(sql, input)).pipe(NodeSqliteClient.readOnly);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const search: BotHistorySearchService["Service"]["search"] = Effect.fn(
    "BotHistorySearchService.search",
  )(function* (input) {
    return yield* searchBotHistory(sql, input).pipe(
      Effect.mapError(
        (cause) =>
          new HistorySearchError({
            message: "Chat history could not be searched right now.",
            cause,
          }),
      ),
    );
  });
  return BotHistorySearchService.of({ search });
});

export const layer = Layer.effect(BotHistorySearchService, make);
