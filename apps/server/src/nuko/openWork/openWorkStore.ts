import type { NukoOpenWorkOutcome } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { ensureReportedPullRequests } from "./reportedPullRequests.ts";

/**
 * One row per thread a Bot started or handed work to, on the Bot's home server. Nuko's own
 * table, created here rather than by a numbered migration, so upstream's next migration number
 * never collides with ours (as `nuko_routines`). A follow-up to the same thread is a new round of
 * its row, so each round's wakes fire once.
 */
const OPEN_WORK_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["last_read_at", "TEXT"],
  ["report_run_id", "TEXT"],
  ["closed_by", "TEXT"],
  ["ended_run_id", "TEXT"],
  ["merge_grant_json", "TEXT"],
  ["assignment_generation", "INTEGER NOT NULL DEFAULT 1"],
];

export const ensureOpenWorkTable = Effect.fn("OpenWorkStore.ensureTable")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_open_work (
      id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      environment_id TEXT NOT NULL DEFAULT '',
      thread_id TEXT NOT NULL,
      run_id TEXT,
      title TEXT NOT NULL,
      machine TEXT,
      by_julio INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL,
      outcome TEXT,
      close_reason TEXT,
      round INTEGER NOT NULL DEFAULT 1,
      started_at TEXT NOT NULL,
      changed_at TEXT NOT NULL,
      ended_at TEXT,
      last_activity_at TEXT NOT NULL,
      unreported_woken INTEGER NOT NULL DEFAULT 0,
      stalled_woken INTEGER NOT NULL DEFAULT 0,
      escalated_at TEXT,
      UNIQUE (bot_thread_id, environment_id, thread_id)
    )
  `;
  // Columns added after the table first shipped on a dev build.
  const present = new Set(
    (yield* sql<{ name: string }>`PRAGMA table_info(nuko_open_work)`).map((column) => column.name),
  );
  for (const [name, type] of OPEN_WORK_COLUMNS) {
    if (!present.has(name))
      yield* sql.unsafe(`ALTER TABLE nuko_open_work ADD COLUMN ${name} ${type}`);
  }
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_open_work_thread ON nuko_open_work (thread_id)`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_open_work_state ON nuko_open_work (state, changed_at)`;
  yield* ensureReportedPullRequests(sql);
});

/**
 * `reported` and `closed` are settled: the Bot owes nothing. The others are open; `ended` is
 * open until the Bot tells Julio the outcome and marks it, or closes it.
 */
/** `by_julio`: who asked for the work. Rows from before 2 existed hold only 0 and 1. */
export const OPEN_WORK_NOT_JULIO = 0;
export const OPEN_WORK_BY_JULIO = 1;
/** The attestation could not tell, so it may be Julio's request. */
export const OPEN_WORK_ORIGIN_UNKNOWN = 2;
export type OpenWorkOrigin =
  | typeof OPEN_WORK_NOT_JULIO
  | typeof OPEN_WORK_BY_JULIO
  | typeof OPEN_WORK_ORIGIN_UNKNOWN;

export type OpenWorkRowState = "running" | "needsInput" | "ended" | "reported" | "closed";

export interface OpenWorkRow {
  readonly id: string;
  readonly bot_thread_id: string;
  /** '' for the Bot's own machine. */
  readonly environment_id: string;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly title: string;
  readonly machine: string | null;
  readonly by_julio: OpenWorkOrigin;
  readonly state: OpenWorkRowState;
  readonly outcome: NukoOpenWorkOutcome | null;
  readonly close_reason: string | null;
  readonly closed_by: "bot" | "julio" | null;
  readonly round: number;
  readonly started_at: string;
  readonly changed_at: string;
  readonly ended_at: string | null;
  readonly last_activity_at: string;
  /** For a linked item: the last time its machine answered a read. */
  readonly last_read_at: string | null;
  /** The Bot's run that marked it reported; it settles when that run ends. */
  readonly report_run_id: string | null;
  readonly unreported_woken: number;
  readonly stalled_woken: number;
  readonly escalated_at: string | null;
  /**
   * The run the worker was last seen to end at, which can be later than `run_id`. Work after it
   * is what puts an ended item back to running. Null on rows from before it existed.
   */
  readonly ended_run_id: string | null;
  /** Server-attested LineageTaskGrant JSON captured when Julio initiated or followed up the task. */
  readonly merge_grant_json: string | null;
  /** Incremented only on fresh assignments, so old PR bindings never inherit a later task's grant. */
  readonly assignment_generation: number;
}

const OPEN: ReadonlyArray<string> = ["running", "needsInput", "ended"];

/** What a transition expects of the row, so a late or stale caller changes nothing. */
export interface Expect {
  readonly states: ReadonlyArray<OpenWorkRowState>;
  /** The round the caller read: a follow-up since then makes the write a no-op. */
  readonly round: number;
  /** The run the caller saw, when it saw one: the row must still be on it. */
  readonly runId?: string | null;
  /** For settling a pending mark: the run that marked it. */
  readonly reportRunId?: string;
}

/** What a caller read of a row, for an `Expect` that holds it to that. */
export const expectRead = (
  row: Pick<OpenWorkRow, "state" | "round">,
  extra: Omit<Expect, "states" | "round"> = {},
): Expect => ({ states: [row.state], round: row.round, ...extra });

export const makeOpenWorkStore = (sql: SqlClient.SqlClient) => {
  const byKey = (botThreadId: string, environmentId: string, threadId: string) =>
    sql<OpenWorkRow>`
      SELECT * FROM nuko_open_work
      WHERE bot_thread_id = ${botThreadId} AND environment_id = ${environmentId}
        AND thread_id = ${threadId}
    `.pipe(Effect.map((rows) => rows[0]));

  /**
   * An assignment (a launch, a delegated task, a hand-off) starts an item, or a new round of a
   * settled one. A follow-up only starts a new round of an item that is still open.
   */
  /**
   * Starts the next round of `existing`, only if the row is still as it was read. False when
   * something changed it meanwhile.
   */
  const reopen = Effect.fn("OpenWorkStore.reopen")(function* (
    existing: Pick<OpenWorkRow, "id" | "state" | "round" | "merge_grant_json">,
    input: {
      readonly runId: string | null;
      readonly machine: string | null;
      /** Null keeps the item's origin, as a follow-up does. */
      readonly byJulio: OpenWorkOrigin | null;
      /** Undefined keeps existing grant; null clears; string replaces. */
      readonly mergeGrantJson?: string | null | undefined;
      /** True on fresh assignments; increments assignment_generation so prior PR bindings detach. */
      readonly nextGeneration?: boolean | undefined;
      readonly at: string;
    },
  ) {
    const updateGrant = input.mergeGrantJson !== undefined ? 1 : 0;
    const grantValue = input.mergeGrantJson ?? null;
    const bumpGeneration = input.nextGeneration === true ? 1 : 0;
    const rows = yield* sql<{ id: string }>`
      UPDATE nuko_open_work SET
        run_id = ${input.runId}, machine = COALESCE(${input.machine}, machine),
        by_julio = COALESCE(${input.byJulio}, by_julio),
        merge_grant_json = CASE WHEN ${updateGrant} = 1 THEN ${grantValue} ELSE merge_grant_json END,
        assignment_generation = assignment_generation + ${bumpGeneration},
        state = 'running', outcome = NULL,
        close_reason = NULL, closed_by = NULL, report_run_id = NULL, round = round + 1,
        changed_at = ${input.at}, ended_at = NULL, last_activity_at = ${input.at},
        last_read_at = NULL, unreported_woken = 0, stalled_woken = 0, escalated_at = NULL,
        ended_run_id = NULL
      WHERE id = ${existing.id} AND round = ${existing.round} AND state = ${existing.state}
        AND merge_grant_json IS ${existing.merge_grant_json}
      RETURNING id
    `;
    return rows.length > 0;
  });

  const updateSameRunGrant = Effect.fn("OpenWorkStore.updateSameRunGrant")(function* (
    existing: Pick<OpenWorkRow, "id" | "round" | "merge_grant_json">,
    nextGrantJson: string | null,
    byJulio: OpenWorkOrigin | null,
  ) {
    const rows = yield* sql<{ id: string }>`
      UPDATE nuko_open_work SET
        merge_grant_json = ${nextGrantJson},
        by_julio = COALESCE(${byJulio}, by_julio)
      WHERE id = ${existing.id} AND round = ${existing.round}
        AND merge_grant_json IS ${existing.merge_grant_json}
      RETURNING id
    `;
    return rows.length > 0;
  });

  /**
   * An assignment (a launch, a delegated task, a hand-off) starts an item, or a new round of a
   * settled one. A follow-up only starts a new round of an item that is still open.
   */
  const open = Effect.fn("OpenWorkStore.open")(function* (
    input: {
      readonly id: string;
      readonly botThreadId: string;
      readonly environmentId: string;
      readonly threadId: string;
      readonly runId: string | null;
      readonly title: string;
      readonly machine: string | null;
      readonly byJulio: OpenWorkOrigin;
      readonly mergeGrantJson?: string | null | undefined;
      /** Reconciles the existing stored grant inside the CAS retry loop on follow-ups. */
      readonly reconcileGrant?: ((existingJson: string | null) => string | null | undefined) | undefined;
      readonly at: string;
    },
    kind: "assignment" | "followUp",
  ) {
    // A write that lost a race reads the row again, so it decides on what is there now.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existing = yield* byKey(input.botThreadId, input.environmentId, input.threadId);
      if (existing === undefined) {
        if (kind === "followUp") return false;
        const rows = yield* sql<{ id: string }>`
          INSERT INTO nuko_open_work (
            id, bot_thread_id, environment_id, thread_id, run_id, title, machine, by_julio,
            merge_grant_json, assignment_generation, state, round, started_at, changed_at, last_activity_at
          ) VALUES (
            ${input.id}, ${input.botThreadId}, ${input.environmentId}, ${input.threadId},
            ${input.runId}, ${input.title}, ${input.machine}, ${input.byJulio},
            ${input.mergeGrantJson ?? null}, 1, 'running', 1, ${input.at}, ${input.at}, ${input.at}
          )
          ON CONFLICT (bot_thread_id, environment_id, thread_id) DO NOTHING
          RETURNING id
        `;
        if (rows.length > 0) return true;
        continue;
      }
      // Same run again (e.g. a follow-up steering the running worker, including during its first
      // run): keep the round as-is, but still reconcile any newer Julio merge grant or hold.
      if (input.runId !== null && existing.run_id === input.runId) {
        if (input.reconcileGrant !== undefined) {
          const nextGrant = input.reconcileGrant(existing.merge_grant_json);
          if (nextGrant !== undefined && nextGrant !== existing.merge_grant_json) {
            const byJulio = input.byJulio === OPEN_WORK_BY_JULIO ? input.byJulio : null;
            if (yield* updateSameRunGrant(existing, nextGrant, byJulio)) return false;
            continue;
          }
        }
        return false;
      }
      if (kind === "followUp" && !OPEN.includes(existing.state)) {
        // Even after an item settled (reported/closed), reconcile any newer Julio hold/grant on
        // the same assignment generation so canonical PR bindings see post-report holds.
        if (input.reconcileGrant !== undefined) {
          const nextGrant = input.reconcileGrant(existing.merge_grant_json);
          if (nextGrant !== undefined && nextGrant !== existing.merge_grant_json) {
            const byJulio = input.byJulio === OPEN_WORK_BY_JULIO ? input.byJulio : null;
            if (yield* updateSameRunGrant(existing, nextGrant, byJulio)) return false;
            continue;
          }
        }
        return false;
      }
      // A follow-up keeps who asked for the work; Julio's own follow-up makes it his.
      const byJulio =
        kind === "assignment" || input.byJulio === OPEN_WORK_BY_JULIO ? input.byJulio : null;
      const mergeGrantJson =
        kind === "assignment"
          ? (input.mergeGrantJson ?? null)
          : input.reconcileGrant !== undefined
            ? input.reconcileGrant(existing.merge_grant_json)
            : input.mergeGrantJson !== undefined && input.mergeGrantJson !== null
              ? input.mergeGrantJson
              : undefined;
      if (
        yield* reopen(existing, {
          ...input,
          byJulio,
          mergeGrantJson,
          nextGeneration: kind === "assignment",
        })
      )
        return true;
    }
    return false;
  });

  /** Moves a row only if it is still as the caller saw it. True when it moved. */
  const transition = Effect.fn("OpenWorkStore.transition")(function* (
    id: string,
    expect: Expect,
    to: OpenWorkRowState,
    at: string,
    extra: {
      readonly outcome?: NukoOpenWorkOutcome;
      readonly reason?: string;
      readonly closedBy?: "bot" | "julio";
      /** For a move to `ended`: the run it ended at, when not the item's own run. */
      readonly endedRunId?: string;
      /** Refresh `last_activity_at` atomically with the transition (e.g. resuming from `needsInput`). */
      readonly touchActivity?: boolean;
    } = {},
  ) {
    const states = expect.states.join(",");
    const guardRun = expect.runId === undefined ? 0 : 1;
    const guardReport = expect.reportRunId === undefined ? 0 : 1;
    const touchActivity = extra.touchActivity === true ? 1 : 0;
    const rows = yield* sql<{ id: string }>`
      UPDATE nuko_open_work SET
        state = ${to}, changed_at = ${at},
        outcome = COALESCE(${extra.outcome ?? null}, outcome),
        close_reason = ${extra.reason ?? null},
        closed_by = ${extra.closedBy ?? null},
        report_run_id = NULL,
        last_activity_at = CASE WHEN ${touchActivity} = 1 AND last_activity_at < ${at}
          THEN ${at} ELSE last_activity_at END,
        stalled_woken = CASE WHEN ${touchActivity} = 1 AND last_activity_at < ${at} AND stalled_woken = 2
          THEN 0 ELSE stalled_woken END,
        ended_at = CASE WHEN ${to} = 'ended' THEN ${at} ELSE ended_at END,
        ended_run_id = CASE WHEN ${to} = 'ended'
          THEN COALESCE(${extra.endedRunId ?? null}, run_id) ELSE ended_run_id END
      WHERE id = ${id} AND round = ${expect.round}
        AND instr(',' || ${states} || ',', ',' || state || ',') > 0
        AND (${guardRun} = 0 OR run_id IS ${expect.runId ?? null})
        AND (${guardReport} = 0 OR report_run_id = ${expect.reportRunId ?? null})
      RETURNING id
    `;
    return rows.length > 0;
  });

  /**
   * Moves an item to the restart continuation of its run, or puts an ended item whose worker
   * kept working back to running on the same run, as a new round of the same work.
   */
  const followRun = Effect.fn("OpenWorkStore.followRun")(function* (
    row: Pick<OpenWorkRow, "id" | "state" | "round" | "run_id">,
    runId: string | null,
    at: string,
  ) {
    const rows = yield* sql<{ id: string }>`
      UPDATE nuko_open_work SET
        run_id = ${runId}, state = 'running', outcome = NULL, report_run_id = NULL,
        round = round + 1, changed_at = ${at}, ended_at = NULL, last_activity_at = ${at},
        unreported_woken = 0, stalled_woken = 0, escalated_at = NULL
      WHERE id = ${row.id} AND round = ${row.round} AND state = ${row.state}
        AND run_id IS ${row.run_id}
      RETURNING id
    `;
    return rows.length > 0;
  });

  return {
    open,
    reopen,
    followRun,
    byKey,
    byBotAndThread: (botThreadId: string, threadId: string) =>
      sql<OpenWorkRow>`
        SELECT * FROM nuko_open_work
        WHERE bot_thread_id = ${botThreadId} AND thread_id = ${threadId}
        ORDER BY changed_at DESC
      `,
    byBotAndPullRequestUrl: (botThreadId: string, pullRequestUrl: string) =>
      sql<OpenWorkRow & { readonly pr_generation_matches: number }>`
        SELECT w.*,
          CASE WHEN pr.assignment_generation IS NOT NULL
                AND pr.assignment_generation = w.assignment_generation THEN 1 ELSE 0 END AS pr_generation_matches
        FROM nuko_open_work w
        JOIN nuko_open_work_pull_requests pr ON pr.item_id = w.id
        WHERE w.bot_thread_id = ${botThreadId}
          AND json_extract(pr.link_identity, '$[3]') = ${pullRequestUrl}
        ORDER BY pr.linked_at DESC
        LIMIT 5
      `,
    transition,
    forThread: (environmentId: string, threadId: string) =>
      sql<OpenWorkRow>`
        SELECT * FROM nuko_open_work
        WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
          AND state IN ('running', 'needsInput', 'ended')
      `,
    byId: (id: string) =>
      sql<OpenWorkRow>`SELECT * FROM nuko_open_work WHERE id = ${id}`.pipe(
        Effect.map((rows) => rows[0]),
      ),
    openForBot: (botThreadId: string) =>
      sql<OpenWorkRow>`
        SELECT * FROM nuko_open_work
        WHERE bot_thread_id = ${botThreadId} AND state IN ('running', 'needsInput', 'ended')
        ORDER BY changed_at DESC
      `,
    closedForBot: (botThreadId: string, since: string, limit: number) =>
      sql<OpenWorkRow>`
        SELECT * FROM nuko_open_work
        WHERE bot_thread_id = ${botThreadId} AND state = 'closed' AND changed_at >= ${since}
        ORDER BY changed_at DESC LIMIT ${limit}
      `,
    allOpen: sql<OpenWorkRow>`
      SELECT * FROM nuko_open_work WHERE state IN ('running', 'needsInput', 'ended')
    `,
    /** Linked items that ended with a completed turn and are not yet reported. */
    endedLinked: sql<OpenWorkRow>`
      SELECT * FROM nuko_open_work
      WHERE state = 'ended' AND outcome = 'completed' AND environment_id <> ''
    `,
    /** Linked items whose worker is still followed: each must have a watch. */
    liveLinked: sql<OpenWorkRow>`
      SELECT * FROM nuko_open_work
      WHERE state IN ('running', 'needsInput') AND environment_id <> ''
    `,
    setTitle: (id: string, title: string) =>
      sql`UPDATE nuko_open_work SET title = ${title} WHERE id = ${id} AND title <> ${title}`,
    touch: (id: string, at: string) =>
      sql`
        UPDATE nuko_open_work
        SET last_activity_at = ${at},
            stalled_woken = CASE WHEN stalled_woken = 2 THEN 0 ELSE stalled_woken END
        WHERE id = ${id} AND last_activity_at < ${at}
      `,
    touchRead: (id: string, runId: string | null, at: string) =>
      sql`
        UPDATE nuko_open_work SET last_read_at = ${at}
        WHERE id = ${id} AND run_id IS ${runId}
          AND (last_read_at IS NULL OR last_read_at < ${at})
      `,
    /** The Bot marked an ended item reported in run `runId`; it settles when that run ends. */
    markReportPending: (id: string, round: number, runId: string) =>
      sql<{ id: string }>`
        UPDATE nuko_open_work SET report_run_id = ${runId}
        WHERE id = ${id} AND round = ${round} AND state = 'ended'
        RETURNING id
      `.pipe(Effect.map((rows) => rows.length > 0)),
    pendingReports: (botThreadId: string, runId: string) =>
      sql<OpenWorkRow>`
        SELECT * FROM nuko_open_work
        WHERE bot_thread_id = ${botThreadId} AND state = 'ended' AND report_run_id = ${runId}
      `,
    clearReportPending: (id: string, runId: string) =>
      sql`
        UPDATE nuko_open_work SET report_run_id = NULL
        WHERE id = ${id} AND report_run_id = ${runId}
      `,
    markWoken: (id: string, round: number, kind: "unreported" | "stalled") =>
      kind === "unreported"
        ? sql`UPDATE nuko_open_work SET unreported_woken = 1 WHERE id = ${id} AND round = ${round}`
        : sql`UPDATE nuko_open_work SET stalled_woken = 1 WHERE id = ${id} AND round = ${round}`,
    /**
     * Marks an active-run stall already alerted (`2`) without suppressing a later unreachable notice (`1`).
     * When `expectedRunId` / `maxActivityAt` are provided, guards the write so a late delivery after
     * the worker resumed or moved to a new run cannot poison the resumed activity.
     */
    markActiveStallAlerted: (
      id: string,
      round: number,
      guard?: {
        readonly expectedRunId?: string | null | undefined;
        readonly maxActivityAt?: string | undefined;
      },
    ) => {
      const checkRun = guard?.expectedRunId != null ? 1 : 0;
      const expectedRunId = guard?.expectedRunId ?? null;
      const checkActivity = guard?.maxActivityAt !== undefined ? 1 : 0;
      const maxActivityAt = guard?.maxActivityAt ?? "";
      return sql`
        UPDATE nuko_open_work SET stalled_woken = 2
        WHERE id = ${id} AND round = ${round} AND state = 'running' AND stalled_woken = 0
          AND (${checkRun} = 0 OR run_id IS NULL OR run_id = ${expectedRunId})
          AND (${checkActivity} = 0 OR last_activity_at <= ${maxActivityAt})
      `;
    },
    markEscalated: (id: string, round: number, at: string) =>
      sql<{ id: string }>`
        UPDATE nuko_open_work SET escalated_at = ${at}
        WHERE id = ${id} AND round = ${round} AND state = 'ended' AND escalated_at IS NULL
        RETURNING id
      `.pipe(Effect.map((rows) => rows.length > 0)),
    /** Settled items older than `before`, and beyond the newest `keep` per Bot, go. */
    prune: (before: string, keep: number) =>
      sql`
        DELETE FROM nuko_open_work
        WHERE state IN ('reported', 'closed') AND (
          changed_at < ${before} OR id IN (
            SELECT id FROM (
              SELECT id, ROW_NUMBER() OVER (
                PARTITION BY bot_thread_id ORDER BY changed_at DESC
              ) AS position
              FROM nuko_open_work WHERE state IN ('reported', 'closed')
            ) WHERE position > ${keep}
          )
        )
      `,
    forgetBot: (botThreadId: string) =>
      sql`DELETE FROM nuko_open_work WHERE bot_thread_id = ${botThreadId}`,
  };
};

export type OpenWorkStore = ReturnType<typeof makeOpenWorkStore>;
