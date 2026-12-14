import {
  DEFAULT_NUKO_OWNER,
  NUKO_OWNER_NAME_MAX_LENGTH,
  NukoOwnerPronouns,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";

import {
  SettingsRow,
  SettingsSection,
  SettingResetButton,
} from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { useSearchableSetting } from "../components/settings/settingsSearch";
import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "../components/settings/useScopedSettings";
import { DraftInput } from "../components/ui/draft-input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { nukoOwnerMixed } from "./nukoOwnerMixed";

const PRONOUN_LABELS = {
  he: msg("he/him"),
  she: msg("she/her"),
  they: msg("they/them"),
} satisfies Record<NukoOwnerPronouns, string>;

/** Who this machine's Bots work for: the name and pronouns their instructions and tools use. */
export function NukoOwnerSettings() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const owner = useScopedSettings((settings) => settings.nukoOwner);
  const updateSettings = useUpdateScopedSettings();
  const mixed = nukoOwnerMixed(useSettingsScope().targets);
  const isDefault =
    owner.name === DEFAULT_NUKO_OWNER.name && owner.pronouns === DEFAULT_NUKO_OWNER.pronouns;

  return (
    <SettingsSection id="bots" title={gt`Bots`}>
      <SettingsRow
        serverScoped
        settingKeys={["nukoOwner"]}
        mixed={mixed.name}
        {...setting("nuko-owner-name")}
        description={gt`Your Bots call you by this name. Left empty, they say "the user".`}
        resetAction={
          mixed.name || mixed.pronouns || !isDefault ? (
            <SettingResetButton
              ariaLabel={gt`Reset your name and pronouns`}
              onClick={() => updateSettings({ nukoOwner: DEFAULT_NUKO_OWNER })}
            />
          ) : null
        }
        control={
          <DraftInput
            size="sm"
            className="w-full sm:w-56"
            value={mixed.name ? "" : owner.name}
            // Only the edited field, so each target keeps its own pronouns.
            onCommit={(next) => updateSettings({ nukoOwner: { name: next.trim() } })}
            maxLength={NUKO_OWNER_NAME_MAX_LENGTH}
            placeholder={
              mixed.name ? gt({ context: "values differ across targets" })`Mixed` : gt`Not set`
            }
            aria-label={gt`Your name`}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["nukoOwner"]}
        mixed={mixed.pronouns}
        {...setting("nuko-owner-pronouns")}
        description={gt`How your Bots refer to you.`}
        control={
          <Select
            value={mixed.pronouns ? null : owner.pronouns}
            onValueChange={(value) => {
              if (NukoOwnerPronouns.literals.includes(value as NukoOwnerPronouns)) {
                updateSettings({ nukoOwner: { pronouns: value as NukoOwnerPronouns } });
              }
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Your pronouns`}>
              <SelectValue>
                {(value: NukoOwnerPronouns | null) =>
                  value === null
                    ? gt({ context: "values differ across targets" })`Mixed`
                    : m(PRONOUN_LABELS[value])
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {NukoOwnerPronouns.literals.map((pronouns) => (
                <SelectItem key={pronouns} value={pronouns}>
                  {m(PRONOUN_LABELS[pronouns])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </SettingsSection>
  );
}
