import type { NukoLayout } from "@t3tools/contracts/settings";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { SegmentedControl } from "../../../components/ui/SegmentedControl";
import { useNukoLayout } from "./nukoLayout";

/** Settings, Appearance, Layout: the same choice as on web and desktop. */
export function NukoLayoutAppearanceSection() {
  const gt = useGT();
  const { ready, layout, setLayout } = useNukoLayout();
  return (
    <View className="gap-2">
      <Text className="px-2 text-sm font-t3-medium text-foreground-muted">
        {gt({ context: "settings section, how the app is arranged" })`Layout`}
      </Text>
      <SegmentedControl<NukoLayout>
        options={[
          { value: "classic", label: gt({ context: "app layout option" })`Classic` },
          { value: "conversations", label: gt({ context: "app layout option" })`Bots first` },
        ]}
        selected={layout}
        onSelect={(value) => {
          if (ready) setLayout(value);
        }}
      />
      <Text className="px-2 text-sm text-foreground-muted">
        {layout === "conversations"
          ? gt`Opens on your Bots, with a Bots | Threads switch at the top of the list.`
          : gt`Your Bots sit above your threads in one list.`}
      </Text>
    </View>
  );
}
