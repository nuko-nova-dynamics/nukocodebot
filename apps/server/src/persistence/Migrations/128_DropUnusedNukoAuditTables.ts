import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Drop write-only audit tables left behind by removed Nuko diagnostic flushers.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE IF EXISTS nuko_push_decision_audit`;
  yield* sql`DROP TABLE IF EXISTS nuko_linked_cancel_audit`;
});
