import type { NukoOwner } from "@t3tools/contracts/settings";

import type { ScopedSettingsTarget } from "../components/settings/scopedSettings";

/**
 * Which owner fields differ across the selected targets. Each field is compared on its own, so a
 * name saved the same everywhere shows that name even when the pronouns differ, and vice versa.
 */
export const nukoOwnerMixed = (
  targets: readonly Pick<ScopedSettingsTarget, "settings">[],
): Readonly<Record<keyof NukoOwner, boolean>> => {
  const owners = targets.map((target) => target.settings.nukoOwner);
  const differs = (field: keyof NukoOwner) =>
    owners.some((owner) => owner[field] !== owners[0]?.[field]);
  return {
    name: differs("name"),
    pronouns: differs("pronouns"),
    timeZone: differs("timeZone"),
  };
};
