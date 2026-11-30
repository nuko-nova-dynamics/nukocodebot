import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Sqlite from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as PeerLinks from "../../peer/PeerLinks.ts";
import { ensureChatTables, saveChatSupport } from "./chatStore.ts";
import { ensureCopyTables } from "./copyStore.ts";
import { standbyApprovals } from "./standbyApproval.ts";

const homeEnvironmentId = EnvironmentId.make("home");
const botThreadId = ThreadId.make("bot-1");
const enrollmentId = "enrollment-approved-by-owner";
const links = Layer.mock(PeerLinks.PeerLinks)({
  names: Effect.succeed([{ environmentId: homeEnvironmentId, label: "Home fixture" }]),
});

it.layer(Layer.merge(Sqlite.layer({ filename: ":memory:" }), links))(
  "local standby approval",
  (it) => {
    it.effect(
      "requires an exact home, bot, and enrollment before approval and supports revocation",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* ensureCopyTables(sql);
          yield* ensureChatTables(sql);
          const approval = yield* standbyApprovals(sql);
          yield* sql`
        INSERT INTO nuko_standby_copy (enrollment_id, home, bot, session_id, revision, snapshot_json)
        VALUES (${enrollmentId}, ${homeEnvironmentId}, ${botThreadId}, 'session', 1, '{"name":"Fixture bot"}')
      `;
          yield* saveChatSupport(sql, enrollmentId, true);

          const initial = yield* approval.list();
          assert.deepEqual(
            initial.enrollments.map(({ name, homeLabel, status }) => [name, homeLabel, status]),
            [["Fixture bot", "Home fixture", "pending"]],
          );

          assert.equal(yield* approval.approvalOf(enrollmentId), "pending");
          assert.isUndefined(initial.enrollments[0]?.decidedAt);

          const decision = { homeEnvironmentId, botThreadId, enrollmentId, approved: true };
          yield* approval
            .decide({ ...decision, botThreadId: ThreadId.make("other") })
            .pipe(Effect.flip);
          assert.equal((yield* approval.list()).enrollments[0]?.status, "pending");
          const approved = yield* approval.decide(decision);
          assert.equal(approved.status, "approved");
          assert.isString(approved.decidedAt);
          assert.equal((yield* approval.list()).enrollments[0]?.decidedAt, approved.decidedAt);
          assert.equal(yield* approval.approvalOf(enrollmentId), "approved");
          assert.equal(
            (yield* approval.decide({ ...decision, approved: false })).status,
            "declined",
          );
          assert.equal(yield* approval.approvalOf(enrollmentId), "declined");
          assert.equal((yield* approval.list()).enrollments[0]?.status, "declined");
        }),
    );
  },
);
