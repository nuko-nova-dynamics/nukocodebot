import type {
  NukoBotQuestionAnswer,
  NukoBotQuestionOption,
  NukoInstructionsProposal,
  NukoMemorySave,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { ensureMessageSeenTable } from "./seen.ts";

/**
 * A Bot's proposed instructions waiting for Julio, and the memory saves he can undo. Nuko's own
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
  if (!questionColumns.has("pending_answer_json"))
    yield* sql`ALTER TABLE nuko_bot_questions ADD COLUMN pending_answer_json TEXT`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_bot_questions_bot ON nuko_bot_questions (bot_thread_id, status, created_at)`;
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
  /** `voice`: a change to Julio's voice profile every Bot reads, not the Bot's instructions. */
  readonly target: NukoProposalTarget;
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
  > & {
    readonly target?: NukoProposalTarget;
    readonly forAllBots: boolean;
    readonly removed: ReadonlyArray<string>;
    readonly added: ReadonlyArray<string>;
  },
) =>
  sql`
    INSERT INTO nuko_instruction_proposals
      (proposal_id, bot_thread_id, created_at, reason, base_text, proposed_text, removed_json,
        added_json, for_all_bots, target)
    VALUES (${row.proposal_id}, ${row.bot_thread_id}, ${row.created_at}, ${row.reason},
      ${row.base_text}, ${row.proposed_text}, ${JSON.stringify(row.removed)},
      ${JSON.stringify(row.added)}, ${row.forAllBots ? 1 : 0}, ${row.target ?? "instructions"})
  `.pipe(Effect.asVoid);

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

export const listProposals = (sql: SqlClient.SqlClient, bot: ThreadId) =>
  sql<ProposalRow>`
    SELECT * FROM nuko_instruction_proposals WHERE bot_thread_id = ${bot}
    ORDER BY created_at DESC LIMIT ${CARD_LIMIT}
  `;

export const insertSave = (
  sql: SqlClient.SqlClient,
  row: Pick<
    SaveRow,
    "save_id" | "bot_thread_id" | "created_at" | "memory" | "text" | "hindsight_bank"
  > & { readonly destinations: ReadonlyArray<string> },
) =>
  sql`
    INSERT INTO nuko_memory_saves
      (save_id, bot_thread_id, created_at, memory, text, hindsight_bank, destinations_json)
    VALUES (${row.save_id}, ${row.bot_thread_id}, ${row.created_at}, ${row.memory}, ${row.text},
      ${row.hindsight_bank}, ${JSON.stringify(row.destinations)})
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
    SELECT * FROM nuko_memory_saves WHERE bot_thread_id = ${bot}
    ORDER BY created_at DESC LIMIT ${CARD_LIMIT}
  `;

export interface QuestionRow {
  readonly question_id: string;
  readonly bot_thread_id: string;
  readonly created_at: string;
  readonly question: string;
  readonly options_json: string;
  readonly status: "open" | "answered";
  readonly answer_json: string | null;
  /** The answer being handed to the Bot; the one the card records, once it is sent. */
  readonly pending_answer_json: string | null;
  readonly answered_at: string | null;
}

export const insertQuestion = (
  sql: SqlClient.SqlClient,
  row: Pick<QuestionRow, "question_id" | "bot_thread_id" | "created_at" | "question"> & {
    readonly options: ReadonlyArray<NukoBotQuestionOption>;
  },
) =>
  sql`
    INSERT INTO nuko_bot_questions (question_id, bot_thread_id, created_at, question, options_json)
    VALUES (${row.question_id}, ${row.bot_thread_id}, ${row.created_at}, ${row.question},
      ${JSON.stringify(row.options)})
  `.pipe(Effect.asVoid);

export const findQuestion = (sql: SqlClient.SqlClient, questionId: string) =>
  sql<QuestionRow>`SELECT * FROM nuko_bot_questions WHERE question_id = ${questionId}`.pipe(
    Effect.map((rows) => rows[0] ?? null),
  );

/** Answers an open question once; false when it was already answered. */
export const answerQuestionRow = (
  sql: SqlClient.SqlClient,
  questionId: string,
  answer: NukoBotQuestionAnswer,
  at: string,
) =>
  sql<{ question_id: string }>`
    UPDATE nuko_bot_questions
    SET status = 'answered', answer_json = ${JSON.stringify(answer)}, answered_at = ${at}
    WHERE question_id = ${questionId} AND status = 'open'
    RETURNING question_id
  `.pipe(Effect.map((rows) => rows.length > 0));

/** Holds the answer being sent, or clears it (null) when the send never reached the Bot. */
export const setPendingAnswerRow = (
  sql: SqlClient.SqlClient,
  questionId: string,
  answer: NukoBotQuestionAnswer | null,
) =>
  sql`
    UPDATE nuko_bot_questions
    SET pending_answer_json = ${answer === null ? null : JSON.stringify(answer)}
    WHERE question_id = ${questionId} AND status = 'open'
  `.pipe(Effect.asVoid);

/** Every open question, which stays answerable however old, then the newest answered ones. */
export const listQuestions = (sql: SqlClient.SqlClient, bot: ThreadId) =>
  sql<QuestionRow>`
    SELECT * FROM nuko_bot_questions WHERE bot_thread_id = ${bot} AND status = 'open'
    UNION ALL
    SELECT * FROM (
      SELECT * FROM nuko_bot_questions WHERE bot_thread_id = ${bot} AND status = 'answered'
      ORDER BY answered_at DESC LIMIT ${CARD_LIMIT}
    )
  `;
