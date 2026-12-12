import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const MAX_PENDING_PROPOSALS_PER_BOT = 5;

export type ProposalState = "pending" | "accepted" | "dismissed" | "withdrawn";

export interface BotProposalRecord {
  readonly proposalId: string;
  readonly botThreadId: ThreadId;
  readonly dedupKey: string;
  readonly title: string;
  readonly rationale: string;
  readonly proposedAction: string;
  readonly state: ProposalState;
  readonly createdAt: string;
  readonly decidedAt: string | null;
  readonly decidedBy: "julio" | null;
}

interface ProposalRow {
  readonly proposal_id: string;
  readonly bot_thread_id: string;
  readonly dedup_key: string;
  readonly title: string;
  readonly rationale: string;
  readonly proposed_action: string;
  readonly state: string;
  readonly created_at: string;
  readonly decided_at: string | null;
  readonly decided_by: string | null;
}

const fromRow = (row: ProposalRow): BotProposalRecord => ({
  proposalId: row.proposal_id,
  botThreadId: ThreadId.make(row.bot_thread_id),
  dedupKey: row.dedup_key,
  title: row.title,
  rationale: row.rationale,
  proposedAction: row.proposed_action,
  state:
    row.state === "accepted" || row.state === "dismissed" || row.state === "withdrawn"
      ? row.state
      : "pending",
  createdAt: row.created_at,
  decidedAt: row.decided_at,
  decidedBy: row.decided_by === "julio" ? "julio" : null,
});

export const ensureProposalsTable = Effect.fn("NukoProposals.ensureTable")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_bot_proposals (
      proposal_id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      dedup_key TEXT NOT NULL,
      title TEXT NOT NULL,
      rationale TEXT NOT NULL,
      proposed_action TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      decided_at TEXT,
      decided_by TEXT,
      wake_state TEXT
    )
  `;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(nuko_bot_proposals)`;
  if (!columns.some((col) => col.name === "wake_state")) {
    yield* sql`ALTER TABLE nuko_bot_proposals ADD COLUMN wake_state TEXT`;
  }
  // Partial unique index enforces dedup across pending/accepted/dismissed while letting withdrawn keys be re-proposed.
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS nuko_bot_proposals_active_dedup_idx
    ON nuko_bot_proposals (bot_thread_id, dedup_key)
    WHERE state != 'withdrawn'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_bot_proposals_bot_state_idx
    ON nuko_bot_proposals (bot_thread_id, state, created_at)
  `;
  // The exact-card read is inside the insert transaction; unrelated history must not
  // hold the writer. Index only the owner's terminal decisions, not pending proposals.
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_bot_proposals_owner_content_idx
    ON nuko_bot_proposals (bot_thread_id, title, rationale, proposed_action, state)
    WHERE state IN ('accepted', 'dismissed') AND decided_by = 'julio' AND decided_at IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_bot_proposals_wake_pending_idx
    ON nuko_bot_proposals (decided_at)
    WHERE state = 'accepted' AND wake_state = 'pending'
  `;
});

export type ProposalInsertResult =
  | { readonly _tag: "inserted" }
  | { readonly _tag: "already_pending"; readonly proposalId: string }
  | { readonly _tag: "dismissed" }
  | { readonly _tag: "same_dismissed_proposal" }
  | { readonly _tag: "duplicate"; readonly state: ProposalState }
  | { readonly _tag: "cap_reached" };

/** Probe only the exact card identity. Accepted sorts first, so conflicting history is ambiguous. */
export const priorOwnerDecision = (
  sql: SqlClient.SqlClient,
  input: Pick<BotProposalRecord, "botThreadId" | "title" | "rationale" | "proposedAction">,
) =>
  sql<{ readonly state: "accepted" | "dismissed" }>`
    SELECT state FROM nuko_bot_proposals
    WHERE bot_thread_id = ${input.botThreadId}
      AND state IN ('accepted', 'dismissed')
      AND decided_by = 'julio' AND decided_at IS NOT NULL
      AND title = ${input.title} AND rationale = ${input.rationale}
      AND proposed_action = ${input.proposedAction}
    ORDER BY state ASC
    LIMIT 1
  `;

export const insertProposalIfAllowed = (
  sql: SqlClient.SqlClient,
  input: {
    readonly proposalId: string;
    readonly botThreadId: ThreadId;
    readonly dedupKey: string;
    readonly title: string;
    readonly rationale: string;
    readonly proposedAction: string;
    readonly canMatchFullContent: boolean;
    readonly createdAt: string;
  },
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const existing = yield* sql<{ readonly proposal_id: string; readonly state: string }>`
        SELECT proposal_id, state FROM nuko_bot_proposals
        WHERE bot_thread_id = ${input.botThreadId}
          AND dedup_key = ${input.dedupKey}
          AND state != 'withdrawn'
        LIMIT 1
      `;
      if (existing[0] !== undefined) {
        if (existing[0].state === "dismissed") return { _tag: "dismissed" } as ProposalInsertResult;
        if (existing[0].state === "pending") {
          return {
            _tag: "already_pending",
            proposalId: existing[0].proposal_id,
          } as ProposalInsertResult;
        }
        return {
          _tag: "duplicate",
          state: existing[0].state === "accepted" ? "accepted" : "pending",
        } as ProposalInsertResult;
      }
      if (input.canMatchFullContent) {
        const [prior] = yield* priorOwnerDecision(sql, input);
        if (prior?.state === "dismissed") {
          return { _tag: "same_dismissed_proposal" } as ProposalInsertResult;
        }
      }
      const [countRow] = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM nuko_bot_proposals
        WHERE bot_thread_id = ${input.botThreadId} AND state = 'pending'
      `;
      if ((countRow?.count ?? 0) >= MAX_PENDING_PROPOSALS_PER_BOT) {
        return { _tag: "cap_reached" } as ProposalInsertResult;
      }
      yield* sql`
        INSERT INTO nuko_bot_proposals (
          proposal_id, bot_thread_id, dedup_key, title, rationale, proposed_action,
          state, created_at, decided_at, decided_by
        ) VALUES (
          ${input.proposalId},
          ${input.botThreadId},
          ${input.dedupKey},
          ${input.title},
          ${input.rationale},
          ${input.proposedAction},
          'pending',
          ${input.createdAt},
          NULL,
          NULL
        )
      `;
      return { _tag: "inserted" } as ProposalInsertResult;
    }),
  );

const DECIDED_LIST_LIMIT = 45;

export const listBotProposalsPage = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  includeDecided: boolean,
) =>
  includeDecided
    ? sql<ProposalRow>`
        SELECT * FROM nuko_bot_proposals
        WHERE bot_thread_id = ${botThreadId}
        ORDER BY
          CASE WHEN state = 'pending' THEN 0 ELSE 1 END ASC,
          COALESCE(decided_at, created_at) DESC,
          rowid DESC
        LIMIT ${DECIDED_LIST_LIMIT + 1}
      `.pipe(
        Effect.map((rows) => ({
          proposals: rows.slice(0, DECIDED_LIST_LIMIT).map(fromRow),
          truncated: rows.length > DECIDED_LIST_LIMIT,
        })),
      )
    : sql<ProposalRow>`
        SELECT * FROM nuko_bot_proposals
        WHERE bot_thread_id = ${botThreadId} AND state = 'pending'
        ORDER BY created_at ASC
      `.pipe(
        Effect.map((rows) => ({
          proposals: rows.map(fromRow),
          truncated: false,
        })),
      );

export const listBotProposals = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  includeDecided: boolean,
) =>
  listBotProposalsPage(sql, botThreadId, includeDecided).pipe(Effect.map((page) => page.proposals));

export const findBotProposal = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  proposalId: string,
) =>
  sql<ProposalRow>`
    SELECT * FROM nuko_bot_proposals
    WHERE bot_thread_id = ${botThreadId}
      AND proposal_id = ${proposalId}
    LIMIT 1
  `.pipe(Effect.map((rows) => (rows[0] === undefined ? null : fromRow(rows[0]))));

export const decideBotProposal = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  proposalId: string,
  decision: "accepted" | "dismissed",
  atIso: string,
) =>
  sql<ProposalRow>`
    UPDATE nuko_bot_proposals
    SET
      state = ${decision},
      decided_at = ${atIso},
      decided_by = 'julio',
      wake_state = ${decision === "accepted" ? "pending" : null}
    WHERE bot_thread_id = ${botThreadId}
      AND proposal_id = ${proposalId}
      AND state = 'pending'
    RETURNING *
  `.pipe(Effect.map((rows) => (rows[0] === undefined ? null : fromRow(rows[0]))));

/** Every Bot's pending proposals, oldest first, for Needs you. */
export const listPendingProposalsWaiting = (sql: SqlClient.SqlClient) =>
  sql<{ bot_thread_id: string; proposal_id: string; created_at: string }>`
    SELECT bot_thread_id, proposal_id, created_at FROM nuko_bot_proposals
    WHERE state = 'pending' ORDER BY created_at ASC, proposal_id ASC
  `;

export const listProposalsPendingWake = (sql: SqlClient.SqlClient) =>
  sql<ProposalRow>`
    SELECT * FROM nuko_bot_proposals
    WHERE state = 'accepted' AND wake_state = 'pending'
    ORDER BY decided_at ASC, rowid ASC
  `.pipe(Effect.map((rows) => rows.map(fromRow)));

export const finishProposalWake = (
  sql: SqlClient.SqlClient,
  proposalId: string,
  outcome: "sent" | "dropped",
) =>
  sql`
    UPDATE nuko_bot_proposals
    SET wake_state = ${outcome}
    WHERE proposal_id = ${proposalId} AND wake_state = 'pending'
  `.pipe(Effect.asVoid);

export const withdrawPendingBotProposal = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  proposalId: string,
  atIso: string,
) =>
  sql<{ readonly proposal_id: string }>`
    UPDATE nuko_bot_proposals
    SET
      state = 'withdrawn',
      decided_at = ${atIso},
      decided_by = NULL
    WHERE bot_thread_id = ${botThreadId}
      AND proposal_id = ${proposalId}
      AND state = 'pending'
    RETURNING proposal_id
  `.pipe(Effect.map((rows) => rows.length > 0));
