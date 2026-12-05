import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { MANUAL_CONTINUATION_SOURCE } from "../../orchestration-v2/manualContinuationLookup.ts";

// Only runs with an explicit manual continuation need a reverse lookup entry.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_manual_continuation_idx
    ON orchestration_v2_projection_runs(thread_id, (${sql.literal(MANUAL_CONTINUATION_SOURCE)}), ordinal)
    WHERE (${sql.literal(MANUAL_CONTINUATION_SOURCE)}) IS NOT NULL
  `;
});
