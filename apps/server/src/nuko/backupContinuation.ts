import {
  applyNukoBotChainUpdate,
  type ModelSelection,
  nukoIsBot,
  type NukoChainConfig,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";

/**
 * A Bot's failed turn may continue on another model: the one-tap switch and the backup both
 * resume the failed run there, so its message is not sent twice. Same model: nothing changed.
 */
export const nukoContinuesOnAnotherModel = (
  thread: { readonly botConfig?: object | null | undefined },
  source: Pick<OrchestrationV2Run, "status" | "modelSelection"> | undefined,
  modelSelection: ModelSelection | undefined,
): boolean =>
  thread.botConfig != null &&
  source?.status === "failed" &&
  modelSelection !== undefined &&
  !modelSelectionsEqual(source.modelSelection, modelSelection);

export const nukoStillOnBackup = (thread: OrchestrationV2AppThread, since: string) =>
  nukoIsBot<NukoChainConfig>(thread) && thread.botConfig.onBackup?.since === since;

export const nukoOffBackup = (thread: OrchestrationV2AppThread): OrchestrationV2AppThread =>
  nukoIsBot<NukoChainConfig>(thread) && thread.botConfig.onBackup !== undefined
    ? { ...thread, botConfig: applyNukoBotChainUpdate(thread.botConfig, { onBackup: null }) }
    : thread;
