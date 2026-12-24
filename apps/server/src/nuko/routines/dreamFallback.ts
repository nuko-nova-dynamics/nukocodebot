import {
  CommandId,
  MessageId,
  type ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { nukoProviderTrouble } from "@t3tools/contracts/nuko/backupModel";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { modelSelectionsEqual } from "@t3tools/shared/model";

import { resolveAdaptiveInferencePolicy } from "../inferenceRouter.ts";
import { nukoDreamIsolation } from "../memory/dream.ts";

const DREAM_FALLBACK_PREFIX = "nuko-dream-fallback:";

/** The message that retries a nightly dream run on its fallback model; one per occurrence. */
export const nukoDreamFallbackMessageId = (occurrenceId: string) =>
  MessageId.make(`${DREAM_FALLBACK_PREFIX}${occurrenceId}`);

export const isDreamFallbackStatus = (
  status: OrchestrationV2Run["status"],
): status is "failed" | "cancelled" => status === "failed" || status === "cancelled";

/**
 * The routine's fallback model a nightly dream retries on once after failure or cancellation.
 * It must be offered and up, keep the run tool-free, and be on the provider instance the worker
 * thread was marked tool-free for. OpenCode 1.x also needs a server T3 starts itself; 2.x denies
 * every tool in the session on any server.
 */
export const nukoDreamFallbackSelection = (input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly failedRun: Pick<OrchestrationV2Run, "status" | "modelSelection" | "userMessageId">;
  /** The message the occurrence's prompt started; a retry's own failure is never retried. */
  readonly occurrenceMessageId: string;
  readonly fallbackModel: ModelSelection | null | undefined;
  readonly safetyStopped?: boolean | undefined;
  readonly consecutiveFailures?: number | undefined;
  /** Claude's managed hooks would see the dream's input; read only for a Claude fallback. */
  readonly claudeManagedHooks: () => boolean;
  /** The server URL configured for the failed run's instance; OpenCode 1.x can't run tool-free there. */
  readonly openCodeServerUrl?: string | undefined;
}): ModelSelection | null => {
  const { failedRun, fallbackModel } = input;
  if (!isDreamFallbackStatus(failedRun.status)) return null;
  if (failedRun.userMessageId !== input.occurrenceMessageId) return null;
  if (fallbackModel == null || input.safetyStopped === true) return null;
  const selection = resolveAdaptiveInferencePolicy({
    taskKind: "dream",
    modelSelection: fallbackModel,
    providers: input.providers,
    consecutiveFailures: input.consecutiveFailures,
    preserveExplicitEffort: true,
  }).modelSelection;
  if (modelSelectionsEqual(selection, failedRun.modelSelection)) return null;
  if (selection.instanceId !== failedRun.modelSelection.instanceId) return null;
  const isolation = nukoDreamIsolation(input.providers, selection);
  if (isolation === null) return null;
  if (isolation === "claude" && input.claudeManagedHooks()) return null;
  const provider = input.providers.find((entry) => entry.instanceId === selection.instanceId);
  if (
    isolation === "opencode" &&
    (provider?.version == null ||
      (provider.version.startsWith("1.") && (input.openCodeServerUrl ?? "").trim() !== ""))
  ) {
    return null;
  }
  if (nukoProviderTrouble(provider, selection.model) !== null) return null;
  return selection;
};

/**
 * The retry: the same prompt, as the routine's own message (the tool-free guard admits only that
 * on a marked thread), on the fallback model.
 */
export const nukoDreamFallbackDispatch = (input: {
  readonly occurrenceId: string;
  readonly taskId: ScheduledTaskId;
  readonly threadId: ThreadId;
  readonly prompt: Pick<
    OrchestrationV2ConversationMessage,
    "text" | "createdBy" | "creationSource"
  >;
  readonly modelSelection: ModelSelection;
}) => ({
  type: "message.dispatch" as const,
  commandId: CommandId.make(`${DREAM_FALLBACK_PREFIX}${input.occurrenceId}`),
  threadId: input.threadId,
  messageId: nukoDreamFallbackMessageId(input.occurrenceId),
  text: input.prompt.text,
  attachments: [],
  scheduledTaskId: input.taskId,
  modelSelection: input.modelSelection,
  createdBy: input.prompt.createdBy,
  creationSource: input.prompt.creationSource,
  dispatchMode: { type: "start_immediately" as const },
});
