import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { memo, type ReactElement, useEffect } from "react";
import {
  Animated as NativeAnimated,
  Easing,
  Pressable,
  useAnimatedValue,
  useWindowDimensions,
  View,
} from "react-native";
import Animated, {
  LayoutAnimationConfig,
  LinearTransition,
  ReduceMotion,
  ZoomIn,
  ZoomOut,
} from "react-native-reanimated";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import type { MenuAction } from "@react-native-menu/menu";
import { Menu } from "../../../components/ui/Menu";
import { RowPressable } from "../../../components/ui/RowPressable";
import { useAppActive, useReduceMotionEnabled } from "../../../lib/appState";
import { copyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import { cn } from "../../../lib/cn";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useEnvironmentScope } from "../../../state/session";
import { threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME } from "../../threads/thread-list-v2-row-appearance";
import { BotAvatar } from "../../bots/BotAvatar";
import { botRowAppearance } from "../../bots/bot-row-appearance";
import type { HomeBotRow } from "../../bots/homeBots";
import { NukoStandbyRowLabel } from "../standby/NukoStandbyChat";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import {
  type BotAvatarStatus,
  type AvatarState,
  botAvatarFor,
  botProgressLine,
} from "@t3tools/client-runtime/state/bot-avatar";
import { nukoAvatarNeedsPlate } from "@t3tools/client-runtime/nuko/bot-chat-tint";
import { useBotAvatarReaction } from "../../bots/useBotAvatarReaction";
import { NukoBotRowTime } from "../chat/NukoChatTime";
import { type NukoBotRowMark, nukoAvatarPlateColor, nukoBotRowView } from "./botHomeView";
import type { NukoRosterMenu, NukoSectionMenu } from "./useNukoBotRoster";

type Pane = "screen" | "sidebar";

const LARGE_TEXT_SCALE = 1.6;

// A ring that leaves the plate and fades: quicker while working than thinking.
const HALO_MS: Partial<Record<AvatarState, number>> = { thinking: 1800, working: 1100 };
// Pulses played when a Bot turns busy; then the still ring alone marks it, so nothing repaints.
const HALO_PULSES = 3;

/**
 * The ring around a thinking or working Bot, centered on its plate: a still ring for as long as it
 * is busy, and a few native-driver pulses when it turns busy (skipped under Reduce Motion or in the
 * background).
 */
function BusyHalo(props: { readonly size: number; readonly color: string; readonly ms: number }) {
  const reducedMotion = useReduceMotionEnabled();
  const appActive = useAppActive();
  const moving = !reducedMotion && appActive;
  const beat = useAnimatedValue(1, { useNativeDriver: true });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays a few native ring pulses when the Bot turns busy, and stops them on cleanup
  useEffect(() => {
    if (!moving) return;
    beat.setValue(0);
    const pulses = NativeAnimated.loop(
      NativeAnimated.timing(beat, {
        toValue: 1,
        duration: props.ms,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
      }),
      { iterations: HALO_PULSES },
    );
    pulses.start();
    return () => {
      pulses.stop();
      beat.setValue(1);
    };
  }, [moving, beat, props.ms]);
  const ring = {
    position: "absolute",
    top: 0,
    left: 0,
    width: props.size,
    height: props.size,
    borderRadius: props.size / 2,
    borderWidth: Math.max(1.5, props.size * 0.035),
    borderColor: props.color,
  } as const;
  return (
    <>
      <View pointerEvents="none" style={[ring, { opacity: 0.45, transform: [{ scale: 1.1 }] }]} />
      <NativeAnimated.View
        pointerEvents="none"
        style={[
          ring,
          {
            opacity: beat.interpolate({ inputRange: [0, 1], outputRange: [0.6, 0] }),
            transform: [
              { scale: beat.interpolate({ inputRange: [0, 1], outputRange: [1, 1.32] }) },
            ],
          },
        ]}
      />
    </>
  );
}

/**
 * A Bot's avatar on a round plate, like a contact photo: a white or black Bot stays visible on
 * either theme, and every avatar shape lines up. When the Bot's state changes the avatar plays
 * the change once; a Bot that finished thinking or working celebrates.
 */
export function NukoAvatarPlate(props: {
  readonly bot: EnvironmentThreadShell;
  readonly status: Pick<BotAvatarStatus, "state" | "mood">;
  readonly size: number;
}) {
  const { themeAppearance } = useAppearancePreferences();
  const avatarSize = Math.round(props.size * 0.72);
  const color = botAvatarFor(props.bot.id, props.bot.botConfig?.avatar).color;
  const reaction = useBotAvatarReaction(
    scopedThreadKey(scopeThreadRef(props.bot.environmentId, props.bot.id)),
    props.status.state,
  );
  const haloMs = HALO_MS[props.status.state];
  // A white or black Bot's own color can vanish into the page, so its ring takes the text color.
  const haloColor = nukoAvatarNeedsPlate(color)
    ? themeAppearance === "dark"
      ? "#f5f5f5"
      : "#262626"
    : color;
  return (
    <View style={{ width: props.size, height: props.size }}>
      {haloMs === undefined ? null : <BusyHalo size={props.size} color={haloColor} ms={haloMs} />}
      <View
        className="items-center justify-center rounded-full"
        style={{
          width: props.size,
          height: props.size,
          backgroundColor: nukoAvatarPlateColor(color, themeAppearance),
        }}
      >
        <BotAvatar
          threadId={props.bot.id}
          choice={props.bot.botConfig?.avatar}
          state={reaction.pose}
          mood={props.status.mood}
          size={avatarSize}
          live={reaction.reacting}
        />
      </View>
    </View>
  );
}

function useMarkText(mark: NukoBotRowMark | null): string | null {
  const gt = useGT();
  if (mark === null) return null;
  return mark.kind === "needs-you"
    ? gt("{count, plural, one {Needs you} other {{count} need you}}", { count: mark.count })
    : gt("Stopped", { $context: "a Bot's status: it failed and stopped" });
}

/**
 * What a long press on a busy or stopped Bot says it is doing, in place of web's hover: the
 * running turn's latest progress line, or that it stopped. Null when neither applies.
 */
function useDoingText(row: HomeBotRow): string | null {
  const gt = useGT();
  const { bot, status } = row;
  if (status.needsYou > 0) return null;
  if (status.state === "blocked") return gt("Stopped. Open its chat to see what failed.");
  if (status.state !== "thinking" && status.state !== "working") return null;
  return botProgressLine(bot) ?? gt("{name} is working…", { name: bot.title });
}

const MENU_MARK_UNREAD = "mark-unread";
const MENU_RENAME = "rename";
const MENU_COPY_ID = "copy-id";
const MENU_PIN = "pin";
const MENU_UNPIN = "unpin";
const MENU_MOVE = "move";
const MENU_MOVE_NONE = "move-none";
const MENU_UNHIDE = "unhide";
const MENU_HIDE = "hide";
const MENU_MORE = "more";
const MENU_MOVE_NEW = "move-new";
const MENU_MOVE_TO = "move-to:";

/** Pin, unpin and move a Bot among Julio's sections. */
function useRosterActions(row: HomeBotRow, menu: NukoRosterMenu): MenuAction[] {
  const gt = useGT();
  const pinned = row.bot.pinnedAt != null;
  const current = menu.sectionOf(row);
  // A connection that cannot change threads is not offered a pin it cannot save.
  const canPin = useEnvironmentScope(row.bot.environmentId, AuthOrchestrationOperateScope);
  return [
    ...(canPin
      ? [
          pinned
            ? {
                id: MENU_UNPIN,
                title: gt("Unpin", { $context: "verb, Bot action" }),
                image: "pin.slash",
              }
            : { id: MENU_PIN, title: gt("Pin", { $context: "verb, Bot action" }), image: "pin" },
        ]
      : []),
    ...(menu.isHidden(row) && menu.canEdit
      ? [
          {
            id: MENU_UNHIDE,
            title: gt("Unhide", { $context: "verb, show a hidden Bot again" }),
            image: "eye",
          },
        ]
      : []),
    // Moving a pinned Bot unpins it, so it needs the pin permission too.
    ...(!menu.canEdit || (pinned && !canPin)
      ? []
      : [
          {
            id: MENU_MOVE,
            title: gt("Move to", { $context: "opens a list of sections to move a Bot into" }),
            image: "folder",
            subactions: [
              ...menu.sections.map((section): MenuAction => ({
                id: `${MENU_MOVE_TO}${section.id}`,
                title: section.name,
                state: current === section.id ? "on" : "off",
              })),
              ...(menu.sections.length === 0
                ? []
                : [
                    {
                      id: MENU_MOVE_NONE,
                      title: gt("Unassigned", { $context: "Bots outside any section" }),
                      state: current === null ? ("on" as const) : ("off" as const),
                    },
                  ]),
              {
                id: MENU_MOVE_NEW,
                title: gt("New section…", { $context: "makes a section and moves the Bot in" }),
                image: "folder.badge.plus",
              },
            ],
          } satisfies MenuAction,
        ]),
  ];
}

function runRosterAction(
  event: string,
  row: HomeBotRow,
  menu: NukoRosterMenu,
  newSection: () => void,
) {
  if (event === MENU_PIN) menu.pin(row);
  if (event === MENU_UNPIN) menu.unpin(row);
  if (event === MENU_UNHIDE) menu.unhide(row);
  if (event === MENU_HIDE) menu.hide(row);
  if (event === MENU_MOVE_NEW) newSection();
  const current = menu.sectionOf(row);
  if (event === MENU_MOVE_NONE && current !== null) menu.move(row, { kind: "unassigned" });
  if (event.startsWith(MENU_MOVE_TO)) {
    const id = event.slice(MENU_MOVE_TO.length);
    if (id !== current) menu.move(row, { kind: "section", id });
  }
}

/**
 * Long-press on a Bot: what it is doing, else its last message, as the menu's title, and what
 * Nuko can do with a Bot.
 */
function BotRowMenu(props: {
  readonly row: HomeBotRow;
  readonly menu: NukoRosterMenu;
  readonly unread: boolean;
  /** What the Bot is doing, which the menu's title says before its last message. */
  readonly doing: string | null;
  readonly children: ReactElement;
}) {
  const gt = useGT();
  const markUnread = useAtomCommand(threadEnvironment.markUnread, { reportFailure: false });
  const updateMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const rosterActions = useRosterActions(props.row, props.menu);
  const { bot } = props.row;
  const preview = bot.botConfig?.messagePreview?.trim() ?? "";
  const newSection = () =>
    Dialog.prompt({
      title: gt("New section"),
      message: gt("{name} moves into it.", { name: bot.title }),
      initialValue: "",
      placeholder: gt("Section name"),
      confirmText: gt("Create", { $context: "verb, makes a section" }),
      onConfirm: (name) => props.menu.moveToNewSection(props.row, name),
    });
  const rename = () =>
    Dialog.prompt({
      title: gt("Rename {name}", { name: bot.title }),
      initialValue: bot.title,
      confirmText: gt("Rename", { $context: "verb, confirms renaming a Bot" }),
      onConfirm: (value) => {
        const title = value.trim();
        if (title === "" || title === bot.title) return;
        void updateMetadata({
          environmentId: bot.environmentId,
          input: { threadId: bot.id, title },
        }).then((result) => {
          if (result._tag === "Success") return;
          Dialog.alert(gt("Could not rename the Bot"), gt("Try again in a moment."));
        });
      },
    });
  return (
    <Menu
      title={props.doing ?? (preview === "" ? bot.title : preview)}
      actions={[
        // A Bot that never wrote has nothing to mark.
        ...(!props.unread && bot.botConfig?.messagedAt !== undefined
          ? [{ id: MENU_MARK_UNREAD, title: gt("Mark unread"), image: "envelope.badge" }]
          : []),
        ...rosterActions,
        { id: MENU_RENAME, title: gt("Rename"), image: "square.and.pencil" },
        ...(props.menu.canEdit && !props.menu.isHidden(props.row)
          ? [
              {
                id: MENU_HIDE,
                title: gt("Hide", { $context: "verb, folds a Bot into Hidden Bots" }),
                image: "eye.slash",
                attributes: { destructive: true },
              },
            ]
          : []),
        {
          id: MENU_MORE,
          title: gt("More", { $context: "opens more Bot actions" }),
          image: "ellipsis",
          subactions: [{ id: MENU_COPY_ID, title: gt("Copy ID"), image: "doc.on.doc" }],
        },
      ]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === MENU_MARK_UNREAD) {
          void markUnread({ environmentId: bot.environmentId, input: { threadId: bot.id } }).then(
            (result) => {
              if (result._tag === "Success") return;
              Dialog.alert(gt("Could not mark the Bot unread"), gt("Try again in a moment."));
            },
          );
        }
        if (nativeEvent.event === MENU_RENAME) rename();
        if (nativeEvent.event === MENU_COPY_ID) {
          copyTextWithHaptic(bot.id, { target: "thread-id" });
        }
        runRosterAction(nativeEvent.event, props.row, props.menu, newSection);
      }}
      shouldOpenOnLongPress
    >
      {props.children}
    </Menu>
  );
}

/**
 * A Bot in the Bot list, the chief included, as a row in a messaging app: its avatar, name, title
 * and when it last wrote, then what needs the user or that it stopped, and the start of its last
 * message. A long press says what a busy Bot is doing.
 */
export const NukoBotMessageRow = memo(function NukoBotMessageRow(props: {
  readonly row: HomeBotRow;
  readonly pane: Pane;
  readonly selected: boolean;
  readonly onSelect: (bot: EnvironmentThreadShell) => void;
  readonly menu: NukoRosterMenu;
}) {
  const gt = useGT();
  const { bot } = props.row;
  const sidebar = props.pane === "sidebar";
  const appearance = botRowAppearance(props.pane, props.selected);
  const view = nukoBotRowView(props.row, botProgressLine(bot));
  const markText = useMarkText(view.mark);
  const previewText = view.working
    ? (view.preview ?? gt("Working…", { $context: "a Bot's status" }))
    : view.preview;
  const doing = useDoingText(props.row);
  const title = bot.botConfig?.title;
  // At the largest text sizes the name needs the whole line; the title stays in the label.
  const showsTitle = useWindowDimensions().fontScale < LARGE_TEXT_SCALE;
  const hasDetailLine = markText !== null || (previewText ?? "") !== "" || view.unread;
  const label = [bot.title, title, view.unread ? gt("Unread") : null, markText, previewText]
    .filter((part): part is string => part != null && part !== "")
    .join(", ");
  return (
    <BotRowMenu row={props.row} menu={props.menu} unread={view.unread} doing={doing}>
      <RowPressable
        interactionClassName={appearance.interactionClassName}
        interactionOpacity={appearance.interactionOpacity}
        className={appearance.className}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint={gt("Opens the chat. Touch and hold for more.")}
        accessibilityState={{ selected: props.selected }}
        onPress={() => props.onSelect(bot)}
      >
        <View
          className={cn(
            THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
            "min-h-[68px] flex-row items-center gap-3 py-2.5",
            sidebar && "px-3",
          )}
        >
          <NukoAvatarPlate bot={bot} status={props.row.status} size={48} />
          <View className="min-w-0 flex-1 gap-0.5">
            <View className="flex-row items-baseline gap-2">
              <Text
                className={cn(
                  "min-w-0 shrink text-base",
                  view.unread ? "font-t3-bold" : "font-t3-medium",
                  appearance.foregroundClassName,
                )}
                numberOfLines={1}
              >
                {bot.title}
              </Text>
              {title === undefined || !showsTitle ? null : (
                <Text
                  className={cn("max-w-[40%] shrink text-xs", appearance.mutedForegroundClassName)}
                  numberOfLines={1}
                >
                  {title}
                </Text>
              )}
              <View className="flex-1" />
              {view.at === null ? null : (
                <NukoBotRowTime
                  at={view.at}
                  className={cn(
                    "shrink-0 text-xs tabular-nums",
                    view.unread ? "text-primary" : appearance.mutedForegroundClassName,
                  )}
                />
              )}
            </View>
            {!hasDetailLine ? (
              // A Bot that has not written yet shows its name alone, centered on the avatar.
              <NukoStandbyRowLabel
                threadRef={scopeThreadRef(bot.environmentId, bot.id)}
                className={appearance.mutedForegroundClassName}
              />
            ) : (
              <View className="min-h-5 flex-row items-center gap-1.5">
                {markText === null ? null : (
                  <Text
                    className={cn(
                      "shrink-0 text-sm",
                      view.mark?.kind === "needs-you"
                        ? "font-t3-medium text-warning-foreground"
                        : "text-danger-foreground",
                    )}
                    numberOfLines={1}
                  >
                    {markText}
                  </Text>
                )}
                <NukoStandbyRowLabel
                  threadRef={scopeThreadRef(bot.environmentId, bot.id)}
                  className={appearance.mutedForegroundClassName}
                />
                <Text
                  className={cn(
                    "min-w-0 flex-1 text-sm",
                    view.unread && !view.working
                      ? appearance.foregroundClassName
                      : appearance.mutedForegroundClassName,
                  )}
                  numberOfLines={1}
                >
                  {previewText ?? ""}
                </Text>
                {view.unread ? (
                  <View className="size-2.5 shrink-0 rounded-full bg-primary" />
                ) : null}
              </View>
            )}
          </View>
        </View>
      </RowPressable>
    </BotRowMenu>
  );
});

const TILE_WIDTH = 84;
const TILE_PLATE = 60;

// A Bot pinned on any device pops into the row and its neighbours slide to keep it centered.
const TILE_ENTER = ZoomIn.springify().damping(14).stiffness(220).reduceMotion(ReduceMotion.System);
const TILE_EXIT = ZoomOut.duration(160).reduceMotion(ReduceMotion.System);
const TILE_LAYOUT = LinearTransition.springify()
  .damping(18)
  .stiffness(200)
  .reduceMotion(ReduceMotion.System);

/**
 * A pinned Bot in the pinned row, like a pinned chat in a messaging app: its avatar, a dot when
 * it wrote something unread, and its name, colored when it needs the user or stopped.
 */
export const NukoBotTile = memo(function NukoBotTile(props: {
  readonly row: HomeBotRow;
  readonly pane: Pane;
  readonly selected: boolean;
  readonly onSelect: (bot: EnvironmentThreadShell) => void;
  readonly menu: NukoRosterMenu;
}) {
  const gt = useGT();
  const { bot } = props.row;
  const appearance = botRowAppearance(props.pane, props.selected);
  const view = nukoBotRowView(props.row, botProgressLine(bot));
  const markText = useMarkText(view.mark);
  const doing = useDoingText(props.row);
  const label = [
    bot.title,
    bot.botConfig?.title,
    gt("Pinned", { $context: "a Bot pinned to the top of the list" }),
    view.unread ? gt("Unread") : null,
    markText,
    view.working ? doing : view.preview,
  ]
    .filter((part): part is string => part != null && part !== "")
    .join(", ");
  return (
    <BotRowMenu row={props.row} menu={props.menu} unread={view.unread} doing={doing}>
      <RowPressable
        interactionClassName={appearance.interactionClassName}
        interactionOpacity={appearance.interactionOpacity}
        className={cn("rounded-2xl", appearance.className)}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint={gt("Opens the chat. Touch and hold for more.")}
        accessibilityState={{ selected: props.selected }}
        onPress={() => props.onSelect(bot)}
      >
        <View className="items-center gap-1.5 px-1 pb-2 pt-2.5" style={{ width: TILE_WIDTH }}>
          <View>
            <NukoAvatarPlate bot={bot} status={props.row.status} size={TILE_PLATE} />
            {view.unread ? (
              <View className="absolute right-0 top-0 size-3 rounded-full bg-primary" />
            ) : null}
          </View>
          <Text
            className={cn(
              "max-w-full text-center text-xs",
              view.unread ? "font-t3-bold" : "font-t3-medium",
              view.mark?.kind === "needs-you"
                ? "text-warning-foreground"
                : view.mark?.kind === "stopped"
                  ? "text-danger-foreground"
                  : appearance.foregroundClassName,
            )}
            // Two lines, then cut, so a longer name stays readable under its tile.
            numberOfLines={2}
          >
            {bot.title}
          </Text>
        </View>
      </RowPressable>
    </BotRowMenu>
  );
});

/** The last tile of the pinned row: starts a Bot, so it is never a scroll away. */
function NewBotTile(props: { readonly pane: Pane; readonly onPress: () => void }) {
  const gt = useGT();
  const appearance = botRowAppearance(props.pane, false);
  return (
    <RowPressable
      interactionClassName={appearance.interactionClassName}
      interactionOpacity={appearance.interactionOpacity}
      className={cn("rounded-2xl", appearance.className)}
      accessibilityRole="button"
      accessibilityLabel={gt("New Bot")}
      onPress={props.onPress}
    >
      <View className="items-center gap-1.5 px-1 pb-2 pt-2.5" style={{ width: TILE_WIDTH }}>
        <View
          className={cn(
            "items-center justify-center rounded-full border-[1.5px] border-dashed",
            props.pane === "sidebar" ? "border-drawer-border" : "border-border",
          )}
          style={{ width: TILE_PLATE, height: TILE_PLATE }}
        >
          <SymbolView
            name="plus"
            size={20}
            tintColorClassName={appearance.mutedIconTintClassName}
            type="monochrome"
          />
        </View>
        <Text
          className={cn("max-w-full text-center text-xs", appearance.mutedForegroundClassName)}
          numberOfLines={2}
        >
          {gt("New Bot")}
        </Text>
      </View>
    </RowPressable>
  );
}

/**
 * The pinned Bots as a centered, wrapping row of tiles, ending with New Bot when a machine can
 * host one. Tiles already there when the list mounts appear without popping.
 */
export function NukoPinnedBots(props: {
  readonly rows: ReadonlyArray<HomeBotRow>;
  readonly pane: Pane;
  readonly selectedThreadKey: string | null;
  readonly onSelect: (bot: EnvironmentThreadShell) => void;
  readonly menu: NukoRosterMenu;
  readonly onNewBot: (() => void) | null;
}) {
  if (props.rows.length === 0 && props.onNewBot === null) return null;
  return (
    <LayoutAnimationConfig skipEntering>
      <View
        className={cn(
          "flex-row flex-wrap justify-center pb-1 pt-2",
          props.pane === "sidebar" ? "px-1" : "px-3",
        )}
      >
        {props.rows.map((row) => (
          <Animated.View
            key={row.key}
            entering={TILE_ENTER}
            exiting={TILE_EXIT}
            layout={TILE_LAYOUT}
          >
            <NukoBotTile
              row={row}
              pane={props.pane}
              selected={
                props.selectedThreadKey !== null && row.memberKeys.includes(props.selectedThreadKey)
              }
              onSelect={props.onSelect}
              menu={props.menu}
            />
          </Animated.View>
        ))}
        {props.onNewBot === null ? null : (
          <Animated.View layout={TILE_LAYOUT}>
            <NewBotTile pane={props.pane} onPress={props.onNewBot} />
          </Animated.View>
        )}
      </View>
    </LayoutAnimationConfig>
  );
}

const SECTION_RENAME = "section-rename";
const SECTION_UP = "section-up";
const SECTION_DOWN = "section-down";
const SECTION_DELETE = "section-delete";

/** Where a section sits, so its long-press menu offers only the moves it can make. */
export interface NukoSectionEdit {
  readonly id: string;
  /** The sections shown above and below it, null at either end. */
  readonly above: string | null;
  readonly below: string | null;
  readonly menu: NukoSectionMenu;
}

/** Long-press on a section's header: rename, move up or down, delete. */
function SectionHeaderMenu(props: {
  readonly name: string;
  readonly edit: NukoSectionEdit;
  readonly children: ReactElement;
}) {
  const gt = useGT();
  const { id, above, below, menu } = props.edit;
  const actions: MenuAction[] = [
    { id: SECTION_RENAME, title: gt("Rename"), image: "pencil" },
    ...(above !== null
      ? [
          {
            id: SECTION_UP,
            title: gt("Move up", { $context: "moves a section" }),
            image: "arrow.up",
          },
        ]
      : []),
    ...(below !== null
      ? [
          {
            id: SECTION_DOWN,
            title: gt("Move down", { $context: "moves a section" }),
            image: "arrow.down",
          },
        ]
      : []),
    {
      id: SECTION_DELETE,
      title: gt("Delete", { $context: "verb, deletes a section" }),
      image: "trash",
      attributes: { destructive: true },
    },
  ];
  return (
    <Menu
      title={props.name}
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === SECTION_UP && above !== null) menu.move(id, above);
        if (nativeEvent.event === SECTION_DOWN && below !== null) menu.move(id, below);
        if (nativeEvent.event === SECTION_RENAME) {
          Dialog.prompt({
            title: gt("Rename {name}", { name: props.name }),
            initialValue: props.name,
            confirmText: gt("Rename", { $context: "verb, confirms renaming a section" }),
            onConfirm: (value) => {
              if (value.trim() !== props.name) menu.rename(id, value);
            },
          });
        }
        if (nativeEvent.event === SECTION_DELETE) {
          Dialog.confirm({
            title: gt("Delete {name}?", { name: props.name }),
            message: gt("Its Bots move back to the list. No Bot is deleted."),
            confirmText: gt("Delete", { $context: "verb, deletes a section" }),
            destructive: true,
            onConfirm: () => menu.remove(id),
          });
        }
      }}
      shouldOpenOnLongPress
    >
      {props.children}
    </Menu>
  );
}

/**
 * One of Julio's sections above its Bots, drawn like the thread list's dividers. A tap folds or
 * unfolds it on every machine when this client may change the layout.
 */
export function NukoRosterSectionHeader(props: {
  readonly name: string;
  readonly count: number;
  readonly collapsed: boolean;
  readonly pane: Pane;
  readonly onToggle: (() => void) | null;
  /** Rename, move and delete on a long press, when this phone may change the layout. */
  readonly edit?: NukoSectionEdit | null;
}) {
  const gt = useGT();
  const sidebar = props.pane === "sidebar";
  const className = cn("mb-1.5 mt-4 flex-row items-center gap-2.5", sidebar ? "px-3" : "px-5");
  const label = props.collapsed
    ? gt("{name} ({count})", { name: props.name, count: props.count })
    : props.name;
  const content = (
    <>
      <Text
        className={cn(
          "text-xs font-t3-medium",
          sidebar ? "text-drawer-foreground-muted" : "text-foreground-tertiary",
        )}
        numberOfLines={1}
      >
        {label}
      </Text>
      <View className={cn("h-px flex-1", sidebar ? "bg-drawer-border" : "bg-border")} />
      {props.onToggle === null ? null : (
        <SymbolView
          name="chevron.down"
          size={10}
          tintColorClassName={
            sidebar ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
          }
          type="monochrome"
          style={{ transform: [{ rotate: props.collapsed ? "0deg" : "180deg" }] }}
        />
      )}
    </>
  );
  if (props.onToggle === null) {
    return (
      <View className={className} accessibilityRole="header">
        {content}
      </View>
    );
  }
  const header = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt("{name}, {count, plural, one {{count} Bot} other {{count} Bots}}", {
        name: props.name,
        count: props.count,
      })}
      accessibilityHint={
        props.edit == null
          ? props.collapsed
            ? gt("Shows the section's Bots.")
            : gt("Hides the section's Bots.")
          : props.collapsed
            ? gt("Shows the section's Bots. Touch and hold for more.")
            : gt("Hides the section's Bots. Touch and hold for more.")
      }
      accessibilityState={{ expanded: !props.collapsed }}
      className={className}
      onPress={props.onToggle}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      {content}
    </Pressable>
  );
  if (props.edit == null) return header;
  return (
    <SectionHeaderMenu name={props.name} edit={props.edit}>
      {header}
    </SectionHeaderMenu>
  );
}
