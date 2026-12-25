import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { sourceControlDefinitions } from "../../sourceControl/sourceControlDefinitions.ts";
import { threadPullRequestKeyOf } from "../../sourceControl/threadPullRequests.ts";
import { makeBotWakeBatch } from "../botWakeBatch.ts";
import { OPEN_WORK_THRESHOLDS } from "./thresholds.ts";

/** Server-only context set by the reaction to the worker's completed create command, not link input. */
export const WorkerCreatedPullRequest = Context.Reference<
  | {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly prKey: string;
    }
  | undefined
>("t3/nuko/WorkerCreatedPullRequest", { defaultValue: () => undefined });

/** Distinguishes an actual host summary from the same event sent by a regular client command. */
export const WorkerPullRequestObservation = Context.Reference<
  | {
      readonly threadId: ThreadId;
      readonly prKey: string;
      readonly linkedAt: string;
      readonly projectId: ProjectId;
      readonly originEventId: string;
      readonly linkIdentity: string;
      readonly state: "open" | "closed" | "merged";
      readonly at: string | null | undefined;
    }
  | undefined
>("t3/nuko/WorkerPullRequestObservation", { defaultValue: () => undefined });

export const ON_CURRENT_LATER_JOB = -1;

const LATER_COLUMNS = [
  ["reported_at", "TEXT"],
  ["later_job_by_owner", "INTEGER"],
  ["later_job_grant_json", "TEXT"],
] as const;

export const ensureReportedPullRequests = (sql: SqlClient.SqlClient) =>
  sql`
  CREATE TABLE IF NOT EXISTS nuko_open_work_pull_requests (
    thread_id TEXT NOT NULL,
    pr_key TEXT NOT NULL,
    project_id TEXT NOT NULL,
    link_identity TEXT NOT NULL,
    origin_event_id TEXT NOT NULL,
    linked_at TEXT NOT NULL,
    item_id TEXT NOT NULL REFERENCES nuko_open_work(id) ON DELETE CASCADE,
    round INTEGER NOT NULL,
    run_id TEXT NOT NULL,
    host_open INTEGER NOT NULL DEFAULT 0,
    pending_terminal TEXT,
    next_check_at INTEGER NOT NULL DEFAULT 0,
    assignment_generation INTEGER,
    reported_at TEXT,
    later_job_by_owner INTEGER,
    later_job_grant_json TEXT,
    PRIMARY KEY (thread_id, pr_key, linked_at)
  )
`.pipe(
    Effect.andThen(
      sql<{ name: string }>`PRAGMA table_info(nuko_open_work_pull_requests)`.pipe(
        Effect.tap((columns) =>
          Effect.forEach(
            LATER_COLUMNS.filter(([name]) => !columns.some((col) => col.name === name)),
            ([name, type]) =>
              sql.unsafe(`ALTER TABLE nuko_open_work_pull_requests ADD COLUMN ${name} ${type}`),
          ),
        ),
        Effect.flatMap((columns) =>
          columns.some((col) => col.name === "assignment_generation")
            ? Effect.void
            : sql
                .unsafe(
                  `ALTER TABLE nuko_open_work_pull_requests ADD COLUMN assignment_generation INTEGER`,
                )
                .pipe(
                  Effect.andThen(
                    sql`
                      UPDATE nuko_open_work_pull_requests
                      SET assignment_generation = (
                        SELECT w.assignment_generation FROM nuko_open_work w
                        WHERE w.id = nuko_open_work_pull_requests.item_id
                      )
                      WHERE assignment_generation IS NULL
                    `,
                  ),
                ),
        ),
      ),
    ),
    Effect.andThen(sql`
  CREATE INDEX IF NOT EXISTS nuko_open_work_pull_requests_item
    ON nuko_open_work_pull_requests (item_id)
`),
    Effect.andThen(sql`
  CREATE INDEX IF NOT EXISTS nuko_reported_pr_project_key ON nuko_open_work_pull_requests(project_id, pr_key)
`),
    Effect.andThen(sql`
  CREATE INDEX IF NOT EXISTS nuko_reported_pr_due ON nuko_open_work_pull_requests(next_check_at) WHERE host_open = 1
`),
  );

// At most eight reported PR bindings per sweep, not eight per Bot or per project.
// Move attempted bindings behind still-due peers, including after restart or a host failure.
const CLAIM_LIMIT = 8;
const CHECK_INTERVAL_MS = 5 * 60_000;
export const reportedPullRequestLinkIdentity = (link: ThreadPullRequestLink) =>
  JSON.stringify([link.host, link.repository, link.number, link.url]);
const settledCutoff = (nowMs: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(nowMs - OPEN_WORK_THRESHOLDS.keepSettledMs));
const reportedWakeKey = (botThreadId: ThreadId, itemId: string, round: number, prKey: string) =>
  `nuko-reported-pr:${JSON.stringify([botThreadId, itemId, round, prKey])}`;
const terminalDetail = (snapshot: ThreadPullRequestLink["snapshot"]) =>
  snapshot === null || snapshot.state === "open"
    ? null
    : JSON.stringify([
        snapshot.state,
        (snapshot.state === "closed" ? snapshot.closedAt : snapshot.mergedAt) ?? null,
      ]);
export const bindingKey = (thread: string, pr: string, linked: string) =>
  JSON.stringify([thread, pr, linked]);

export interface ReportedPullRequestOrigin {
  readonly eventId: string;
  readonly linkIdentity: string;
  readonly hostOpen: boolean;
}

/** Capture binding generations before the existing grouped host read, not after it returns. */
export const readReportedPullRequestOrigins = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  prKey: string,
) {
  if (
    (yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'nuko_open_work_pull_requests'`.pipe(
      NodeSqliteClient.readOnly,
    )).length === 0
  )
    return new Map<string, ReportedPullRequestOrigin>();
  const rows = yield* sql<{
    readonly thread_id: string;
    readonly linked_at: string;
    readonly origin_event_id: string;
    readonly link_identity: string;
    readonly host_open: number;
  }>`
    SELECT thread_id, linked_at, origin_event_id, link_identity, host_open
    FROM nuko_open_work_pull_requests WHERE project_id = ${projectId} AND pr_key = ${prKey}
  `;
  return new Map<string, ReportedPullRequestOrigin>(
    rows.map((row) => [
      bindingKey(row.thread_id, prKey, row.linked_at),
      {
        eventId: row.origin_event_id,
        linkIdentity: row.link_identity,
        hostOpen: row.host_open === 1,
      },
    ]),
  );
});
export const claimReportedPullRequests = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  nowMs: number,
) {
  // The general PR reactor can start before Nuko's first open-work owner has initialized its store.
  if (
    (yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'nuko_open_work_pull_requests'`.pipe(
      NodeSqliteClient.readOnly,
    )).length === 0
  )
    return new Set<string>();
  const due = yield* sql<{
    readonly thread_id: string;
    readonly pr_key: string;
    readonly linked_at: string;
  }>`
    UPDATE nuko_open_work_pull_requests SET next_check_at = ${nowMs + CHECK_INTERVAL_MS}
    WHERE rowid IN (
      SELECT pr.rowid FROM nuko_open_work_pull_requests pr
      JOIN nuko_open_work w ON w.id = pr.item_id AND (pr.reported_at IS NOT NULL
        OR (w.round = pr.round AND w.run_id = pr.run_id AND w.state = 'reported'))
      JOIN orchestration_v2_projection_threads owner ON owner.thread_id = w.bot_thread_id
      JOIN orchestration_v2_projection_threads worker ON worker.thread_id = pr.thread_id
      WHERE pr.host_open = 1 AND pr.next_check_at <= ${nowMs}
        AND w.environment_id = '' AND w.thread_id = pr.thread_id
        AND COALESCE(pr.reported_at, w.changed_at) >= ${settledCutoff(nowMs)}
        AND owner.archived_at IS NULL AND owner.deleted_at IS NULL
        AND json_extract(owner.payload_json, '$.botConfig.enabled') = 1
        AND json_extract(owner.payload_json, '$.botConfig.standbyOf') IS NULL
        AND json_extract(owner.payload_json, '$.lineage.parentThreadId') IS NULL
        AND worker.project_id = pr.project_id AND worker.archived_at IS NULL AND worker.deleted_at IS NULL
        AND (json_extract(worker.payload_json, '$.settledOverride') = 'settled' OR json_extract(worker.payload_json, '$.settledAt') IS NOT NULL)
        AND EXISTS (
          SELECT 1 FROM json_each(worker.payload_json, '$.pullRequests') AS l
          WHERE json_extract(l.value, '$.linkedAt') = pr.linked_at
            AND json_array(json_extract(l.value,'$.host'), json_extract(l.value,'$.repository'),
                           json_extract(l.value,'$.number'), json_extract(l.value,'$.url')) = pr.link_identity
            AND json_extract(l.value, '$.source') = 'created'
            AND json_type(l.value, '$.watch') IS NULL AND json_type(l.value, '$.endedWatch') IS NULL
            AND (json_extract(l.value,'$.snapshot.state') = 'open'
              OR (json_extract(l.value,'$.snapshot.state') = json_extract(pr.pending_terminal, '$[0]')
                AND json_extract(pr.pending_terminal, '$[1]') IS
                  CASE json_extract(l.value,'$.snapshot.state')
                    WHEN 'merged' THEN json_extract(l.value,'$.snapshot.mergedAt')
                    WHEN 'closed' THEN json_extract(l.value,'$.snapshot.closedAt')
                  END))
        )
        AND json_extract(worker.payload_json, '$.botConfig.standbyOf') IS NULL
      ORDER BY pr.next_check_at, pr.rowid LIMIT ${CLAIM_LIMIT}
    ) RETURNING thread_id, pr_key, linked_at
  `;
  return new Set(due.map((r) => bindingKey(r.thread_id, r.pr_key, r.linked_at)));
});

type Threads = Pick<ProjectionStore.ProjectionStoreV2Shape, "findThread">;
const live = (thread: { readonly archivedAt: unknown; readonly deletedAt: unknown } | null) =>
  thread !== null && thread.archivedAt === null && thread.deletedAt === null;

/** Before the projection changes, in the SAME append transaction. The existing queue resumes after restart. */
export const stageReportedPullRequest = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threads: Threads,
  event: OrchestrationV2DomainEvent,
) {
  if (event.type === "thread.pull-request-synced") {
    const ready =
      yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'nuko_open_work_pull_requests'`;
    if (ready.length === 0) return;
    // This event is also the unlink boundary. A link added again in the same millisecond
    // must not inherit this binding just because its URL and linkedAt are identical.
    const priorBindings = yield* sql<{
      rowid: number;
      project_id: string;
      linked_at: string;
      link_identity: string;
    }>`
      SELECT rowid, project_id, linked_at, link_identity FROM nuko_open_work_pull_requests WHERE thread_id = ${event.threadId}
    `;
    if (priorBindings.length > 0) {
      // Preserve created-PR bindings across watch state changes so merge-grant provenance stays
      // intact; claimReportedPullRequests and pull-request-link-updated already skip watched links.
      const retained = new Set(
        (event.payload.pullRequests ?? [])
          .filter((link) => link.source === "created")
          .map((link) => JSON.stringify([link.linkedAt, reportedPullRequestLinkIdentity(link)])),
      );
      const removed = priorBindings
        .filter(
          (row) =>
            row.project_id !== event.payload.projectId ||
            !retained.has(JSON.stringify([row.linked_at, row.link_identity])),
        )
        .map((row) => row.rowid);
      if (removed.length > 0)
        yield* sql`DELETE FROM nuko_open_work_pull_requests WHERE ${sql.in("rowid", removed)}`;
    }
    const origin = yield* WorkerCreatedPullRequest;
    if (
      origin?.threadId !== event.threadId ||
      !live(event.payload) ||
      event.payload.botConfig?.standbyOf !== undefined
    )
      return;
    const link = event.payload.pullRequests?.find(
      (candidate) =>
        candidate.source === "created" && threadPullRequestKeyOf(candidate) === origin.prKey,
    );
    if (link === undefined || link.snapshot !== null) return;
    const prior = yield* threads.findThread(event.threadId);
    if (prior?.pullRequests?.some((item) => threadPullRequestKeyOf(item) === origin.prKey)) return;
    const items = yield* sql<{
      readonly id: string;
      readonly round: number;
      readonly assignment_generation: number;
      readonly job_by_owner: number | null;
    }>`
      SELECT id, round, assignment_generation, job_by_owner FROM nuko_open_work WHERE environment_id = ''
        AND thread_id = ${event.threadId} AND run_id = ${origin.runId}
        AND state IN ('running', 'needsInput', 'ended', 'reported')
      LIMIT 2
    `;
    // Multiple legitimate delegators must not be guessed from the current grouping.
    if (items.length !== 1) return;
    const item = items[0]!;
    const job = item.job_by_owner === null ? null : ON_CURRENT_LATER_JOB;
    yield* sql`
      INSERT OR IGNORE INTO nuko_open_work_pull_requests
        (thread_id, pr_key, linked_at, item_id, round, run_id, project_id, link_identity, origin_event_id, assignment_generation, later_job_by_owner)
      VALUES (${event.threadId}, ${origin.prKey}, ${link.linkedAt}, ${item.id}, ${item.round},
        ${origin.runId}, ${event.payload.projectId}, ${reportedPullRequestLinkIdentity(link)}, ${event.id}, ${item.assignment_generation}, ${job})
    `;
    return;
  }
  if (event.type !== "thread.pull-request-link-updated") return;
  const link = event.payload;
  const snapshot = link.snapshot;
  if (link.source !== "created" || snapshot === null) return;
  // A regular explicit PR watch already reports its own change.
  if (link.watch !== undefined || link.endedWatch !== undefined) return;
  const observed = yield* WorkerPullRequestObservation;
  const prKey = threadPullRequestKeyOf(link);
  const terminal = snapshot.state;
  const at =
    terminal === "merged"
      ? snapshot.mergedAt
      : terminal === "closed"
        ? snapshot.closedAt
        : undefined;
  if (
    observed?.threadId !== event.threadId ||
    observed.prKey !== prKey ||
    observed.linkedAt !== link.linkedAt ||
    observed.state !== terminal ||
    observed.at !== at
  )
    return;

  const dbReady = yield* sql`
    SELECT 1 FROM sqlite_schema WHERE name = 'nuko_open_work_pull_requests'
  `;
  if (dbReady.length === 0) return;

  const worker = yield* threads.findThread(event.threadId);
  const previous = worker?.pullRequests?.find(
    (candidate) =>
      candidate.linkedAt === link.linkedAt && threadPullRequestKeyOf(candidate) === prKey,
  );
  if (
    !live(worker) ||
    worker?.projectId !== observed.projectId ||
    worker.botConfig?.standbyOf !== undefined ||
    previous?.source !== "created" ||
    reportedPullRequestLinkIdentity(previous) !== observed.linkIdentity ||
    previous.watch !== undefined ||
    previous.endedWatch !== undefined
  )
    return;

  const binding = sql`pr.thread_id = ${event.threadId} AND pr.pr_key = ${prKey}
    AND pr.linked_at = ${link.linkedAt} AND pr.origin_event_id = ${observed.originEventId}
    AND pr.project_id = ${observed.projectId} AND pr.link_identity = ${observed.linkIdentity}`;
  if (terminal === "open") {
    yield* sql`
      UPDATE nuko_open_work_pull_requests AS pr
      SET host_open = 1, pending_terminal = NULL, link_identity = ${reportedPullRequestLinkIdentity(link)}
      WHERE ${binding}
    `;
    return;
  }
  const address = sourceControlDefinitions.parseChangeRequestUrl(link.url);
  if (address === null || threadPullRequestKeyOf(address.link) !== prKey) return;
  const url = new URL(link.url);
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return;
  url.search = "";
  url.hash = "";

  const [item] = yield* sql<{
    readonly id: string;
    readonly round: number;
    readonly bot_thread_id: ThreadId;
    readonly pending_terminal: string | null;
    readonly started_at: string;
    readonly changed_at: string;
  }>`
    SELECT work.id, pr.round, work.bot_thread_id, work.started_at,
      COALESCE(pr.reported_at, work.changed_at) AS changed_at, pr.pending_terminal
    FROM nuko_open_work_pull_requests pr
    JOIN nuko_open_work work ON work.id = pr.item_id AND (pr.reported_at IS NOT NULL
      OR (work.round = pr.round AND work.run_id = pr.run_id AND work.state = 'reported'))
    WHERE ${binding} AND pr.host_open = 1 AND work.environment_id = ''
  `;
  if (
    item === undefined ||
    DateTime.toEpochMillis(event.occurredAt) - Date.parse(item.changed_at) >
      OPEN_WORK_THRESHOLDS.keepSettledMs ||
    DateTime.toEpochMillis(event.occurredAt) < Date.parse(item.changed_at)
  )
    return;

  if (!(
    previous.snapshot?.state === "open" ||
    (item.pending_terminal !== null && terminalDetail(previous.snapshot) === item.pending_terminal)
  ))
    return;

  const owner = yield* threads.findThread(item.bot_thread_id);
  if (!live(owner) || !nukoIsBot(owner)) return;

  const terminalAt = Date.parse(at ?? "");
  if (!Number.isFinite(terminalAt)) {
    // Persist only a trusted incomplete observation. The scheduler matches the exact projection
    // instead of parsing its dates independently. A host may report a different terminal state
    // on retry if the PR reopened between reads; neither incomplete state sent a notice.
    yield* sql`
      UPDATE nuko_open_work_pull_requests AS pr
      SET pending_terminal = ${terminalDetail(snapshot)}, link_identity = ${reportedPullRequestLinkIdentity(link)}
      WHERE ${binding}
    `;
    return;
  }
  if (terminalAt < Date.parse(item.started_at)) return;

  const summary = `Worker PR #${link.number} was ${terminal}.`;
  const text = `${summary}\n${url.href}`;
  const key = reportedWakeKey(item.bot_thread_id, item.id, item.round, prKey);
  yield* makeBotWakeBatch(sql).queue(
    item.bot_thread_id,
    { key, text, notification: { source: { kind: "system" }, outcome: "updated", summary } },
    DateTime.toEpochMillis(event.occurredAt),
  );
  // Retire this exact incarnation with the queued wake in the same transaction. A later
  // reopen or differently timestamped replay cannot enqueue a second terminal notice.
  yield* sql`DELETE FROM nuko_open_work_pull_requests AS pr WHERE ${binding}`;
});
