import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

const nukoProviderMayHoldBotAuthority = (item: OrchestrationV2TurnItem): boolean =>
  item.type === "user_message" && item.createdBy !== "user" && item.idleCompaction === undefined;

export const nukoForcePortableFork = (input: {
  readonly execution: "native_fork" | "portable_context" | null;
  readonly history: ReadonlyArray<OrchestrationV2TurnItem>;
}): boolean =>
  input.execution === "native_fork" && input.history.some(nukoProviderMayHoldBotAuthority);
