import type { NukoBotTurn, OrchestrationV2TurnItem } from "@t3tools/contracts";

const nukoBotTurnHasOwnerAuthority = (turn: NukoBotTurn | undefined): boolean =>
  turn !== undefined &&
  (turn.actsForMe === true ||
    turn.personRunId !== undefined ||
    turn.personOnly === true ||
    turn.ownerMessage !== undefined ||
    turn.ownerCarried === true ||
    turn.ownerCardAnswer === true);

export const nukoHistoryHasOwnerAuthorizedBot = (
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): boolean =>
  items.some(
    (item) =>
      item.type === "user_message" &&
      (nukoBotTurnHasOwnerAuthority(item.nukoBotTurn) ||
        nukoBotTurnHasOwnerAuthority(item.linkedSender?.nukoBotTurn)),
  );

export const nukoForcePortableFork = (input: {
  readonly execution: "native_fork" | "portable_context" | null;
  readonly history: ReadonlyArray<OrchestrationV2TurnItem>;
}): boolean => input.execution === "native_fork" && nukoHistoryHasOwnerAuthorizedBot(input.history);
