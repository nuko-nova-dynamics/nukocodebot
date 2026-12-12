import { DEFAULT_UNIFIED_SETTINGS, type NukoLayout } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "~/components/settings/useScopedSettings";
import { SettingResetButton, SettingsRow } from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { parseNukoLayout } from "./nukoLayout";

/** Settings → Appearance → Layout: Classic (stock T3 Code) or Bots first. */
export function NukoLayoutSettingRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const layout = useScopedSettings((settings) => settings.nukoLayout);
  const updateSettings = useUpdateScopedSettings();
  const labels: Record<NukoLayout, string> = {
    classic: gt({ context: "app layout: the standard one" })`Classic`,
    conversations: gt({
      context: "app layout: opens on the Bots, with a switch to threads",
    })`Bots first`,
  };
  return (
    <SettingsRow
      {...searchableSetting("nuko-layout")}
      description={gt`Bots first opens on your Bots and what needs you, with a Bots | Threads switch at the top of the sidebar. Bot chats read like messages and show their workers.`}
      resetAction={
        layout !== DEFAULT_UNIFIED_SETTINGS.nukoLayout ? (
          <SettingResetButton
            ariaLabel={gt`Reset layout to default`}
            onClick={() => updateSettings({ nukoLayout: DEFAULT_UNIFIED_SETTINGS.nukoLayout })}
          />
        ) : null
      }
      control={
        <div className="w-full sm:w-40">
          <Select
            value={layout}
            onValueChange={(value) => updateSettings({ nukoLayout: parseNukoLayout(value) })}
          >
            <SelectTrigger size="sm" className="w-full min-w-0" aria-label={gt`Layout`}>
              <SelectValue>{labels[layout]}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="classic">{gt`Classic (default)`}</SelectItem>
              <SelectItem value="conversations">{labels.conversations}</SelectItem>
            </SelectPopup>
          </Select>
        </div>
      }
    />
  );
}
