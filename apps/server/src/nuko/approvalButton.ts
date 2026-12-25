import type { RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoApprovalOffers } from "@t3tools/contracts/nuko/notifications";
import * as Effect from "effect/Effect";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";

export type NukoTypedDecision = "accept" | "decline";

export const nukoApprovalButton = Effect.fn("Nuko.approvalButton")(function* (
  threadId: ThreadId,
  requestId: RuntimeRequestId,
  decision: NukoTypedDecision,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const { runtimeRequests, turnItems } = yield* threads.getThreadRecords(
    threadId,
    ["runtimeRequests", "turnItems"],
    { turnItemTypes: ["approval_request"] },
  );
  const request = runtimeRequests.find(({ id }) => id === requestId);
  if (request === undefined || request.status !== "pending") return "ended";
  if (runtimeRequests.some(({ id, status }) => id !== requestId && status === "pending"))
    return "not-alone";
  const item = turnItems.findLast(
    (candidate) => candidate.type === "approval_request" && candidate.requestId === requestId,
  );
  return request.kind !== "user_input" &&
    request.kind !== "dynamic_tool_call" &&
    request.kind !== "auth_refresh" &&
    request.responseCapability.type === "live" &&
    nukoApprovalOffers(item?.type === "approval_request" ? item.options : undefined, decision)
    ? "shown"
    : "hidden";
});
