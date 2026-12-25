import { nukoQuestionsWaitingOn } from "@t3tools/client-runtime/nuko/bot-chain";
import {
  createBotChatEnvironmentAtoms,
  createWaitingOnBotsAtom,
} from "@t3tools/client-runtime/nuko/bot-chat";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../../connection/runtime";
import { environmentPresentations } from "../../../state/presentation";

export const botChatEnvironment = createBotChatEnvironmentAtoms(connectionAtomRuntime);

export const waitingOnBotsAtom = createWaitingOnBotsAtom(
  environmentPresentations.presentationsAtom,
  botChatEnvironment,
);

/** Question cards that wait on the user, per Bot, on the environments in `key` (a JSON array). */
export const questionsWaitingAtom = Atom.family((key: string) => {
  const environmentIds = JSON.parse(key) as ReadonlyArray<EnvironmentId>;
  return Atom.make((get) =>
    environmentIds.flatMap((environmentId) =>
      nukoQuestionsWaitingOn(
        environmentId,
        AsyncResult.getOrElse(
          get(botChatEnvironment.questionsWaiting({ environmentId, input: {} })),
          () => null,
        ),
      ),
    ),
  );
});

export const proposalsWaitingAtom = Atom.family((key: string) => {
  const environmentIds = JSON.parse(key) as ReadonlyArray<EnvironmentId>;
  return Atom.make((get) =>
    environmentIds.flatMap((environmentId) =>
      (
        AsyncResult.getOrElse(
          get(botChatEnvironment.proposalsWaiting({ environmentId, input: {} })),
          () => null,
        ) ?? []
      ).map((entry) => ({ ...entry, environmentId })),
    ),
  );
});
