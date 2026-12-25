import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  NukoBotDraft,
  NukoBotQuestionAnswer,
  NukoBotQuestionOption,
  NukoInstructionsProposal,
  NukoMemorySave,
} from "@t3tools/contracts/nuko/botChat";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { nukoInstructionsRemoval } from "../instructionsChange.ts";
import { nukoQuestionAnswerMessageId } from "./answerMessage.ts";
import type { NukoSharedCard, NukoStoredAskSource } from "./askSource.ts";
import { ensureMessageSeenTable } from "./seen.ts";

/**
 * A Bot's proposed instructions waiting for the owner, and the memory saves he can undo. Nuko's own
 * tables, created here rather than by a numbered migration, like the routine tables.
 */
export const ensureBotChatTables = Effect.fn("BotChatStore.ensureTables")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_instruction_proposals (
      proposal_id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      reason TEXT NOT NULL,
      base_text TEXT NOT NULL,
      proposed_text TEXT NOT NULL,
      removed_json TEXT,
      added_json TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      decided_at TEXT
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_instruction_proposals_bot ON nuko_instruction_proposals (bot_thread_id, created_at)`;
  const proposalColumns = new Set(
    (yield* sql<{ name: string }>`PRAGMA table_info(nuko_instruction_proposals)`).map(
      ({ name }) => name,
    ),
  );
  if (!proposalColumns.has("for_all_bots"))
    yield* sql`ALTER TABLE nuko_instruction_proposals ADD COLUMN for_all_bots INTEGER NOT NULL DEFAULT 0`;
  if (!proposalColumns.has("shared_json"))
    yield* sql`ALTER TABLE nuko_instruction_proposals ADD COLUMN shared_json TEXT`;
  if (!proposalColumns.has("target"))
    yield* sql`ALTER TABLE nuko_instruction_proposals ADD COLUMN target TEXT NOT NULL DEFAULT 'instructions'`;
  if (!proposalColumns.has("removal_lines"))
    yield* sql`ALTER TABLE nuko_instruction_proposals ADD COLUMN removal_lines INTEGER`;
  if (!proposalColumns.has("removal_of"))
    yield* sql`ALTER TABLE nuko_instruction_proposals ADD COLUMN removal_of INTEGER`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_instruction_proposals_open ON nuko_instruction_proposals (bot_thread_id) WHERE status = 'open'`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_memory_saves (
      save_id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      memory TEXT NOT NULL,
      text TEXT NOT NULL,
      hindsight_bank TEXT,
      destinations_json TEXT,
      status TEXT NOT NULL DEFAULT 'saved',
      removed_json TEXT,
      kept_json TEXT
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_memory_saves_bot ON nuko_memory_saves (bot_thread_id, created_at)`;
  const saveColumns = new Set(
    (yield* sql<{ name: string }>`PRAGMA table_info(nuko_memory_saves)`).map(({ name }) => name),
  );
  // The knowledge row a save backs, so Undo withdraws it by id. Saves from before the column get
  // it once, from the Bot's own row that lists the save as evidence.
  if (!saveColumns.has("knowledge_id")) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`ALTER TABLE nuko_memory_saves ADD COLUMN knowledge_id TEXT`;
        const hasKnowledge = yield* sql<{ name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'nuko_rsi_knowledge'
        `;
        if (hasKnowledge.length > 0) {
          yield* sql`
            UPDATE nuko_memory_saves
            SET knowledge_id = (
              SELECT k.id FROM nuko_rsi_knowledge k
              WHERE k.bot_thread_id = nuko_memory_saves.bot_thread_id
                AND k.shared_from_bot_id IS NULL
                AND EXISTS (
                  SELECT 1 FROM json_each(k.evidence_json) WHERE value = nuko_memory_saves.save_id
                )
              ORDER BY k.created_at
              LIMIT 1
            )
          `;
        }
      }),
    );
  }
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_bot_questions (
      question_id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      question TEXT NOT NULL,
      options_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      answer_json TEXT,
      answered_at TEXT
    )
  `;
  const questionColumns = new Set(
    (yield* sql<{ name: string }>`PRAGMA table_info(nuko_bot_questions)`).map(({ name }) => name),
  );
  for (const [name, type] of QUESTION_COLUMNS) {
    if (!questionColumns.has(name))
      yield* sql.unsafe(`ALTER TABLE nuko_bot_questions ADD COLUMN ${name} ${type}`);
  }
  // Cards from before the owner setting name the owner after the first owner.
  yield* sql`UPDATE nuko_bot_questions SET closed_by = 'owner' WHERE closed_by = 'julio'`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_bot_questions_bot ON nuko_bot_questions (bot_thread_id, status, created_at)`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_bot_questions_open ON nuko_bot_questions (created_at) WHERE status = 'open'`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_bot_questions_open_waiting ON nuko_bot_questions (bot_thread_id, created_at) WHERE status = 'open' AND announce_pending = 0 AND chief_review_bot_id IS NULL`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_bot_questions_waiting
    ON nuko_bot_questions (bot_thread_id, created_at)
    WHERE (status = 'open' AND announce_pending = 0 AND chief_review_bot_id IS NULL)
       OR (status IN ('answered', 'shared') AND delivery = 'failed')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_bot_questions_subject
    ON nuko_bot_questions (status, answered_at)
    WHERE source_key LIKE 'subject:%'
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_bot_questions_shared ON nuko_bot_questions (created_at, bot_thread_id) WHERE status = 'shared' AND source_state = 'open'`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_bot_questions_remote ON nuko_bot_questions (answered_at) WHERE status = 'remote'`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_bot_questions_undelivered
    ON nuko_bot_questions (delivery, answered_at)
    WHERE delivery IN ('pending', 'sent', 'failed')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_bot_questions_failed
    ON nuko_bot_questions (answered_at)
    WHERE delivery = 'failed'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_bot_questions_unanchored
    ON nuko_bot_questions (created_at)
    WHERE status NOT IN ('shared', 'remote')
      AND (anchor IS NULL OR (anchor = 'timeline' AND (status = 'open' OR delivery IN ('pending', 'sent', 'failed'))))
  `;
  yield* ensureMessageSeenTable(sql);
});

// A chat's newest cards carry their state; older ones show without it. Bounds what each update sends.
const CARD_LIMIT = 50;

export interface ProposalRow {
  readonly proposal_id: string;
  readonly bot_thread_id: string;
  readonly created_at: string;
  readonly reason: string;
  readonly base_text: string;
  readonly proposed_text: string;
  readonly removed_json: string | null;
  readonly added_json: string | null;
  readonly status: NukoInstructionsProposal["status"];
  readonly decided_at: string | null;
  readonly for_all_bots: number;
  /** After Update on a card for every Bot: `{ saved, note? }`. */
  readonly shared_json: string | null;
  /** `voice`: a change to the owner's voice profile every Bot reads, not the Bot's instructions. */
  readonly target: NukoProposalTarget;
  readonly removal_lines: number | null;
  readonly removal_of: number | null;
}

export interface ProposalSummaryRow extends Omit<ProposalRow, "base_text" | "proposed_text"> {
  readonly base_text: string | null;
  readonly proposed_text: string | null;
}

export type NukoProposalTarget = "instructions" | "voice";

export interface SaveRow {
  readonly save_id: string;
  readonly bot_thread_id: string;
  readonly created_at: string;
  readonly memory: "own" | "shared";
  readonly text: string;
  readonly hindsight_bank: string | null;
  readonly destinations_json: string | null;
  readonly status: NukoMemorySave["status"];
  readonly removed_json: string | null;
  readonly kept_json: string | null;
  readonly knowledge_id?: string | null | undefined;
  readonly rule_proposal_id?: string | null | undefined;
  readonly hindsight_document?: string | null | undefined;
}

/** The diff is worked out once here; every card update reads it back. */
export const insertProposal = (
  sql: SqlClient.SqlClient,
  row: Omit<
    ProposalRow,
    | "status"
    | "decided_at"
    | "removed_json"
    | "added_json"
    | "for_all_bots"
    | "shared_json"
    | "target"
    | "removal_lines"
    | "removal_of"
  > & {
    readonly target?: NukoProposalTarget;
    readonly forAllBots: boolean;
    readonly removed: ReadonlyArray<string>;
    readonly added: ReadonlyArray<string>;
  },
) => {
  const removal = nukoInstructionsRemoval(row.base_text, row.proposed_text);
  return sql`
    INSERT INTO nuko_instruction_proposals
      (proposal_id, bot_thread_id, created_at, reason, base_text, proposed_text, removed_json,
        added_json, for_all_bots, target, removal_lines, removal_of)
    VALUES (${row.proposal_id}, ${row.bot_thread_id}, ${row.created_at}, ${row.reason},
      ${row.base_text}, ${row.proposed_text}, ${JSON.stringify(row.removed)},
      ${JSON.stringify(row.added)}, ${row.forAllBots ? 1 : 0}, ${row.target ?? "instructions"},
      ${removal.lines}, ${removal.of})
  `.pipe(Effect.asVoid);
};

export const backfillProposalRemoval = (
  sql: SqlClient.SqlClient,
  proposalId: string,
  removalLines: number,
  removalOf: number,
) =>
  sql`
    UPDATE nuko_instruction_proposals
    SET removal_lines = ${removalLines}, removal_of = ${removalOf}
    WHERE proposal_id = ${proposalId} AND (removal_lines IS NULL OR removal_of IS NULL)
  `.pipe(Effect.asVoid);

export const hasOpenProposals = (sql: SqlClient.SqlClient, bot: ThreadId) =>
  sql<{ readonly open: number }>`
    SELECT 1 AS open FROM nuko_instruction_proposals
    WHERE bot_thread_id = ${bot} AND status = 'open'
    LIMIT 1
  `.pipe(Effect.map((rows) => rows.length > 0));

export const findProposal = (sql: SqlClient.SqlClient, proposalId: string) =>
  sql<ProposalRow>`SELECT * FROM nuko_instruction_proposals WHERE proposal_id = ${proposalId}`.pipe(
    Effect.map((rows) => rows[0] ?? null),
  );

/** Settles an open proposal once; false when it was already decided. */
export const decideProposalRow = (
  sql: SqlClient.SqlClient,
  proposalId: string,
  status: Exclude<NukoInstructionsProposal["status"], "open">,
  at: string,
) =>
  sql<{ proposal_id: string }>`
    UPDATE nuko_instruction_proposals SET status = ${status}, decided_at = ${at}
    WHERE proposal_id = ${proposalId} AND status = 'open'
    RETURNING proposal_id
  `.pipe(Effect.map((rows) => rows.length > 0));

export const recordProposalShared = (
  sql: SqlClient.SqlClient,
  proposalId: string,
  shared: { readonly saved: boolean; readonly note?: string },
) =>
  sql`
    UPDATE nuko_instruction_proposals SET shared_json = ${JSON.stringify(shared)}
    WHERE proposal_id = ${proposalId}
  `.pipe(Effect.asVoid);

/** A newer proposal replaces the Bot's open ones: only one change waits at a time. */
export const supersedeOpenProposals = (
  sql: SqlClient.SqlClient,
  bot: ThreadId,
  at: string,
  target: NukoProposalTarget = "instructions",
) =>
  sql`
    UPDATE nuko_instruction_proposals SET status = 'outdated', decided_at = ${at}
    WHERE bot_thread_id = ${bot} AND status = 'open' AND target = ${target}
  `.pipe(Effect.asVoid);

export const listOpenProposals = (sql: SqlClient.SqlClient, bot: ThreadId) =>
  sql<Pick<ProposalRow, "proposal_id" | "base_text" | "target">>`
    SELECT proposal_id, base_text, target FROM nuko_instruction_proposals
    WHERE bot_thread_id = ${bot} AND status = 'open'
  `;

/**
 * The chat's proposal cards: the newest `CARD_LIMIT`, plus every open one however old, so a
 * card Needs you counts is always one the chat can show and decide.
 */
export const listProposals = (sql: SqlClient.SqlClient, bot: ThreadId) =>
  sql<ProposalSummaryRow>`
    SELECT
      proposal_id,
      bot_thread_id,
      created_at,
      reason,
      CASE WHEN removal_lines IS NULL OR removal_of IS NULL THEN base_text ELSE NULL END AS base_text,
      CASE WHEN removal_lines IS NULL OR removal_of IS NULL THEN proposed_text ELSE NULL END AS proposed_text,
      removed_json,
      added_json,
      status,
      decided_at,
      for_all_bots,
      shared_json,
      target,
      removal_lines,
      removal_of
    FROM nuko_instruction_proposals
    WHERE bot_thread_id = ${bot} AND (
      status = 'open' OR proposal_id IN (
        SELECT proposal_id FROM nuko_instruction_proposals WHERE bot_thread_id = ${bot}
        ORDER BY created_at DESC LIMIT ${CARD_LIMIT}
      )
    )
    ORDER BY created_at DESC
  `;

export const insertSave = (
  sql: SqlClient.SqlClient,
  row: Pick<
    SaveRow,
    | "save_id"
    | "bot_thread_id"
    | "created_at"
    | "memory"
    | "text"
    | "hindsight_bank"
    | "rule_proposal_id"
    | "hindsight_document"
  > & { readonly destinations: ReadonlyArray<string>; readonly knowledge_id: string | null },
) =>
  sql`
    INSERT INTO nuko_memory_saves
      (save_id, bot_thread_id, created_at, memory, text, hindsight_bank, destinations_json,
       knowledge_id, rule_proposal_id, hindsight_document)
    VALUES (${row.save_id}, ${row.bot_thread_id}, ${row.created_at}, ${row.memory}, ${row.text},
      ${row.hindsight_bank}, ${JSON.stringify(row.destinations)}, ${row.knowledge_id},
      ${row.rule_proposal_id ?? null}, ${row.hindsight_document ?? null})
  `.pipe(Effect.asVoid);

export const findSave = (sql: SqlClient.SqlClient, saveId: string) =>
  sql<SaveRow>`SELECT * FROM nuko_memory_saves WHERE save_id = ${saveId}`.pipe(
    Effect.map((rows) => rows[0] ?? null),
  );

export const updateSave = (
  sql: SqlClient.SqlClient,
  saveId: string,
  fields: Pick<NukoMemorySave, "status" | "removed" | "kept">,
) =>
  sql`
    UPDATE nuko_memory_saves
    SET status = ${fields.status}, removed_json = ${JSON.stringify(fields.removed)},
        kept_json = ${JSON.stringify(fields.kept)}
    WHERE save_id = ${saveId}
  `.pipe(Effect.asVoid);

export const listSaves = (sql: SqlClient.SqlClient, bot: ThreadId) =>
  sql<SaveRow>`
    SELECT * FROM nuko_memory_saves WHERE bot_thread_id = ${bot} AND rule_proposal_id IS NULL
    ORDER BY created_at DESC LIMIT ${CARD_LIMIT}
  `;

// Added after the table first shipped to dev databases, so each is added when missing.
const QUESTION_COLUMNS = [
  ["answer_source", "TEXT"],
  ["delivery", "TEXT"],
  ["delivery_attempt", "INTEGER NOT NULL DEFAULT 0"],
  ["delivery_since", "TEXT"],
  ["asked_run_id", "TEXT"],
  ["anchor", "TEXT"],
  ["start_requested", "INTEGER NOT NULL DEFAULT 0"],
  ["list_only", "INTEGER NOT NULL DEFAULT 0"],
  ["multi_select", "INTEGER NOT NULL DEFAULT 0"],
  ["closed_by", "TEXT"],
  ["closed_reason", "TEXT"],
  ["source_key", "TEXT"],
  ["source_json", "TEXT"],
  ["source_state", "TEXT"],
  ["shared_json", "TEXT"],
  ["announce_pending", "INTEGER NOT NULL DEFAULT 0"],
  ["draft_json", "TEXT"],
  ["mail_state", "TEXT"],
  ["mail_json", "TEXT"],
  ["answered_by_bot_id", "TEXT"],
  ["answered_by_name", "TEXT"],
  ["chief_review_bot_id", "TEXT"],
  ["chief_review_until", "TEXT"],
  ["escalated_at", "TEXT"],
  ["delivered_at", "TEXT"],
  ["chief_received_by", "TEXT"],
  ["escalated_by", "TEXT"],
  ["own_turn", "INTEGER NOT NULL DEFAULT 0"],
] as const;

/**
 * Where an email the server sends through Behest stands after the owner's Send: `pending` until its
 * files are in Behest, `sending` once the one send went out with no answer yet, then `sent`,
 * `held` for an approval in Behest, `failed` (it did not go) or `unsure` (no answer, so it may
 * have gone). Null for every other card.
 */
export type QuestionMailState = "pending" | "sending" | "sent" | "held" | "failed" | "unsure";

/** What Behest answered, as `mail_json`. */
export interface QuestionMailRecord {
  readonly messageId?: string;
  readonly heldId?: string;
  readonly reason?: string;
}

/**
 * Where the owner's answer to a card that relays a worker's question stands with that worker: `open`
 * until he answers, then `pending`, and `tried` once a send to another machine went out with no
 * known result. It ends sent (`sent`), found already answered there (`settled`), answered with no
 * way to tell whether by this answer (`unsure`), or left to the Bot (`manual`).
 */
export type QuestionSourceState =
  | "open"
  | "pending"
  | "tried"
  | "sent"
  | "settled"
  | "unsure"
  | "manual";

export type QuestionDelivery = "pending" | "sent" | "delivered" | "failed";

/**
 * One question card. The row is the only record of the owner's answer and of whether it still has to
 * reach the Bot: `answer_json`, `answer_source` and `delivery` are written by one statement.
 */
export interface QuestionRow {
  readonly question_id: string;
  readonly bot_thread_id: string;
  readonly created_at: string;
  readonly question: string;
  readonly options_json: string;
  /**
   * `shared`: no card. A Bot asked about a subject another Bot's card already asks the owner about,
   * and the row only carries his answer on that card to this Bot (`shared_json`). `remote`: no
   * card either, but a linked machine's card about a subject as that machine last offered it
   * (`shared_json`, a `NukoRemoteSubjectCard`), for a machine that cannot reach it to read it.
   */
  readonly status: "open" | "answered" | "closed" | "shared" | "remote";
  readonly answer_json: string | null;
  readonly answered_at: string | null;
  /** The app the owner answered from; his message to the Bot carries it. */
  readonly answer_source: "web" | "mobile" | null;
  readonly delivery: QuestionDelivery | null;
  /** Counts Send again: each attempt is its own message in the Bot's thread. */
  readonly delivery_attempt: number;
  /** When this attempt's wait began; its deadline counts from here. */
  readonly delivery_since: string | null;
  /** The Bot's turn that asked; its tool result is where the chat draws the card. */
  readonly asked_run_id: string | null;
  /** `timeline`: that tool result exists. `composer`: it never will. Null: not known yet. */
  readonly anchor: "timeline" | "composer" | null;
  /** The owner pressed Send again: a held answer starts whatever ran before it. */
  readonly start_requested: number;
  /** Asked in a list-only turn (a nightly dream's wake): its notification only lists it. */
  readonly list_only: number;
  /** The owner may pick several options. */
  readonly multi_select: number;
  /** Who closed the card without an answer, when `status` is `'closed'`. */
  readonly closed_by: "owner" | "bot" | null;
  /** Short reason recorded when the Bot closed the card; null when dismissed by the owner. */
  readonly closed_reason: string | null;
  /**
   * The worker question the card relays (`nukoAskSourceKey`) or the outside subject it is about
   * (`nukoSubjectKey`); null for a question about neither.
   */
  readonly source_key: string | null;
  /** The worker question as `NukoStoredAskSource` JSON; null for a subject. */
  readonly source_json: string | null;
  /** For a `shared` row: `open` until the card it follows is answered or ends, then `settled`. */
  readonly source_state: QuestionSourceState | null;
  /**
   * For a `shared` row: the card it follows, as `NukoSharedCard` JSON. For a card closed in favor
   * of another Bot's card about its subject: that card.
   */
  readonly shared_json: string | null;
  /**
   * A card about a subject that may still give way to a linked machine's card: the owner is not told
   * of it, and Needs you leaves it out, until it stands.
   */
  readonly announce_pending: number;
  /** The email or message the card asks to send, as `NukoBotDraft` JSON; null for none. */
  readonly draft_json: string | null;
  /** After Send on an email the server sends through Behest; null otherwise. */
  readonly mail_state: QuestionMailState | null;
  /** `QuestionMailRecord` JSON. */
  readonly mail_json: string | null;
  /** Chief-of-staff Bot thread id when the chief answered this card; null when the owner answered. */
  readonly answered_by_bot_id: string | null;
  /** Chief-of-staff Bot display name when the chief answered this card; null when the owner answered. */
  readonly answered_by_name: string | null;
  readonly chief_review_bot_id: string | null;
  readonly chief_review_until: string | null;
  readonly escalated_at: string | null;
  readonly chief_received_by: string | null;
  readonly escalated_by: QuestionEscalatedBy | null;
  readonly own_turn: number;
}

export type QuestionEscalatedBy = "time";

export const isOwnersToDecideRow = (
  row: Pick<QuestionRow, "draft_json" | "source_key" | "escalated_at" | "escalated_by">,
): boolean => isOwnerOnlyCardRow(row) || (row.escalated_at !== null && row.escalated_by !== "time");

/** True for cards marked owner-only (draft sends, RSI safety cards, and held box cards). */
export const isOwnerOnlyCardRow = (row: Pick<QuestionRow, "draft_json" | "source_key">): boolean =>
  row.draft_json !== null ||
  row.source_key?.startsWith("rsi:") === true ||
  row.source_key?.startsWith("subject:nuko-box-") === true ||
  row.source_key?.startsWith("nuko-box-") === true;

export const insertQuestion = (
  sql: SqlClient.SqlClient,
  row: Pick<
    QuestionRow,
    | "question_id"
    | "bot_thread_id"
    | "created_at"
    | "question"
    | "asked_run_id"
    | "list_only"
    | "multi_select"
    | "source_key"
  > & {
    readonly options: ReadonlyArray<NukoBotQuestionOption>;
    readonly source: NukoStoredAskSource | null;
    readonly draft?: NukoBotDraft;
    /** An answered card holds its key only when answered at or after this ISO time; always by default. */
    readonly answeredSince?: string;
    readonly announcePending?: boolean;
    readonly chiefReviewBotId?: string | null;
    readonly chiefReviewUntil?: string | null;
  },
) =>
  // One statement, so a card for a worker question or subject another card still holds is never
  // stored.
  sql<{ question_id: string }>`
    INSERT INTO nuko_bot_questions
      (question_id, bot_thread_id, created_at, question, options_json, asked_run_id, list_only,
        multi_select, source_key, source_json, source_state, announce_pending, draft_json,
        chief_review_bot_id, chief_review_until)
    SELECT ${row.question_id}, ${row.bot_thread_id}, ${row.created_at}, ${row.question},
      ${JSON.stringify(row.options)}, ${row.asked_run_id}, ${row.list_only}, ${row.multi_select},
      ${row.source_key}, ${row.source === null ? null : JSON.stringify(row.source)},
      ${row.source === null ? null : "open"}, ${row.announcePending === true ? 1 : 0},
      ${row.draft === undefined ? null : JSON.stringify(row.draft)},
      ${row.chiefReviewBotId ?? null}, ${row.chiefReviewUntil ?? null}
    WHERE ${row.source_key} IS NULL OR NOT EXISTS (
      SELECT 1 FROM nuko_bot_questions
      WHERE source_key = ${row.source_key}
        AND (status = 'open' OR (status = 'answered' AND answered_at >= ${row.answeredSince ?? ""}))
    )
    RETURNING question_id
  `.pipe(Effect.map((rows) => rows.length > 0));

/**
 * A card that already relays this worker question or asks about this subject, from any Bot: open,
 * or answered at or after `answeredSince`. An answered card keeps a worker question (pass "")
 * even after its answer reached the worker, so a relay that read the question before that cannot
 * add a card after it.
 */
export const findQuestionForSource = (
  sql: SqlClient.SqlClient,
  sourceKey: string,
  answeredSince: string,
) =>
  sql<QuestionRow>`
    SELECT * FROM nuko_bot_questions
    WHERE source_key = ${sourceKey}
      AND (status = 'open' OR (status = 'answered' AND answered_at >= ${answeredSince}))
    ORDER BY created_at DESC LIMIT 1
  `.pipe(Effect.map((rows) => rows[0] ?? null));

/** Open cards that relay a worker question, to close when it is answered where it was asked. */
export const listOpenSourcedQuestions = (sql: SqlClient.SqlClient) =>
  sql<QuestionRow>`
    SELECT * FROM nuko_bot_questions
    WHERE status = 'open' AND source_json IS NOT NULL
    ORDER BY created_at ASC
  `.pipe(NodeSqliteClient.readOnly);

/**
 * Stores that `bot` follows another Bot's card about a subject, unless it already waits on one
 * for it or got this card's answer before (so a second ask is not a second answer): the row that
 * follows it, new or not. Until the answer comes, the row keeps the question the Bot asked, or none
 * once it asked more than one.
 */
export const insertSharedRow = (
  sql: SqlClient.SqlClient,
  row: Pick<
    QuestionRow,
    "question_id" | "bot_thread_id" | "created_at" | "source_key" | "question"
  > & {
    readonly shared: NukoSharedCard;
  },
) =>
  sql<QuestionRow>`
    INSERT INTO nuko_bot_questions
      (question_id, bot_thread_id, created_at, question, options_json, status, anchor,
        source_key, source_state, shared_json)
    SELECT ${row.question_id}, ${row.bot_thread_id}, ${row.created_at}, ${row.question}, '[]', 'shared',
      'composer', ${row.source_key}, 'open', ${JSON.stringify(row.shared)}
    WHERE NOT EXISTS (
      SELECT 1 FROM nuko_bot_questions
      WHERE bot_thread_id = ${row.bot_thread_id} AND source_key = ${row.source_key}
        AND status = 'shared' AND (source_state = 'open' OR (answer_json IS NOT NULL
          AND json_extract(shared_json, '$.questionId') = ${row.shared.questionId}))
    )
  `.pipe(
    Effect.andThen(sql`
      UPDATE nuko_bot_questions SET question = ''
      WHERE bot_thread_id = ${row.bot_thread_id} AND source_key = ${row.source_key}
        AND status = 'shared' AND source_state = 'open' AND question <> ${row.question}
    `),
    Effect.andThen(
      sql<QuestionRow>`
        SELECT * FROM nuko_bot_questions
        WHERE bot_thread_id = ${row.bot_thread_id} AND source_key = ${row.source_key}
          AND status = 'shared' AND (source_state = 'open' OR (answer_json IS NOT NULL
            AND json_extract(shared_json, '$.questionId') = ${row.shared.questionId}))
        ORDER BY source_state = 'open' DESC, created_at ASC LIMIT 1
      `,
    ),
    Effect.map((rows) => rows[0] ?? null),
  );

/** Rows still waiting for the owner's answer on the card they follow. */
export const listWaitingSharedRows = (sql: SqlClient.SqlClient) =>
  sql<QuestionRow>`
    SELECT * FROM nuko_bot_questions
    WHERE status = 'shared' AND source_state = 'open'
    ORDER BY created_at ASC, bot_thread_id ASC
  `;

/**
 * The owner answered the card a `shared` row follows: the row takes that card's question and his
 * answer, to deliver as on any card. False when the row already settled.
 */
export const shareAnswerRow = (
  sql: SqlClient.SqlClient,
  questionId: string,
  /** The card the row followed when it was read; a row moved since is left alone. */
  following: string,
  card: {
    readonly question: string;
    readonly options: ReadonlyArray<NukoBotQuestionOption>;
    readonly multiSelect: boolean;
    readonly answer: NukoBotQuestionAnswer;
    readonly answerSource: "web" | "mobile";
    readonly answeredBy?: { readonly botThreadId: string; readonly name: string } | undefined;
    readonly at: string;
  },
) =>
  sql<{ question_id: string }>`
    UPDATE nuko_bot_questions
    SET question = ${card.question}, options_json = ${JSON.stringify(card.options)},
      multi_select = ${card.multiSelect ? 1 : 0}, answer_json = ${JSON.stringify(card.answer)},
      answered_at = ${card.at}, answer_source = ${card.answerSource}, delivery = 'pending',
      delivery_attempt = 0, delivery_since = ${card.at}, source_state = 'settled',
      answered_by_bot_id = ${card.answeredBy?.botThreadId ?? null},
      answered_by_name = ${card.answeredBy?.name ?? null}
    WHERE question_id = ${questionId} AND status = 'shared' AND source_state = 'open'
      AND json_extract(shared_json, '$.questionId') = ${following}
    RETURNING question_id
  `.pipe(Effect.map((rows) => rows.length > 0));

/** The card stands: the owner or chief may be told of it. False when it was told already. */
export const clearAnnounceRow = (
  sql: SqlClient.SqlClient,
  questionId: string,
  chiefReviewUntil?: string | null,
) =>
  sql<{ question_id: string }>`
    UPDATE nuko_bot_questions
    SET announce_pending = 0,
      chief_review_until = CASE
        WHEN chief_review_bot_id IS NOT NULL THEN ${chiefReviewUntil ?? null}
        ELSE chief_review_until
      END
    WHERE question_id = ${questionId} AND announce_pending = 1
    RETURNING question_id
  `.pipe(Effect.map((rows) => rows.length > 0));

export const markChiefReceivedRow = (
  sql: SqlClient.SqlClient,
  questionId: string,
  by: string,
  until: string,
) =>
  sql`
    UPDATE nuko_bot_questions SET chief_received_by = ${by}, chief_review_until = ${until}
    WHERE question_id = ${questionId} AND status = 'open'
      AND chief_review_bot_id IS NOT NULL
  `.pipe(Effect.asVoid);

export const clearChiefReceivedRow = (sql: SqlClient.SqlClient, questionId: string) =>
  sql`
    UPDATE nuko_bot_questions SET chief_received_by = NULL
    WHERE question_id = ${questionId} AND status = 'open'
  `.pipe(Effect.asVoid);

export const keepWithOwnerRow = (sql: SqlClient.SqlClient, questionId: string) =>
  sql`
    UPDATE nuko_bot_questions SET escalated_by = NULL
    WHERE question_id = ${questionId} AND status = 'open' AND escalated_by = 'time'
  `.pipe(Effect.asVoid);

export const escalateQuestionRow = (
  sql: SqlClient.SqlClient,
  questionId: string,
  at: string,
  by: QuestionEscalatedBy | null,
) =>
  sql<QuestionRow>`
    UPDATE nuko_bot_questions
    SET chief_review_bot_id = NULL, chief_review_until = NULL, escalated_at = ${at},
      escalated_by = ${by}
    WHERE question_id = ${questionId}
      AND status = 'open'
      AND announce_pending = 0
      AND chief_review_bot_id IS NOT NULL
    RETURNING *
  `.pipe(Effect.map((rows) => rows[0] ?? null));

export const listChiefReviewQuestions = (sql: SqlClient.SqlClient) =>
  sql<QuestionRow>`
    SELECT * FROM nuko_bot_questions
    WHERE status = 'open' AND announce_pending = 0 AND chief_review_bot_id IS NOT NULL
    ORDER BY created_at ASC
  `.pipe(NodeSqliteClient.readOnly);

/** Open cards still not announced that were asked before `before`, such as by a cut-off ask. */
export const listUnannouncedRows = (sql: SqlClient.SqlClient, before: string) =>
  sql<QuestionRow>`
    SELECT * FROM nuko_bot_questions
    WHERE status = 'open' AND announce_pending = 1 AND created_at < ${before}
  `.pipe(NodeSqliteClient.readOnly);

/** A `shared` row now follows another card: the one its card gave way to. */
export const refollowSharedRow = (
  sql: SqlClient.SqlClient,
  questionId: string,
  following: string,
  shared: NukoSharedCard,
) =>
  sql`
    UPDATE nuko_bot_questions SET shared_json = ${JSON.stringify(shared)}
    WHERE question_id = ${questionId} AND status = 'shared' AND source_state = 'open'
      AND json_extract(shared_json, '$.questionId') = ${following}
  `.pipe(Effect.asVoid);

/**
 * An open card about a subject gives way to `to`: closed and naming `to` in one statement, so no
 * reader sees it closed without it. False when it was no longer open.
 */
export const yieldSubjectCardRow = (
  sql: SqlClient.SqlClient,
  input: {
    readonly questionId: string;
    readonly reason: string;
    readonly at: string;
    readonly to: NukoSharedCard;
  },
) =>
  sql<{ question_id: string }>`
    UPDATE nuko_bot_questions
    SET status = 'closed', answer_json = NULL, answered_at = ${input.at}, delivery = NULL,
      closed_by = 'bot', closed_reason = ${input.reason}, shared_json = ${JSON.stringify(input.to)},
      chief_review_bot_id = NULL, chief_review_until = NULL
    WHERE question_id = ${input.questionId} AND status = 'open' AND source_key LIKE 'subject:%'
    RETURNING question_id
  `.pipe(Effect.map((rows) => rows.length > 0));

/**
 * The Bots here that followed a card that gave way follow `to`. Rows on other machines, and any
 * row this misses, learn it from the closed card when they next read it.
 */
export const repointSharedRows = (
  sql: SqlClient.SqlClient,
  questionId: string,
  to: NukoSharedCard,
) =>
  sql`
    UPDATE nuko_bot_questions SET shared_json = ${JSON.stringify(to)}
    WHERE status = 'shared' AND source_state = 'open'
      AND json_extract(shared_json, '$.questionId') = ${questionId}
      AND json_extract(shared_json, '$.environmentId') IS NULL
  `.pipe(Effect.asVoid);

/**
 * This server's own cards about a subject that linked machines should know of: open ones, and
 * ones answered or closed at or after `since`.
 */
export const listOfferedSubjectRows = (sql: SqlClient.SqlClient, since: string) =>
  sql<QuestionRow>`
    SELECT * FROM nuko_bot_questions
    WHERE rowid IN (
      SELECT rowid FROM nuko_bot_questions
      WHERE source_key LIKE 'subject:%' AND status = 'open'
      UNION ALL
      SELECT rowid FROM nuko_bot_questions
      WHERE source_key LIKE 'subject:%' AND status IN ('answered', 'closed') AND answered_at >= ${since}
    )
    ORDER BY created_at ASC, rowid ASC
  `;

/** A linked machine's card about a subject, as it last offered it; `offered_at` is now. */
export const upsertRemoteRow = (
  sql: SqlClient.SqlClient,
  row: {
    readonly question_id: string;
    readonly source_key: string;
    readonly created_at: string;
    readonly offered_at: string;
    readonly card_json: string;
  },
) =>
  sql`
    INSERT INTO nuko_bot_questions
      (question_id, bot_thread_id, created_at, question, options_json, status, anchor,
        source_key, answered_at, shared_json)
    VALUES (${row.question_id}, '', ${row.created_at}, '', '[]', 'remote', 'composer',
      ${row.source_key}, ${row.offered_at}, ${row.card_json})
    ON CONFLICT (question_id) DO UPDATE SET
      shared_json = excluded.shared_json, answered_at = excluded.answered_at
    WHERE nuko_bot_questions.status = 'remote'
  `.pipe(Effect.asVoid);

/** Linked machines' cards about a subject offered at or after `since`. */
export const listRemoteRows = (sql: SqlClient.SqlClient, sourceKey: string, since: string) =>
  sql<QuestionRow>`
    SELECT * FROM nuko_bot_questions
    WHERE status = 'remote' AND source_key = ${sourceKey} AND answered_at >= ${since}
    ORDER BY created_at ASC
  `;

/** Forgets linked machines' cards no machine offered since `before`. */
export const pruneRemoteRows = (sql: SqlClient.SqlClient, before: string) =>
  sql`DELETE FROM nuko_bot_questions WHERE status = 'remote' AND answered_at < ${before}`.pipe(
    Effect.asVoid,
  );

/** The card a `shared` row follows ended without an answer, or is gone: nothing to deliver. */
export const endSharedRow = (sql: SqlClient.SqlClient, questionId: string, following: string) =>
  sql<{ question_id: string }>`
    UPDATE nuko_bot_questions SET source_state = 'settled'
    WHERE question_id = ${questionId} AND status = 'shared' AND source_state = 'open'
      AND json_extract(shared_json, '$.questionId') = ${following}
    RETURNING question_id
  `.pipe(Effect.map((rows) => rows.length > 0));

/** Moves the owner's answer on with the worker; false when it was already moved. */
export const setSourceStateRow = (
  sql: SqlClient.SqlClient,
  questionId: string,
  to: Exclude<QuestionSourceState, "open" | "pending">,
  from: ReadonlyArray<"pending" | "tried"> = ["pending", "tried"],
) =>
  sql<{ question_id: string }>`
    UPDATE nuko_bot_questions SET source_state = ${to}
    WHERE question_id = ${questionId} AND ${sql.in("source_state", from)}
    RETURNING question_id
  `.pipe(Effect.map((rows) => rows.length > 0));

export const findQuestion = (sql: SqlClient.SqlClient, questionId: string) =>
  sql<QuestionRow>`SELECT * FROM nuko_bot_questions WHERE question_id = ${questionId}`.pipe(
    Effect.map((rows) => rows[0] ?? null),
  );

/** The answer messages that reached the Bot: each delivered card's current attempt. */
export const deliveredAnswerMessageIds = (sql: SqlClient.SqlClient, bot: ThreadId) =>
  sql<{ question_id: string; delivery_attempt: number; delivered_at: string | null }>`
    SELECT question_id, delivery_attempt, delivered_at FROM nuko_bot_questions
    WHERE bot_thread_id = ${bot} AND status IN ('answered', 'shared') AND delivery = 'delivered'
  `.pipe(
    Effect.map(
      (rows): ReadonlyMap<string, string | null> =>
        new Map(
          rows.map((row) => [
            nukoQuestionAnswerMessageId(row.question_id, row.delivery_attempt),
            row.delivered_at,
          ]),
        ),
    ),
  );

/** The Bot's open card with this exact question, options and draft, if it already asked it. */
export const findOpenQuestionLike = (
  sql: SqlClient.SqlClient,
  bot: ThreadId,
  question: string,
  options: ReadonlyArray<NukoBotQuestionOption>,
  multiSelect: boolean,
  draft: NukoBotDraft | undefined,
) =>
  sql<QuestionRow>`
    SELECT * FROM nuko_bot_questions
    WHERE bot_thread_id = ${bot} AND status = 'open' AND question = ${question}
      AND options_json = ${JSON.stringify(options)} AND multi_select = ${multiSelect ? 1 : 0}
      AND draft_json IS ${draft === undefined ? null : JSON.stringify(draft)}
    ORDER BY created_at DESC LIMIT 1
  `.pipe(Effect.map((rows) => rows[0] ?? null));

/** A card the chat does not draw is asked again from another turn: its result is looked for there. */
export const reaskQuestionRow = (sql: SqlClient.SqlClient, questionId: string, runId: string) =>
  sql`
    UPDATE nuko_bot_questions SET asked_run_id = ${runId}, anchor = NULL
    WHERE question_id = ${questionId} AND anchor = 'composer'
  `.pipe(Effect.asVoid);

/**
 * the owner's answer and the intent to deliver it, in one statement, once per card: false when the
 * card already had an answer.
 */
export const recordAnswerRow = (
  sql: SqlClient.SqlClient,
  questionId: string,
  answer: NukoBotQuestionAnswer,
  source: "web" | "mobile",
  at: string,
  answeredBy?: { readonly botThreadId: string; readonly name: string },
) =>
  answeredBy !== undefined
    ? sql<{ question_id: string }>`
        UPDATE nuko_bot_questions
        SET status = 'answered', answer_json = ${JSON.stringify(answer)}, answered_at = ${at},
          answer_source = ${source}, delivery = 'pending', delivery_attempt = 0, delivery_since = ${at},
          source_state = CASE WHEN source_json IS NULL THEN NULL ELSE 'pending' END,
          mail_state = NULL,
          answered_by_bot_id = ${answeredBy.botThreadId},
          answered_by_name = ${answeredBy.name},
          chief_review_bot_id = NULL,
          chief_review_until = NULL
        WHERE question_id = ${questionId} AND status = 'open'
          AND announce_pending = 0
          AND (escalated_at IS NULL OR escalated_by = 'time')
          AND draft_json IS NULL
          AND (source_key IS NULL OR (
            source_key NOT LIKE 'rsi:%'
            AND source_key NOT LIKE 'subject:nuko-box-%'
            AND source_key NOT LIKE 'nuko-box-%'
          ))
        RETURNING question_id
      `.pipe(Effect.map((rows) => rows.length > 0))
    : sql<{ question_id: string }>`
        UPDATE nuko_bot_questions
        SET status = 'answered', answer_json = ${JSON.stringify(answer)}, answered_at = ${at},
          answer_source = ${source}, delivery = 'pending', delivery_attempt = 0, delivery_since = ${at},
          source_state = CASE WHEN source_json IS NULL THEN NULL ELSE 'pending' END,
          mail_state = ${"option" in answer && answer.draft?.mail !== undefined ? "pending" : null},
          answered_by_bot_id = NULL,
          answered_by_name = NULL,
          chief_review_bot_id = NULL,
          chief_review_until = NULL
        WHERE question_id = ${questionId} AND status = 'open'
        RETURNING question_id
      `.pipe(Effect.map((rows) => rows.length > 0));

/**
 * Moves a Send's email on in Behest, only from one of `from`: a look that finds it moved already
 * leaves it, so no step runs twice.
 */
export const setMailStateRow = (
  sql: SqlClient.SqlClient,
  questionId: string,
  from: ReadonlyArray<QuestionMailState>,
  to: QuestionMailState,
  record: QuestionMailRecord,
) =>
  sql<{ question_id: string }>`
    UPDATE nuko_bot_questions SET mail_state = ${to}, mail_json = ${JSON.stringify(record)}
    WHERE question_id = ${questionId} AND ${sql.in("mail_state", from)}
    RETURNING question_id
  `.pipe(Effect.map((rows) => rows.length > 0));

/**
 * Closes an open question card (or, when the owner dismisses, a failed-delivery card) without sending
 * a message to the Bot. Returns false when the card is already settled. A Send whose email Nuko
 * handled keeps its answer, so the card still says what became of the email.
 */
export const closeQuestionRow = (
  sql: SqlClient.SqlClient,
  input: {
    readonly questionId: string;
    readonly by: "owner" | "bot";
    readonly reason: string | null;
    readonly at: string;
  },
) =>
  input.by === "owner"
    ? sql<{ question_id: string }>`
        UPDATE nuko_bot_questions
        SET status = CASE WHEN mail_state IS NULL THEN 'closed' ELSE status END,
          answer_json = CASE WHEN mail_state IS NULL THEN NULL ELSE answer_json END,
          answered_at = CASE WHEN mail_state IS NULL THEN ${input.at} ELSE answered_at END,
          delivery = NULL, closed_by = 'owner', closed_reason = ${input.reason},
          chief_review_bot_id = NULL, chief_review_until = NULL
        WHERE question_id = ${input.questionId}
          AND (status = 'open' OR (status IN ('answered', 'shared') AND delivery = 'failed'))
        RETURNING question_id
      `.pipe(Effect.map((rows) => rows.length > 0))
    : sql<{ question_id: string }>`
        UPDATE nuko_bot_questions
        SET status = 'closed', answer_json = NULL, answered_at = ${input.at},
          delivery = NULL, closed_by = 'bot', closed_reason = ${input.reason},
          chief_review_bot_id = NULL, chief_review_until = NULL
        WHERE question_id = ${input.questionId} AND status = 'open'
        RETURNING question_id
      `.pipe(Effect.map((rows) => rows.length > 0));

/** Moves one attempt's delivery on; false when the row was not in any of `from`. */
export const setDeliveryRow = (
  sql: SqlClient.SqlClient,
  input: {
    readonly questionId: string;
    readonly attempt: number;
    readonly from: ReadonlyArray<QuestionDelivery>;
    readonly to: QuestionDelivery;
    readonly at: string;
  },
) =>
  sql<{ question_id: string }>`
    UPDATE nuko_bot_questions SET delivery = ${input.to},
      delivered_at = ${input.to === "delivered" ? input.at : null}
    WHERE question_id = ${input.questionId} AND delivery_attempt = ${input.attempt}
      AND ${sql.in("delivery", input.from)}
    RETURNING question_id
  `.pipe(Effect.map((rows) => rows.length > 0));

/**
 * Send again: a failed attempt waits anew, as itself or as the next attempt. `from` (default
 * failed) also lets an answer Claude refused for background work move on in one write; that
 * retry keeps its wait's start, so a Stop since then still holds it.
 */
export const rearmDeliveryRow = (
  sql: SqlClient.SqlClient,
  input: {
    readonly questionId: string;
    readonly attempt: number;
    readonly nextAttempt: number;
    readonly at: string;
    readonly from?: ReadonlyArray<QuestionDelivery>;
  },
) =>
  sql<{ question_id: string }>`
    UPDATE nuko_bot_questions
    SET delivery = 'pending', delivery_attempt = ${input.nextAttempt},
      delivery_since = CASE WHEN delivery = 'failed' THEN ${input.at} ELSE delivery_since END,
      start_requested = 1
    WHERE question_id = ${input.questionId} AND delivery_attempt = ${input.attempt}
      AND ${sql.in("delivery", input.from ?? ["failed"])}
    RETURNING question_id
  `.pipe(Effect.map((rows) => rows.length > 0));

export const openOwnTurnRow = (
  sql: SqlClient.SqlClient,
  input: { readonly questionId: string; readonly at: string },
) =>
  sql<{ bot_thread_id: string }>`
    UPDATE nuko_bot_questions
    SET own_turn = 1, delivery = 'pending', delivery_attempt = delivery_attempt + 1,
      delivery_since = ${input.at}
    WHERE question_id = ${input.questionId} AND own_turn = 0
      AND status IN ('answered', 'shared') AND answered_by_bot_id IS NULL
      AND delivery IN ('pending', 'sent', 'delivered')
    RETURNING bot_thread_id
  `;

/** Records where the card draws, for the turn that asked it; false when nothing changed. */
export const setAnchorRow = (
  sql: SqlClient.SqlClient,
  input: {
    readonly questionId: string;
    readonly askedRunId: string | null;
    readonly anchor: "timeline" | "composer";
  },
) =>
  sql<{ question_id: string }>`
    UPDATE nuko_bot_questions SET anchor = ${input.anchor}
    WHERE question_id = ${input.questionId} AND asked_run_id IS ${input.askedRunId}
      AND anchor IS NOT ${input.anchor}
    RETURNING question_id
  `.pipe(Effect.map((rows) => rows.length > 0));

/**
 * Answers that have not reached their Bot. A failed one is listed too: its message may still
 * arrive, for example when the owner resumes the Bot's queue himself.
 */
export const listUndeliveredQuestions = (sql: SqlClient.SqlClient) =>
  sql<QuestionRow>`
    SELECT * FROM nuko_bot_questions
    WHERE status IN ('answered', 'shared') AND delivery IN ('pending', 'sent', 'failed')
    ORDER BY answered_at ASC
  `.pipe(NodeSqliteClient.readOnly);

/** Cards whose place in the chat is not known yet, and live ones a rewind may have hidden. */
export const listUnanchoredQuestions = (sql: SqlClient.SqlClient) =>
  sql<QuestionRow>`
    SELECT * FROM nuko_bot_questions
    WHERE status NOT IN ('shared', 'remote') AND (anchor IS NULL
      OR (anchor = 'timeline' AND (status = 'open' OR delivery IN ('pending', 'sent', 'failed'))))
    ORDER BY created_at ASC
  `.pipe(NodeSqliteClient.readOnly);

/**
 * Per Bot, the cards that wait on the owner: open ones, and answers that did not reach the Bot.
 * `since` is the oldest open card's time; each failed answer is listed with its own.
 */
export const listQuestionsWaiting = (sql: SqlClient.SqlClient) =>
  sql<{ bot_thread_id: string; count: number; failed: number; since: string }>`
    SELECT bot_thread_id, COUNT(*) AS count,
      SUM(CASE WHEN delivery = 'failed' THEN 1 ELSE 0 END) AS failed,
      COALESCE(MIN(CASE WHEN status = 'open' THEN COALESCE(escalated_at, created_at) END),
        MIN(answered_at)) AS since
    FROM nuko_bot_questions
    WHERE (status = 'open' AND announce_pending = 0 AND chief_review_bot_id IS NULL)
      OR (status IN ('answered', 'shared') AND delivery = 'failed')
    GROUP BY bot_thread_id ORDER BY bot_thread_id
  `.pipe(NodeSqliteClient.readOnly);

/** Every Bot's open proposals, oldest first, for Needs you. */
export const listOpenProposalsWaiting = (sql: SqlClient.SqlClient) =>
  sql<{ bot_thread_id: string; proposal_id: string; created_at: string }>`
    SELECT bot_thread_id, proposal_id, created_at FROM nuko_instruction_proposals
    WHERE status = 'open' ORDER BY created_at ASC, proposal_id ASC
  `.pipe(NodeSqliteClient.readOnly);

/** Per Bot, its newest open card. SQLite takes the bare columns from the row with MAX(). */
export const listNewestOpenQuestions = (sql: SqlClient.SqlClient) =>
  sql<{
    bot_thread_id: string;
    question_id: string;
    question: string;
    created_at: string;
    list_only: number;
  }>`
    SELECT bot_thread_id, question_id, question, MAX(COALESCE(escalated_at, created_at)) AS created_at, list_only
    FROM nuko_bot_questions WHERE status = 'open' AND announce_pending = 0 AND chief_review_bot_id IS NULL
    GROUP BY bot_thread_id
  `;

/** Every answer that did not reach its Bot, newest first, so Needs you lists each one. */
export const listFailedQuestions = (sql: SqlClient.SqlClient) =>
  sql<{ bot_thread_id: string; question_id: string; question: string; answered_at: string }>`
    SELECT bot_thread_id, question_id, question, answered_at
    FROM nuko_bot_questions WHERE status IN ('answered', 'shared') AND delivery = 'failed'
    ORDER BY answered_at DESC
  `;

/** A Bot's open question cards, oldest first, for `t3_bot_memory_read`. */
export const listOpenQuestions = (sql: SqlClient.SqlClient, bot: ThreadId) =>
  sql<Pick<QuestionRow, "question_id" | "question" | "created_at">>`
    SELECT question_id, question, created_at FROM nuko_bot_questions
    WHERE bot_thread_id = ${bot} AND status = 'open'
    ORDER BY created_at ASC
  `;

/** Open question cards for a non-empty set of reporting Bots, oldest first. */
export const listOpenQuestionsForBots = (sql: SqlClient.SqlClient, bots: ReadonlyArray<ThreadId>) =>
  sql<
    Pick<
      QuestionRow,
      | "question_id"
      | "bot_thread_id"
      | "question"
      | "options_json"
      | "multi_select"
      | "draft_json"
      | "source_key"
      | "escalated_at"
      | "escalated_by"
      | "created_at"
    >
  >`
    SELECT question_id, bot_thread_id, question, options_json, multi_select, draft_json, source_key, escalated_at, escalated_by, created_at
    FROM nuko_bot_questions
    WHERE ${sql.in("bot_thread_id", bots)} AND status = 'open' AND announce_pending = 0
    ORDER BY created_at ASC
  `;

/**
 * Every card that still needs the owner or the server (open, or answered and not delivered), then
 * the newest delivered or closed ones.
 */
export const listQuestions = (sql: SqlClient.SqlClient, bot: ThreadId) =>
  sql<QuestionRow>`
    SELECT * FROM nuko_bot_questions
    WHERE bot_thread_id = ${bot}
      AND (status = 'open' OR delivery IN ('pending', 'sent', 'failed'))
      -- A shared answer shows only once its delivery failed, for Send again or Dismiss.
      AND (status NOT IN ('shared', 'remote')
        OR (status = 'shared' AND (delivery = 'failed' OR start_requested = 1)))
    UNION ALL
    SELECT * FROM (
      SELECT * FROM nuko_bot_questions
      WHERE bot_thread_id = ${bot}
        AND (
          (status = 'answered' AND (delivery IS NULL OR delivery = 'delivered'))
          OR status = 'closed'
        )
      ORDER BY answered_at DESC LIMIT ${CARD_LIMIT}
    )
  `.pipe(NodeSqliteClient.readOnly);
