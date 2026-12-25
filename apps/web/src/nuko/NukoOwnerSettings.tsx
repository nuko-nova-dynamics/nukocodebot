import {
  DEFAULT_NUKO_BOX_DAILY_SPEND_STOP_USD,
  DEFAULT_NUKO_BOX_MAX_LIVE,
} from "@t3tools/contracts/nuko/boxLimits";
import { DEFAULT_NUKO_BOT_SKILL_LISTING_BUDGET_FRACTION } from "@t3tools/contracts/nuko/skillListingBudget";
import {
  DEFAULT_NUKO_OWNER,
  NUKO_OWNER_NAME_MAX_LENGTH,
  NukoOwnerPronouns,
} from "@t3tools/contracts/settings";
import { msg, useGT, useMessages } from "gt-react";

import {
  SettingsRow,
  SettingsSection,
  SettingResetButton,
} from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { commitNumberFieldOnEnter } from "../components/settings/commitNumberFieldOnEnter";
import { ScopedSwitch } from "../components/settings/ScopedSwitch";
import { useSearchableSetting } from "../components/settings/settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "../components/settings/useScopedSettings";
import { DraftInput } from "../components/ui/draft-input";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../components/ui/number-field";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { nukoOwnerMixed } from "./nukoOwnerMixed";

const PERCENT: Intl.NumberFormatOptions = { style: "percent", maximumFractionDigits: 1 };
const USD: Intl.NumberFormatOptions = { style: "currency", currency: "USD" };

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
      <BugFixAutoMergeRow />
      <SightRow />
      <BotSkillListingBudgetRow />
      <BoxMaxLiveRow />
      <BoxDailySpendStopRow />
    </SettingsSection>
  );
}

function BugFixAutoMergeRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const enabled = useScopedSettings((settings) => settings.nukoBugFixAutoMerge);
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      settingKeys={["nukoBugFixAutoMerge"]}
      {...setting("nuko-bug-fix-auto-merge")}
      description={gt`A Bot may merge and release its worker's fix for a bug a client, a user or Sentry reported once Codex review and CI pass, without asking you. Changes to auth, billing, DNS, database schema or production config still wait for you.`}
      control={
        <ScopedSwitch
          settingKeys={["nukoBugFixAutoMerge"]}
          checked={enabled}
          aria-label={gt`Bots merge reported bug fixes`}
          onCheckedChange={(checked) => updateSettings({ nukoBugFixAutoMerge: Boolean(checked) })}
        />
      }
    />
  );
}

function SightRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const enabled = useScopedSettings((settings) => settings.nukoSight);
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      settingKeys={["nukoSight"]}
      {...setting("nuko-sight")}
      description={gt`Nuko tells you once when Behest can no longer read a mailbox and once when it is back. Until then a routine that checks it says "Couldn't see", not "Nothing new", and the morning brief counts the checks that can see. A change takes up to five minutes.`}
      control={
        <ScopedSwitch
          settingKeys={["nukoSight"]}
          checked={enabled}
          aria-label={gt`Say when a mailbox can't be seen`}
          onCheckedChange={(checked) => updateSettings({ nukoSight: Boolean(checked) })}
        />
      }
    />
  );
}

function BotSkillListingBudgetRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const fraction = useScopedSettings((settings) => settings.nukoBotSkillListingBudgetFraction);
  const mixed = useScopedSettingsMixed(["nukoBotSkillListingBudgetFraction"]);
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      settingKeys={["nukoBotSkillListingBudgetFraction"]}
      {...setting("nuko-bot-skill-listing-budget")}
      description={gt`Share of the context window that Claude Bots and routine runs spend listing skills. Skills past it stay listed by name only. Your own threads keep your Claude setting.`}
      resetAction={
        mixed || fraction !== DEFAULT_NUKO_BOT_SKILL_LISTING_BUDGET_FRACTION ? (
          <SettingResetButton
            ariaLabel={gt`Reset Bot skill listing budget to default`}
            onClick={() =>
              updateSettings({
                nukoBotSkillListingBudgetFraction: DEFAULT_NUKO_BOT_SKILL_LISTING_BUDGET_FRACTION,
              })
            }
          />
        ) : null
      }
      control={
        <div className="w-24">
          <NumberField
            value={mixed ? null : fraction}
            min={0.001}
            max={1}
            step={0.01}
            format={PERCENT}
            size="sm"
            onValueCommitted={(value) => {
              if (value === null || value <= 0 || value > 1 || (!mixed && value === fraction)) {
                return;
              }
              updateSettings({ nukoBotSkillListingBudgetFraction: value });
            }}
          >
            <NumberFieldGroup>
              <NumberFieldInput
                aria-label={gt`Bot skill listing budget`}
                placeholder={mixed ? gt`Mixed` : undefined}
                onKeyDown={commitNumberFieldOnEnter}
              />
            </NumberFieldGroup>
          </NumberField>
        </div>
      }
    />
  );
}

function BoxMaxLiveRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const maxLive = useScopedSettings((settings) => settings.nukoBoxMaxLive);
  const mixed = useScopedSettingsMixed(["nukoBoxMaxLive"]);
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      settingKeys={["nukoBoxMaxLive"]}
      {...setting("nuko-box-max-live")}
      description={gt`Most worker boxes that can run at once across the org. On the server, NUKO_BOX_MAX_LIVE overrides this setting when set to a valid value.`}
      resetAction={
        mixed || maxLive !== DEFAULT_NUKO_BOX_MAX_LIVE ? (
          <SettingResetButton
            ariaLabel={gt`Reset max live worker boxes to default`}
            onClick={() => updateSettings({ nukoBoxMaxLive: DEFAULT_NUKO_BOX_MAX_LIVE })}
          />
        ) : null
      }
      control={
        <div className="w-24">
          <NumberField
            value={mixed ? null : maxLive}
            min={1}
            step={1}
            size="sm"
            onValueCommitted={(value) => {
              if (
                value === null ||
                !Number.isInteger(value) ||
                value <= 0 ||
                (!mixed && value === maxLive)
              ) {
                return;
              }
              updateSettings({ nukoBoxMaxLive: value });
            }}
          >
            <NumberFieldGroup>
              <NumberFieldInput
                aria-label={gt`Max live worker boxes`}
                placeholder={mixed ? gt`Mixed` : undefined}
                onKeyDown={commitNumberFieldOnEnter}
              />
            </NumberFieldGroup>
          </NumberField>
        </div>
      }
    />
  );
}

function BoxDailySpendStopRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const spendStop = useScopedSettings((settings) => settings.nukoBoxDailySpendStopUsd);
  const mixed = useScopedSettingsMixed(["nukoBoxDailySpendStopUsd"]);
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      settingKeys={["nukoBoxDailySpendStopUsd"]}
      {...setting("nuko-box-daily-spend-stop")}
      description={gt`New worker boxes stop being made once today's box spend reaches this amount; running boxes keep going. On the server, NUKO_BOX_DAILY_SPEND_USD overrides this setting when set to a valid value.`}
      resetAction={
        mixed || spendStop !== DEFAULT_NUKO_BOX_DAILY_SPEND_STOP_USD ? (
          <SettingResetButton
            ariaLabel={gt`Reset daily box spend stop to default`}
            onClick={() =>
              updateSettings({
                nukoBoxDailySpendStopUsd: DEFAULT_NUKO_BOX_DAILY_SPEND_STOP_USD,
              })
            }
          />
        ) : null
      }
      control={
        <div className="w-28">
          <NumberField
            value={mixed ? null : spendStop}
            min={0.01}
            step={0.5}
            format={USD}
            size="sm"
            onValueCommitted={(value) => {
              if (
                value === null ||
                !Number.isFinite(value) ||
                value <= 0 ||
                (!mixed && value === spendStop)
              ) {
                return;
              }
              updateSettings({ nukoBoxDailySpendStopUsd: value });
            }}
          >
            <NumberFieldGroup>
              <NumberFieldInput
                aria-label={gt`Daily box spend stop`}
                placeholder={mixed ? gt`Mixed` : undefined}
                onKeyDown={commitNumberFieldOnEnter}
              />
            </NumberFieldGroup>
          </NumberField>
        </div>
      }
    />
  );
}
