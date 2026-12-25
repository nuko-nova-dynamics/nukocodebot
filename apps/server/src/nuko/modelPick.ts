import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { NukoOntoBackup } from "@t3tools/contracts/nuko/backupModel";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";

import { nukoOnModel } from "./backupContinuation.ts";

const isNewerThan = (thread: OrchestrationV2AppThread, pickedAt: DateTime.Utc) =>
  thread.nukoModelPickedAt === undefined ||
  DateTime.isGreaterThan(pickedAt, thread.nukoModelPickedAt);

export const nukoPickTime = (
  message: OrchestrationV2ConversationMessage,
): DateTime.Utc | undefined => {
  if (message.nukoPickedAt !== undefined) return message.nukoPickedAt ?? undefined;
  const namesNoModel =
    message.followsThreadSelection === true ||
    message.notification !== undefined ||
    message.delegatedCompletion !== undefined;
  return namesNoModel ? undefined : message.createdAt;
};

export const nukoFollowsModel = (
  thread: OrchestrationV2AppThread,
  message: OrchestrationV2ConversationMessage | undefined,
) => {
  if (message === undefined || message.notification !== undefined) return false;
  const pickedAt = nukoPickTime(message);
  return pickedAt === undefined
    ? message.nukoPickedAt === null
    : thread.nukoModelPickedAt !== undefined &&
        DateTime.isGreaterThan(thread.nukoModelPickedAt, pickedAt);
};

export const nukoThreadAfter = (
  thread: OrchestrationV2AppThread,
  modelSelection: ModelSelection,
  by: DateTime.Utc | NukoOntoBackup | undefined,
): OrchestrationV2AppThread | undefined => {
  const changes =
    thread.providerInstanceId !== modelSelection.instanceId ||
    !modelSelectionsEqual(thread.modelSelection, modelSelection);
  if (changes) return nukoOnModel(thread, modelSelection, by);
  return DateTime.isDateTime(by) && isNewerThan(thread, by)
    ? { ...thread, nukoModelPickedAt: by }
    : undefined;
};
