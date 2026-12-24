import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestratorMcpThreadSendResult,
  RunId,
  RuntimeRequestId,
} from "@t3tools/contracts";
import { nukoIsBot, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";

export const NUKO_SEND_CHOICE_DESCRIPTION =
  "Required. `steer` sends it now: an idle thread starts a turn with it, a running turn reads it at its next tool call. Use it for an answer, a correction, a stop, or anything the other side needs for what it is doing. `queue` gives it a turn of its own after the current one: use it for new, separate work. While the thread waits on the user's answer or approval, `steer` sends nothing and says so. The result says what happened.";

const NO_CHOICE =
  'Nothing was sent: choose `mode`. "steer" sends it now, into the running turn if there is one. "queue" gives it a turn of its own after the current one.';

type Choice = "steer" | "queue" | "restart";

export const nukoSendChoice = <M extends Choice>(
  scope: Pick<McpInvocationScope, "client">,
  mode: M | "auto" | undefined,
) =>
  mode !== undefined && mode !== "auto"
    ? Effect.succeed<M | "steer">(mode as M)
    : scope.client?.linked === true
      ? Effect.succeed<M | "steer">("steer")
      : Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message: NO_CHOICE }));

const SEND_TOOLS = new Set([
  "t3_thread_send",
  "t3_bot_message",
  "t3_thread_send_attachments",
  "t3_bot_group_message",
]);

export const nukoAdvertiseSendChoice = <S>(tool: string, schema: S): S => {
  const { properties, required } = schema as {
    readonly properties?: Record<string, { readonly enum?: ReadonlyArray<string> }>;
    readonly required?: ReadonlyArray<string>;
  };
  const mode = properties?.mode;
  if (!SEND_TOOLS.has(tool) || mode?.enum === undefined) return schema;
  return {
    ...schema,
    properties: {
      ...properties,
      mode: { ...mode, enum: mode.enum.filter((value) => value !== "auto") },
    },
    required: [...(required ?? []).filter((name) => name !== "mode"), "mode"],
  };
};

type Dispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

export const nukoIsSendNow = (
  command: Pick<Dispatch, "deliveryIntent" | "createdBy" | "creationSource" | "nukoAutoBotReply">,
) =>
  command.deliveryIntent === "steer" &&
  command.createdBy === "agent" &&
  (command.creationSource === "mcp" || command.nukoAutoBotReply === true);

const waitsOnUser = (
  projection: Pick<OrchestrationV2ThreadProjection, "runtimeRequests" | "providerTurns">,
  run: Pick<OrchestrationV2Run, "activeAttemptId">,
): ReadonlyArray<RuntimeRequestId> => {
  const turns = new Set(
    projection.providerTurns.flatMap((turn) =>
      turn.status === "running" && turn.runAttemptId === run.activeAttemptId ? [turn.id] : [],
    ),
  );
  return projection.runtimeRequests.flatMap((request) =>
    request.status === "pending" &&
    request.kind !== "dynamic_tool_call" &&
    request.kind !== "auth_refresh" &&
    request.responseCapability.type === "live" &&
    request.providerTurnId !== null &&
    turns.has(request.providerTurnId)
      ? [request.id]
      : [],
  );
};

export const nukoSendNowRefusal = (
  projection: OrchestrationV2ThreadProjection,
  command: Pick<Dispatch, "nukoAutoBotReply" | "nukoBotGroup">,
  targetRunId: RunId,
): "owner" | "group" | ReadonlyArray<RuntimeRequestId> | undefined => {
  const target = projection.runs.find((run) => run.id === targetRunId);
  if (target === undefined) return undefined;
  const requestIds = waitsOnUser(projection, target);
  const byItself = command.nukoAutoBotReply === true || command.nukoBotGroup !== undefined;
  if (requestIds.length > 0) return byItself ? "owner" : requestIds;
  if (command.nukoBotGroup !== undefined) {
    const opener = projection.messages.find((message) => message.id === target.userMessageId);
    return opener?.nukoBotGroup?.groupId === command.nukoBotGroup.groupId ? undefined : "group";
  }
  return command.nukoAutoBotReply === true &&
    nukoIsBot(projection.thread) &&
    projection.messages.some(
      (message) => message.runId === targetRunId && nukoIsOwnerMessage(message),
    )
    ? "owner"
    : undefined;
};

const WAITS = {
  starting: "The turn is only starting. This joins it once it runs, or comes right after it.",
  stopping: "The turn is being stopped. This runs after it.",
  resuming: "A restart cut the current turn. That turn goes on first, then this runs.",
  owner: "The user is in the running turn, or it waits on their answer. This runs right after it.",
  group: "The running turn is about something else, so this gets a turn of its own after it.",
  turn: "The agent takes no messages in this turn. This runs after it.",
} as const satisfies Record<NonNullable<OrchestrationV2Run["nukoWaitsFor"]>, string>;

export const NUKO_ALREADY_SENT =
  "It was already sent with this `clientRequestId`, so nothing was sent again.";

export const nukoDeliveryNote = (
  delivery: OrchestratorMcpThreadSendResult["delivery"],
  run: Pick<OrchestrationV2Run, "nukoWaitsFor" | "queueHeld">,
) => {
  switch (delivery) {
    case "steered":
      return "It joined the running turn, which reads it at its next tool call.";
    case "started":
      return "It started a turn.";
    case "restarted":
      return "The running turn was stopped, and this took its place.";
    case "queued":
      return `Queued. ${
        run.queueHeld === true
          ? "The queue is on hold, for example after a stop. This runs once the queue goes on."
          : run.nukoWaitsFor === undefined
            ? "It runs as a turn of its own after the current one."
            : WAITS[run.nukoWaitsFor]
      }`;
  }
};
