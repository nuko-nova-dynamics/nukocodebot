import { EnvironmentId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";

type Platform = "ios" | "android";
type AlertAction = { text: string; style?: string; onPress?: () => void };
type ButtonProps = {
  children?: ReactNode;
  accessibilityLabel?: string;
  label?: string;
  disabled?: boolean;
  onPress?: () => void;
};
const { Children, Button, harness } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  Button: ({ children, accessibilityLabel, label, disabled, onPress }: ButtonProps) => (
    <button aria-label={accessibilityLabel ?? label} disabled={disabled} onClick={onPress}>
      {label ?? children}
    </button>
  ),
  harness: {
    alert: vi.fn<(title: string, message: string, buttons: AlertAction[]) => void>(),
    navigate: vi.fn(),
    remove: vi.fn(),
    reconnect: vi.fn(),
    setEnabled: vi.fn(),
    update: vi.fn(),
    platform: "ios" as Platform,
    environments: [] as ConnectedEnvironmentSummary[],
    updateState: Symbol("update-state"),
    sessionState: Symbol("session-state"),
  },
}));

vi.mock("react-native", () => ({
  View: Children,
  Pressable: Button,
  Platform: {
    get OS() {
      return harness.platform;
    },
  },
  Alert: { alert: harness.alert },
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: harness.navigate }),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => {
    if (atom === harness.updateState) return { status: "idle" };
    if (atom === harness.sessionState) return { _tag: "Initial", waiting: false };
    return null;
  },
  useAtom: () => [null, vi.fn()],
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: Children,
  AppTextInput: (props: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={props.accessibilityLabel}
      value={props.value}
      onChange={(event) => props.onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Button", () => ({ Button }));
vi.mock("../../components/ui/IconButton", () => ({ IconButton: Button }));
vi.mock("../../components/ui/ListActionRow", () => ({ ListActionRow: Button }));
vi.mock("../../components/ui/ThemedSwitch", () => ({ ThemedSwitch: () => null }));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => null,
}));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../connection/ConnectionDiagnosisDetails", () => ({
  ConnectionDiagnosisDetails: () => null,
  useConnectionDiagnosis: () => ({ state: { attempt: 0 } }),
}));
vi.mock("../connection/ConnectionStatusDot", () => ({ ConnectionStatusDot: () => null }));
vi.mock("../connection/ConnectionTraceId", () => ({ ConnectionTraceId: () => null }));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("./EnvironmentRoutesSection", () => ({ EnvironmentRoutesSection: () => null }));
vi.mock("./OutdatedServerUpdateSection", () => ({ OutdatedServerUpdateSection: () => null }));
vi.mock("./environmentUpdateCheck", () => ({
  environmentReleaseCheckAtom: () => null,
  releaseCheckValue: () => null,
}));
vi.mock("../nuko/standby/NukoStandbyEnrollmentsSection", () => ({
  NukoStandbyEnrollmentsSection: () => null,
}));
vi.mock("../connection/useConnectionController", () => ({
  useConnectionController: () => ({
    removeEnvironment: harness.remove,
    setEnvironmentEnabled: harness.setEnabled,
    updateEnvironment: harness.update,
  }),
}));
vi.mock("../connection/useRetryEnvironment", () => ({
  useRetryEnvironment: () => harness.reconnect,
}));
vi.mock("../../state/workspace", () => ({
  useWorkspaceEnvironments: () => harness.environments,
  useWorkspaceConnectionState: () => ({ connectionState: "disconnected" }),
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationAtom: () => null },
}));
vi.mock("../../state/session", () => ({
  environmentSession: {
    sessionStateAtom: () => harness.sessionState,
    sessionStateValueAtom: () => null,
    preparedConnectionValueAtom: () => null,
  },
  useEnvironmentScope: () => false,
  readEnvironmentScope: () => false,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => null,
    updateStateAtom: () => harness.updateState,
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("../../connection/onboarding", () => ({ connectPairingUrl: {} }));
vi.mock("../../state/relay", () => ({ relayEnvironmentDiscovery: {} }));
vi.mock("../cloud/publicConfig", () => ({ hasCloudPublicConfig: () => false }));

import { SettingsEnvironmentDetailRouteScreen } from "./SettingsEnvironmentDetailRouteScreen";

const local = {
  environmentId: EnvironmentId.make("fixture-local"),
  environmentLabel: "Local fixture",
  displayUrl: "https://local.invalid",
  isRelayManaged: false,
  isEnabled: false,
  connectionState: "available",
  connectionError: null,
  connectionErrorTraceId: null,
} satisfies ConnectedEnvironmentSummary;
const relay = {
  ...local,
  environmentId: EnvironmentId.make("fixture-relay"),
  environmentLabel: "Relay fixture",
  isRelayManaged: true,
};

let mounted: (() => void) | undefined;
function mount(environmentId = local.environmentId) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted = () => {
    act(() => root.unmount());
    container.remove();
  };
  act(() =>
    root.render(<SettingsEnvironmentDetailRouteScreen route={{ params: { environmentId } }} />),
  );
  const buttons = (label: string) => [
    ...container.querySelectorAll<HTMLButtonElement>(`button[aria-label="${label}"]`),
  ];
  const click = (label: string) => {
    expect(buttons(label)).toHaveLength(1);
    act(() => buttons(label)[0]!.click());
  };
  return { container, buttons, click };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  harness.environments = [local, relay];
});
afterEach(() => {
  mounted?.();
  mounted = undefined;
  vi.unstubAllGlobals();
});

describe.each(["ios", "android"] as const)("saved environments on %s", (platform) => {
  beforeEach(() => {
    harness.platform = platform;
  });

  it("offers one visible local remove action without needing to expand", () => {
    const { container, buttons, click } = mount();
    expect(container.textContent).toContain("Remove from this device");
    expect(buttons("Remove from this device")).toHaveLength(1);
    expect(harness.alert).not.toHaveBeenCalled();
    click("Expand details for Local fixture");
    const label = container.querySelector<HTMLInputElement>('input[aria-label="Label"]')!;
    expect(label.value).toBe(local.environmentLabel);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        label,
        "Unsaved label",
      );
      label.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(buttons("Remove from this device")).toHaveLength(1);
    expect(buttons("Remove environment")).toHaveLength(0);
    click("Remove from this device");
    expect(harness.alert).toHaveBeenCalledTimes(1);
    const opening = harness.alert.mock.calls[0]!;
    expect(opening[0]).toBe("Remove from this device?");
    expect(opening[1]).toContain(local.environmentLabel);
    expect(harness.remove).not.toHaveBeenCalled();
    const cancel = opening[2].find((action) => action.style === "cancel");
    expect(cancel?.text).toBe("Cancel");
    act(() => cancel?.onPress?.());
    expect(harness.remove).not.toHaveBeenCalled();
    expect(harness.update).not.toHaveBeenCalled();
    expect(harness.navigate).not.toHaveBeenCalled();
    expect(harness.reconnect).not.toHaveBeenCalled();
    expect(harness.setEnabled).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Label"]')?.value).toBe(
      "Unsaved label",
    );
    click("Remove from this device");
    expect(harness.alert).toHaveBeenCalledTimes(2);
    const next = harness.alert.mock.calls[1]!;
    expect(next[0]).toBe(opening[0]);
    expect(next[1]).toBe(opening[1]);
    const confirm = next[2].find((action) => action.style === "destructive");
    expect(confirm?.text).toBe("Remove");
    expect(typeof confirm?.onPress).toBe("function");
    act(() => confirm!.onPress!());
    expect(harness.remove.mock.calls).toEqual([[local.environmentId]]);
    expect(harness.reconnect).not.toHaveBeenCalled();
    expect(harness.setEnabled).not.toHaveBeenCalled();
  });

  it("keeps the existing relay icon and does not offer the standalone local action", () => {
    const { buttons, click } = mount(relay.environmentId);
    expect(buttons("Remove from this device")).toHaveLength(0);
    click("Expand details for Relay fixture");
    expect(buttons("Remove environment")).toHaveLength(1);
    expect(harness.alert).not.toHaveBeenCalled();
    expect(harness.remove).not.toHaveBeenCalled();
  });
});

it("shows no remove action for a missing environment", () => {
  const { buttons } = mount(EnvironmentId.make("missing"));
  expect(buttons("Remove from this device")).toHaveLength(0);
  expect(buttons("Remove environment")).toHaveLength(0);
  expect(harness.remove).not.toHaveBeenCalled();
});

it("warns about local unsent drafts and queued messages before confirmation", () => {
  const { buttons, click } = mount();
  if (buttons("Remove from this device").length > 0) {
    click("Remove from this device");
  } else {
    // Exercise the existing expanded control on main, so missing copy fails independently.
    click("Expand details for Local fixture");
    click("Remove environment");
  }
  expect(harness.alert.mock.lastCall?.[0]).toBe("Remove from this device?");
  expect(harness.alert.mock.lastCall?.[1]).toContain("Local drafts and queued messages");
  expect(harness.remove).not.toHaveBeenCalled();
});
