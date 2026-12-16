import {
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
  OrchestratorMcpFailure,
  MessageId,
  CommandId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { AnswerSender, nukoAnswerAllowsText } from "./questionAnswerPrompt.ts";
import { nukoIncomingBotTurn } from "./botTurnNote.ts";
import { nukoIsPluginUserInput } from "./pluginUserInput.ts";

interface QuestionContext {
  readonly threads: ThreadManagement.ThreadManagementServiceShape;
  readonly scope: McpInvocationScope;
  readonly caller: Parameters<typeof nukoIncomingBotTurn>[1];
  readonly projection: { readonly thread: OrchestrationV2AppThread };
  readonly request: OrchestrationV2RuntimeRequest;
  readonly item: Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>;
}

export const nukoQuestionDispatch = <E, R>(read: Effect.Effect<QuestionContext, E, R>) =>
  Effect.flatMap(read, (context) => {
    if (nukoIsPluginUserInput(context.request.nativeRequestRef ?? context.item.nativeItemRef)) {
      return Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This prompt is for the user to answer directly, not an agent.",
        }),
      );
    }
    return Effect.succeed({
      ...context,
      threads: {
        ...context.threads,
        dispatch: (command: Parameters<QuestionContext["threads"]["dispatch"]>[0]) =>
          respondToBotQuestion(context, command),
      },
    });
  });

const respondToBotQuestion = Effect.fn("Nuko.respondToBotQuestion")(function* (
  { threads, caller, projection: { thread }, request, item, scope }: QuestionContext,
  command: Parameters<QuestionContext["threads"]["dispatch"]>[0],
) {
  const dispatch = threads.dispatch(command);
  if (command.type !== "runtime-request.respond") return yield* dispatch;
  const linkedSender = scope.client?.senderThread;
  const { nukoBotTurn, linkedSender: verifiedSender } = yield* nukoIncomingBotTurn(
    threads,
    caller,
    linkedSender,
    thread,
  );
  const sender =
    nukoBotTurn === undefined
      ? undefined
      : {
          nukoBotTurn,
          ...(caller === undefined ? {} : { senderThreadId: caller.id }),
          ...(verifiedSender === undefined ? {} : { linkedSender: verifiedSender }),
        };
  const answer =
    sender === undefined ? dispatch : dispatch.pipe(Effect.provideService(AnswerSender, sender));
  if (
    sender === undefined ||
    request.responseCapability.type !== "live" ||
    nukoAnswerAllowsText(item.nativeItemRef?.driver)
  )
    return yield* answer;
  const providerSessionId = request.responseCapability.providerSessionId;
  const stored = yield* threads.getThreadRecords(thread.id, ["runtimeRequests"], {}).pipe(
    Effect.orElseSucceed(() => ({
      runtimeRequests: [] as ReadonlyArray<OrchestrationV2RuntimeRequest>,
    })),
  );
  const current = stored.runtimeRequests.find((candidate) => candidate.id === request.id);
  if (current !== undefined && current.status !== "pending") return yield* answer;
  const providerSessions = yield* threads.getThreadRecords(thread.id, ["providerSessions"]).pipe(
    Effect.map((records) => records.providerSessions ?? []),
    Effect.orElseSucceed(() => []),
  );
  const turns = providerSessions.find((session) => session.id === providerSessionId)?.capabilities
    .turns;
  const canSteer =
    turns?.supportsActiveSteering === true && turns.activeSteeringInterruptsTools !== true;
  const commandId = CommandId.make(`${command.commandId}:bot-context`);
  const messageId = MessageId.make(commandId);
  const sendContext = (mode: "steer" | "queue") =>
    threads.sendToThread({
      projectId: thread.projectId,
      commandId,
      messageId,
      threadId: thread.id,
      ...sender,
      text: `Context for the Bot's answer to question request ${request.id}.`,
      mode,
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
    });
  if (canSteer) {
    const sent = yield* sendContext("steer").pipe(
      Effect.catch((cause) =>
        Effect.logWarning("The Bot context could not be steered into the worker.", cause).pipe(
          Effect.as(undefined),
        ),
      ),
    );
    if (sent !== undefined && sent.delivery === "steered") {
      if (typeof threads.awaitActiveSteerDelivery === "function")
        yield* threads.awaitActiveSteerDelivery(thread.id, {
          messageId,
          runId: sent.run.id,
        });
      return yield* answer;
    }
    if (sent !== undefined) return yield* answer;
  }
  const result = yield* answer;
  yield* sendContext("queue").pipe(
    Effect.catch((cause) =>
      Effect.logWarning("The question was answered but its Bot context could not be sent.", cause),
    ),
  );
  return result;
});
