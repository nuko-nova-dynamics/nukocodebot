import * as AsyncResult from "effect/reactivity/AsyncResult";

import { createMobileThemePairPatch } from "../../../lib/mobileTheme";
import { appAtomRegistry } from "../../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../../state/preferences";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { environmentServerConfigsAtom } from "../../../state/server";
import { defaultThemeToAdopt } from "./defaultThemeAdoption.logic";

/** App-lifetime: applies a theme set with `t3 theme set` on a paired machine, once per set. */
export function installDefaultThemeAdoption(): () => void {
  const adopt = () => {
    const preferences = appAtomRegistry.get(mobilePreferencesAtom);
    if (!AsyncResult.isSuccess(preferences)) return;
    const machines = [...appAtomRegistry.get(environmentServerConfigsAtom)].map(
      ([environmentId, config]) => ({
        environmentId,
        defaultTheme: config.settings.defaultTheme,
        defaultThemeSetAt: config.settings.defaultThemeSetAt,
      }),
    );
    const adoption = defaultThemeToAdopt(machines, preferences.value.appliedDefaultThemes);
    if (adoption === null) return;
    void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
      appliedDefaultThemes: adoption.applied,
      ...(adoption.themeId === null ? {} : createMobileThemePairPatch(adoption.themeId)),
    });
  };
  const unsubscribes = [
    appAtomRegistry.subscribe(environmentServerConfigsAtom, adopt, { immediate: true }),
    appAtomRegistry.subscribe(mobilePreferencesAtom, adopt),
  ];
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
