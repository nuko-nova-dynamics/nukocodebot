import {
  EnvironmentId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import type { NotificationResponse } from "expo-notifications";
import type * as DateTime from "effect/DateTime";

export const PUSH_APPROVAL_CATEGORY = "NUKO_APPROVAL";
export const PUSH_APPROVAL_YES = "NUKO_APPROVAL_YES";
export const PUSH_APPROVAL_NO = "NUKO_APPROVAL_NO";

interface PushDestination {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly threadId: ThreadId;
}

export type PushRequest = PushDestination & {
  readonly kind: "approval" | "question";
  readonly requestId: RuntimeRequestId;
};

export type PushRoutine = PushDestination & {
  readonly kind: "routine";
  readonly routineTaskId: ScheduledTaskId;
};

export type PushReview = PushRequest | PushRoutine;
export type PushTarget = PushReview | (PushDestination & { readonly kind: "chat" });
export type PushApprovalDecision = "accept" | "decline";
export type PushResponse = {
  readonly target: PushTarget;
  readonly decision: PushApprovalDecision | null;
};

function validId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value === value.trim() &&
    value !== "." &&
    value !== ".." &&
    !/[\u0000-\u001f\u007f]|[\uD800-\uDFFF]/u.test(value)
  );
}

export function parsePushResponse(
  response: NotificationResponse,
  defaultAction: string,
): PushResponse | null {
  const { data, categoryIdentifier } = response.notification.request.content;
  const { actionIdentifier } = response;
  if (
    data?.nukoPush !== 1 ||
    !validId(data.environmentId) ||
    !validId(data.botThreadId) ||
    !validId(data.threadId)
  ) {
    return null;
  }
  const destination = {
    environmentId: EnvironmentId.make(data.environmentId),
    botThreadId: ThreadId.make(data.botThreadId),
    threadId: ThreadId.make(data.threadId),
  };
  if (actionIdentifier === defaultAction) {
    // A Bot's question card carries no request: it waits in the Bot's chat.
    if (
      data.kind === "message" ||
      data.kind === "failedNight" ||
      (data.kind === "question" && data.requestId === undefined)
    )
      return { target: { ...destination, kind: "chat" }, decision: null };
    if (data.kind === "routine" && validId(data.routineTaskId))
      return {
        target: {
          ...destination,
          kind: "routine",
          routineTaskId: ScheduledTaskId.make(data.routineTaskId),
        },
        decision: null,
      };
  }
  if ((data.kind !== "approval" && data.kind !== "question") || !validId(data.requestId))
    return null;
  const target: PushRequest = {
    ...destination,
    kind: data.kind,
    requestId: RuntimeRequestId.make(data.requestId),
  };
  if (actionIdentifier === defaultAction) return { target, decision: null };
  if (
    data.kind !== "approval" ||
    data.canApprove !== true ||
    categoryIdentifier !== PUSH_APPROVAL_CATEGORY
  )
    return null;
  if (actionIdentifier === PUSH_APPROVAL_YES) return { target, decision: "accept" };
  if (actionIdentifier === PUSH_APPROVAL_NO) return { target, decision: "decline" };
  return null;
}

export function takePushResponse(
  seen: Set<string>,
  response: NotificationResponse,
  defaultAction: string,
): PushResponse | null {
  const id = response.notification.request.identifier;
  if (!id || seen.has(id)) return null;
  const parsed = parsePushResponse(response, defaultAction);
  if (parsed === null) return null;
  seen.add(id);
  return parsed;
}

export function pushChatPath(target: PushTarget): string {
  const threadId =
    target.kind === "chat" || target.kind === "routine" ? target.botThreadId : target.threadId;
  return `/threads/${encodeURIComponent(target.environmentId)}/${encodeURIComponent(threadId)}`;
}

type RequestProjection = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runtimeRequests" | "turnItems" | "providerSessions"
>;

export function checkPushRequest(
  target: PushRequest,
  projection: RequestProjection,
): {
  readonly since: DateTime.Utc;
  readonly canAnswer: boolean;
  readonly question?: string;
} | null {
  if (
    projection.thread.id !== target.threadId ||
    projection.thread.archivedAt !== null ||
    projection.thread.deletedAt !== null
  ) {
    return null;
  }
  const request = projection.runtimeRequests.find((request) => request.id === target.requestId);
  if (target.kind === "question") {
    if (request?.status === "pending" && request.kind === "user_input") {
      const item = projection.turnItems.findLast(
        (item) => item.type === "user_input_request" && item.requestId === request.id,
      );
      if (item?.type === "user_input_request") {
        const question = item.questions[0]?.question;
        return {
          since: request.createdAt,
          canAnswer: false,
          ...(question === undefined ? {} : { question }),
        };
      }
    }
    const card = projection.turnItems.find(
      (item) =>
        String(item.id) === target.requestId &&
        ((item.type === "secret_request" && item.secretStatus === "pending") ||
          (item.type === "link_request" && item.linkStatus === "pending")),
    );
    return card ? { since: card.startedAt ?? card.updatedAt, canAnswer: false } : null;
  }
  if (
    request?.status !== "pending" ||
    request.kind === "user_input" ||
    request.kind === "auth_refresh" ||
    request.kind === "dynamic_tool_call"
  ) {
    return null;
  }
  const card = projection.turnItems.findLast(
    (item) =>
      item.type === "approval_request" &&
      item.requestId === request.id &&
      item.nodeId === request.nodeId,
  );
  const capability = request.responseCapability;
  const session =
    capability.type === "live"
      ? projection.providerSessions.find((session) => session.id === capability.providerSessionId)
      : undefined;
  const canAnswer =
    card?.type === "approval_request" &&
    card.status === "waiting" &&
    session !== undefined &&
    session.status !== "stopped" &&
    session.status !== "error" &&
    (card.options === undefined ||
      (card.options.some((option) => option.decision === "accept") &&
        card.options.some((option) => option.decision === "decline")));
  return { since: request.createdAt, canAnswer };
}
