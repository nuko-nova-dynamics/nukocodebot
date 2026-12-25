import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { SettingsSection } from "./components/SettingsSection";

interface LimitInputProps {
  readonly label: string;
  readonly description: string;
  readonly value: number | null;
  readonly integer: boolean;
  readonly disabled: boolean;
  readonly onCommit: (value: number) => void;
}

function LimitInput(props: LimitInputProps) {
  const gt = useGT();
  const savedText = props.value === null ? "" : String(props.value);
  const [text, setText] = useState(savedText);
  const commit = () => {
    const trimmed = text.trim();
    const value = Number(trimmed.replace(",", "."));
    if (
      trimmed === "" ||
      !Number.isFinite(value) ||
      value <= 0 ||
      (props.integer && !Number.isInteger(value))
    ) {
      setText(savedText);
      return;
    }
    if (props.value === null || value !== props.value) props.onCommit(value);
  };
  return (
    <View className="gap-2 px-4 py-3">
      <View className="flex-row items-center gap-3">
        <Text className="flex-1 text-base text-foreground">{props.label}</Text>
        <AppTextInput
          accessibilityLabel={props.label}
          value={text}
          onChangeText={setText}
          onEndEditing={commit}
          onSubmitEditing={commit}
          placeholder={props.value === null ? gt`Mixed` : undefined}
          keyboardType={props.integer ? "number-pad" : "decimal-pad"}
          returnKeyType="done"
          editable={!props.disabled}
          className="min-h-10 w-28 rounded-xl px-3 py-2 text-center text-base text-foreground"
        />
      </View>
      <Text className="text-sm text-foreground-muted">{props.description}</Text>
    </View>
  );
}

export function NukoBoxLimitsSection(props: {
  readonly maxLive: number | null;
  readonly spendStop: number | null;
  readonly disabled: { readonly maxLive: boolean; readonly spendStop: boolean };
  readonly maxLiveDescription: string;
  readonly spendStopDescription: string;
  readonly onCommit: (patch: ServerSettingsPatch) => void;
}) {
  const gt = useGT();
  return (
    <SettingsSection title={gt`Worker boxes`}>
      <LimitInput
        key={`maxLive:${props.maxLive}`}
        label={gt`Max live worker boxes`}
        description={props.maxLiveDescription}
        value={props.maxLive}
        integer
        disabled={props.disabled.maxLive}
        onCommit={(value) => props.onCommit({ nukoBoxMaxLive: value })}
      />
      <View className="border-t border-border-subtle">
        <LimitInput
          key={`spendStop:${props.spendStop}`}
          label={gt`Daily box spend stop`}
          description={props.spendStopDescription}
          value={props.spendStop}
          integer={false}
          disabled={props.disabled.spendStop}
          onCommit={(value) => props.onCommit({ nukoBoxDailySpendStopUsd: value })}
        />
      </View>
    </SettingsSection>
  );
}
