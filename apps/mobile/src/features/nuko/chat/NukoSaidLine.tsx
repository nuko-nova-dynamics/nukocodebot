import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";

export function NukoSaidLine(props: { readonly children: string }) {
  return (
    <View className="mx-1 mb-1.5 max-w-[88%] self-start rounded-[20px] bg-user-bubble px-3.5 py-2.5">
      <Text className="text-base text-foreground">{props.children}</Text>
    </View>
  );
}
