import type { RunId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  type OrchestratorMcpThreadSendResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { providerTurnCapabilities } from "../orchestration-v2/CommandPolicy.ts";
import {
  nukoAnswersThisTurn,
  nukoContinues,
  nukoIsHandoff,
  nukoIsSameTurn,
  nukoTurnRunIds,
} from "./botChat/sharedTurn.ts";
import { nukoIsQuestionAnswerMessage } from "./botChat/answerMessage.ts";
import { nukoHoldsCardAnswer } from "./ownerJoins.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";

export const NUKO_SEND_CHOICE_DESCRIPTION =
  "`steer` sends it now: an idle Bot starts, a running turn reads it at its next tool call. Use it for an answer, a correction, a stop, or anything the Bot needs for what it is doing. `queue` gives it a turn of its own after the current one, for new, separate work. While the Bot waits on the user's answer or approval, `steer` sends nothing and says so.";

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
    required: [
      ...(required ?? []).filter((name) => name !== "mode"),
      "mode",
      ...(tool === "t3_bot_message" ? ["needsAnswer"] : []),
    ],
  };
};

type Dispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

export const nukoIsSendNow = (
  command: Pick<
    Dispatch,
    "deliveryIntent" | "createdBy" | "creationSource" | "nukoAutoBotReply" | "messageId"
  >,
) =>
  command.deliveryIntent === "steer" &&
  command.createdBy === "agent" &&
  (command.creationSource === "mcp" ||
    command.nukoAutoBotReply === true ||
    nukoIsQuestionAnswerMessage(command.messageId));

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

type Turns = Pick<OrchestrationV2ThreadProjection, "runs" | "messages">;

export const nukoWithEarlierTurns = Effect.fnUntraced(function* <
  P extends Turns & Pick<OrchestrationV2ThreadProjection, "thread">,
  E,
>(
  projection: P,
  command: Pick<Dispatch, "nukoAutoBotReply" | "nukoAskingRuns">,
  running: OrchestrationV2Run,
  read: (runId: RunId) => Effect.Effect<Turns, E>,
) {
  if (command.nukoAutoBotReply !== true || !nukoIsBot(projection.thread)) return projection;
  const runs = new Map(projection.runs.map((run) => [run.id, run]));
  const messages = new Map(projection.messages.map((message) => [message.id, message]));
  const wasRead = new Set<RunId>([running.id]);
  const readTurn = Effect.fnUntraced(function* (runId: RunId) {
    wasRead.add(runId);
    const turn = yield* read(runId);
    for (const run of turn.runs) if (!runs.has(run.id)) runs.set(run.id, run);
    for (const message of turn.messages) messages.set(message.id, message);
    return runs.get(runId);
  });
  const readBack = Effect.fnUntraced(function* (from: OrchestrationV2Run | undefined) {
    for (let run = from; run !== undefined;) {
      const earlierId = nukoContinues(run);
      if (earlierId === undefined || wasRead.has(earlierId)) return;
      const earlier: OrchestrationV2Run | undefined = yield* readTurn(earlierId);
      run = earlier !== undefined && nukoIsSameTurn(earlier, run) ? earlier : undefined;
    }
  });
  yield* readBack(running);
  for (const { botThreadId, originRunId } of command.nukoAskingRuns ?? [])
    if (botThreadId === projection.thread.id && !wasRead.has(originRunId))
      yield* readBack(yield* readTurn(originRunId));
  return { ...projection, runs: [...runs.values()], messages: [...messages.values()] };
});

export const nukoSendNowRefusal = (
  projection: Pick<
    OrchestrationV2ThreadProjection,
    | "thread"
    | "runs"
    | "messages"
    | "providerTurns"
    | "providerThreads"
    | "providerSessions"
    | "runtimeRequests"
  >,
  command: Pick<
    Dispatch,
    | "nukoAutoBotReply"
    | "nukoBotGroup"
    | "attachments"
    | "createdBy"
    | "creationSource"
    | "nukoAskingRuns"
  >,
  targetRunId: RunId,
): "owner" | "other" | "turn" | ReadonlyArray<RuntimeRequestId> | undefined => {
  const target = projection.runs.find((run) => run.id === targetRunId);
  if (target === undefined) return undefined;
  const requestIds = waitsOnUser(projection, target);
  if (requestIds.length > 0) return command.nukoAutoBotReply === true ? "owner" : requestIds;
  if (
    command.attachments.length > 0 &&
    providerTurnCapabilities(projection, target)?.activeSteeringAcceptsAttachments === false
  )
    return "turn";
  if (nukoHoldsCardAnswer(projection, targetRunId)) return "owner";
  if (command.nukoBotGroup !== undefined) {
    const { groupId, conversationId } = command.nukoBotGroup;
    const opener = projection.messages.find((message) => message.id === target.userMessageId);
    return opener?.nukoBotGroup?.groupId === groupId &&
      opener.nukoBotGroup.conversationId === conversationId
      ? undefined
      : "other";
  }
  if (command.nukoAutoBotReply !== true || !nukoIsBot(projection.thread)) return undefined;
  const joining = projection.runs.filter(
    (run) => run.status === "queued" && run.steerWhenReadyRunId === targetRunId,
  );
  const inTurn = new Set<RunId | null>([targetRunId, ...joining.map((run) => run.id)]);
  const isPrivate =
    (target.nukoVisibility ?? "private") === "private" || target.nukoShowsByCardOnly === true;
  if (
    !isPrivate ||
    projection.messages.some((message) => inTurn.has(message.runId) && nukoIsOwnerMessage(message))
  )
    return "owner";
  const self = projection.thread.id;
  const turn = new Set(nukoTurnRunIds(projection.runs, target));
  if (nukoAnswersThisTurn(self, command, turn)) return undefined;
  const origins = new Set(
    (command.nukoAskingRuns ?? []).flatMap(({ originRunId }) => {
      const asked = projection.runs.find((run) => run.id === originRunId);
      return asked === undefined ? [originRunId] : nukoTurnRunIds(projection.runs, asked);
    }),
  );
  const botWaits = projection.runs.some(
    (run) =>
      (turn.has(run.id) || origins.has(run.id)) &&
      (run.nukoAskingRuns ?? []).some((asking) => asking.botThreadId !== self),
  );
  const askerWrote = projection.messages.some(
    (message) =>
      message.runId !== null &&
      (turn.has(message.runId) || origins.has(message.runId)) &&
      nukoIsHandoff(self, message),
  );
  return botWaits || askerWrote ? "other" : undefined;
};

const NO_RUNNING_TURN = /has no running turn that can be steered/u;
const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const foundNoRunningTurn = (error: unknown) =>
  isMcpFailure(error) &&
  error.code === "thread_not_sendable" &&
  NO_RUNNING_TURN.test(error.message);

export const nukoSteerOrStart = <M, A, E, R>(
  mode: M,
  send: (mode: M | "queue") => Effect.Effect<A, E, R>,
) =>
  mode === "steer"
    ? send(mode).pipe(Effect.catchIf(foundNoRunningTurn, () => send("queue")))
    : send(mode);

const WAITS = {
  starting: "The turn is only starting. This joins it once it runs, or comes right after it.",
  stopping: "The turn is being stopped. This runs after it.",
  resuming: "A restart cut the current turn. That turn goes on first, then this runs.",
  limit: "The agent is at its usage limit. This runs once the limit resets.",
  owner:
    "The running turn is the user's or waits on their answer. This runs after it, in the order of the queue.",
  other: "The running turn is about something else, so this gets a turn of its own after it.",
  turn: "The agent takes no messages in this turn. This runs after it.",
} as const satisfies Record<NonNullable<OrchestrationV2Run["nukoWaitsFor"]>, string>;
const WAITS_IN_ONE_LINE: Record<keyof typeof WAITS, string> = {
  ...WAITS,
  resuming: "A restart cut the current turn. That turn goes on first, and this joins it.",
  owner:
    "The running turn is the user's or waits on their answer. This waits in line, and the agent reads it as soon as it can take it.",
  other:
    "The running turn is about something else. This waits in line, and the agent reads it as soon as it can take it.",
};

export const NUKO_ALREADY_SENT =
  "It was already sent with this `clientRequestId`, so nothing was sent again.";
export const NUKO_ONLY_RECORDED = "It is in the member's transcript and started no turn.";
export const NUKO_OLDER_MACHINE =
  "It reached the other machine, whose older version does not say what became of it.";

export const nukoDeliveryNote = (
  delivery: OrchestratorMcpThreadSendResult["delivery"],
  run: Pick<OrchestrationV2Run, "nukoWaitsFor" | "queueHeld" | "nukoInLine">,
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
            ? "It runs after the current turn, together with what other threads queued by then."
            : (run.nukoInLine === true ? WAITS_IN_ONE_LINE : WAITS)[run.nukoWaitsFor]
      }`;
  }
};
