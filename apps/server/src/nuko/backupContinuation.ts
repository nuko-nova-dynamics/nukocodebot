import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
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
