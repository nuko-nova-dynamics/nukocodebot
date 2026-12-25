import type { NukoTeam } from "@t3tools/client-runtime/nuko/bot-teams";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { useGT } from "gt-react-native";
import { type ReactNode, useMemo } from "react";
import { Pressable, useWindowDimensions, View } from "react-native";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { cn } from "../../../lib/cn";
import { useStableCallback } from "../../../lib/useStableCallback";
import { useEnvironmentScope } from "../../../state/session";
import { BotAvatar } from "../../bots/BotAvatar";
import type { HomeBotRow } from "../../bots/homeBots";
import { ThreadSwipeable } from "../../home/thread-swipe-actions";
import type { NukoTeamLine } from "./botRoster";
import type { NukoRosterMenu } from "./useNukoBotRoster";

type Pane = "screen" | "sidebar";
type Team = NukoTeam<HomeBotRow>;

const REM = 14;
const EDGE = { screen: 1.25 * REM, sidebar: 0.75 * REM } as const;
const MANAGER_AVATAR = 48;
const REPORT_AVATAR = 36;
const ELBOW = 12;
const GAP = 4;
const FACES = 3;
const FACE = 22;
const FACE_STEP = 15;
const CHEVRON = 28;

export function nukoRowInset(depth: number, pane: Pane): number {
  if (depth === 0) return EDGE[pane];
  return railAt(depth - 1, pane) + ELBOW + GAP;
}

function railAt(depth: number, pane: Pane): number {
  return nukoRowInset(depth, pane) + (depth === 0 ? MANAGER_AVATAR : REPORT_AVATAR) / 2;
}

function foldWidth(team: Team | undefined): number {
  if (team === undefined || !team.managesTeam) return 0;
  const faces = Math.min(team.tucked.length, FACES);
  return CHEVRON + (faces === 0 ? 0 : FACE + (faces - 1) * FACE_STEP);
}

export function NukoFoldSpace(props: { readonly team: Team | undefined }) {
  const width = foldWidth(props.team);
  return width === 0 ? null : <View style={{ width: width - 8 }} />;
}

function TeamLines(props: { readonly line: NukoTeamLine<HomeBotRow>; readonly pane: Pane }) {
  const { line, pane } = props;
  const { depth, team } = line;
  const color = pane === "sidebar" ? "border-drawer-foreground-muted" : "border-foreground-muted";
  const rail = cn("absolute border-l opacity-50", color);
  return (
    <View pointerEvents="none" className="absolute inset-0">
      {line.passing.map((level) => (
        <View
          key={level}
          className={cn(rail, "inset-y-0")}
          style={{ start: railAt(level, pane) }}
        />
      ))}
      {depth === 0 ? null : (
        <>
          <View
            className={cn(rail, "top-0 h-1/2 rounded-bl-lg border-b")}
            style={{ start: railAt(depth - 1, pane), width: ELBOW }}
          />
          {line.last ? null : (
            <View className={cn(rail, "inset-y-0")} style={{ start: railAt(depth - 1, pane) }} />
          )}
        </>
      )}
      {team.reports.length === 0 ? null : (
        <View className={cn(rail, "bottom-0 h-2")} style={{ start: railAt(depth, pane) }} />
      )}
    </View>
  );
}

function FoldButton(props: {
  readonly team: Team;
  readonly pane: Pane;
  readonly onToggle: (key: string) => void;
}) {
  const gt = useGT();
  const { entry, folded, tucked } = props.team;
  const name = entry.bot.bot.title;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        folded
          ? gt({ context: "unfolds the Bots that report to this Bot" })`Show ${{ name }}'s Bots`
          : gt({ context: "folds away the Bots that report to this Bot" })`Hide ${{ name }}'s Bots`
      }
      accessibilityState={{ expanded: !folded }}
      className="absolute bottom-0 h-11 flex-row items-center justify-end"
      style={({ pressed }) => ({
        end: EDGE[props.pane] - 8,
        minWidth: 44,
        paddingEnd: 8,
        opacity: pressed ? 0.6 : 1,
      })}
      onPress={() => props.onToggle(entry.key)}
    >
      {folded
        ? tucked.slice(0, FACES).map(({ key, bot }, index) => (
            <View key={key} style={{ marginStart: index === 0 ? 0 : FACE_STEP - FACE }}>
              <BotAvatar
                threadId={bot.id}
                choice={bot.botConfig?.avatar}
                state="idle"
                size={FACE}
              />
            </View>
          ))
        : null}
      <View className="w-5 items-end">
        <SymbolView
          name="chevron.down"
          size={12}
          tintColorClassName={
            props.pane === "sidebar" ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
          }
          type="monochrome"
          style={{ transform: [{ rotate: folded ? "-90deg" : "0deg" }] }}
        />
      </View>
    </Pressable>
  );
}

function PinSwipe(props: {
  readonly row: HomeBotRow;
  readonly menu: NukoRosterMenu;
  readonly onSwipeOpen: (row: SwipeableMethods) => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const { row, menu } = props;
  const { bot } = row;
  const { width } = useWindowDimensions();
  const canPin = useEnvironmentScope(bot.environmentId, AuthOrchestrationOperateScope);
  const pinned = bot.pinnedAt != null;
  const toggle = useStableCallback(() => (pinned ? menu.unpin(row) : menu.pin(row)));
  const nothing = useStableCallback(() => undefined);
  const name = bot.title;
  const action = useMemo(
    () => ({
      accessibilityLabel: pinned ? gt`Unpin ${{ name }}` : gt`Pin ${{ name }} to the top`,
      icon: pinned ? ("pin.slash" as const) : ("pin" as const),
      label: pinned
        ? gt({ context: "verb, Bot action" })`Unpin`
        : gt({ context: "verb, Bot action" })`Pin`,
      onPress: toggle,
    }),
    [gt, name, pinned, toggle],
  );
  return (
    <ThreadSwipeable
      threadKey={`nuko-bot-list:${row.key}`}
      threadTitle={name}
      backgroundColor="transparent"
      enabled={canPin}
      fullSwipeAction="primary"
      fullSwipeWidth={width}
      onDelete={nothing}
      onSwipeableWillOpen={props.onSwipeOpen}
      primaryAction={action}
      secondaryAction={null}
    >
      {() => props.children}
    </ThreadSwipeable>
  );
}

export function NukoTeamFrame(props: {
  readonly line: NukoTeamLine<HomeBotRow>;
  readonly pane: Pane;
  readonly menu: NukoRosterMenu;
  readonly onSwipeOpen: (row: SwipeableMethods) => void;
  readonly onToggleTeam: (key: string) => void;
  readonly children: ReactNode;
}) {
  const { line, pane } = props;
  return (
    <PinSwipe row={line.team.entry.bot} menu={props.menu} onSwipeOpen={props.onSwipeOpen}>
      <View>
        {props.children}
        <TeamLines line={line} pane={pane} />
        {line.team.managesTeam ? (
          <FoldButton team={line.team} pane={pane} onToggle={props.onToggleTeam} />
        ) : null}
      </View>
    </PinSwipe>
  );
}
