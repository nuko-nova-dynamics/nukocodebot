import { useAtomValue } from "@effect/atom-react";
import {
  boxSwitchState,
  createBoxSwitchEnvironmentAtoms,
} from "@t3tools/client-runtime/nuko/box-switches";
import { createBoxEnvironmentAtoms } from "@t3tools/client-runtime/nuko/boxes";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { NukoBoxSummary, NukoBoxSwitch } from "@t3tools/contracts/nuko/boxes";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useCallback, useMemo } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { useAppActive } from "../lib/appState";
import { firstBoxSummary, type NukoBoxSwitchState } from "../features/nuko/boxes/boxes";
import { useEnvironments } from "./environments";

export const boxEnvironment = createBoxEnvironmentAtoms(connectionAtomRuntime);
export const boxSwitchEnvironment = createBoxSwitchEnvironmentAtoms(connectionAtomRuntime);

const NO_SUMMARY = Atom.make<NukoBoxSummary | null>(null).pipe(
  Atom.withLabel("mobile-nuko-boxes:none"),
);

/**
 * The box behind `environmentId`, asked of each of `owners`: the one that owns the box answers
 * with it. An owner that is the environment itself is skipped, as on web. Nothing is asked, so
 * nothing polls, while `visible` is false or the app is in the background.
 */
export function useBoxSummary(
  owners: ReadonlyArray<EnvironmentId>,
  environmentId: EnvironmentId | null,
  visible: boolean,
): NukoBoxSummary | null {
  const appActive = useAppActive();
  const asking = visible && appActive;
  const askedKey =
    environmentId === null || !asking
      ? ""
      : owners.filter((owner) => owner !== environmentId).join("\n");
  const atom = useMemo(() => {
    if (environmentId === null || askedKey === "") return NO_SUMMARY;
    const asked = askedKey.split("\n") as EnvironmentId[];
    return Atom.make((get) =>
      firstBoxSummary(
        asked.map((owner) =>
          get(
            boxEnvironment.forEnvironment({
              environmentId: owner,
              input: { environmentId },
            }),
          ),
        ),
      ),
    ).pipe(Atom.withLabel("mobile-nuko-boxes:summary"));
  }, [askedKey, environmentId]);
  return useAtomValue(atom);
}

/**
 * The box of a thread opened on the box's own environment: every other connected environment is
 * asked, and the one that owns the box answers.
 */
export function useThreadBoxSummary(
  environmentId: EnvironmentId | null,
  visible: boolean,
): NukoBoxSummary | null {
  const owners = useEnvironments()
    .environments.filter(
      (environment) =>
        environment.environmentId !== environmentId && environment.connection.phase === "connected",
    )
    .map((environment) => environment.environmentId);
  return useBoxSummary(owners, environmentId, visible);
}

type SwitchList = AsyncResult.AsyncResult<
  { readonly switches: ReadonlyArray<NukoBoxSwitch> },
  unknown
>;

const UNKNOWN_SWITCHES: Atom.Atom<SwitchList> = Atom.make<SwitchList>(
  AsyncResult.initial(false),
).pipe(Atom.withLabel("mobile-nuko-box-switches:none"));

/**
 * A thread's instabox switch on its machine: on, off, or unset (it follows its project). Null
 * until the machine answers. Nothing is asked while `enabled` is false or the app is in the
 * background.
 */
export function useThreadBoxSwitch(
  environmentId: EnvironmentId,
  threadId: string,
  enabled: boolean,
): NukoBoxSwitchState | null {
  const active = useAppActive();
  const atom: Atom.Atom<SwitchList> =
    enabled && active ? boxSwitchEnvironment.list({ environmentId, input: {} }) : UNKNOWN_SWITCHES;
  const select = useCallback(
    (result: SwitchList): NukoBoxSwitchState | null =>
      AsyncResult.isSuccess(result)
        ? boxSwitchState(result.value.switches, "thread", threadId)
        : null,
    [threadId],
  );
  return useAtomValue(atom, select);
}
