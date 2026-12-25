import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../../state/preferences";
import { useAtomCommand } from "../../../state/use-atom-command";

const NONE: ReadonlyArray<string> = [];

export function useFoldedTeams() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  const keys = AsyncResult.isSuccess(preferences)
    ? (preferences.value.nukoFoldedTeams ?? NONE)
    : NONE;
  return {
    folded: new Set(keys) as ReadonlySet<string>,
    toggleTeam: (key: string) =>
      void save({
        nukoFoldedTeams: keys.includes(key)
          ? keys.filter((other) => other !== key)
          : [...keys, key],
      }),
  };
}
