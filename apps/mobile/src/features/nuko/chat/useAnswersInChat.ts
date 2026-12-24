import { useAtomValue } from "@effect/atom-react";
import { nukoAnswersInChat } from "@t3tools/client-runtime/nuko/answer-reading";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { environmentThreadDetails } from "../../../state/threads";

export function useAnswersInChat(chat: ScopedThreadRef): ReadonlyArray<string> {
  return useAtomValue(environmentThreadDetails.quietThreadAtom(chat), (thread) =>
    nukoAnswersInChat(thread?.projection.visibleTurnItems ?? []).join("\n"),
  ).split("\n");
}
