import { T } from "gt-react-native";
import { View } from "react-native";

import { AppText } from "../../../components/ui/AppText";
import { cn } from "../../../lib/cn";

export function NukoMediaNotice(props: { readonly text: string; readonly onBlack?: boolean }) {
  return (
    <View className="items-center gap-2.5 px-3">
      <AppText
        className={cn(
          "text-center text-sm",
          props.onBlack ? "text-white/80" : "text-foreground-muted",
        )}
      >
        {props.text}
      </AppText>
      <View
        className={cn(
          "min-h-9 justify-center rounded-full px-4",
          props.onBlack ? "bg-white/15" : "bg-secondary",
        )}
      >
        <AppText
          className={cn(
            "font-t3-medium text-sm",
            props.onBlack ? "text-white" : "text-secondary-foreground",
          )}
        >
          <T>Retry</T>
        </AppText>
      </View>
    </View>
  );
}
