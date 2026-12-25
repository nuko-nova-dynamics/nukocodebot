import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { nukoOpenAnswersOwnTurn } from "./botTurnNote.ts";
import { renderOwnerText } from "./owner.ts";

type Threads = Parameters<typeof nukoOpenAnswersOwnTurn>[0];

export const nukoAnswerCountsNext = () =>
  renderOwnerText(
    "{{Owner's}} answer to your card counts for this only in a turn of its own, because other threads wrote in this one. That turn opens right after this one: finish here, then do it there. Do not ask {{owner}} again.",
  );

export const nukoNeedsOwnersTurn = (threads: Threads, botThreadId: ThreadId, refusal: string) =>
  nukoOpenAnswersOwnTurn(threads, botThreadId).pipe(
    Effect.map((opens) => (opens ? nukoAnswerCountsNext() : refusal)),
  );
