import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { type NukoOpenWorkOutcome, nukoOpenWorkTitle } from "@t3tools/contracts/nuko/openWork";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { ensureReportedPullRequests, ON_CURRENT_LATER_JOB } from "./reportedPullRequests.ts";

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
  ["task_body", "TEXT"],
  ["task_labels_json", "TEXT"],
  ["task_needs_json", "TEXT"],
  ["task_for", "TEXT"],
  ["task_owner", "TEXT"],
  ["claim_epoch", "INTEGER NOT NULL DEFAULT 0"],
  ["claim_token", "TEXT"],
  ["lease_until", "TEXT"],
  ["claimed_by", "TEXT"],
  ["claimed_machine", "TEXT"],
  ["block_kind", "TEXT"],
  ["block_reason", "TEXT"],
  ["task_result", "TEXT"],
  ["launch_owner_run", "TEXT"],
  ["came_from_json", "TEXT"],
  ["ordered_run_id", "TEXT"],
  ["origin_since", "TEXT"],
  ["job_by_owner", "INTEGER"],
  ["job_grant_json", "TEXT"],
  ["job_since", "TEXT"],
  ["words_since_ms", "INTEGER"],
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
      by_owner INTEGER NOT NULL DEFAULT 0,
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
  // Tables from before the owner setting name the owner's column and value after the first owner.
  if (present.has("by_julio"))
    yield* sql`ALTER TABLE nuko_open_work RENAME COLUMN by_julio TO by_owner`;
  if (present.has("closed_by"))
    yield* sql`UPDATE nuko_open_work SET closed_by = 'owner' WHERE closed_by = 'julio'`;
  for (const [name, type] of OPEN_WORK_COLUMNS) {
    if (!present.has(name))
      yield* sql.unsafe(`ALTER TABLE nuko_open_work ADD COLUMN ${name} ${type}`);
  }
  yield* sql`
    UPDATE nuko_open_work SET merge_grant_json = json_set(merge_grant_json, '$.grantedBy', 'owner')
    WHERE json_valid(merge_grant_json) AND json_extract(merge_grant_json, '$.grantedBy') = 'julio'
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_open_work_thread ON nuko_open_work (thread_id)`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_open_work_state ON nuko_open_work (state, changed_at)`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_open_work_task_queue ON nuko_open_work (state, started_at)`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_open_work_needs (
      task_id TEXT NOT NULL REFERENCES nuko_open_work(id) ON DELETE CASCADE,
      needs_id TEXT NOT NULL REFERENCES nuko_open_work(id) ON DELETE CASCADE,
      PRIMARY KEY (task_id, needs_id)
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_open_work_needs_by_dep ON nuko_open_work_needs (needs_id)`;
  yield* ensureReportedPullRequests(sql);
});

/**
 * `reported` and `closed` are settled: the Bot owes nothing. The others are open; `ended` is
 * open until the Bot tells the owner the outcome and marks it, or closes it.
 */
/** `by_owner`: who asked for the work. Rows from before 2 existed hold only 0 and 1. */
export const OPEN_WORK_NOT_OWNER = 0;
export const OPEN_WORK_BY_OWNER = 1;
/** The attestation could not tell, so it may be the owner's request. */
export const OPEN_WORK_ORIGIN_UNKNOWN = 2;
export type OpenWorkOrigin =
  | typeof OPEN_WORK_NOT_OWNER
  | typeof OPEN_WORK_BY_OWNER
  | typeof OPEN_WORK_ORIGIN_UNKNOWN;

export type OpenWorkLegacyRowState = "running" | "needsInput" | "ended" | "reported" | "closed";
export type OpenWorkTaskState =
  | "waiting"
  | "ready"
  | "claimed"
  | "blocked"
  | "completed"
  | "failed"
  | "canceled";
export type OpenWorkRowState = OpenWorkLegacyRowState | OpenWorkTaskState | "unlinked";

const OPEN_WORK_TASK_LEASE_DEFAULT_SECONDS = 900;
export const OPEN_WORK_TASK_LEASE_MIN_SECONDS = 30;
export const OPEN_WORK_TASK_LEASE_MAX_SECONDS = 3600;
export const OPEN_WORK_TASK_NEEDS_MAX = 64;
export const OPEN_WORK_TASK_BATCH_MAX = 100;
export const OPEN_WORK_TASK_FROM_MAX = 32;
const OPEN_WORK_TASK_NEEDS_WALK_MAX = 500;
const TASK_HOLD_KIND_RE = /^[a-z0-9_.-]{1,64}$/u;
const TASK_PROFILE_RE = /^[a-z][a-z0-9-]{0,31}$/u;

export type OpenWorkTaskErrorCode =
  | "claim_lost"
  | "task_waiting"
  | "task_blocked"
  | "task_claimed"
  | "task_finished"
  | "task_assigned"
  | "task_not_owned"
  | "task_not_trusted"
  | "invalid_needs"
  | "not_a_task"
  | "invalid_lease"
  | "invalid_kind"
  | "invalid_from";

export type OpenWorkTaskResult<A> =
  | ({ readonly ok: true } & A)
  | { readonly ok: false; readonly code: OpenWorkTaskErrorCode; readonly message: string };

export interface OpenWorkTaskView {
  readonly id: string;
  readonly botThreadId: string;
  readonly owner: string;
  readonly title: string;
  readonly text: string;
  readonly state: OpenWorkTaskState;
  readonly labels: Readonly<Record<string, string>>;
  readonly needs: ReadonlyArray<string>;
  readonly for: string | null;
  readonly epoch: number;
  readonly claimedBy: string | null;
  readonly claimedMachine: string | null;
  readonly leaseUntil: string | null;
  readonly blockKind: string | null;
  readonly blockReason: string | null;
  readonly result: string | null;
  readonly closeReason: string | null;
  readonly createdAt: string;
  readonly changedAt: string;
  readonly endedAt: string | null;
}

export interface OpenWorkTaskClaim {
  readonly epoch: number;
  readonly token: string;
  readonly until: string;
}

export interface OpenWorkTaskCreateSpec {
  readonly id: string;
  readonly key?: string | undefined;
  readonly title?: string | undefined;
  readonly text: string;
  readonly labels?: Readonly<Record<string, string>> | undefined;
  readonly needs?: ReadonlyArray<string> | undefined;
  readonly for?: string | null | undefined;
}

export interface OpenWorkRow {
  readonly id: string;
  readonly bot_thread_id: string;
  /** '' for the Bot's own machine. */
  readonly environment_id: string;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly title: string;
  readonly machine: string | null;
  readonly by_owner: OpenWorkOrigin;
  readonly state: OpenWorkRowState;
  readonly outcome: NukoOpenWorkOutcome | null;
  readonly close_reason: string | null;
  readonly closed_by: "bot" | "owner" | null;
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
  /** Server-attested LineageTaskGrant JSON captured when the owner initiated or followed up the task. */
  readonly merge_grant_json: string | null;
  /** Incremented only on fresh assignments, so old PR bindings never inherit a later task's grant. */
  readonly assignment_generation: number;
  /** Root instruction text for ordered tasks; NULL for thread-tracked open work. */
  readonly task_body: string | null;
  readonly task_labels_json: string | null;
  readonly task_needs_json: string | null;
  readonly task_for: string | null;
  readonly task_owner: string | null;
  readonly claim_epoch: number;
  /** SHA-256 hex digest of the active claim token; never returned to callers. */
  readonly claim_token: string | null;
  readonly lease_until: string | null;
  readonly claimed_by: string | null;
  readonly claimed_machine: string | null;
  readonly block_kind: string | null;
  readonly block_reason: string | null;
  readonly task_result: string | null;
  readonly came_from_json: string | null;
  readonly ordered_run_id: string | null;
  /**
   * Who asked for the job a worker got after an earlier one was settled. Null while the row is on
   * its first job. `by_owner` and `merge_grant_json` still cover the earlier jobs' pull requests,
   * so they never say that the owner asked for this one: read `jobOrigin`.
   */
  readonly job_by_owner: OpenWorkOrigin | null;
  readonly job_grant_json: string | null;
  readonly job_since: string | null;
  readonly words_since_ms: number | null;
  readonly origin_since: string | null;
}

export interface PullRequestJob {
  readonly later_job_by_owner: OpenWorkOrigin | typeof ON_CURRENT_LATER_JOB | null;
  readonly later_job_grant_json: string | null;
}

export const jobOrigin = (row: Pick<OpenWorkRow, "by_owner" | "job_by_owner">): OpenWorkOrigin =>
  row.job_by_owner ?? row.by_owner;

type OrderedRow = Pick<
  OpenWorkRow,
  | "by_owner"
  | "merge_grant_json"
  | "job_by_owner"
  | "job_grant_json"
  | "origin_since"
  | "job_since"
  | "words_since_ms"
  | "started_at"
>;

interface JobOfBot
  extends
    OrderedRow,
    PullRequestJob,
    Pick<
      OpenWorkRow,
      | "id"
      | "bot_thread_id"
      | "thread_id"
      | "assignment_generation"
      | "came_from_json"
      | "ordered_run_id"
    > {
  readonly url: string | null;
}

export const pullRequestOrder = (
  row: OrderedRow,
  recorded: PullRequestJob | undefined,
  openedAtMs?: number,
): {
  readonly job: "first" | "later" | "unknown";
  readonly origin: OpenWorkOrigin;
  readonly grantJson: string | null;
  readonly isGuess?: boolean;
} => {
  if (row.job_by_owner === null || recorded?.later_job_by_owner === null)
    return { job: "first", origin: row.by_owner, grantJson: row.merge_grant_json };
  if (recorded === undefined) {
    const allJobsHaveOneOrigin = row.origin_since === row.started_at;
    const isOpenedInThisJob =
      openedAtMs !== undefined &&
      row.job_since !== null &&
      openedAtMs >= DateTime.toEpochMillis(DateTime.makeUnsafe(row.job_since));
    if (!allJobsHaveOneOrigin && isOpenedInThisJob && jobOrigin(row) === OPEN_WORK_BY_OWNER)
      return {
        job: "later",
        origin: OPEN_WORK_BY_OWNER,
        grantJson: row.job_grant_json,
        isGuess: true,
      };
    return {
      job: "unknown",
      origin: allJobsHaveOneOrigin ? jobOrigin(row) : OPEN_WORK_ORIGIN_UNKNOWN,
      grantJson: row.job_grant_json,
      isGuess: row.words_since_ms !== null,
    };
  }
  return recorded.later_job_by_owner === ON_CURRENT_LATER_JOB
    ? { job: "later", origin: jobOrigin(row), grantJson: row.job_grant_json }
    : {
        job: "later",
        origin: recorded.later_job_by_owner,
        grantJson: recorded.later_job_grant_json,
      };
};

const OPEN: ReadonlyArray<string> = ["running", "needsInput", "ended"];
const TASK_OPEN_STATES: ReadonlyArray<OpenWorkTaskState> = [
  "waiting",
  "ready",
  "claimed",
  "blocked",
];
const TASK_FINISHED_STATES = new Set<string>(["completed", "failed", "canceled"]);

const isoAt = (epochMs: number) => DateTime.formatIso(DateTime.makeUnsafe(epochMs));
const newClaimToken = () =>
  Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
const hashClaimToken = (token: string): Effect.Effect<string> =>
  Effect.promise(() =>
    globalThis.crypto.subtle
      .digest("SHA-256", new TextEncoder().encode(token))
      .then((buf) => Buffer.from(buf).toString("hex")),
  );
const constantTimeEqualHex = (left: string, right: string): boolean => {
  if (left.length !== 64 || right.length !== 64) return false;
  let diff = 0;
  for (let i = 0; i < 64; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
};
const verifyClaimToken = (token: string, storedHash: string | null): Effect.Effect<boolean> =>
  storedHash === null || !/^[0-9a-f]{64}$/u.test(storedHash)
    ? Effect.succeed(false)
    : Effect.map(hashClaimToken(token), (digest) => constantTimeEqualHex(digest, storedHash));

const failTask = (
  code: OpenWorkTaskErrorCode,
  message: string,
): { readonly ok: false; readonly code: OpenWorkTaskErrorCode; readonly message: string } => ({
  ok: false,
  code,
  message,
});

const LabelsJsonCodec = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const NeedsJsonCodec = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeLabelsJson = Schema.encodeSync(LabelsJsonCodec);
const encodeNeedsJson = Schema.encodeSync(NeedsJsonCodec);
const decodeLabelsJson = Schema.decodeUnknownOption(LabelsJsonCodec);
const decodeNeedsJson = Schema.decodeUnknownOption(NeedsJsonCodec);

const parseLabels = (raw: string | null): Readonly<Record<string, string>> => {
  if (raw === null || raw === "") return {};
  return Option.getOrElse(decodeLabelsJson(raw), () => ({}));
};

const parseNeeds = (raw: string | null): ReadonlyArray<string> => {
  if (raw === null || raw === "") return [];
  return Option.getOrElse(decodeNeedsJson(raw), () => []);
};

const isTaskRow = (row: OpenWorkRow | undefined): row is OpenWorkRow =>
  row !== undefined && row.task_body !== null;

const isTaskFinished = (state: string): boolean => TASK_FINISHED_STATES.has(state);

const isLeaseLapsed = (row: OpenWorkRow, nowMs: number): boolean => {
  if (row.state !== "claimed") return false;
  if (row.lease_until === null) return true;
  const untilMs = Date.parse(row.lease_until);
  return !Number.isFinite(untilMs) || untilMs <= nowMs;
};

const effectiveTaskState = (row: OpenWorkRow, nowMs: number): OpenWorkTaskState =>
  isLeaseLapsed(row, nowMs) ? "ready" : (row.state as OpenWorkTaskState);

const taskOwnerOf = (row: OpenWorkRow): string => row.task_owner ?? row.bot_thread_id;

const toTaskView = (row: OpenWorkRow, nowMs: number): OpenWorkTaskView => {
  const lapsed = isLeaseLapsed(row, nowMs);
  const state = lapsed ? "ready" : (row.state as OpenWorkTaskState);
  return {
    id: row.id,
    botThreadId: row.bot_thread_id,
    owner: taskOwnerOf(row),
    title: row.title,
    text: row.task_body ?? "",
    state,
    labels: parseLabels(row.task_labels_json),
    needs: parseNeeds(row.task_needs_json),
    for: row.task_for,
    epoch: row.claim_epoch,
    claimedBy: state === "claimed" ? row.claimed_by : null,
    claimedMachine: state === "claimed" ? row.claimed_machine : null,
    leaseUntil: state === "claimed" ? row.lease_until : null,
    blockKind: state === "blocked" ? row.block_kind : null,
    blockReason: state === "blocked" ? row.block_reason : null,
    result: state === "completed" ? row.task_result : null,
    closeReason: state === "failed" || state === "canceled" ? row.close_reason : null,
    createdAt: row.started_at,
    changedAt: row.changed_at,
    endedAt: row.ended_at,
  };
};

const validateLeaseSeconds = (
  seconds: number | undefined,
):
  | { readonly ok: true; readonly seconds: number }
  | { readonly ok: false; readonly code: "invalid_lease"; readonly message: string } => {
  const value = seconds ?? OPEN_WORK_TASK_LEASE_DEFAULT_SECONDS;
  if (
    !Number.isFinite(value) ||
    value < OPEN_WORK_TASK_LEASE_MIN_SECONDS ||
    value > OPEN_WORK_TASK_LEASE_MAX_SECONDS
  ) {
    return {
      ok: false,
      code: "invalid_lease",
      message: `lease must be between ${OPEN_WORK_TASK_LEASE_MIN_SECONDS} and ${OPEN_WORK_TASK_LEASE_MAX_SECONDS} seconds.`,
    };
  }
  return { ok: true, seconds: Math.trunc(value) };
};

const validateHoldKind = (kind: string): boolean => TASK_HOLD_KIND_RE.test(kind);

const validateTrustedOwners = (
  callerId: string,
  from: ReadonlyArray<string> | undefined,
):
  | { readonly ok: true; readonly owners: ReadonlySet<string> }
  | { readonly ok: false; readonly code: "invalid_from"; readonly message: string } => {
  if ((from?.length ?? 0) > OPEN_WORK_TASK_FROM_MAX) {
    return {
      ok: false,
      code: "invalid_from",
      message: `from accepts at most ${OPEN_WORK_TASK_FROM_MAX} trusted owners.`,
    };
  }
  const owners = new Set<string>([callerId]);
  for (const raw of from ?? []) {
    const trimmed = raw.trim();
    if (trimmed === "" || /\s/u.test(trimmed) || trimmed.startsWith("@")) {
      return {
        ok: false,
        code: "invalid_from",
        message: `from: "${raw}" is not a valid owner ID (pass an owner thread ID, not a display handle).`,
      };
    }
    owners.add(trimmed);
  }
  return { ok: true, owners };
};

const validateProfile = (
  profile: string | undefined,
):
  | { readonly ok: true; readonly profile: string | undefined }
  | { readonly ok: false; readonly code: "task_assigned"; readonly message: string } => {
  if (profile === undefined) return { ok: true, profile: undefined };
  const trimmed = profile.trim();
  if (!TASK_PROFILE_RE.test(trimmed)) {
    return {
      ok: false,
      code: "task_assigned",
      message: `Invalid profile "${profile}": use 1-32 lowercase letters, digits, or '-' starting with a letter.`,
    };
  }
  return { ok: true, profile: trimmed };
};

const matchesAssignee = (
  taskFor: string | null,
  taskOwner: string,
  callerId: string,
  profile: string | undefined,
): boolean => {
  if (taskFor === null) return true;
  if (taskFor === callerId) return true;
  if (profile !== undefined) {
    if (taskFor === `${callerId}+${profile}`) return true;
    if (taskFor === `${taskOwner}+${profile}`) return true;
  }
  return false;
};

const matchesLabels = (
  taskLabels: Readonly<Record<string, string>>,
  filter: Readonly<Record<string, string>> | undefined,
): boolean => {
  if (filter === undefined) return true;
  for (const [key, value] of Object.entries(filter)) {
    if (taskLabels[key] !== value) return false;
  }
  return true;
};

const taskTitleFromText = (text: string, explicitTitle?: string | undefined): string =>
  nukoOpenWorkTitle(explicitTitle ?? text.split("\n")[0] ?? "") || "Task";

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

  const oldestWords = (sinceMs: number | undefined) =>
    sql`COALESCE(MIN(words_since_ms, ${sinceMs ?? null}), words_since_ms, ${sinceMs ?? null})`;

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
      readonly byOwner: OpenWorkOrigin | null;
      readonly orderedRunId?: string | undefined;
      readonly jobByOwner?: OpenWorkOrigin | null | undefined;
      readonly jobGrantJson?: string | null | undefined;
      readonly startsJob?: boolean | undefined;
      readonly wordsSinceMs?: number | undefined;
      /** Undefined keeps existing grant; null clears; string replaces. */
      readonly mergeGrantJson?: string | null | undefined;
      /** True on fresh assignments; increments assignment_generation so prior PR bindings detach. */
      readonly nextGeneration?: boolean | undefined;
      readonly cameFromJson?: string | null | undefined;
      readonly isSameRun?: boolean | undefined;
      readonly at: string;
    },
  ) {
    const newRound =
      input.isSameRun === true
        ? sql``
        : sql`, state = 'running', outcome = NULL,
        close_reason = NULL, closed_by = NULL, report_run_id = NULL, round = round + 1,
        changed_at = ${input.at}, ended_at = NULL, last_activity_at = ${input.at},
        last_read_at = NULL, unreported_woken = 0, stalled_woken = 0, escalated_at = NULL,
        ended_run_id = NULL`;
    const updateGrant = input.mergeGrantJson !== undefined ? 1 : 0;
    const grantValue = input.mergeGrantJson ?? null;
    const bumpGeneration = input.nextGeneration === true ? 1 : 0;
    const rows = yield* sql<{ id: string }>`
      UPDATE nuko_open_work SET
        run_id = ${input.runId}, machine = COALESCE(${input.machine}, machine),
        ordered_run_id = CASE
          WHEN ${input.byOwner} = ${OPEN_WORK_BY_OWNER} AND (by_owner <> ${OPEN_WORK_BY_OWNER} OR ${bumpGeneration} = 1)
          THEN ${input.orderedRunId ?? null} ELSE ordered_run_id END,
        by_owner = COALESCE(${input.byOwner}, by_owner),
        origin_since = CASE
          WHEN COALESCE(${input.jobByOwner ?? null}, ${input.byOwner}, by_owner)
              <> COALESCE(job_by_owner, by_owner)
            OR (origin_since IS NULL AND ${input.startsJob === true ? 1 : 0} = 1)
          THEN ${input.at} ELSE origin_since END,
        job_by_owner = ${input.jobByOwner ?? null},
        job_grant_json = ${input.jobGrantJson ?? null},
        job_since = CASE WHEN ${input.startsJob === true ? 1 : 0} = 1 THEN ${input.at} ELSE job_since END,
        words_since_ms = ${oldestWords(input.wordsSinceMs)},
        merge_grant_json = CASE WHEN ${updateGrant} = 1 THEN ${grantValue} ELSE merge_grant_json END,
        assignment_generation = assignment_generation + ${bumpGeneration},
        came_from_json = CASE WHEN ${bumpGeneration} = 1 THEN ${input.cameFromJson ?? null} ELSE came_from_json END
        ${newRound}
      WHERE id = ${existing.id} AND round = ${existing.round} AND state = ${existing.state}
        AND merge_grant_json IS ${existing.merge_grant_json}
      RETURNING id
    `;
    return rows.length > 0;
  });

  const updateSameRunGrant = Effect.fn("OpenWorkStore.updateSameRunGrant")(function* (
    existing: Pick<OpenWorkRow, "id" | "round" | "merge_grant_json">,
    nextGrantJson: string | null,
    nextJobGrantJson: string | null,
    byOwner: OpenWorkOrigin | null,
    orderedRunId: string | null,
    at: string,
    wordsSinceMs: number | undefined,
  ) {
    const rows = yield* sql<{ id: string }>`
      UPDATE nuko_open_work SET
        merge_grant_json = ${nextGrantJson},
        words_since_ms = ${oldestWords(wordsSinceMs)},
        ordered_run_id = CASE
          WHEN ${byOwner} = ${OPEN_WORK_BY_OWNER} AND by_owner <> ${OPEN_WORK_BY_OWNER}
          THEN ${orderedRunId} ELSE ordered_run_id END,
        by_owner = COALESCE(${byOwner}, by_owner),
        origin_since = CASE WHEN ${byOwner} <> COALESCE(job_by_owner, by_owner)
          THEN ${at} ELSE origin_since END,
        job_grant_json = CASE WHEN job_by_owner IS NULL THEN NULL ELSE ${nextJobGrantJson} END,
        job_by_owner = CASE WHEN job_by_owner IS NULL THEN NULL
          ELSE COALESCE(${byOwner}, job_by_owner) END
      WHERE id = ${existing.id} AND round = ${existing.round}
        AND merge_grant_json IS ${existing.merge_grant_json}
      RETURNING id
    `;
    return rows.length > 0;
  });

  const endJob = Effect.fn("OpenWorkStore.endJob")(function* <E, R>(
    existing: OpenWorkRow,
    startNext: Effect.Effect<boolean, E, R>,
  ) {
    if (existing.job_by_owner !== null)
      yield* sql`
        UPDATE nuko_open_work_pull_requests
        SET later_job_by_owner = ${existing.job_by_owner},
          later_job_grant_json = ${existing.job_grant_json}
        WHERE item_id = ${existing.id} AND later_job_by_owner = ${ON_CURRENT_LATER_JOB}
      `;
    // The Bot still hears when a pull request of a reported job is merged or closed.
    if (existing.state === "reported")
      yield* sql`
        UPDATE nuko_open_work_pull_requests SET reported_at = ${existing.changed_at}
        WHERE item_id = ${existing.id} AND round = ${existing.round}
          AND run_id = ${existing.run_id}
      `;
    return yield* startNext;
  });

  /**
   * An assignment (a launch, a delegated task, a hand-off) starts an item, or a new round of a
   * settled one. A follow-up starts a new round of an item the Bot already has: more of the same
   * job while it is open, the worker's next job once it is settled.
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
      readonly byOwner: OpenWorkOrigin;
      readonly onlyPassesOnAHold?: boolean | undefined;
      readonly isHandedOver?: boolean | undefined;
      readonly wordsSinceMs?: number | undefined;
      readonly orderedRunId?: string | undefined;
      readonly mergeGrantJson?: string | null | undefined;
      readonly cameFromJson?: string | null | undefined;
      /** Reconciles the existing stored grant inside the CAS retry loop on follow-ups. */
      readonly reconcileGrant?:
        | ((existingJson: string | null) => string | null | undefined)
        | undefined;
      readonly reconcileJobGrant?: ((existingJson: string | null) => string) | undefined;
      readonly at: string;
    },
    kind: "assignment" | "followUp",
  ) {
    const orderedRunId = input.orderedRunId ?? null;
    const makesItTheOwners =
      input.byOwner === OPEN_WORK_BY_OWNER && input.onlyPassesOnAHold !== true;
    // A write that lost a race reads the row again, so it decides on what is there now.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existing = yield* byKey(input.botThreadId, input.environmentId, input.threadId);
      if (existing === undefined) {
        if (kind === "followUp") return false;
        const rows = yield* sql<{ id: string }>`
          INSERT INTO nuko_open_work (
            id, bot_thread_id, environment_id, thread_id, run_id, title, machine, by_owner,
            merge_grant_json, came_from_json, ordered_run_id, assignment_generation, state, round, started_at, changed_at,
            last_activity_at, origin_since, words_since_ms
          ) VALUES (
            ${input.id}, ${input.botThreadId}, ${input.environmentId}, ${input.threadId},
            ${input.runId}, ${input.title}, ${input.machine}, ${input.byOwner},
            ${input.mergeGrantJson ?? null}, ${input.cameFromJson ?? null}, ${orderedRunId}, 1, 'running', 1, ${input.at}, ${input.at},
            ${input.at}, ${input.at}, ${input.wordsSinceMs ?? null}
          )
          ON CONFLICT (bot_thread_id, environment_id, thread_id) DO NOTHING
          RETURNING id
        `;
        if (rows.length > 0) return true;
        continue;
      }
      const startsBesideAnother =
        kind === "followUp" &&
        makesItTheOwners &&
        input.isHandedOver === true &&
        OPEN.includes(existing.state) &&
        jobOrigin(existing) !== OPEN_WORK_BY_OWNER;
      // Same run again (e.g. a follow-up steering the running worker, including during its first
      // run): keep the round as-is, but still reconcile any newer the owner merge grant or hold.
      const isSameRun = input.runId !== null && existing.run_id === input.runId;
      if (isSameRun && !startsBesideAnother) {
        if (input.reconcileGrant !== undefined) {
          const nextGrant = input.reconcileGrant(existing.merge_grant_json);
          if (nextGrant !== undefined && nextGrant !== existing.merge_grant_json) {
            const byOwner = makesItTheOwners && input.isHandedOver !== true ? input.byOwner : null;
            const nextJobGrant = makesItTheOwners
              ? (input.reconcileJobGrant?.(existing.job_grant_json) ?? null)
              : existing.job_grant_json;
            if (
              yield* updateSameRunGrant(
                existing,
                nextGrant,
                nextJobGrant,
                byOwner,
                orderedRunId,
                input.at,
                input.wordsSinceMs,
              )
            )
              return false;
            continue;
          }
        }
        return false;
      }
      const startsNextJob =
        startsBesideAnother || (kind === "followUp" && !OPEN.includes(existing.state));
      const isLaterJob = kind === "followUp" && (startsNextJob || existing.job_by_owner !== null);
      const mergeGrantJson =
        kind === "assignment"
          ? (input.mergeGrantJson ?? null)
          : input.reconcileGrant !== undefined
            ? input.reconcileGrant(existing.merge_grant_json)
            : input.mergeGrantJson !== undefined && input.mergeGrantJson !== null
              ? input.mergeGrantJson
              : undefined;
      const changesGrant =
        mergeGrantJson !== undefined && mergeGrantJson !== existing.merge_grant_json;
      // A follow-up keeps who asked for the work; the owner's own follow-up makes it his.
      const byOwner =
        kind === "assignment" ||
        (makesItTheOwners && input.isHandedOver !== true && (changesGrant || !isLaterJob))
          ? input.byOwner
          : null;
      const jobByOwner = !isLaterJob
        ? null
        : startsNextJob || makesItTheOwners
          ? input.byOwner
          : existing.job_by_owner;
      const currentJobGrant = startsNextJob ? null : existing.job_grant_json;
      const reopened = reopen(existing, {
        ...input,
        byOwner,
        jobByOwner,
        jobGrantJson:
          input.byOwner === OPEN_WORK_BY_OWNER && jobByOwner === OPEN_WORK_BY_OWNER
            ? (input.reconcileJobGrant?.(currentJobGrant) ?? currentJobGrant)
            : currentJobGrant,
        mergeGrantJson,
        startsJob: kind === "assignment" || startsNextJob,
        nextGeneration: kind === "assignment",
        isSameRun,
      });
      if (yield* startsNextJob ? sql.withTransaction(endJob(existing, reopened)) : reopened)
        return !isSameRun;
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
      readonly closedBy?: "bot" | "owner";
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
    byThread: (threadId: string) =>
      sql<OpenWorkRow>`
        SELECT * FROM nuko_open_work
        WHERE thread_id = ${threadId}
        ORDER BY changed_at DESC
        LIMIT 20
      `,
    byEnvAndThread: (environmentId: string, threadId: string) =>
      sql<OpenWorkRow>`
        SELECT * FROM nuko_open_work
        WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
        ORDER BY changed_at DESC
        LIMIT 20
      `,
    byBotAndPullRequestUrl: (botThreadId: string, pullRequestUrl: string) =>
      sql<OpenWorkRow & PullRequestJob & { readonly pr_generation_matches: number }>`
        SELECT w.*, pr.later_job_by_owner, pr.later_job_grant_json,
          CASE WHEN pr.assignment_generation IS NOT NULL
                AND pr.assignment_generation = w.assignment_generation THEN 1 ELSE 0 END AS pr_generation_matches
        FROM nuko_open_work w
        JOIN nuko_open_work_pull_requests pr ON pr.item_id = w.id
        WHERE w.bot_thread_id = ${botThreadId}
          AND lower(rtrim(json_extract(pr.link_identity, '$[3]'), '/')) = ${pullRequestUrl}
        ORDER BY pr.linked_at DESC
        LIMIT 5
      `,
    byPullRequestUrl: (pullRequestUrl: string) =>
      sql<OpenWorkRow & PullRequestJob & { readonly pr_generation_matches: number }>`
        SELECT w.*, pr.later_job_by_owner, pr.later_job_grant_json,
          CASE WHEN pr.assignment_generation IS NOT NULL
                AND pr.assignment_generation = w.assignment_generation THEN 1 ELSE 0 END AS pr_generation_matches
        FROM nuko_open_work w
        JOIN nuko_open_work_pull_requests pr ON pr.item_id = w.id
        WHERE lower(rtrim(json_extract(pr.link_identity, '$[3]'), '/')) = ${pullRequestUrl}
        ORDER BY pr.linked_at DESC
        LIMIT 20
      `,
    jobsOfBots: (botThreadIds: ReadonlyArray<string>) =>
      sql<JobOfBot>`
        SELECT w.id, w.bot_thread_id, w.thread_id, w.assignment_generation, w.started_at,
          w.by_owner, w.merge_grant_json,
          w.came_from_json, w.ordered_run_id, w.job_by_owner, w.job_grant_json, w.origin_since,
          w.job_since, w.words_since_ms, pr.later_job_by_owner, pr.later_job_grant_json,
          lower(rtrim(json_extract(pr.link_identity, '$[3]'), '/')) AS url
        FROM nuko_open_work w
        LEFT JOIN nuko_open_work_pull_requests pr ON pr.item_id = w.id
        WHERE ${sql.in("w.bot_thread_id", botThreadIds)} AND w.task_body IS NULL
      `,
    transition,
    forThread: (environmentId: string, threadId: string) =>
      sql<OpenWorkRow>`
        SELECT * FROM nuko_open_work
        WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
          AND state IN ('running', 'needsInput', 'ended')
      `.pipe(NodeSqliteClient.readOnly),
    byId: (id: string) =>
      sql<OpenWorkRow>`SELECT * FROM nuko_open_work WHERE id = ${id}`.pipe(
        Effect.map((rows) => rows[0]),
      ),
    openForBot: (botThreadId: string) =>
      sql<OpenWorkRow>`
        SELECT * FROM nuko_open_work
        WHERE bot_thread_id = ${botThreadId} AND state IN ('running', 'needsInput', 'ended')
        ORDER BY changed_at DESC
      `.pipe(NodeSqliteClient.readOnly),
    closedForBot: (botThreadId: string, since: string, limit: number) =>
      sql<OpenWorkRow>`
        SELECT * FROM nuko_open_work
        WHERE bot_thread_id = ${botThreadId} AND state = 'closed' AND changed_at >= ${since}
        ORDER BY changed_at DESC LIMIT ${limit}
      `.pipe(NodeSqliteClient.readOnly),
    allOpen: sql<OpenWorkRow>`
      SELECT * FROM nuko_open_work WHERE state IN ('running', 'needsInput', 'ended')
    `.pipe(NodeSqliteClient.readOnly),
    /** Linked items whose worker is still followed: each must have a watch. */
    liveLinked: sql<OpenWorkRow>`
      SELECT * FROM nuko_open_work
      WHERE state IN ('running', 'needsInput') AND environment_id <> ''
    `.pipe(NodeSqliteClient.readOnly),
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
      sql`DELETE FROM nuko_open_work WHERE bot_thread_id = ${botThreadId} AND task_body IS NULL`,

    createTasks: Effect.fn("OpenWorkStore.createTasks")(function* (input: {
      readonly botThreadId: string;
      readonly owner: string;
      readonly byOwner: OpenWorkOrigin;
      readonly tasks: ReadonlyArray<OpenWorkTaskCreateSpec>;
      readonly claim?:
        | {
            readonly callerId: string;
            readonly profile?: string | undefined;
            readonly machine: string | null;
            readonly leaseSeconds?: number | undefined;
          }
        | undefined;
      readonly atMs?: number | undefined;
    }): Effect.fn.Return<
      OpenWorkTaskResult<{
        readonly tasks: ReadonlyArray<OpenWorkTaskView>;
        readonly claim?: OpenWorkTaskClaim;
      }>,
      SqlError.SqlError
    > {
      if (input.tasks.length === 0 || input.tasks.length > OPEN_WORK_TASK_BATCH_MAX) {
        return failTask(
          "invalid_needs",
          `A task creation batch must contain 1 to ${OPEN_WORK_TASK_BATCH_MAX} tasks.`,
        );
      }
      if (input.claim !== undefined && input.tasks.length !== 1) {
        return failTask("invalid_needs", "claim on create is only supported for a single task.");
      }
      const leaseCheck =
        input.claim !== undefined ? validateLeaseSeconds(input.claim.leaseSeconds) : undefined;
      if (leaseCheck !== undefined && !leaseCheck.ok) return leaseCheck;

      const keyToIndex = new Map<string, number>();
      for (const [index, spec] of input.tasks.entries()) {
        if (spec.key !== undefined) {
          const key = spec.key.trim();
          if (key === "") {
            return failTask("invalid_needs", `tasks[${index}].key cannot be empty.`);
          }
          if (keyToIndex.has(key)) {
            return failTask("invalid_needs", `Duplicate task key "${key}" in batch.`);
          }
          keyToIndex.set(key, index);
        }
      }

      // Resolve intra-batch key refs vs external task IDs and check for intra-batch cycles.
      const internalNeeds: Array<Array<number>> = [];
      const externalNeedsPerTask: Array<Array<string>> = [];
      const allExternalIds = new Set<string>();
      for (const [index, spec] of input.tasks.entries()) {
        const internal = new Set<number>();
        const external = new Set<string>();
        for (const rawNeed of spec.needs ?? []) {
          const need = rawNeed.trim();
          if (need === "") continue;
          const targetIndex = keyToIndex.get(need);
          if (targetIndex !== undefined) {
            if (targetIndex === index) {
              return failTask("invalid_needs", `Task "${need}" cannot wait for itself.`);
            }
            internal.add(targetIndex);
          } else {
            if (need === spec.id) {
              return failTask("invalid_needs", `Task "${spec.id}" cannot wait for itself.`);
            }
            external.add(need);
            allExternalIds.add(need);
          }
        }
        if (internal.size + external.size > OPEN_WORK_TASK_NEEDS_MAX) {
          return failTask(
            "invalid_needs",
            `A task can wait for at most ${OPEN_WORK_TASK_NEEDS_MAX} tasks.`,
          );
        }
        internalNeeds.push([...internal]);
        externalNeedsPerTask.push([...external]);
      }

      // DFS cycle check across intra-batch dependencies.
      const color = new Uint8Array(input.tasks.length); // 0=unvisited, 1=visiting, 2=done
      const visit = (node: number): boolean => {
        color[node] = 1;
        for (const dep of internalNeeds[node]!) {
          if (color[dep] === 1) return true;
          if (color[dep] === 0 && visit(dep)) return true;
        }
        color[node] = 2;
        return false;
      };
      for (let i = 0; i < input.tasks.length; i += 1) {
        if (color[i] === 0 && visit(i)) {
          return failTask("invalid_needs", "Tasks in a batch cannot form a dependency cycle.");
        }
      }

      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const atMs = input.atMs ?? (yield* Clock.currentTimeMillis);
          const atIso = isoAt(atMs);
          const externalById = new Map<string, OpenWorkRow>();
          if (allExternalIds.size > 0) {
            const ids = [...allExternalIds];
            const found = yield* sql<OpenWorkRow>`
              SELECT * FROM nuko_open_work WHERE ${sql.in("id", ids)} AND task_body IS NOT NULL
            `;
            for (const row of found) externalById.set(row.id, row);
            for (const id of ids) {
              const dep = externalById.get(id);
              if (dep === undefined) {
                return failTask("invalid_needs", `Prerequisite "${id}" is not a task.`);
              }
              if (dep.state === "canceled") {
                return failTask(
                  "invalid_needs",
                  `Prerequisite "${id}" was canceled and can never complete.`,
                );
              }
            }
          }

          const createdRows: Array<OpenWorkRow> = [];
          let initialClaim: OpenWorkTaskClaim | undefined;

          for (const [index, spec] of input.tasks.entries()) {
            const resolvedNeeds = [
              ...externalNeedsPerTask[index]!,
              ...internalNeeds[index]!.map((depIdx) => input.tasks[depIdx]!.id),
            ];
            const waits =
              internalNeeds[index]!.length > 0 ||
              externalNeedsPerTask[index]!.some(
                (id) => externalById.get(id)!.state !== "completed",
              );
            const taskFor = spec.for?.trim() || null;

            let initialState: OpenWorkTaskState = waits ? "waiting" : "ready";
            let claimEpoch = 0;
            let claimTokenHash: string | null = null;
            let leaseUntil: string | null = null;
            let claimedBy: string | null = null;
            let claimedMachine: string | null = null;

            if (input.claim !== undefined) {
              if (waits) {
                return failTask(
                  "task_waiting",
                  `Task waits for ${resolvedNeeds.join(", ")}: nothing was created.`,
                );
              }
              const profileCheck = validateProfile(input.claim.profile);
              if (!profileCheck.ok) return profileCheck;
              const profile = profileCheck.profile;
              if (!matchesAssignee(taskFor, input.owner, input.claim.callerId, profile)) {
                return failTask(
                  "task_assigned",
                  `Task is assigned to ${taskFor}: nothing was created.`,
                );
              }
              const token = newClaimToken();
              claimEpoch = 1;
              claimTokenHash = yield* hashClaimToken(token);
              leaseUntil = isoAt(atMs + leaseCheck!.seconds * 1000);
              claimedBy = profile ? `${input.claim.callerId}+${profile}` : input.claim.callerId;
              claimedMachine = input.claim.machine;
              initialState = "claimed";
              initialClaim = { epoch: claimEpoch, token, until: leaseUntil };
            }

            const title = taskTitleFromText(spec.text, spec.title);
            const labelsJson = encodeLabelsJson(spec.labels ?? {});
            const needsJson = encodeNeedsJson(resolvedNeeds);
            const syntheticThreadId = `task:${spec.id}`;
            const inserted = yield* sql<OpenWorkRow>`
              INSERT INTO nuko_open_work (
                id, bot_thread_id, environment_id, thread_id, run_id, title, machine, by_owner,
                state, round, started_at, changed_at, last_activity_at,
                task_body, task_labels_json, task_needs_json, task_for, task_owner,
                claim_epoch, claim_token, lease_until, claimed_by, claimed_machine, origin_since
              ) VALUES (
                ${spec.id}, ${input.botThreadId}, ${""}, ${syntheticThreadId}, ${null},
                ${title}, ${claimedMachine}, ${input.byOwner},
                ${initialState}, 1, ${atIso}, ${atIso}, ${atIso},
                ${spec.text}, ${labelsJson}, ${needsJson}, ${taskFor}, ${input.owner},
                ${claimEpoch}, ${claimTokenHash}, ${leaseUntil}, ${claimedBy}, ${claimedMachine},
                ${atIso}
              )
              RETURNING *
            `;
            createdRows.push(inserted[0]!);
          }

          // Insert dependency edges after all rows exist so foreign keys resolve for forward refs.
          for (const [index, spec] of input.tasks.entries()) {
            const resolvedNeeds = [
              ...externalNeedsPerTask[index]!,
              ...internalNeeds[index]!.map((depIdx) => input.tasks[depIdx]!.id),
            ];
            for (const depId of resolvedNeeds) {
              yield* sql`
                INSERT INTO nuko_open_work_needs (task_id, needs_id)
                VALUES (${spec.id}, ${depId})
              `;
            }
          }

          return {
            ok: true as const,
            tasks: createdRows.map((row) => toTaskView(row, atMs)),
            ...(initialClaim === undefined ? {} : { claim: initialClaim }),
          };
        }),
      );
    }),

    getTask: Effect.fn("OpenWorkStore.getTask")(function* (id: string, atMs?: number | undefined) {
      const nowMs = atMs ?? (yield* Clock.currentTimeMillis);
      const rows = yield* sql<OpenWorkRow>`
        SELECT * FROM nuko_open_work WHERE id = ${id} AND task_body IS NOT NULL
      `;
      return rows[0] === undefined ? undefined : toTaskView(rows[0], nowMs);
    }),

    listTasks: Effect.fn("OpenWorkStore.listTasks")(function* (input: {
      readonly state?: OpenWorkTaskState | "open" | "all" | undefined;
      readonly owner?: string | undefined;
      readonly for?: string | undefined;
      readonly labels?: Readonly<Record<string, string>> | undefined;
      readonly needs?: string | undefined;
      readonly limit?: number | undefined;
      readonly atMs?: number | undefined;
    }): Effect.fn.Return<ReadonlyArray<OpenWorkTaskView>, SqlError.SqlError> {
      const atMs = input.atMs ?? (yield* Clock.currentTimeMillis);
      const wanted = input.state ?? "open";
      const limit = Math.min(200, Math.max(1, Math.trunc(input.limit ?? 50)));
      const dbStates: ReadonlyArray<string> | null =
        wanted === "all"
          ? null
          : wanted === "open"
            ? TASK_OPEN_STATES
            : wanted === "ready"
              ? ["ready", "claimed"]
              : [wanted];
      const rows =
        dbStates === null
          ? yield* sql<OpenWorkRow>`
              SELECT * FROM nuko_open_work
              WHERE task_body IS NOT NULL
              ORDER BY started_at ASC, rowid ASC
            `
          : yield* sql<OpenWorkRow>`
              SELECT * FROM nuko_open_work
              WHERE task_body IS NOT NULL AND ${sql.in("state", dbStates)}
              ORDER BY started_at ASC, rowid ASC
            `;
      const result: Array<OpenWorkTaskView> = [];
      for (const row of rows) {
        const view = toTaskView(row, atMs);
        if (wanted !== "all" && wanted !== "open" && view.state !== wanted) continue;
        if (input.owner !== undefined && view.owner !== input.owner) continue;
        if (input.for !== undefined && view.for !== input.for) continue;
        if (input.needs !== undefined && !view.needs.includes(input.needs)) continue;
        if (!matchesLabels(view.labels, input.labels)) continue;
        result.push(view);
        if (result.length >= limit) break;
      }
      return result;
    }),

    claimTask: Effect.fn("OpenWorkStore.claimTask")(function* (input: {
      readonly id?: string | undefined;
      readonly callerId: string;
      readonly profile?: string | undefined;
      readonly machine: string | null;
      readonly from?: ReadonlyArray<string> | undefined;
      readonly labels?: Readonly<Record<string, string>> | undefined;
      readonly leaseSeconds?: number | undefined;
      readonly atMs?: number | undefined;
    }): Effect.fn.Return<
      OpenWorkTaskResult<
        | {
            readonly claimed: true;
            readonly task: OpenWorkTaskView;
            readonly claim: OpenWorkTaskClaim;
          }
        | { readonly claimed: false; readonly task: null }
      >,
      SqlError.SqlError
    > {
      const leaseCheck = validateLeaseSeconds(input.leaseSeconds);
      if (!leaseCheck.ok) return leaseCheck;
      const ownersCheck = validateTrustedOwners(input.callerId, input.from);
      if (!ownersCheck.ok) return ownersCheck;
      const profileCheck = validateProfile(input.profile);
      if (!profileCheck.ok) return profileCheck;
      const profile = profileCheck.profile;
      const holder = profile ? `${input.callerId}+${profile}` : input.callerId;

      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const atMs = input.atMs ?? (yield* Clock.currentTimeMillis);
          const atIso = isoAt(atMs);
          const leaseUntil = isoAt(atMs + leaseCheck.seconds * 1000);
          let target: OpenWorkRow | undefined;

          if (input.id !== undefined) {
            const rows = yield* sql<OpenWorkRow>`
              SELECT * FROM nuko_open_work WHERE id = ${input.id} AND task_body IS NOT NULL
            `;
            const row = rows[0];
            if (!isTaskRow(row)) return failTask("not_a_task", `Task "${input.id}" was not found.`);
            const owner = taskOwnerOf(row);
            if (!ownersCheck.owners.has(owner)) {
              return failTask(
                "task_not_trusted",
                `Task "${row.id}" is owned by "${owner}". Pass from: ["${owner}"] to claim tasks from this owner.`,
              );
            }
            if (row.state === "waiting") {
              return failTask(
                "task_waiting",
                `Task "${row.id}" is waiting on ${parseNeeds(row.task_needs_json).join(", ")}.`,
              );
            }
            if (row.state === "blocked") {
              return failTask(
                "task_blocked",
                `Task "${row.id}" is blocked (${row.block_kind ?? "blocked"}): ${row.block_reason ?? "held for owner"}.`,
              );
            }
            if (isTaskFinished(row.state)) {
              return failTask("task_finished", `Task "${row.id}" is already ${row.state}.`);
            }
            if (!matchesAssignee(row.task_for, owner, input.callerId, profile)) {
              return failTask("task_assigned", `Task "${row.id}" is assigned to ${row.task_for}.`);
            }
            if (row.state === "claimed" && !isLeaseLapsed(row, atMs)) {
              return failTask(
                "task_claimed",
                `Task "${row.id}" is currently claimed until ${row.lease_until}.`,
              );
            }
            target = row;
          } else {
            const candidates = yield* sql<OpenWorkRow>`
              SELECT * FROM nuko_open_work
              WHERE task_body IS NOT NULL AND state IN ('ready', 'claimed')
              ORDER BY started_at ASC, rowid ASC
            `;
            let mine: OpenWorkRow | undefined;
            let pool: OpenWorkRow | undefined;
            for (const row of candidates) {
              if (effectiveTaskState(row, atMs) !== "ready") continue;
              const owner = taskOwnerOf(row);
              if (!ownersCheck.owners.has(owner)) continue;
              if (!matchesLabels(parseLabels(row.task_labels_json), input.labels)) continue;
              if (row.task_for !== null) {
                if (matchesAssignee(row.task_for, owner, input.callerId, profile)) {
                  mine = row;
                  break;
                }
                continue;
              }
              if (pool === undefined) pool = row;
            }
            target = mine ?? pool;
            if (target === undefined) {
              return { ok: true as const, claimed: false as const, task: null };
            }
          }

          const token = newClaimToken();
          const tokenHash = yield* hashClaimToken(token);
          const nextEpoch = target.claim_epoch + 1;
          const updated = yield* sql<OpenWorkRow>`
            UPDATE nuko_open_work SET
              state = 'claimed',
              claim_epoch = ${nextEpoch},
              claim_token = ${tokenHash},
              lease_until = ${leaseUntil},
              claimed_by = ${holder},
              claimed_machine = ${input.machine},
              changed_at = ${atIso},
              round = round + 1
            WHERE id = ${target.id} AND round = ${target.round} AND claim_epoch = ${target.claim_epoch}
            RETURNING *
          `;
          if (updated.length === 0) {
            return failTask(
              "task_claimed",
              `Task "${target.id}" changed concurrently; retry claim.`,
            );
          }
          return {
            ok: true as const,
            claimed: true as const,
            task: toTaskView(updated[0]!, atMs),
            claim: { epoch: nextEpoch, token, until: leaseUntil },
          };
        }),
      );
    }),

    updateTaskClaim: Effect.fn("OpenWorkStore.updateTaskClaim")(function* (input: {
      readonly id: string;
      readonly epoch: number;
      readonly token: string;
      readonly atMs?: number | undefined;
      readonly action:
        | { readonly kind: "renew"; readonly leaseSeconds?: number | undefined }
        | { readonly kind: "release" }
        | { readonly kind: "complete"; readonly result?: string | null | undefined }
        | { readonly kind: "fail"; readonly reason: string }
        | { readonly kind: "block"; readonly blockKind: string; readonly reason: string };
    }): Effect.fn.Return<
      OpenWorkTaskResult<{
        readonly task: OpenWorkTaskView;
        readonly until?: string;
        readonly unlockedIds?: ReadonlyArray<string>;
      }>,
      SqlError.SqlError
    > {
      const leaseCheck =
        input.action.kind === "renew" ? validateLeaseSeconds(input.action.leaseSeconds) : undefined;
      if (leaseCheck !== undefined && !leaseCheck.ok) return leaseCheck;
      if (input.action.kind === "block" && !validateHoldKind(input.action.blockKind)) {
        return failTask(
          "invalid_kind",
          `Invalid block kind "${input.action.blockKind}": use 1-64 chars of [a-z0-9_.-] (e.g. awaiting_approval, needs_input).`,
        );
      }
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const atMs = input.atMs ?? (yield* Clock.currentTimeMillis);
          const atIso = isoAt(atMs);
          const rows = yield* sql<OpenWorkRow>`
            SELECT * FROM nuko_open_work WHERE id = ${input.id} AND task_body IS NOT NULL
          `;
          const row = rows[0];
          if (!isTaskRow(row)) return failTask("not_a_task", `Task "${input.id}" was not found.`);

          // Expire a lapsed lease immediately so its epoch advances and stale writers get claim_lost.
          if (row.state === "claimed" && isLeaseLapsed(row, atMs)) {
            yield* sql`
              UPDATE nuko_open_work SET
                state = 'ready',
                claim_epoch = claim_epoch + 1,
                claim_token = NULL,
                lease_until = NULL,
                claimed_by = NULL,
                claimed_machine = NULL,
                changed_at = ${atIso},
                round = round + 1
              WHERE id = ${row.id} AND round = ${row.round} AND state = 'claimed'
            `;
            return failTask(
              "claim_lost",
              `This claim on "${row.id}" expired (lease ended at ${row.lease_until}); claim it again.`,
            );
          }

          if (
            row.state !== "claimed" ||
            row.claim_epoch !== input.epoch ||
            !(yield* verifyClaimToken(input.token, row.claim_token))
          ) {
            return failTask("claim_lost", `This claim on "${row.id}" is over: claim it again.`);
          }

          if (input.action.kind === "renew") {
            const currentUntilMs =
              row.lease_until === null ? Number.NaN : Date.parse(row.lease_until);
            const proposedUntilMs = atMs + leaseCheck!.seconds * 1000;
            const nextUntil = isoAt(
              Number.isFinite(currentUntilMs)
                ? Math.max(proposedUntilMs, currentUntilMs)
                : proposedUntilMs,
            );
            const updated = yield* sql<OpenWorkRow>`
              UPDATE nuko_open_work SET
                lease_until = ${nextUntil},
                changed_at = ${atIso},
                round = round + 1
              WHERE id = ${row.id} AND round = ${row.round} AND claim_epoch = ${input.epoch}
              RETURNING *
            `;
            if (updated.length === 0) {
              return failTask("claim_lost", `This claim on "${row.id}" is over: claim it again.`);
            }
            return {
              ok: true as const,
              task: toTaskView(updated[0]!, atMs),
              until: nextUntil,
            };
          }

          if (input.action.kind === "release") {
            const updated = yield* sql<OpenWorkRow>`
              UPDATE nuko_open_work SET
                state = 'ready',
                claim_token = NULL,
                lease_until = NULL,
                claimed_by = NULL,
                claimed_machine = NULL,
                changed_at = ${atIso},
                round = round + 1
              WHERE id = ${row.id} AND round = ${row.round} AND claim_epoch = ${input.epoch}
              RETURNING *
            `;
            if (updated.length === 0) {
              return failTask("claim_lost", `This claim on "${row.id}" is over: claim it again.`);
            }
            return { ok: true as const, task: toTaskView(updated[0]!, atMs) };
          }

          if (input.action.kind === "fail") {
            const updated = yield* sql<OpenWorkRow>`
              UPDATE nuko_open_work SET
                state = 'failed',
                outcome = 'failed',
                close_reason = ${input.action.reason},
                claim_token = NULL,
                lease_until = NULL,
                claimed_by = NULL,
                claimed_machine = NULL,
                ended_at = ${atIso},
                changed_at = ${atIso},
                round = round + 1
              WHERE id = ${row.id} AND round = ${row.round} AND claim_epoch = ${input.epoch}
              RETURNING *
            `;
            if (updated.length === 0) {
              return failTask("claim_lost", `This claim on "${row.id}" is over: claim it again.`);
            }
            return { ok: true as const, task: toTaskView(updated[0]!, atMs) };
          }

          if (input.action.kind === "block") {
            const updated = yield* sql<OpenWorkRow>`
              UPDATE nuko_open_work SET
                state = 'blocked',
                block_kind = ${input.action.blockKind},
                block_reason = ${input.action.reason},
                claim_token = NULL,
                lease_until = NULL,
                claimed_by = NULL,
                claimed_machine = NULL,
                changed_at = ${atIso},
                round = round + 1
              WHERE id = ${row.id} AND round = ${row.round} AND claim_epoch = ${input.epoch}
              RETURNING *
            `;
            if (updated.length === 0) {
              return failTask("claim_lost", `This claim on "${row.id}" is over: claim it again.`);
            }
            return { ok: true as const, task: toTaskView(updated[0]!, atMs) };
          }

          // complete: settle task and atomically unlock waiting dependents whose needs are all completed.
          const updated = yield* sql<OpenWorkRow>`
            UPDATE nuko_open_work SET
              state = 'completed',
              outcome = 'completed',
              task_result = ${input.action.result ?? null},
              claim_token = NULL,
              lease_until = NULL,
              claimed_by = NULL,
              claimed_machine = NULL,
              ended_at = ${atIso},
              changed_at = ${atIso},
              round = round + 1
            WHERE id = ${row.id} AND round = ${row.round} AND claim_epoch = ${input.epoch}
            RETURNING *
          `;
          if (updated.length === 0) {
            return failTask("claim_lost", `This claim on "${row.id}" is over: claim it again.`);
          }

          const waitingDependents = yield* sql<{ readonly id: string }>`
            SELECT w.id
            FROM nuko_open_work w
            JOIN nuko_open_work_needs n ON n.task_id = w.id
            WHERE n.needs_id = ${row.id} AND w.state = 'waiting'
          `;
          const unlockedIds: Array<string> = [];
          for (const dep of waitingDependents) {
            const remaining = yield* sql<{ readonly one: number }>`
              SELECT 1 AS one
              FROM nuko_open_work_needs n
              JOIN nuko_open_work prereq ON prereq.id = n.needs_id
              WHERE n.task_id = ${dep.id} AND prereq.state <> 'completed'
              LIMIT 1
            `;
            if (remaining.length === 0) {
              const unlocked = yield* sql<{ readonly id: string }>`
                UPDATE nuko_open_work SET
                  state = 'ready',
                  changed_at = ${atIso},
                  round = round + 1
                WHERE id = ${dep.id} AND state = 'waiting'
                RETURNING id
              `;
              if (unlocked.length > 0) unlockedIds.push(dep.id);
            }
          }
          return {
            ok: true as const,
            task: toTaskView(updated[0]!, atMs),
            unlockedIds,
          };
        }),
      );
    }),

    manageTask: Effect.fn("OpenWorkStore.manageTask")(function* (input: {
      readonly id: string;
      readonly callerId: string;
      readonly atMs?: number | undefined;
      readonly action:
        | { readonly kind: "block"; readonly blockKind: string; readonly reason: string }
        | { readonly kind: "unblock" }
        | { readonly kind: "reopen" }
        | { readonly kind: "cancel"; readonly reason: string }
        | { readonly kind: "assign"; readonly for: string | null }
        | { readonly kind: "needs"; readonly needs: ReadonlyArray<string> }
        | {
            readonly kind: "edit";
            readonly text: string;
            readonly title?: string | undefined;
            readonly reason?: string | undefined;
          };
    }): Effect.fn.Return<
      OpenWorkTaskResult<{
        readonly task: OpenWorkTaskView;
        readonly autoBlocked?: boolean;
      }>,
      SqlError.SqlError
    > {
      if (input.action.kind === "block" && !validateHoldKind(input.action.blockKind)) {
        return failTask(
          "invalid_kind",
          `Invalid block kind "${input.action.blockKind}": use 1-64 chars of [a-z0-9_.-] (e.g. awaiting_approval, needs_input).`,
        );
      }
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const atMs = input.atMs ?? (yield* Clock.currentTimeMillis);
          const atIso = isoAt(atMs);
          const rows = yield* sql<OpenWorkRow>`
            SELECT * FROM nuko_open_work WHERE id = ${input.id} AND task_body IS NOT NULL
          `;
          const row = rows[0];
          if (!isTaskRow(row)) return failTask("not_a_task", `Task "${input.id}" was not found.`);
          const owner = taskOwnerOf(row);
          const isOwner = owner === input.callerId;

          const allNeedsSatisfied = (taskId: string) =>
            sql<{ readonly one: number }>`
              SELECT 1 AS one
              FROM nuko_open_work_needs n
              JOIN nuko_open_work prereq ON prereq.id = n.needs_id
              WHERE n.task_id = ${taskId} AND prereq.state <> 'completed'
              LIMIT 1
            `.pipe(Effect.map((unfinished) => unfinished.length === 0));

          if (input.action.kind === "edit") {
            if (isTaskFinished(row.state)) {
              return failTask("task_finished", `Task "${row.id}" is already ${row.state}.`);
            }
            const nextTitle =
              input.action.title !== undefined
                ? taskTitleFromText(input.action.text, input.action.title)
                : row.title;
            const changedText =
              input.action.text !== row.task_body ||
              (input.action.title !== undefined && nextTitle !== row.title);
            if (!isOwner && changedText) {
              const bumpEpoch = row.state === "claimed" ? 1 : 0;
              const blockReason =
                input.action.reason ?? `Task root text edited by non-owner ${input.callerId}`;
              const updated = yield* sql<OpenWorkRow>`
                UPDATE nuko_open_work SET
                  task_body = ${input.action.text},
                  title = ${nextTitle},
                  state = 'blocked',
                  block_kind = 'edited',
                  block_reason = ${blockReason},
                  claim_epoch = claim_epoch + ${bumpEpoch},
                  claim_token = NULL,
                  lease_until = NULL,
                  claimed_by = NULL,
                  claimed_machine = NULL,
                  changed_at = ${atIso},
                  round = round + 1
                WHERE id = ${row.id} AND round = ${row.round}
                RETURNING *
              `;
              return {
                ok: true as const,
                task: toTaskView(updated[0]!, atMs),
                autoBlocked: true,
              };
            }
            const updated = yield* sql<OpenWorkRow>`
              UPDATE nuko_open_work SET
                task_body = ${input.action.text},
                title = ${nextTitle},
                changed_at = ${atIso},
                round = round + 1
              WHERE id = ${row.id} AND round = ${row.round}
              RETURNING *
            `;
            return {
              ok: true as const,
              task: toTaskView(updated[0]!, atMs),
              autoBlocked: false,
            };
          }

          if (!isOwner) {
            return failTask(
              "task_not_owned",
              `Task "${row.id}" belongs to "${owner}"; only its owner can ${input.action.kind} it.`,
            );
          }

          if (input.action.kind === "block") {
            const eff = effectiveTaskState(row, atMs);
            if (eff === "claimed") {
              return failTask(
                "task_claimed",
                `Task "${row.id}" is claimed until ${row.lease_until}: only its claim holder can block it.`,
              );
            }
            if (eff === "blocked") {
              return failTask(
                "task_blocked",
                `Task "${row.id}" is already blocked (${row.block_kind ?? "blocked"}).`,
              );
            }
            if (isTaskFinished(eff)) {
              return failTask("task_finished", `Task "${row.id}" is already ${eff}.`);
            }
            const bumpEpoch = row.state === "claimed" ? 1 : 0;
            const updated = yield* sql<OpenWorkRow>`
              UPDATE nuko_open_work SET
                state = 'blocked',
                block_kind = ${input.action.blockKind},
                block_reason = ${input.action.reason},
                claim_epoch = claim_epoch + ${bumpEpoch},
                claim_token = NULL,
                lease_until = NULL,
                claimed_by = NULL,
                claimed_machine = NULL,
                changed_at = ${atIso},
                round = round + 1
              WHERE id = ${row.id} AND round = ${row.round}
              RETURNING *
            `;
            return { ok: true as const, task: toTaskView(updated[0]!, atMs) };
          }

          if (input.action.kind === "unblock") {
            if (isTaskFinished(row.state)) {
              return failTask("task_finished", `Task "${row.id}" is already ${row.state}.`);
            }
            if (row.state !== "blocked") {
              return { ok: true as const, task: toTaskView(row, atMs) };
            }
            const nextState: OpenWorkTaskState = (yield* allNeedsSatisfied(row.id))
              ? "ready"
              : "waiting";
            const updated = yield* sql<OpenWorkRow>`
              UPDATE nuko_open_work SET
                state = ${nextState},
                block_kind = NULL,
                block_reason = NULL,
                changed_at = ${atIso},
                round = round + 1
              WHERE id = ${row.id} AND round = ${row.round} AND state = 'blocked'
              RETURNING *
            `;
            return { ok: true as const, task: toTaskView(updated[0]!, atMs) };
          }

          if (input.action.kind === "reopen") {
            if (row.state === "completed" || row.state === "canceled") {
              return failTask("task_finished", `Task "${row.id}" is already ${row.state}.`);
            }
            if (row.state !== "failed") {
              return { ok: true as const, task: toTaskView(row, atMs) };
            }
            const nextState: OpenWorkTaskState = (yield* allNeedsSatisfied(row.id))
              ? "ready"
              : "waiting";
            const updated = yield* sql<OpenWorkRow>`
              UPDATE nuko_open_work SET
                state = ${nextState},
                outcome = NULL,
                close_reason = NULL,
                ended_at = NULL,
                changed_at = ${atIso},
                round = round + 1
              WHERE id = ${row.id} AND round = ${row.round} AND state = 'failed'
              RETURNING *
            `;
            return { ok: true as const, task: toTaskView(updated[0]!, atMs) };
          }

          if (input.action.kind === "cancel") {
            if (row.state === "completed" || row.state === "canceled") {
              return failTask("task_finished", `Task "${row.id}" is already ${row.state}.`);
            }
            const bumpEpoch = row.state === "claimed" ? 1 : 0;
            const updated = yield* sql<OpenWorkRow>`
              UPDATE nuko_open_work SET
                state = 'canceled',
                outcome = 'cancelled',
                close_reason = ${input.action.reason},
                block_kind = NULL,
                block_reason = NULL,
                claim_epoch = claim_epoch + ${bumpEpoch},
                claim_token = NULL,
                lease_until = NULL,
                claimed_by = NULL,
                claimed_machine = NULL,
                ended_at = ${atIso},
                changed_at = ${atIso},
                round = round + 1
              WHERE id = ${row.id} AND round = ${row.round}
              RETURNING *
            `;
            return { ok: true as const, task: toTaskView(updated[0]!, atMs) };
          }

          if (input.action.kind === "assign") {
            if (isTaskFinished(row.state)) {
              return failTask("task_finished", `Task "${row.id}" is already ${row.state}.`);
            }
            const nextFor = input.action.for?.trim() || null;
            const updated = yield* sql<OpenWorkRow>`
              UPDATE nuko_open_work SET
                task_for = ${nextFor},
                changed_at = ${atIso},
                round = round + 1
              WHERE id = ${row.id} AND round = ${row.round}
              RETURNING *
            `;
            return { ok: true as const, task: toTaskView(updated[0]!, atMs) };
          }

          // action.kind === "needs"
          if (isTaskFinished(row.state)) {
            return failTask("task_finished", `Task "${row.id}" is already ${row.state}.`);
          }
          const lapsed = isLeaseLapsed(row, atMs);
          if (row.state === "claimed" && !lapsed) {
            return failTask(
              "task_claimed",
              `Task "${row.id}" is claimed until ${row.lease_until}: needs can only change while unclaimed.`,
            );
          }
          const nextNeeds = [
            ...new Set(input.action.needs.map((n) => n.trim()).filter((n) => n !== "")),
          ];
          if (nextNeeds.length > OPEN_WORK_TASK_NEEDS_MAX) {
            return failTask(
              "invalid_needs",
              `A task can wait for at most ${OPEN_WORK_TASK_NEEDS_MAX} tasks.`,
            );
          }
          if (nextNeeds.includes(row.id)) {
            return failTask("invalid_needs", `Task "${row.id}" cannot wait for itself.`);
          }
          const foundDeps =
            nextNeeds.length === 0
              ? []
              : yield* sql<OpenWorkRow>`
                  SELECT * FROM nuko_open_work
                  WHERE ${sql.in("id", nextNeeds)} AND task_body IS NOT NULL
                `;
          const depMap = new Map(foundDeps.map((dep) => [dep.id, dep]));
          for (const depId of nextNeeds) {
            const dep = depMap.get(depId);
            if (dep === undefined) {
              return failTask("invalid_needs", `Prerequisite "${depId}" is not a task.`);
            }
            if (dep.state === "canceled") {
              return failTask(
                "invalid_needs",
                `Prerequisite "${depId}" was canceled and can never complete.`,
              );
            }
          }
          // Cycle check: BFS walk of transitive prerequisites of nextNeeds.
          const visited = new Set<string>(nextNeeds);
          let frontier = [...nextNeeds];
          while (frontier.length > 0) {
            const edges = yield* sql<{ readonly needs_id: string }>`
              SELECT needs_id FROM nuko_open_work_needs WHERE ${sql.in("task_id", frontier)}
            `;
            const nextLevel: Array<string> = [];
            for (const edge of edges) {
              if (edge.needs_id === row.id) {
                return failTask(
                  "invalid_needs",
                  `Adding these needs would create a dependency cycle involving "${row.id}".`,
                );
              }
              if (visited.has(edge.needs_id)) continue;
              visited.add(edge.needs_id);
              if (visited.size > OPEN_WORK_TASK_NEEDS_WALK_MAX) {
                return failTask(
                  "invalid_needs",
                  `Prerequisite graph exceeds ${OPEN_WORK_TASK_NEEDS_WALK_MAX} tasks; cannot verify acyclicity.`,
                );
              }
              nextLevel.push(edge.needs_id);
            }
            frontier = nextLevel;
          }

          yield* sql`DELETE FROM nuko_open_work_needs WHERE task_id = ${row.id}`;
          for (const depId of nextNeeds) {
            yield* sql`
              INSERT INTO nuko_open_work_needs (task_id, needs_id)
              VALUES (${row.id}, ${depId})
            `;
          }
          const allDone = nextNeeds.every((depId) => depMap.get(depId)!.state === "completed");
          const nextState: OpenWorkTaskState =
            row.state === "blocked" ? "blocked" : allDone ? "ready" : "waiting";
          const bumpEpoch = lapsed ? 1 : 0;
          const updated = yield* sql<OpenWorkRow>`
            UPDATE nuko_open_work SET
              task_needs_json = ${encodeNeedsJson(nextNeeds)},
              state = ${nextState},
              claim_epoch = claim_epoch + ${bumpEpoch},
              claim_token = CASE WHEN ${bumpEpoch} = 1 THEN NULL ELSE claim_token END,
              lease_until = CASE WHEN ${bumpEpoch} = 1 THEN NULL ELSE lease_until END,
              claimed_by = CASE WHEN ${bumpEpoch} = 1 THEN NULL ELSE claimed_by END,
              claimed_machine = CASE WHEN ${bumpEpoch} = 1 THEN NULL ELSE claimed_machine END,
              changed_at = ${atIso},
              round = round + 1
            WHERE id = ${row.id} AND round = ${row.round}
            RETURNING *
          `;
          return { ok: true as const, task: toTaskView(updated[0]!, atMs) };
        }),
      );
    }),

    /** Expires any claimed task whose lease has elapsed, advancing claim_epoch and returning it to ready. */
    expireLapsedTaskClaims: Effect.fn("OpenWorkStore.expireLapsedTaskClaims")(function* (
      explicitAtMs?: number | undefined,
    ) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const atMs = explicitAtMs ?? (yield* Clock.currentTimeMillis);
          const atIso = isoAt(atMs);
          const claimed = yield* sql<OpenWorkRow>`
            SELECT * FROM nuko_open_work
            WHERE task_body IS NOT NULL AND state = 'claimed'
          `;
          const expiredIds: Array<string> = [];
          for (const row of claimed) {
            if (!isLeaseLapsed(row, atMs)) continue;
            const updated = yield* sql<{ readonly id: string }>`
              UPDATE nuko_open_work SET
                state = 'ready',
                claim_epoch = claim_epoch + 1,
                claim_token = NULL,
                lease_until = NULL,
                claimed_by = NULL,
                claimed_machine = NULL,
                changed_at = ${atIso},
                round = round + 1
              WHERE id = ${row.id} AND round = ${row.round} AND state = 'claimed'
              RETURNING id
            `;
            if (updated.length > 0) expiredIds.push(row.id);
          }
          return expiredIds;
        }),
      );
    }),
  };
};

export type OpenWorkStore = ReturnType<typeof makeOpenWorkStore>;

/**
 * Server-held launch claims use the real run as their fence. A launch is already executing,
 * so task_body stays NULL and no lease runs. `unlinked`: the machine has no link now, the launcher
 * was told and its own result no longer waits. It is not settled automatically, so that a new link
 * can still bring the result.
 */
export const workerLaunchClaims = (sql: SqlClient.SqlClient) => {
  return {
    clearReservation: (key: string) =>
      sql`DELETE FROM nuko_open_work WHERE id LIKE 'launch:%' AND run_id IS NULL AND thread_id = ${key}`.pipe(
        Effect.asVoid,
      ),
    open: Effect.fn("OpenWork.claimLaunch")(function* (launch: {
      readonly ownerId: string;
      readonly environmentId: string;
      readonly threadId: string;
      readonly runId: string | null;
      readonly title: string;
      readonly ownerRun?: string | null | undefined;
    }) {
      const { ownerId, environmentId, threadId, runId, title, ownerRun = null } = launch;
      const now = yield* Clock.currentTimeMillis;
      const at = isoAt(now);
      const id = `launch:${environmentId.length}:${environmentId}:${threadId}`;
      yield* sql`
        INSERT INTO nuko_open_work (
          id, bot_thread_id, environment_id, thread_id, run_id, title, state,
          started_at, changed_at, last_activity_at, task_owner, claim_epoch,
          claimed_by, claimed_machine, launch_owner_run
        ) VALUES (
          ${id}, ${ownerId}, ${environmentId}, ${threadId}, ${runId}, ${title}, 'claimed',
          ${at}, ${at}, ${at}, ${ownerId}, 1, ${ownerId}, ${environmentId}, ${ownerRun}
        ) ON CONFLICT DO NOTHING
      `;
    }),
    follow: Effect.fn("OpenWork.followLaunch")(function* (
      ownerId: string,
      environmentId: string,
      threadId: string,
      runId: string,
      ownerRun: string | null = null,
    ) {
      const now = yield* Clock.currentTimeMillis;
      // The server allocates run:thread:<encoded id>:ordinal:<n>. Retrying a send
      // returns the original run, even if a later request has already succeeded.
      const ordinal = /:ordinal:(\d+)$/u.exec(runId)?.[1];
      const prefix = ordinal === undefined ? null : runId.slice(0, -ordinal.length);
      yield* sql`UPDATE nuko_open_work SET launch_owner_run = ${ownerRun}, run_id = ${runId}, claim_epoch = claim_epoch + 1,
        state = 'claimed', ended_at = NULL, claimed_by = ${ownerId}, changed_at = ${isoAt(now)}
        WHERE bot_thread_id = ${ownerId} AND environment_id = ${environmentId}
          AND thread_id = ${threadId} AND id LIKE 'launch:%' AND run_id IS NOT ${runId}
          AND (${prefix} IS NULL OR run_id IS NULL OR substr(run_id, 1, length(${prefix})) <> ${prefix}
            OR CAST(substr(run_id, length(${prefix}) + 1) AS INTEGER) < ${Number(ordinal ?? 0)})`;
    }),
    current: (claim: OpenWorkRow) =>
      sql`SELECT 1 FROM nuko_open_work
      WHERE id = ${claim.id} AND state IN ('claimed', 'unlinked') AND claim_epoch = ${claim.claim_epoch}
        AND run_id = ${claim.run_id}`.pipe(Effect.map((rows) => rows.length > 0)),
    pending: sql<OpenWorkRow & { launch_owner_run: string | null }>`
      SELECT * FROM nuko_open_work WHERE state IN ('claimed', 'unlinked') AND id LIKE 'launch:%'
    `,
    finish: Effect.fn("OpenWork.finishLaunch")(function* (
      claim: OpenWorkRow,
      state: "claimed" | "unlinked" | "completed",
    ) {
      const at = isoAt(yield* Clock.currentTimeMillis);
      const done = state === "completed";
      yield* sql`UPDATE nuko_open_work SET
        state = ${state}, changed_at = ${at},
        ended_at = ${done ? at : null}, last_read_at = ${at},
        claimed_by = ${done ? null : claim.claimed_by}
        WHERE id = ${claim.id} AND state IN ('claimed', 'unlinked') AND claim_epoch = ${claim.claim_epoch}
          AND run_id = ${claim.run_id}`;
    }),
  };
};
