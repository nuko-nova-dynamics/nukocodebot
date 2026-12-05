// Keep the query's expression identical to the partial index. The guard lets an existing
// malformed projection row survive the additive migration without matching the lookup.
export const MANUAL_CONTINUATION_SOURCE =
  "CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.manualContinuationOfRunId') END";

export const FIRST_MANUAL_CONTINUATION_SQL = `
  SELECT payload_json FROM orchestration_v2_projection_runs
  WHERE thread_id = ? AND (${MANUAL_CONTINUATION_SOURCE}) = ?
  ORDER BY ordinal ASC
  LIMIT 1
`;
