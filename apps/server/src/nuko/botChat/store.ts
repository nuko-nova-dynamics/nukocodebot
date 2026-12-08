import type {
  NukoBotQuestionAnswer,
  NukoBotQuestionOption,
  NukoInstructionsProposal,
  NukoMemorySave,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { nukoQuestionAnswerMessageId } from "./answerMessage.ts";
import type { NukoStoredAskSource } from "./askSource.ts";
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
  for (const [name, type] of QUESTION_COLUMNS) {
    if (!questionColumns.has(name))
      yield* sql.unsafe(`ALTER TABLE nuko_bot_questions ADD COLUMN ${name} ${type}`);
  }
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
] as const;

/**
 * Where Julio's answer to a card that relays a worker's question stands with that worker: `open`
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
 * One question card. The row is the only record of Julio's answer and of whether it still has to
 * reach the Bot: `answer_json`, `answer_source` and `delivery` are written by one statement.
 */
export interface QuestionRow {
  readonly question_id: string;
  readonly bot_thread_id: string;
  readonly created_at: string;
  readonly question: string;
  readonly options_json: string;
  readonly status: "open" | "answered" | "closed";
  readonly answer_json: string | null;
  readonly answered_at: string | null;
  /** The app Julio answered from; his message to the Bot carries it. */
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
  /** Julio pressed Send again: a held answer starts whatever ran before it. */
  readonly start_requested: number;
  /** Asked in a list-only turn (a nightly dream's wake): its notification only lists it. */
  readonly list_only: number;
  /** Julio may pick several options. */
  readonly multi_select: number;
  /** Who closed the card without an answer, when `status` is `'closed'`. */
  readonly closed_by: "julio" | "bot" | null;
  /** Short reason recorded when the Bot closed the card; null when dismissed by Julio. */
  readonly closed_reason: string | null;
  /** The worker question the card relays (`nukoAskSourceKey`); null for the Bot's own question. */
  readonly source_key: string | null;
  /** That question as `NukoStoredAskSource` JSON. */
  readonly source_json: string | null;
  readonly source_state: QuestionSourceState | null;
}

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
  },
) =>
  // One statement, so a card for a worker question another card still holds is never stored.
  sql<{ question_id: string }>`
    INSERT INTO nuko_bot_questions
      (question_id, bot_thread_id, created_at, question, options_json, asked_run_id, list_only,
        multi_select, source_key, source_json, source_state)
    SELECT ${row.question_id}, ${row.bot_thread_id}, ${row.created_at}, ${row.question},
      ${JSON.stringify(row.options)}, ${row.asked_run_id}, ${row.list_only}, ${row.multi_select},
      ${row.source_key}, ${row.source === null ? null : JSON.stringify(row.source)},
      ${row.source_key === null ? null : "open"}
    WHERE ${row.source_key} IS NULL OR NOT EXISTS (
      SELECT 1 FROM nuko_bot_questions
      WHERE source_key = ${row.source_key}
        AND status IN ('open', 'answered')
    )
    RETURNING question_id
  `.pipe(Effect.map((rows) => rows.length > 0));

/**
 * A card that already relays this worker question, from any Bot: open, or answered. An answered
 * card keeps the question even after its answer reached the worker, so a relay that read the
 * question before that cannot add a card after it.
 */
export const findQuestionForSource = (sql: SqlClient.SqlClient, sourceKey: string) =>
  sql<QuestionRow>`
    SELECT * FROM nuko_bot_questions
    WHERE source_key = ${sourceKey}
      AND status IN ('open', 'answered')
    ORDER BY created_at DESC LIMIT 1
  `.pipe(Effect.map((rows) => rows[0] ?? null));

/** Open cards that relay a worker question, to close when it is answered where it was asked. */
export const listOpenSourcedQuestions = (sql: SqlClient.SqlClient) =>
  sql<QuestionRow>`
    SELECT * FROM nuko_bot_questions
    WHERE status = 'open' AND source_key IS NOT NULL
    ORDER BY created_at ASC
  `;

/** Moves Julio's answer on with the worker; false when it was already moved. */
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
  sql<{ question_id: string; delivery_attempt: number }>`
    SELECT question_id, delivery_attempt FROM nuko_bot_questions
    WHERE bot_thread_id = ${bot} AND status = 'answered' AND delivery = 'delivered'
  `.pipe(
    Effect.map(
      (rows) =>
        new Set<string>(
          rows.map((row) => nukoQuestionAnswerMessageId(row.question_id, row.delivery_attempt)),
        ),
    ),
  );

/** The Bot's open card with this exact question and options, if it already asked it. */
export const findOpenQuestionLike = (
  sql: SqlClient.SqlClient,
  bot: ThreadId,
  question: string,
  options: ReadonlyArray<NukoBotQuestionOption>,
  multiSelect: boolean,
) =>
  sql<QuestionRow>`
    SELECT * FROM nuko_bot_questions
    WHERE bot_thread_id = ${bot} AND status = 'open' AND question = ${question}
      AND options_json = ${JSON.stringify(options)} AND multi_select = ${multiSelect ? 1 : 0}
    ORDER BY created_at DESC LIMIT 1
  `.pipe(Effect.map((rows) => rows[0] ?? null));

/** A card the chat does not draw is asked again from another turn: its result is looked for there. */
export const reaskQuestionRow = (sql: SqlClient.SqlClient, questionId: string, runId: string) =>
  sql`
    UPDATE nuko_bot_questions SET asked_run_id = ${runId}, anchor = NULL
    WHERE question_id = ${questionId} AND anchor = 'composer'
  `.pipe(Effect.asVoid);

/**
 * Julio's answer and the intent to deliver it, in one statement, once per card: false when the
 * card already had an answer.
 */
export const recordAnswerRow = (
  sql: SqlClient.SqlClient,
  questionId: string,
  answer: NukoBotQuestionAnswer,
  source: "web" | "mobile",
  at: string,
) =>
  sql<{ question_id: string }>`
    UPDATE nuko_bot_questions
    SET status = 'answered', answer_json = ${JSON.stringify(answer)}, answered_at = ${at},
      answer_source = ${source}, delivery = 'pending', delivery_attempt = 0, delivery_since = ${at},
      source_state = CASE WHEN source_key IS NULL THEN NULL ELSE 'pending' END
    WHERE question_id = ${questionId} AND status = 'open'
    RETURNING question_id
  `.pipe(Effect.map((rows) => rows.length > 0));

/**
 * Closes an open question card (or, when Julio dismisses, a failed-delivery card) without sending
 * a message to the Bot. Returns false when the card is already settled.
 */
export const closeQuestionRow = (
  sql: SqlClient.SqlClient,
  input: {
    readonly questionId: string;
    readonly by: "julio" | "bot";
    readonly reason: string | null;
    readonly at: string;
  },
) =>
  input.by === "julio"
    ? sql<{ question_id: string }>`
        UPDATE nuko_bot_questions
        SET status = 'closed', answer_json = NULL, answered_at = ${input.at},
          delivery = NULL, closed_by = 'julio', closed_reason = ${input.reason}
        WHERE question_id = ${input.questionId}
          AND (status = 'open' OR (status = 'answered' AND delivery = 'failed'))
        RETURNING question_id
      `.pipe(Effect.map((rows) => rows.length > 0))
    : sql<{ question_id: string }>`
        UPDATE nuko_bot_questions
        SET status = 'closed', answer_json = NULL, answered_at = ${input.at},
          delivery = NULL, closed_by = 'bot', closed_reason = ${input.reason}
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
  },
) =>
  sql<{ question_id: string }>`
    UPDATE nuko_bot_questions SET delivery = ${input.to}
    WHERE question_id = ${input.questionId} AND delivery_attempt = ${input.attempt}
      AND ${sql.in("delivery", input.from)}
    RETURNING question_id
  `.pipe(Effect.map((rows) => rows.length > 0));

/** Send again: a failed attempt waits anew, as itself or as the next attempt. */
export const rearmDeliveryRow = (
  sql: SqlClient.SqlClient,
  input: {
    readonly questionId: string;
    readonly attempt: number;
    readonly nextAttempt: number;
    readonly at: string;
  },
) =>
  sql<{ question_id: string }>`
    UPDATE nuko_bot_questions
    SET delivery = 'pending', delivery_attempt = ${input.nextAttempt}, delivery_since = ${input.at},
      start_requested = 1
    WHERE question_id = ${input.questionId} AND delivery_attempt = ${input.attempt}
      AND delivery = 'failed'
    RETURNING question_id
  `.pipe(Effect.map((rows) => rows.length > 0));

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
 * arrive, for example when Julio resumes the Bot's queue himself.
 */
export const listUndeliveredQuestions = (sql: SqlClient.SqlClient) =>
  sql<QuestionRow>`
    SELECT * FROM nuko_bot_questions
    WHERE status = 'answered' AND delivery IN ('pending', 'sent', 'failed')
    ORDER BY answered_at ASC
  `;

/** Cards whose place in the chat is not known yet, and live ones a rewind may have hidden. */
export const listUnanchoredQuestions = (sql: SqlClient.SqlClient) =>
  sql<QuestionRow>`
    SELECT * FROM nuko_bot_questions
    WHERE anchor IS NULL
      OR (anchor = 'timeline' AND (status = 'open' OR delivery IN ('pending', 'sent', 'failed')))
    ORDER BY created_at ASC
  `;

/** Per Bot, the cards that wait on Julio: open ones, and answers that did not reach the Bot. */
export const listQuestionsWaiting = (sql: SqlClient.SqlClient) =>
  sql<{ bot_thread_id: string; count: number; failed: number; since: string }>`
    SELECT bot_thread_id, COUNT(*) AS count,
      SUM(CASE WHEN delivery = 'failed' THEN 1 ELSE 0 END) AS failed,
      MIN(CASE WHEN status = 'open' THEN created_at ELSE answered_at END) AS since
    FROM nuko_bot_questions
    WHERE status = 'open' OR delivery = 'failed'
    GROUP BY bot_thread_id ORDER BY bot_thread_id
  `;

/** Per Bot, its newest open card. SQLite takes the bare columns from the row with MAX(). */
export const listNewestOpenQuestions = (sql: SqlClient.SqlClient) =>
  sql<{
    bot_thread_id: string;
    question_id: string;
    question: string;
    created_at: string;
    list_only: number;
  }>`
    SELECT bot_thread_id, question_id, question, MAX(created_at) AS created_at, list_only
    FROM nuko_bot_questions WHERE status = 'open' GROUP BY bot_thread_id
  `;

/** Per Bot, its newest failed-delivery card, so Needs you names and can dismiss it when no open card exists. */
export const listNewestFailedQuestions = (sql: SqlClient.SqlClient) =>
  sql<{ bot_thread_id: string; question_id: string; question: string; answered_at: string }>`
    SELECT bot_thread_id, question_id, question, MAX(answered_at) AS answered_at
    FROM nuko_bot_questions WHERE status = 'answered' AND delivery = 'failed'
    GROUP BY bot_thread_id
  `;

/** A Bot's open question cards, oldest first, for `t3_bot_memory_read`. */
export const listOpenQuestions = (sql: SqlClient.SqlClient, bot: ThreadId) =>
  sql<Pick<QuestionRow, "question_id" | "question" | "created_at">>`
    SELECT question_id, question, created_at FROM nuko_bot_questions
    WHERE bot_thread_id = ${bot} AND status = 'open'
    ORDER BY created_at ASC
  `;

/**
 * Every card that still needs Julio or the server (open, or answered and not delivered), then
 * the newest delivered or closed ones.
 */
export const listQuestions = (sql: SqlClient.SqlClient, bot: ThreadId) =>
  sql<QuestionRow>`
    SELECT * FROM nuko_bot_questions
    WHERE bot_thread_id = ${bot}
      AND (status = 'open' OR delivery IN ('pending', 'sent', 'failed'))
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
  `;
