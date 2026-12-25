import { useAtomValue } from "@effect/atom-react";
import { createWaitingOnBotsAtom } from "@t3tools/client-runtime/nuko/bot-chat";
import {
  type NukoBotPresence,
  nukoPresenceWaitingOnBots,
} from "@t3tools/client-runtime/nuko/bot-transcript";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react";

import { environmentPresentations } from "~/state/presentation";
import { botChatEnvironment } from "./state";

const waitingOnBotsAtom = createWaitingOnBotsAtom(
  environmentPresentations.presentationsAtom,
  botChatEnvironment,
);

export function useNukoWaitingOnBots(
  threadId: ThreadId,
  presence: NukoBotPresence,
): NukoBotPresence {
  const bots = useAtomValue(waitingOnBotsAtom(threadId));
  return nukoPresenceWaitingOnBots(presence, bots, useMessages());
}
