import { useAtomValue } from "@effect/atom-react";
import { msg, useGT, useMessages } from "gt-react-native";
import { Linking } from "react-native";
import type { EnvironmentId } from "@t3tools/contracts";

import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { SettingsRow } from "../../settings/components/SettingsRow";
import { SettingsScreen } from "../../settings/components/SettingsScreen";
import { SettingsSection } from "../../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../../settings/components/SettingsSwitchRow";
import {
  directPushRegistrationAtom,
  retryDirectPushRegistration,
  setDirectPushEnabled,
} from "./registration";

export const usesDirectPushSettings = (platform: string, cloudConfigured: boolean) =>
  platform === "ios" && !cloudConfigured;

export const directPushSettingsRows = (platform: string, label: string) =>
  usesDirectPushSettings(platform, false)
    ? [
        {
          id: "SettingsNotifications",
          icon: "bell.badge",
          label,
          target: "SettingsNotifications",
        } as const,
      ]
    : [];

const stateLabels = {
  checking: msg("Checking…"),
  offline: msg("Server is offline"),
  unavailable: msg("Direct push is unavailable on this server"),
  "unsupported-build": msg(
    "This build of Nuko can't receive push. Install Nuko from TestFlight or the App Store.",
  ),
  off: msg("Notifications off"),
  "unregister-pending": msg("Waiting to turn off notifications on the server"),
  registering: msg("Registering with server…"),
  registered: msg("Push registered"),
  error: msg("Could not register for push"),
};

export function DirectPushSettings() {
  const gt = useGT();
  const m = useMessages();
  const { permission, servers, pendingRemovals } = useAtomValue(directPushRegistrationAtom);

  function change(environmentId: EnvironmentId, enabled: boolean) {
    void setDirectPushEnabled(environmentId, enabled);
  }

  return (
    <SettingsScreen title={gt("Notifications")}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
      >
        {permission?.type === "denied" && !permission.canAskAgain ? (
          <SettingsSection footer={gt("Allow notifications for Nuko in iPhone Settings.")}>
            <SettingsRow
              icon="gearshape"
              label={gt("Open iPhone Settings")}
              onPress={() => void Linking.openSettings().catch(() => undefined)}
            />
          </SettingsSection>
        ) : null}
        <SettingsSection
          title={gt("Paired servers")}
          footer={
            servers.size === 0
              ? gt("Pair with a Nuko server to receive its notifications.")
              : undefined
          }
        >
          {[...servers].map(([environmentId, server]) => {
            const detail =
              server.state !== "unregister-pending" && server.status?.lastAppleError
                ? gt("Apple push error: {code}", { code: server.status.lastAppleError })
                : m(stateLabels[server.state]);
            return server.state === "unavailable" && !server.enabled ? (
              <ListRowLayout key={environmentId} label={server.label} description={detail} />
            ) : (
              <SettingsSwitchRow
                key={environmentId}
                label={server.label}
                value={server.enabled}
                disabled={server.state === "checking"}
                onValueChange={(value) => change(environmentId, value)}
                subtitle={detail}
              />
            );
          })}
        </SettingsSection>
        {[...servers]
          .filter(([, server]) => server.enabled && server.state === "error")
          .map(([environmentId, server]) => (
            <SettingsSection key={environmentId}>
              <SettingsRow
                icon="arrow.clockwise"
                label={gt("Retry notifications for {server}", { server: server.label })}
                onPress={() => void retryDirectPushRegistration(environmentId)}
              />
            </SettingsSection>
          ))}
        {pendingRemovals.length > 0 ? (
          <SettingsSection title={gt("Waiting to unregister")}>
            {pendingRemovals.map(({ environmentId, label }) => (
              <SettingsRow
                key={environmentId}
                icon={undefined}
                label={label}
                valuePosition="below"
                value={gt("Notifications may still arrive until this iPhone is unregistered.")}
              />
            ))}
          </SettingsSection>
        ) : null}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
