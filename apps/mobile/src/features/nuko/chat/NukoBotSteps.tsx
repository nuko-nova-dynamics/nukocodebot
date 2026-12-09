import type { NukoBotStatusIcon, NukoBotStep } from "@t3tools/client-runtime/nuko/bot-transcript";
import { part, plural, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import Animated, { FadeIn, ReduceMotion } from "react-native-reanimated";

import { type AppSymbolName, SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { cn } from "../../../lib/cn";
import { PullRequestGlyph } from "../../pull-requests/pullRequestGlyphs";

// As short and calm as web's: the list eases in when opened, and not at all under Reduce Motion.
const STEPS_ENTERING = FadeIn.duration(160).reduceMotion(ReduceMotion.System);

// The chat follows its end, so a list taller than the screen would scroll its toggle away: the
// latest steps show first, and the rest on request.
const SHOWN_STEPS = 8;

export const NUKO_STATUS_SYMBOL: Record<NukoBotStatusIcon, AppSymbolName> = {
  mail: "envelope.badge",
  pr: PullRequestGlyph.pullRequest,
  browser: "globe",
  computer: "desktopcomputer",
  memory: "brain",
  routine: "clock",
  message: "bubble.left",
  delegate: "flowchart",
  file: "doc.text",
  search: "magnifyingglass",
  tool: "cable.connector",
  waiting: "questionmark.bubble",
};

const STEP_ICON: Record<NukoBotStep["state"], { name: AppSymbolName; tint: string }> = {
  done: { name: "checkmark.circle", tint: "accent-icon-muted" },
  running: { name: "circle.dashed", tint: "accent-foreground-muted" },
  failed: { name: "xmark.circle.fill", tint: "accent-danger-foreground" },
};

/**
 * The "N steps" toggle after a working Bot's line, and the list of what its turn has done, folded
 * under it. It starts closed: the avatar already shows the Bot is busy, and the list is there for
 * when the user wants to check it is on track.
 */
export function useNukoBotSteps(steps: ReadonlyArray<NukoBotStep> | undefined) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [showsAll, setShowsAll] = useState(false);
  const list = steps ?? [];
  // The row outlives the turn, so a list opened in one turn starts closed in the next; a turn is
  // known by its first step, since a replay can end one turn and start the next in one update.
  const turnKey = list[0]?.id ?? null;
  const [shownTurn, setShownTurn] = useState(turnKey);
  if (shownTurn !== turnKey) {
    setShownTurn(turnKey);
    setOpen(false);
    setShowsAll(false);
  }
  if (list.length === 0) return { toggle: null, list: null };
  const count = gt({
    context: "toggle that shows what a working Bot has done so far",
  })`${plural({ count: list.length }, { one: part`${{ count: list.length }} step`, other: part`${{ count: list.length }} steps` })}`;
  const shown = showsAll ? list : list.slice(-SHOWN_STEPS);
  const earlier = list.length - shown.length;
  const toggle = (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={count}
      hitSlop={8}
      onPress={() => setOpen((value) => !value)}
      className="shrink-0 flex-row items-center gap-1 rounded-full px-2 py-1 active:opacity-60"
    >
      <View style={open ? { transform: [{ rotate: "90deg" }] } : undefined}>
        <SymbolView
          name="chevron.right"
          size={10}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      </View>
      <Text className="text-xs text-foreground-muted">{count}</Text>
    </Pressable>
  );
  return {
    toggle,
    list: open ? (
      <Animated.View
        entering={STEPS_ENTERING}
        accessibilityLabel={gt`Steps so far`}
        className="ms-9 mb-2 gap-1.5 border-s border-border-subtle ps-3"
      >
        {earlier === 0 ? null : (
          <Pressable
            accessibilityRole="button"
            hitSlop={6}
            onPress={() => setShowsAll(true)}
            className="self-start active:opacity-60"
          >
            <Text className="text-xs text-foreground-muted underline">
              {gt({
                context: "steps a working Bot took before the ones listed; tapping shows them",
              })`${plural({ count: earlier }, { one: part`${{ count: earlier }} earlier step`, other: part`${{ count: earlier }} earlier steps` })}`}
            </Text>
          </Pressable>
        )}
        {shown.map((step) => {
          const secondary = step.rawTool ?? step.detail;
          return (
            <View key={step.id} className="min-w-0 flex-row items-center gap-2">
              <SymbolView
                name={STEP_ICON[step.state].name}
                size={12}
                tintColorClassName={STEP_ICON[step.state].tint}
                type="monochrome"
              />
              {step.icon === undefined ? null : (
                <SymbolView
                  name={NUKO_STATUS_SYMBOL[step.icon]}
                  size={12}
                  tintColorClassName="accent-icon-muted"
                  type="monochrome"
                />
              )}
              <Text
                className={cn(
                  "min-w-0 shrink text-xs",
                  step.state === "failed" ? "text-danger-foreground" : "text-foreground-secondary",
                )}
                numberOfLines={1}
              >
                {step.label}
              </Text>
              {secondary === undefined ? null : (
                <Text
                  className="min-w-0 flex-1 font-mono text-2xs text-foreground-muted"
                  numberOfLines={1}
                >
                  {secondary}
                </Text>
              )}
            </View>
          );
        })}
      </Animated.View>
    ) : null,
  };
}
