import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { StandbyApproval } from "@t3tools/contracts/nuko/standby";
import type {
  StandbyEnrollment,
  StandbyEnrollmentDecision,
} from "@t3tools/contracts/nuko/standbyChat";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import * as PeerLinks from "../../peer/PeerLinks.ts";
import { standbyError } from "./peerCopy.ts";

const ensureStandbyApprovals = Effect.fn("StandbyChat.ensureApprovals")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_standby_chat_approval (
      enrollment_id TEXT PRIMARY KEY,
      approved INTEGER NOT NULL
    )
  `;
  // Added later; decisions made before it have no time.
  const columns = yield* sql<{
    readonly name: string;
  }>`PRAGMA table_info(nuko_standby_chat_approval)`;
  if (!columns.some(({ name }) => name === "decided_at"))
    yield* sql`ALTER TABLE nuko_standby_chat_approval ADD COLUMN decided_at TEXT`;
});

interface ApprovalRow {
  readonly enrollment_id: string;
  readonly home: string;
  readonly bot: string;
  readonly name: string;
  readonly approved: number | null;
  readonly decided_at: string | null;
}

const enrollmentError = () => standbyError("This incoming standby copy is unavailable.");

export const standbyApprovals = Effect.fn("StandbyChat.approvals")(function* (
  sql: SqlClient.SqlClient,
) {
  const links = yield* PeerLinks.PeerLinks;
  yield* ensureStandbyApprovals(sql).pipe(Effect.mapError(enrollmentError));
  const labels = links.names.pipe(
    Effect.map((names) => new Map(names.map(({ environmentId, label }) => [environmentId, label]))),
    Effect.orElseSucceed(() => new Map<EnvironmentId, string>()),
  );
  const toEnrollment = (
    row: ApprovalRow,
    names: ReadonlyMap<EnvironmentId, string>,
  ): StandbyEnrollment => {
    const homeEnvironmentId = EnvironmentId.make(row.home);
    return {
      homeEnvironmentId,
      botThreadId: ThreadId.make(row.bot),
      enrollmentId: row.enrollment_id,
      name: row.name,
      homeLabel: names.get(homeEnvironmentId) ?? homeEnvironmentId,
      status: approvalStatus(row.approved),
      ...(row.decided_at === null ? {} : { decidedAt: row.decided_at }),
    };
  };

  const list = Effect.fn("StandbyChat.listEnrollments")(function* () {
    const rows = yield* sql<ApprovalRow>`
      SELECT copy.enrollment_id, copy.home, copy.bot, json_extract(copy.snapshot_json, '$.name') AS name, decision.approved,
        decision.decided_at
      FROM nuko_standby_copy AS copy
      INNER JOIN nuko_standby_chat_protocol AS protocol USING(enrollment_id)
      LEFT JOIN nuko_standby_chat_approval AS decision USING(enrollment_id)
      WHERE copy.snapshot_json IS NOT NULL
      ORDER BY (decision.approved IS NULL) DESC, copy.rowid DESC
    `.pipe(Effect.mapError(enrollmentError));
    const names = yield* labels;
    return { enrollments: rows.map((row) => toEnrollment(row, names)) };
  });

  const decide = Effect.fn("StandbyChat.decideEnrollment")(function* (
    input: StandbyEnrollmentDecision,
  ) {
    const [match] = yield* sql<ApprovalRow>`
      SELECT copy.enrollment_id, copy.home, copy.bot, json_extract(copy.snapshot_json, '$.name') AS name, decision.approved,
        decision.decided_at
      FROM nuko_standby_copy AS copy
      INNER JOIN nuko_standby_chat_protocol AS protocol USING(enrollment_id)
      LEFT JOIN nuko_standby_chat_approval AS decision USING(enrollment_id)
      WHERE copy.enrollment_id = ${input.enrollmentId} AND copy.home = ${input.homeEnvironmentId}
        AND copy.bot = ${input.botThreadId} AND copy.snapshot_json IS NOT NULL
    `.pipe(Effect.mapError(enrollmentError));
    if (match === undefined) return yield* enrollmentError();
    const approved = input.approved ? 1 : 0;
    const decidedAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO nuko_standby_chat_approval (enrollment_id, approved, decided_at)
      VALUES (${match.enrollment_id}, ${approved}, ${decidedAt})
      ON CONFLICT(enrollment_id) DO UPDATE SET approved = excluded.approved,
        decided_at = excluded.decided_at
    `.pipe(Effect.mapError(enrollmentError));
    return toEnrollment({ ...match, approved, decided_at: decidedAt }, yield* labels);
  });

  /** What this standby tells home about one request it holds. */
  const approvalOf = (enrollmentId: string) =>
    sql<{ readonly approved: number }>`
      SELECT approved FROM nuko_standby_chat_approval WHERE enrollment_id = ${enrollmentId}
    `.pipe(
      Effect.map(([row]): StandbyApproval => approvalStatus(row?.approved ?? null)),
      Effect.mapError(enrollmentError),
    );

  return { list, decide, approvalOf };
});

const approvalStatus = (approved: number | null): StandbyApproval =>
  approved === null ? "pending" : approved === 1 ? "approved" : "declined";
