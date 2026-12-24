import {
  nukoIsBot,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjection,
  type RunId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { isServerNoticeMessage } from "../botTurnNote.ts";
import { isClearYes, namesItsMerge } from "../constitution/yesText.ts";
import type { ContinuationRecordsReader } from "../notifications/messagedKind.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import { NukoAskedBeforeHolder } from "./askSource.ts";

type Dispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

export const nukoYesNeedsOwnTurn = Effect.fn("Nuko.yesNeedsOwnTurn")(function* <E>(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
  command: Dispatch,
  runningId: RunId,
  threads: ContinuationRecordsReader<E>,
) {
  if (
    !nukoIsBot(projection.thread) ||
    !nukoIsOwnerMessage(command) ||
    command.attachments.length > 0 ||
    !isClearYes(command.text)
  )
    return false;
  const running = projection.runs.find(({ id }) => id === runningId);
  const inTurn = projection.messages.filter(
    (message) => message.runId === runningId && message.role === "user",
  );
  const starter = inTurn.find(({ id }) => id === running?.userMessageId);
  const isOwners =
    starter !== undefined &&
    nukoIsOwnerMessage(starter) &&
    inTurn.every((message) => nukoIsOwnerMessage(message) || isServerNoticeMessage(message));
  if (isOwners) return false;
  if (namesItsMerge(command.text)) return true;
  const { askedBefore } = yield* NukoAskedBeforeHolder;
  if (askedBefore === undefined) return false;
  const asked = yield* askedBefore(
    threads,
    projection.thread.id,
    yield* Clock.currentTimeMillis,
  ).pipe(Effect.catchCause(() => Effect.succeed<ReadonlyArray<string>>([])));
  return asked.length > 0;
});
