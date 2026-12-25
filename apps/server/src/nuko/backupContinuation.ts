import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { nukoIsBot, type NukoChainConfig } from "@t3tools/contracts/nuko";
import type { NukoOntoBackup } from "@t3tools/contracts/nuko/backupModel";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";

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

export const nukoOnModel = (
  thread: OrchestrationV2AppThread,
  modelSelection: ModelSelection,
  by: DateTime.Utc | NukoOntoBackup | undefined,
): OrchestrationV2AppThread => {
  const onto = DateTime.isDateTime(by) ? undefined : by;
  const moved = {
    ...thread,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    ...(DateTime.isDateTime(by) ? { nukoModelPickedAt: by } : {}),
  };
  if (!nukoIsBot<NukoChainConfig>(thread)) return moved;
  const { onBackup: before, ...botConfig } = thread.botConfig;
  const main =
    before !== undefined && modelSelectionsEqual(thread.modelSelection, before.backup)
      ? before.main
      : thread.modelSelection;
  const onBackup =
    onto === undefined ? {} : { onBackup: { ...onto, main, backup: modelSelection } };
  return { ...moved, botConfig: { ...botConfig, ...onBackup } as typeof thread.botConfig };
};
