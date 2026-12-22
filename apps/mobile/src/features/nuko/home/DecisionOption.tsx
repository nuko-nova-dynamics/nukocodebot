import { nukoOptionLabel } from "@t3tools/client-runtime/nuko/home-brief";
import { T, useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import Animated, { ReduceMotion, ZoomIn } from "react-native-reanimated";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { cn } from "../../../lib/cn";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";

const CHECK_IN = ZoomIn.duration(180).reduceMotion(ReduceMotion.System);

function Check(props: { readonly onPrimary: boolean }) {
  return (
    <SymbolView
      name="checkmark"
      size={14}
      tintColorClassName={props.onPrimary ? "accent-primary-foreground" : "accent-primary"}
      type="monochrome"
    />
  );
}

export function DecisionOption(props: {
  readonly label: string;
  readonly detail?: string | undefined;
  readonly chosen?: boolean;
  readonly ticked?: boolean | undefined;
  readonly muted?: boolean;
  readonly faded?: boolean;
  readonly disabled?: boolean;
  readonly hint?: string | undefined;
  readonly onPick?: (() => void) | undefined;
}) {
  const gt = useGT();
  const dark = useAppearancePreferences().themeAppearance === "dark";
  const { text, recommended } = nukoOptionLabel(props.label);
  const checkbox = props.ticked !== undefined;
  const filled = props.chosen === true;
  const ticked = props.ticked === true;
  const raised = (recommended || ticked) && !props.faded;
  const spoken = [
    recommended
      ? gt({
          context: "read aloud: the choice a Bot recommends, then its text",
        })`Recommended: ${{ text }}`
      : text,
    props.detail,
  ]
    .filter((part) => part !== undefined)
    .join(". ");
  return (
    <Pressable
      accessibilityRole={checkbox ? "checkbox" : "button"}
      accessibilityLabel={spoken}
      accessibilityHint={props.hint}
      accessibilityState={{
        disabled: props.disabled === true || props.onPick === undefined,
        ...(checkbox ? { checked: props.ticked === true } : { selected: props.chosen === true }),
      }}
      disabled={props.disabled === true || props.onPick === undefined}
      onPress={props.onPick}
      className={cn(
        "min-h-[56px] flex-row items-center gap-3.5 rounded-[18px] border px-4 py-3 active:opacity-70",
        filled
          ? "border-primary bg-primary"
          : raised
            ? cn("border-primary", dark ? "bg-primary/20" : "bg-white/60")
            : props.muted
              ? "border-transparent"
              : "border-transparent bg-foreground/6",
        props.faded && "opacity-50",
      )}
    >
      {checkbox ? (
        <View
          className={cn(
            "size-6 items-center justify-center rounded-[8px]",
            filled ? "bg-primary-foreground" : ticked ? "bg-primary" : "bg-foreground/12",
          )}
        >
          {filled || ticked ? <Check onPrimary={!filled} /> : null}
        </View>
      ) : null}
      <View className="min-w-0 flex-1 gap-0.5">
        {recommended ? (
          <Text
            className={cn(
              "font-t3-bold text-xs",
              filled ? "text-primary-foreground" : "text-primary-text",
            )}
          >
            <T context="tag on the choice a Bot recommends">Recommended</T>
          </Text>
        ) : null}
        <Text
          className={cn(
            "text-base",
            props.muted ? "font-sans" : "font-t3-medium",
            filled
              ? "text-primary-foreground"
              : props.muted
                ? "text-foreground-muted"
                : "text-foreground",
          )}
        >
          {text}
        </Text>
        {props.detail === undefined ? null : (
          <Text
            className={cn(
              "font-sans text-sm",
              filled ? "text-primary-foreground" : "text-foreground-secondary",
            )}
          >
            {props.detail}
          </Text>
        )}
      </View>
      {checkbox || props.muted ? null : (
        <View className="size-7">
          {filled ? (
            <Animated.View
              entering={CHECK_IN}
              className="size-7 items-center justify-center rounded-full bg-primary-foreground"
            >
              <Check onPrimary={false} />
            </Animated.View>
          ) : null}
        </View>
      )}
    </Pressable>
  );
}
