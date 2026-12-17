import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  botChatRunIds,
  botFinalAnswerOnlyRunIds,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";

import { environmentThreadDetails } from "../../state/threads";

/**
 * `botChatRunIds` of a Bot thread. Read as a string key, so streamed text that rewrites
 * the messages leaves the set and the feed unchanged.
 */
export function useBotChatRunIds(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  isBot: boolean,
): ReadonlySet<string> {
  const key = useAtomValue(
    environmentThreadDetails.quietThreadAtom(scopeThreadRef(environmentId, threadId)),
    (thread) =>
      isBot ? [...botChatRunIds(thread?.projection ?? { messages: [] })].sort().join("\n") : "",
  );
  return new Set(key === "" ? [] : key.split("\n"));
}

export function useBotFinalAnswerOnlyRunIds(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  isBot: boolean,
): ReadonlySet<string> {
  const key = useAtomValue(
    environmentThreadDetails.quietThreadAtom(scopeThreadRef(environmentId, threadId)),
    (thread) =>
      isBot
        ? [...botFinalAnswerOnlyRunIds(thread?.projection ?? { messages: [] })].sort().join("\n")
        : "",
  );
  return new Set(key === "" ? [] : key.split("\n"));
}

/**
 * Question ids whose drawn `t3_bot_ask` card lies outside the loaded history window. Read as a
 * string key so streamed text leaves the set and the feed unchanged.
 */
export function useBotFoldedQuestionIds(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  isBot: boolean,
): ReadonlySet<string> {
  const key = useAtomValue(
    environmentThreadDetails.quietThreadAtom(scopeThreadRef(environmentId, threadId)),
    (thread) =>
      isBot ? [...(thread?.projection.nukoFoldedQuestionIds ?? [])].sort().join("\n") : "",
  );
  return new Set(key === "" ? [] : key.split("\n"));
}
