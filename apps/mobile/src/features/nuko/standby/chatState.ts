import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  copyFor,
  hasHeldStandbyText,
  type HomeProbe,
  standbyComposerAtom,
  standbyIdentityKey,
  standbyRoute,
} from "@t3tools/client-runtime/nuko/standby-chat";
import { createStandbyChatEnvironmentAtoms } from "@t3tools/client-runtime/nuko/standby-chat";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { StandbyBotRef, StandbyChatCopy } from "@t3tools/contracts/nuko/standbyChat";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../../connection/runtime";
import { useEnvironments } from "../../../state/environments";

export const standbyChatEnvironment = createStandbyChatEnvironmentAtoms(connectionAtomRuntime);

const NO_PROBE = Atom.make(AsyncResult.initial<HomeProbe, never>(false)).pipe(
  Atom.withLabel("mobile-nuko-standby-no-probe"),
);

/** The copies the machines in `key`, a JSON array of environment ids, list. */
const copiesAtom = Atom.family((key: string) => {
  const environmentIds = JSON.parse(key) as ReadonlyArray<EnvironmentId>;
  return Atom.make((get) =>
    environmentIds.flatMap(
      (environmentId) =>
        AsyncResult.getOrElse(
          get(standbyChatEnvironment.list({ environmentId, input: {} })),
          () => null,
        )?.copies ?? [],
    ),
  ).pipe(Atom.withLabel(`mobile-nuko-standby-copies:${key}`));
});

/** Every bot copy the connected machines hold; a machine without the feature lists none. */
export function useStandbyCopies(): ReadonlyArray<StandbyChatCopy> {
  const environmentIds = useEnvironments()
    .environments.map((environment) => environment.environmentId)
    .sort();
  return useAtomValue(copiesAtom(JSON.stringify(environmentIds)));
}

export const botRefOf = (threadRef: ScopedThreadRef): StandbyBotRef => ({
  homeEnvironmentId: threadRef.environmentId,
  botThreadId: threadRef.threadId,
});

/**
 * Which chat a bot's route shows. Home answers unless a direct check of home failed, and then the
 * standby is only offered until the owner chooses it.
 */
export function useStandbyRoute(threadRef: ScopedThreadRef | null) {
  const copies = useStandbyCopies();
  const ref = threadRef === null ? null : botRefOf(threadRef);
  const copy = ref === null ? null : copyFor(copies, ref);
  const probeResult = useAtomValue(
    ref !== null && copy !== null ? standbyChatEnvironment.homeProbe(ref) : NO_PROBE,
  );
  const probe = AsyncResult.getOrElse(probeResult, () => null);
  const [composer, setComposer] = useAtom(
    standbyComposerAtom(ref === null ? "" : standbyIdentityKey(ref)),
  );
  return {
    ref,
    copy,
    route: standbyRoute({ hasCopy: copy !== null, probe, chosen: composer.chosen }),
    hasHeldText: hasHeldStandbyText(composer),
    setChosen: (chosen: boolean) => setComposer((current) => ({ ...current, chosen })),
  };
}
