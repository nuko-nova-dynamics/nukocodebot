import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";

import { queuedRunMoves } from "../state/threadWorkflows.ts";
import { resolveUserMessagePresentation } from "../userMessage.ts";

type Queued = {
  readonly run: { readonly id: RunId };
  readonly message?: OrchestrationV2ConversationMessage | undefined;
};

export const nukoIsFromBot = ({ message }: Pick<Queued, "message">) => {
  const attribution =
    message === undefined ? null : resolveUserMessagePresentation(message).attribution;
  return attribution === "agent" || attribution === "t3code";
};

export const nukoGroupQueue = <E extends Queued>(queued: ReadonlyArray<E>) => ({
  own: queued.filter((entry) => !nukoIsFromBot(entry)),
  fromBots: queued.filter(nukoIsFromBot),
});

export const nukoMovesInGroup = (
  queued: ReadonlyArray<Queued>,
  group: ReadonlyArray<Queued>,
  index: number,
  resolve?: Parameters<typeof queuedRunMoves>[2],
) => {
  const last = queued.findIndex(({ run }) => run.id === group.at(-1)?.run.id);
  return queuedRunMoves(group, index, resolve).map(({ id, title, beforeRunId }) => ({
    id,
    title,
    beforeRunId: beforeRunId === null ? (queued[last + 1]?.run.id ?? null) : beforeRunId,
  }));
};
