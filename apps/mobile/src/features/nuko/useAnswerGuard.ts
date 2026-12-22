import {
  noteAnswer,
  requestSleeps,
  showRequest,
  subscribeAnswerGuard,
  tapRequest,
} from "@t3tools/client-runtime/nuko/answer-guard";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useEffect, useSyncExternalStore } from "react";

const answerWent = async (reply: Promise<unknown>): Promise<boolean> => {
  const result = await reply;
  if (typeof result !== "object" || result === null || !("_tag" in result)) return result === true;
  if (result._tag !== "Success") return false;
  const value = "value" in result ? result.value : undefined;
  return !(
    typeof value === "object" &&
    value !== null &&
    "accepted" in value &&
    value.accepted === false
  );
};

export function noteReply<Reply>(request: string, reply: Promise<Reply>): Promise<Reply> {
  noteAnswer(request, answerWent(reply));
  return reply;
}

export function useAnswerGuard(request: string, open = true) {
  const gt = useGT();
  const asleep = useSyncExternalStore(subscribeAnswerGuard, () => requestSleeps(request)) && open;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the request with the guard while its buttons are on screen
  useEffect(() => (open ? showRequest(request) : undefined), [request, open]);
  return {
    dimmed: asleep && "opacity-50",
    hint: asleep
      ? gt({
          context:
            "screen reader hint on a request's buttons for a moment after another one was answered",
        })`You just answered another request. The first tap only gets this one ready.`
      : undefined,
    press: (answer: () => unknown) => {
      if (!tapRequest(request)) return void Haptics.selectionAsync();
      const reply = answer();
      if (reply instanceof Promise) void noteReply(request, reply);
    },
  };
}
