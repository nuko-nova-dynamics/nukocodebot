import { OrchestratorMcpFailure, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import {
  messageSearchText,
  nonPlaceholderMessageCondition,
} from "../../orchestration-v2/messageSearchIndex.ts";
import { maskSecretsIn } from "./secrets.ts";

export const HISTORY_SEARCH_MAX_CHARS = 2_000;
const MAX_SNIPPET_CHARS = 360;
const FTS_BATCH_SIZE = 200;
const MAX_FTS_CANDIDATES = 10_000;
const SCAN_BATCH_SIZE = 500;
const MAX_SCOPED_SCAN = 50_000;
const MAX_TERMS = 6;

const Parameters = Schema.Struct({
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
    description: 'Words or "quoted phrases" to find in your past messages.',
  }),
  scope: Schema.optional(
    Schema.Literals(["this_bot", "own_threads"]).annotate({
      description:
        "this_bot (default): search only your main chat. own_threads: also include your own worker and routine threads (never other Bots).",
    }),
  ),
  role: Schema.optional(
    Schema.Literals(["all", "julio", "assistant"]).annotate({
      description: "Filter by speaker (default: all).",
    }),
  ),
  limit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })).annotate({
      description: "Maximum hits to return (1-20, default 8).",
    }),
  ),
});

const HistoryHit = Schema.Struct({
  messageId: Schema.String,
  threadId: ThreadId,
  role: Schema.Literals(["julio", "assistant"]),
  createdAt: Schema.String,
  automated: Schema.Boolean,
  snippet: Schema.String,
});
export type HistoryHit = typeof HistoryHit.Type;

export const NukoBotHistorySearch = Tool.make("t3_bot_history_search", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotService.BotService,
    SqlClient.SqlClient,
  ],
  description:
    'Zero-LLM local full-text search over your own stored chat history in SQLite (works even when external memory engines are offline or missed an exact quote, identifier, or decision). Supports words and "quoted phrases", ranks Julio\'s and your interactive turns above automated routine/wake turns, masks secrets before matching, and caps returned snippets at 2,000 characters total.',
  parameters: Parameters,
  success: Schema.Struct({
    hits: Schema.Array(HistoryHit),
    truncated: Schema.Boolean,
  }),
})
  .annotate(Tool.Title, "Search local chat history")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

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

interface CandidateRow {
  readonly rowid: number;
  readonly messageId: string;
  readonly threadId: string;
  readonly role: string;
  readonly text: string;
  readonly createdAt: string;
  readonly automated: number;
}

export const searchBotHistory = Effect.fn("Nuko.searchBotHistory")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly query: string;
    readonly scope?: "this_bot" | "own_threads" | undefined;
    readonly role?: "all" | "julio" | "assistant" | undefined;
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
  const hasSearchTextCol = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('orchestration_v2_projection_messages')
    WHERE name = 'search_text'
  `.pipe(
    Effect.map((rows) => rows.length > 0),
    Effect.orElseSucceed(() => false),
  );

  const ftsMatchExpr = hasFts ? toPureFtsMatch(terms) : null;
  const canUseFts = ftsMatchExpr !== null;
  const textExpr = hasSearchTextCol
    ? messageSearchText(sql)
    : sql.literal("json_extract(messages.payload_json, '$.text')");

  const threadFilter =
    scope === "own_threads"
      ? sql`(
          messages.thread_id = ${input.botThreadId}
          OR EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads AS child
            WHERE child.thread_id = messages.thread_id
              AND json_valid(child.payload_json)
              AND json_extract(child.payload_json, '$.lineage.parentThreadId') = ${input.botThreadId}
              AND json_extract(child.payload_json, '$.botConfig') IS NULL
              AND COALESCE(json_extract(child.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
          )
        )`
      : sql`messages.thread_id = ${input.botThreadId}`;

  const roleClause =
    roleFilter === "julio"
      ? sql`messages.role = 'user' AND COALESCE(json_extract(messages.payload_json, '$.createdBy'), 'user') = 'user'`
      : roleFilter === "assistant"
        ? sql`messages.role = 'assistant'`
        : sql`(
            messages.role = 'assistant'
            OR (
              messages.role = 'user'
              AND COALESCE(json_extract(messages.payload_json, '$.createdBy'), 'user') = 'user'
            )
          )`;

  // Flag worker/routine threads, server wakes, and assistant replies to automated wakes so they demote below Julio's interactive turns.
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

  const baseFilters = sql`
    messages.streaming = 0
    AND json_valid(messages.payload_json)
    AND ${textExpr} IS NOT NULL
    AND ${nonPlaceholderMessageCondition(sql, "messages")}
    AND messages.message_id NOT LIKE 'async-answer:%'
    AND ${roleClause}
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
  const evaluateBatch = (batch: ReadonlyArray<CandidateRow>) => {
    for (const row of batch) {
      const redacted = maskSecretsIn(row.text).text;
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
          role: row.role === "user" ? "julio" : "assistant",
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

  let scanCapped = false;
  let cursorRowid: number | null = null;
  let inspected = 0;
  if (canUseFts) {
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
          ${automatedExpr} AS automated
        FROM orchestration_v2_message_search
        INNER JOIN orchestration_v2_projection_messages AS messages
          ON messages.rowid = orchestration_v2_message_search.rowid
        WHERE orchestration_v2_message_search MATCH ${ftsMatchExpr}
          AND ${ftsCursorClause}
          AND ${commonFilters}
        ORDER BY orchestration_v2_message_search.rowid DESC
        LIMIT ${remaining}
      `;
      if (batch.length === 0) break;
      inspected += batch.length;
      cursorRowid = batch.at(-1)!.rowid;
      evaluateBatch(batch);
      if (batch.length < remaining) break;
      if (inspected >= MAX_FTS_CANDIDATES) scanCapped = true;
    }
  } else {
    // Walk each eligible thread individually with `messages.thread_id = ?` so both `this_bot` and
    // `own_threads` use `(thread_id, created_at, message_id)` backward with zero temp sort.
    const scopedThreadIds: Array<string> = [input.botThreadId];
    if (scope === "own_threads") {
      const children = yield* sql<{ readonly threadId: string }>`
        SELECT child.thread_id AS "threadId"
        FROM orchestration_v2_projection_threads AS child
        WHERE json_valid(child.payload_json)
          AND json_extract(child.payload_json, '$.lineage.parentThreadId') = ${input.botThreadId}
          AND json_extract(child.payload_json, '$.botConfig') IS NULL
          AND COALESCE(json_extract(child.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
      `;
      for (const child of children) {
        if (child.threadId !== input.botThreadId) scopedThreadIds.push(child.threadId);
      }
    }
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
    const cursors: Array<ThreadCursor> = [];
    for (const threadId of scopedThreadIds) {
      const head = yield* sql<{ readonly createdAt: string; readonly messageId: string }>`
        SELECT
          messages.created_at AS "createdAt",
          messages.message_id AS "messageId"
        FROM orchestration_v2_projection_messages AS messages
        WHERE messages.thread_id = ${threadId}
          AND ${baseFilters}
        ORDER BY messages.created_at DESC, messages.message_id DESC
        LIMIT 1
      `;
      const first = head[0];
      if (first === undefined) continue;
      cursors.push({
        threadId,
        peekCreatedAt: first.createdAt,
        peekMessageId: first.messageId,
        cursorCreatedAt: null,
        cursorMessageId: null,
        buffer: [],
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
          ${automatedExpr} AS automated
        FROM orchestration_v2_projection_messages AS messages
        WHERE messages.thread_id = ${cursor.threadId}
          AND ${baseFilters}
          AND ${cursorClause}
          AND ${lowerClause}
        ORDER BY messages.created_at DESC, messages.message_id DESC
        LIMIT ${pageSize}
      `;
      cursor.buffer = batch;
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
          if (lowerBound !== null) {
            const nextHead = yield* sql<{ readonly createdAt: string; readonly messageId: string }>`
              SELECT
                messages.created_at AS "createdAt",
                messages.message_id AS "messageId"
              FROM orchestration_v2_projection_messages AS messages
              WHERE messages.thread_id = ${best.threadId}
                AND ${baseFilters}
                AND ${
                  best.cursorCreatedAt === null || best.cursorMessageId === null
                    ? sql`1 = 1`
                    : sql`(messages.created_at, messages.message_id) < (${best.cursorCreatedAt}, ${best.cursorMessageId})`
                }
              ORDER BY messages.created_at DESC, messages.message_id DESC
              LIMIT 1
            `;
            if (nextHead[0] === undefined) {
              best.exhausted = true;
              best.peekCreatedAt = null;
              best.peekMessageId = null;
            } else {
              best.peekCreatedAt = nextHead[0].createdAt;
              best.peekMessageId = nextHead[0].messageId;
            }
          }
          continue;
        }
        continue;
      }
      const row = best.buffer[best.offset]!;
      best.offset += 1;
      inspected += 1;
      evaluateBatch([row]);
      if (best.offset < best.buffer.length) {
        const nextRow = best.buffer[best.offset]!;
        best.peekCreatedAt = nextRow.createdAt;
        best.peekMessageId = nextRow.messageId;
      } else {
        best.buffer = [];
        best.offset = 0;
        if (best.exhausted) {
          best.peekCreatedAt = null;
          best.peekMessageId = null;
        } else if (inspected < MAX_SCOPED_SCAN) {
          const nextHead = yield* sql<{ readonly createdAt: string; readonly messageId: string }>`
            SELECT
              messages.created_at AS "createdAt",
              messages.message_id AS "messageId"
            FROM orchestration_v2_projection_messages AS messages
            WHERE messages.thread_id = ${best.threadId}
              AND ${baseFilters}
              AND (messages.created_at, messages.message_id) < (${best.cursorCreatedAt!}, ${best.cursorMessageId!})
            ORDER BY messages.created_at DESC, messages.message_id DESC
            LIMIT 1
          `;
          if (nextHead[0] === undefined) {
            best.exhausted = true;
            best.peekCreatedAt = null;
            best.peekMessageId = null;
          } else {
            best.peekCreatedAt = nextHead[0].createdAt;
            best.peekMessageId = nextHead[0].messageId;
          }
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
      if (moreExist) scanCapped = true;
    }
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

const nukoBotHistorySearchAction = Effect.fn("Nuko.botHistorySearch")(function* (
  input: typeof Parameters.Type,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const sql = yield* SqlClient.SqlClient;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId))) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only a Bot can search its chat history.",
    });
  }
  return yield* searchBotHistory(sql, {
    botThreadId: callerId,
    query: input.query,
    scope: input.scope,
    role: input.role,
    limit: input.limit,
  }).pipe(
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Chat history could not be searched right now.",
        }),
    ),
  );
});

export const nukoBotHistorySearchHandler = McpToolAccess.readsAsCaller(nukoBotHistorySearchAction);
