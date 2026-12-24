import {
  type CommandId,
  type EventId,
  type RuntimeRequestId,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderRef,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpDelegateTaskResult } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

const CLAUDE_PLUGIN_CALL_ID_PREFIX = "toolu_plugin_";
const CLAUDE_PLUGIN_AGENT_CALL_ID_PREFIX = "toolu_plugin_agent_";

/**
 * Claude Code reserves `toolu_plugin_` for plugin `$.ui.ask(...)` calls. They block synchronously
 * on the live callback, so never release them to chat messages, recover them as messages, or let
 * an agent answer them via MCP.
 */
export const nukoIsPluginUserInput = (
  ref: Pick<OrchestrationV2ProviderRef, "driver" | "nativeId"> | null | undefined,
): boolean =>
  ref?.driver === "claudeAgent" &&
  typeof ref.nativeId === "string" &&
  ref.nativeId.startsWith(CLAUDE_PLUGIN_CALL_ID_PREFIX) &&
  !ref.nativeId.startsWith(CLAUDE_PLUGIN_AGENT_CALL_ID_PREFIX);

/** Identifies a Claude plugin `$.ui.ask(...)` runtime request id from its encoded parts. */
const nukoIsPluginRuntimeRequestId = (requestId: string): boolean => {
  const parts = requestId.split(":");
  if (parts.length < 5 || parts[0] !== "runtime-request" || parts[1] !== "provider") {
    return false;
  }
  let driver: string;
  try {
    driver = decodeURIComponent(parts[2] ?? "");
  } catch {
    return false;
  }
  for (let index = 3; index + 1 < parts.length; index += 2) {
    if (parts[index] !== "native-request") continue;
    let nativeId: string;
    try {
      nativeId = decodeURIComponent(parts[index + 1] ?? "");
    } catch {
      return false;
    }
    return nukoIsPluginUserInput({
      driver: driver as OrchestrationV2ProviderRef["driver"],
      nativeId,
    });
  }
  return false;
};

/** Identifies a Claude plugin `$.ui.ask(...)` card from its derived `turn-item:runtime-request:` id. */
export const nukoIsPluginUserInputItemId = (itemId: string | null | undefined): boolean => {
  if (typeof itemId !== "string") return false;
  const outer = itemId.split(":");
  if (outer.length !== 3 || outer[0] !== "turn-item" || outer[1] !== "runtime-request") {
    return false;
  }
  try {
    return nukoIsPluginRuntimeRequestId(decodeURIComponent(outer[2] ?? ""));
  } catch {
    return false;
  }
};

/**
 * Maps trimmed `question.id` keys back to the exact raw question string Claude Code sent in
 * `AskUserQuestion.questions`, using `Object.fromEntries` so own keys like `__proto__` survive.
 */
export function nukoRestoreRawQuestionKeys<T extends Record<string, unknown>>(
  answers: T,
  rawQuestions: unknown,
): T {
  if (!Array.isArray(rawQuestions)) return answers;
  const rawByTrimmed = new Map<string, string>();
  const ambiguous = new Set<string>();
  let hasUntrimmed = false;
  for (const entry of rawQuestions) {
    if (typeof entry !== "object" || entry === null) continue;
    const raw = Reflect.get(entry, "question");
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (raw !== trimmed) hasUntrimmed = true;
    const existing = rawByTrimmed.get(trimmed);
    if (existing === undefined) rawByTrimmed.set(trimmed, raw);
    else if (existing !== raw) ambiguous.add(trimmed);
  }
  if (!hasUntrimmed) return answers;
  let changed = false;
  const entries: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(answers)) {
    const raw = !ambiguous.has(key) ? rawByTrimmed.get(key) : undefined;
    if (raw !== undefined && raw !== key && !Object.hasOwn(answers, raw)) {
      entries.push([raw, value]);
      changed = true;
    } else {
      entries.push([key, value]);
    }
  }
  return changed ? (Object.fromEntries(entries) as T) : answers;
}

/**
 * Single hook for `ClaudeAdapter.canUseTool`: skips phantom tool-call creation for plugin
 * `$.ui.ask(...)` prompts and restores raw question keys on `AskUserQuestion` allow results.
 */
export function nukoClaudeCanUseTool<
  TInput extends Record<string, unknown>,
  TCallbackOptions extends { readonly toolUseID: string },
  TResult extends { readonly behavior: string; readonly updatedInput?: Record<string, unknown> },
  E,
  R,
>(
  canUseToolEffect: (
    toolName: string,
    toolInput: TInput,
    callbackOptions: TCallbackOptions,
    options?: { readonly startToolCall?: boolean },
  ) => Effect.Effect<TResult, E, R>,
  toolName: string,
  toolInput: TInput,
  callbackOptions: TCallbackOptions,
): Effect.Effect<TResult, E, R> {
  const isPluginAsk =
    toolName === "AskUserQuestion" &&
    nukoIsPluginUserInput({
      driver: "claudeAgent" as OrchestrationV2ProviderRef["driver"],
      nativeId: callbackOptions.toolUseID,
    });
  return canUseToolEffect(
    toolName,
    toolInput,
    callbackOptions,
    isPluginAsk ? { startToolCall: false } : undefined,
  ).pipe(
    Effect.map((result) => {
      if (toolName !== "AskUserQuestion" || result.behavior !== "allow") return result;
      const updatedInput = result.updatedInput;
      if (typeof updatedInput !== "object" || updatedInput === null) return result;
      const answers = Reflect.get(updatedInput, "answers");
      if (typeof answers !== "object" || answers === null || Array.isArray(answers)) return result;
      const restored = nukoRestoreRawQuestionKeys(
        answers as Record<string, unknown>,
        toolInput.questions,
      );
      if (restored === answers) return result;
      return {
        ...result,
        updatedInput: { ...updatedInput, answers: restored },
      };
    }),
  );
}

/**
 * Single hook for `Orchestrator.planCommand`: skips releasing plugin `$.ui.ask(...)` prompts to
 * chat messages, and refuses answering any legacy message-mode plugin prompt as a chat message.
 */
export const nukoGuardPluginRuntimeRequestCommand = Effect.fn(
  "nukoGuardPluginRuntimeRequestCommand",
)(function* <E, P>(
  command:
    | {
        readonly type: "runtime-request.release-to-message";
        readonly commandId: CommandId;
        readonly threadId: ThreadId;
        readonly requestId: RuntimeRequestId;
      }
    | {
        readonly type: "runtime-request.respond";
        readonly commandId: CommandId;
        readonly threadId: ThreadId;
        readonly requestId: RuntimeRequestId;
        readonly decision?: string | undefined;
      }
    | { readonly type: string },
  projectionStore: {
    readonly getRuntimeResponseContext: (
      threadId: ThreadId,
      requestId: RuntimeRequestId,
    ) => Effect.Effect<
      {
        readonly request: OrchestrationV2RuntimeRequest | undefined;
        readonly item: OrchestrationV2TurnItem | undefined;
      },
      P
    >;
  },
  makeDispatchError: (cause: unknown) => E,
) {
  if (command.type === "runtime-request.release-to-message" && "requestId" in command) {
    const context = yield* projectionStore
      .getRuntimeResponseContext(command.threadId, command.requestId)
      .pipe(Effect.mapError(makeDispatchError));
    return nukoIsPluginUserInput(context.request?.nativeRequestRef ?? context.item?.nativeItemRef);
  }
  if (command.type === "runtime-request.respond" && "requestId" in command) {
    if (command.decision === "cancel" || command.decision === "decline") return false;
    const context = yield* projectionStore
      .getRuntimeResponseContext(command.threadId, command.requestId)
      .pipe(Effect.mapError(makeDispatchError));
    if (
      context.request?.status === "pending" &&
      context.request.responseCapability.type === "message" &&
      nukoIsPluginUserInput(context.request.nativeRequestRef ?? context.item?.nativeItemRef)
    ) {
      return yield* Effect.fail(makeDispatchError("This approval prompt is no longer active."));
    }
  }
  return false;
});

/**
 * Single hook for `ProviderRuntimeRecoveryService.reconcileProjection`: expires live and legacy
 * message-mode plugin prompts as `not_resumable` and cancels their waiting cards and nodes.
 */
export const nukoReconcilePluginUserInputs = Effect.fn("nukoReconcilePluginUserInputs")(function* <
  E,
>(input: {
  readonly threadId: ThreadId;
  readonly fallbackProviderInstanceId: ProviderInstanceId;
  readonly pendingRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly questionItems: ReadonlyMap<
    RuntimeRequestId,
    Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }>
  >;
  readonly nodes: ReadonlyArray<OrchestrationV2ThreadProjection["nodes"][number]>;
  readonly closedRequests: Array<OrchestrationV2RuntimeRequest>;
  readonly events: Array<OrchestrationV2DomainEvent>;
  readonly trigger: "startup" | "shutdown";
  readonly now: DateTime.Utc;
  readonly allocateEventId: () => Effect.Effect<EventId, E>;
  readonly resolveProviderInstanceId: (
    item: OrchestrationV2ThreadProjection["turnItems"][number],
  ) => ProviderInstanceId;
}) {
  for (const request of input.pendingRequests) {
    if (request.kind !== "user_input") continue;
    const item = input.questionItems.get(request.id);
    if (!nukoIsPluginUserInput(request.nativeRequestRef ?? item?.nativeItemRef)) continue;
    const expiredPayload: OrchestrationV2RuntimeRequest = {
      ...request,
      status: input.trigger === "startup" ? "expired" : "cancelled",
      responseCapability: {
        type: "not_resumable",
        reason: `The server ${input.trigger === "startup" ? "restarted" : "shut down"} before this runtime request was resolved.`,
      },
      resolvedAt: input.now,
    };
    const existingRequestIndex = input.events.findIndex(
      (event) => event.type === "runtime-request.updated" && event.payload.id === request.id,
    );
    if (existingRequestIndex >= 0) {
      const existing = input.events[existingRequestIndex]!;
      input.events[existingRequestIndex] = {
        ...existing,
        type: "runtime-request.updated",
        payload: expiredPayload,
      };
    } else {
      input.events.push({
        id: yield* input.allocateEventId(),
        type: "runtime-request.updated",
        threadId: input.threadId,
        nodeId: request.nodeId,
        occurredAt: input.now,
        payload: expiredPayload,
      });
    }
    if (!input.closedRequests.some((candidate) => candidate.id === request.id)) {
      input.closedRequests.push(request);
    }
    const providerInstanceId =
      item !== undefined ? input.resolveProviderInstanceId(item) : input.fallbackProviderInstanceId;
    if (
      item !== undefined &&
      (item.status === "pending" || item.status === "running" || item.status === "waiting") &&
      !input.events.some(
        (event) => event.type === "turn-item.updated" && event.payload.id === item.id,
      )
    ) {
      input.events.push({
        id: yield* input.allocateEventId(),
        type: "turn-item.updated",
        threadId: input.threadId,
        ...(item.runId === null ? {} : { runId: item.runId }),
        ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
        providerInstanceId,
        occurredAt: input.now,
        payload: {
          ...item,
          status: "cancelled",
          completedAt: input.now,
          updatedAt: input.now,
        },
      });
    }
    const staleNode = input.nodes.find(
      (candidate) =>
        candidate.id === request.nodeId &&
        (candidate.status === "pending" ||
          candidate.status === "running" ||
          candidate.status === "waiting"),
    );
    if (
      staleNode !== undefined &&
      !input.events.some(
        (event) => event.type === "node.updated" && event.payload.id === staleNode.id,
      )
    ) {
      input.events.push({
        id: yield* input.allocateEventId(),
        type: "node.updated",
        threadId: input.threadId,
        ...(staleNode.runId === null ? {} : { runId: staleNode.runId }),
        nodeId: staleNode.id,
        providerInstanceId,
        occurredAt: input.now,
        payload: {
          ...staleNode,
          status: "cancelled",
          completedAt: input.now,
        },
      });
    }
  }
});

/** Parent notice when a delegated child blocks on a user-only plugin prompt (cannot be answered via MCP). */
export const nukoDelegatedPluginPromptNotice = (
  task: Pick<OrchestrationV2Subagent, "id" | "childThreadId">,
  request: Pick<OrchestrationV2RuntimeRequest, "id" | "nativeRequestRef">,
): string | undefined => {
  if (!nukoIsPluginUserInput(request.nativeRequestRef) || task.childThreadId === null) {
    return undefined;
  }
  return `Delegated task ${task.id} is waiting on a user-only approval prompt on child thread ${task.childThreadId} (requestId ${request.id}). You cannot answer it with t3_pending_request; tell the user to answer the prompt directly on that thread's card. If it is no longer pending, it was answered or dismissed.`;
};

/** Guidance attached to blocking `delegate_task` / `task_status` results for user-only plugin prompts. */
export const nukoDelegateTaskPluginQuestionNext = (
  result: OrchestratorMcpDelegateTaskResult,
  runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>,
): OrchestratorMcpDelegateTaskResult => {
  if (!result.hasPendingQuestion) return result;
  const pluginPrompt = runtimeRequests.find(
    (request) =>
      request.kind === "user_input" &&
      request.status === "pending" &&
      request.responseCapability.type === "live" &&
      nukoIsPluginUserInput(request.nativeRequestRef),
  );
  if (pluginPrompt === undefined) return result;
  const target = result.link ?? `child thread ${result.childThreadId}`;
  return {
    ...result,
    next: `This child is waiting on a user-only approval prompt (${pluginPrompt.id}) on ${target}. You cannot answer it with t3_pending_request (action respond); ask the user to answer the prompt directly on ${target}'s card.`,
  };
};

/** Redacts plugin approval prompt text from MCP `t3_pending_request` reads, returning metadata only. */
export const nukoMcpPendingQuestions = (
  request: Pick<OrchestrationV2RuntimeRequest, "id" | "nativeRequestRef">,
  item: Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }>,
): Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }>["questions"] =>
  nukoIsPluginUserInput(request.nativeRequestRef ?? item.nativeItemRef) ||
  nukoIsPluginUserInputItemId(item.id)
    ? [
        {
          id: TrimmedNonEmptyString.make(request.id),
          header: TrimmedNonEmptyString.make("Approval"),
          question: TrimmedNonEmptyString.make(
            "User-only plugin approval prompt (answer directly on the thread card).",
          ),
          options: [],
        },
      ]
    : item.questions;

/** Identifies a legacy `async-answer:` message id created from a Claude plugin `$.ui.ask(...)` prompt. */
export const nukoIsPluginAsyncAnswerMessageId = (messageId: string | null | undefined): boolean =>
  typeof messageId === "string" &&
  messageId.startsWith("async-answer:") &&
  nukoIsPluginRuntimeRequestId(messageId.slice("async-answer:".length));

/** Redacts plugin approval prompts, legacy tool rows, and legacy async-answer copies from MCP reads. */
export const nukoMcpPluginTurnItemText = (item: OrchestrationV2TurnItem): string | undefined => {
  if (
    item.type === "user_input_request" &&
    (nukoIsPluginUserInput(item.nativeItemRef) || nukoIsPluginUserInputItemId(item.id))
  ) {
    return `User-only plugin approval prompt: ${item.status}.`;
  }
  if (
    item.type === "dynamic_tool" &&
    item.toolName === "AskUserQuestion" &&
    nukoIsPluginUserInput(item.nativeItemRef)
  ) {
    return `User-only plugin approval prompt: ${item.status}.`;
  }
  if (item.type === "user_message" && nukoIsPluginAsyncAnswerMessageId(item.messageId)) {
    return "User-only plugin approval prompt response (redacted).";
  }
  return undefined;
};

/** Bot wake text when a local worker blocks on a user-only plugin prompt. */
export const nukoWorkerPluginPromptNotice = (thread: string): string =>
  `${thread}: is waiting on a user-only approval prompt. You cannot answer it with t3_pending_request; tell the user to answer the prompt directly on ${thread}'s card.`;
