import {
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
  OrchestratorMcpFailure,
  MessageId,
  CommandId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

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

const STEER_CONFIRMATION_TIMEOUT = "1 second";
const STEER_CONFIRMATION_POLL_INTERVAL = "50 millis";

const nukoSteerConfirmed = (
  item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
) =>
  item.status === "completed" &&
  (item.startedAt == null ||
    item.completedAt == null ||
    DateTime.isGreaterThan(item.completedAt, item.startedAt));

const nukoWaitForSteerConfirmation = Effect.fn("Nuko.waitForSteerConfirmation")(function* (
  threads: ThreadManagement.ThreadManagementServiceShape,
  threadId: ThreadId,
  delivery: { readonly messageId: MessageId; readonly runId: RunId },
) {
  const read = threads
    .getThreadRecords(threadId, ["turnItems"], {
      turnItemRunIds: [delivery.runId],
      turnItemTypes: ["user_message"],
    })
    .pipe(
      Effect.map(
        ({ turnItems }) =>
          turnItems.find(
            (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
              item.type === "user_message" && item.messageId === delivery.messageId,
          ) ?? null,
      ),
      Effect.orElseSucceed(
        ():
          | Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>
          | null
          | undefined => undefined,
      ),
    );
  const initial = yield* read;
  if (initial === undefined || initial === null) return false;
  if (nukoSteerConfirmed(initial)) return true;
  if (initial.status === "cancelled") return false;
  const wait = Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep(STEER_CONFIRMATION_POLL_INTERVAL);
      const item = yield* read;
      if (item === undefined || item === null) return false;
      if (nukoSteerConfirmed(item)) return true;
      if (item.status === "cancelled") return false;
    }
  });
  return yield* wait.pipe(
    Effect.timeoutOption(STEER_CONFIRMATION_TIMEOUT),
    Effect.map(Option.getOrElse(() => false)),
  );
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
  const sendContext = (mode: "steer" | "queue", suffix = "") => {
    const contextCommandId = CommandId.make(`${command.commandId}:bot-context${suffix}`);
    return threads.sendToThread({
      projectId: thread.projectId,
      commandId: contextCommandId,
      messageId: MessageId.make(contextCommandId),
      threadId: thread.id,
      ...sender,
      text: `Context for the Bot's answer to question request ${request.id}.`,
      mode,
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
    });
  };
  if (canSteer) {
    const sent = yield* sendContext("steer").pipe(
      Effect.catch((cause) =>
        Effect.logWarning("The Bot context could not be steered into the worker.", cause).pipe(
          Effect.as(undefined),
        ),
      ),
    );
    if (sent !== undefined && sent.delivery === "steered") {
      const contextMessageId = MessageId.make(`${command.commandId}:bot-context`);
      const confirmed = yield* Effect.gen(function* () {
        if (typeof threads.awaitActiveSteerDelivery === "function")
          yield* threads.awaitActiveSteerDelivery(thread.id, {
            messageId: contextMessageId,
            runId: sent.run.id,
          });
        return yield* nukoWaitForSteerConfirmation(threads, thread.id, {
          messageId: contextMessageId,
          runId: sent.run.id,
        });
      }).pipe(
        Effect.timeoutOption(STEER_CONFIRMATION_TIMEOUT),
        Effect.map(Option.getOrElse(() => false)),
      );
      if (confirmed) return yield* answer;
      yield* sendContext("queue", ":queued").pipe(
        Effect.catch((cause) =>
          Effect.logWarning(
            "The question was answered but its Bot context could not be sent.",
            cause,
          ),
        ),
      );
      return yield* answer;
    }
    if (sent !== undefined) return yield* answer;
  }
  yield* sendContext("queue").pipe(
    Effect.catch((cause) =>
      Effect.logWarning("The question was answered but its Bot context could not be sent.", cause),
    ),
  );
  return yield* answer;
});
