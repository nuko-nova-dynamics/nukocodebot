import {
  EnvironmentId,
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import type { NotificationResponse } from "expo-notifications";
import { expect, it } from "vite-plus/test";

import {
  checkPushRequest,
  parsePushResponse,
  PUSH_APPROVAL_CATEGORY,
  PUSH_APPROVAL_NO,
  PUSH_APPROVAL_YES,
  pushChatPath,
  takePushResponse,
  type PushRequest,
} from "./pushNotificationResponse";

const target = {
  kind: "approval",
  environmentId: EnvironmentId.make("server"),
  botThreadId: ThreadId.make("bot"),
  threadId: ThreadId.make("worker"),
  requestId: RuntimeRequestId.make("approval"),
} satisfies PushRequest;
const defaultAction = "expo.modules.notifications.actions.DEFAULT";
const payload = { nukoPush: 1, ...target, canApprove: true };

const response = (
  data: Record<string, unknown>,
  actionIdentifier: string,
  categoryIdentifier = PUSH_APPROVAL_CATEGORY,
): NotificationResponse =>
  ({
    actionIdentifier,
    notification: { request: { identifier: "one", content: { data, categoryIdentifier } } },
  }) as NotificationResponse;

it("consumes an APNs response once and parses direct payloads safely", () => {
  const seen = new Set<string>();
  const tapped = response(payload, PUSH_APPROVAL_YES);
  expect(takePushResponse(seen, tapped, defaultAction)).toEqual({ target, decision: "accept" });
  expect(takePushResponse(seen, tapped, defaultAction)).toBeNull();
  expect(pushChatPath(target)).toBe("/threads/server/worker");

  const cases: ReadonlyArray<readonly [NotificationResponse, unknown]> = [
    [response(payload, PUSH_APPROVAL_NO), { target, decision: "decline" }],
    [response({ ...payload, canApprove: false }, PUSH_APPROVAL_YES), null],
    [response(payload, PUSH_APPROVAL_YES, "SOMETHING_ELSE"), null],
    [response({ ...payload, kind: "question" }, PUSH_APPROVAL_NO), null],
    [response({ nukoPush: 1, environmentId: "server" }, defaultAction), null],
  ];
  for (const [resp, expected] of cases) {
    expect(parsePushResponse(resp, defaultAction)).toEqual(expected);
  }
  const chat = parsePushResponse(
    response({ ...payload, kind: "failedNight", deepLink: "https://elsewhere" }, defaultAction),
    defaultAction,
  );
  expect(chat?.target.kind).toBe("chat");
  expect(chat && pushChatPath(chat.target)).toBe("/threads/server/bot");
});

const since = DateTime.makeUnsafe("2026-11-28T05:00:00Z");
const nodeId = NodeId.make("node");
const providerSessionId = ProviderSessionId.make("session");
const request = {
  id: target.requestId,
  nodeId,
  status: "pending",
  kind: "command",
  responseCapability: { type: "live", providerSessionId },
  createdAt: since,
} as const;
const card = {
  type: "approval_request",
  requestId: target.requestId,
  nodeId,
  status: "waiting",
  options: [
    { decision: "accept", label: "Yes" },
    { decision: "decline", label: "No" },
  ],
} as const;
const projection = {
  thread: { id: target.threadId, archivedAt: null, deletedAt: null },
  runtimeRequests: [request],
  turnItems: [card],
  providerSessions: [{ id: providerSessionId, status: "running" }],
};
const inspect = (input: typeof projection) =>
  checkPushRequest(target, input as unknown as OrchestrationV2ThreadProjection);

it("never uses a replacement request or a different thread to answer the approval", () => {
  expect(inspect(projection)).toEqual({ since, canAnswer: true });
  expect(
    inspect({ ...projection, thread: { ...projection.thread, id: target.botThreadId } }),
  ).toBeNull();
  expect(
    inspect({
      ...projection,
      runtimeRequests: [{ ...request, id: RuntimeRequestId.make("another-approval") }],
    }),
  ).toBeNull();
});

it("leaves the request for review unless the exact live card offers both actions", () => {
  expect(inspect({ ...projection, providerSessions: [] })).toEqual({ since, canAnswer: false });
  expect(inspect({ ...projection, turnItems: [] })).toEqual({ since, canAnswer: false });
  expect(
    inspect({ ...projection, turnItems: [{ ...card, nodeId: NodeId.make("another-node") }] }),
  ).toEqual({ since, canAnswer: false });
  const onlyNo = {
    ...projection,
    turnItems: [{ ...card, options: [{ decision: "decline", label: "No" }] }],
  } as const;
  expect(checkPushRequest(target, onlyNo as unknown as OrchestrationV2ThreadProjection)).toEqual({
    since,
    canAnswer: false,
  });
});
