import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { botChatEnvironment } from "~/nuko/botUi/state";
import type { DeskProposalsWaiting } from "~/nuko/desk/desk.logic";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";

const proposalsWaitingAtom = environmentAtomList("web-nuko-proposals-needs-you", (environmentId) =>
  botChatEnvironment.proposalsWaiting({ environmentId, input: {} }),
);

/**
 * Each Bot's open proposals and pending suggestions, on every machine with one of these Bots. A
 * machine whose server does not list them yet adds nothing.
 */
export function useNukoProposalsWaiting(
  bots: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<DeskProposalsWaiting> {
  const environmentIds = [
    ...new Set<EnvironmentId>(bots.map((bot) => bot.environmentId)),
  ].toSorted();
  const lists = useAtomValue(proposalsWaitingAtom(environmentIdsKey(environmentIds)));
  return environmentIds.flatMap((environmentId, index) =>
    (AsyncResult.getOrElse(lists[index]!, () => null) ?? []).map((entry) => ({
      ...entry,
      environmentId,
    })),
  );
}
