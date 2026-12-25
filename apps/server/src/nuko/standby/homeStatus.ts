import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { StandbyApproval, type StandbyStatus } from "@t3tools/contracts/nuko/standby";
import * as Schema from "effect/Schema";

import type { HomeCopyRow } from "./copyStore.ts";

const isApproval = Schema.is(StandbyApproval);

/**
 * What home says about a Bot's standby. A copy the standby holds but its owner has not approved
 * cannot take a message, so it is not ready. An older standby never says, and a current copy there
 * stays ready with no approval reported. `copyReady` is the copy alone, so a client that reads the
 * approval from the standby itself still needs it before calling the standby ready.
 */
export function homeStandbyStatus(
  home: EnvironmentId,
  row: HomeCopyRow | undefined,
): StandbyStatus {
  if (row === undefined) {
    return {
      homeEnvironmentId: home,
      standbyEnvironmentId: null,
      status: "none",
      lastCopiedAt: null,
      reason: null,
    };
  }
  const approval = isApproval(row.approval) ? row.approval : undefined;
  const copied = row.reason === null && row.acknowledged_revision === row.revision;
  return {
    homeEnvironmentId: home,
    standbyEnvironmentId: EnvironmentId.make(row.standby),
    status: copied && (approval === undefined || approval === "approved") ? "ready" : "not-ready",
    lastCopiedAt: row.last_copied_at,
    reason: row.reason,
    enrollmentId: row.enrollment_id,
    copyReady: copied,
    ...(approval === undefined
      ? {}
      : {
          approval,
          ...(row.approval_checked_at == null
            ? {}
            : { approvalCheckedAt: row.approval_checked_at }),
        }),
  };
}
