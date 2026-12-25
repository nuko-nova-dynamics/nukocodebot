import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { part as gtPart, plural, useGT } from "gt-react-native";
import { memo, type ReactElement } from "react";
import { Pressable, useWindowDimensions, View } from "react-native";
import Animated, {
  LayoutAnimationConfig,
  LinearTransition,
  ReduceMotion,
  ZoomIn,
  ZoomOut,
} from "react-native-reanimated";

import { NUKO_GLASS_THEME_ID } from "@t3tools/shared/themePalettes";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import type { MenuAction } from "@react-native-menu/menu";
import { Menu } from "../../../components/ui/Menu";
import { RowPressable } from "../../../components/ui/RowPressable";
import { copyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import { cn } from "../../../lib/cn";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useEnvironmentScope } from "../../../state/session";
import { threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { THREAD_LIST_ROW_CONTENT_CLASS_NAME } from "../../threads/thread-list-row-appearance";
import { BotAvatar } from "../../bots/BotAvatar";
import { botRowAppearance } from "../../bots/bot-row-appearance";
import type { HomeBotRow } from "../../bots/homeBots";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import { NukoStandbyRowLabel } from "../standby/NukoStandbyChat";
import { type BotAvatarStatus, botProgressLine } from "@t3tools/client-runtime/state/bot-avatar";
import { useBotAvatarReaction } from "../../bots/useBotAvatarReaction";
import { useBotFidget, useBotPressGreet } from "../../bots/useBotFidget";
import { NukoBotRowTime } from "../chat/NukoChatTime";
import { type NukoBotRowMark, type NukoBotRowView, nukoBotRowView } from "./botHomeView";
import { useNukoLayout } from "../layout/nukoLayout";
import { useLostMachines } from "./lostMachines";
import type { NukoRosterMenu, NukoSectionMenu } from "./useNukoBotRoster";
import { NukoFoldSpace } from "./NukoTeamFrame";
import type { NukoTeam } from "@t3tools/client-runtime/nuko/bot-teams";

type Pane = "screen" | "sidebar";

const LARGE_TEXT_SCALE = 1.6;

/**
 * A Bot's avatar centered in a fixed slot so every shape lines up. When the Bot's state changes
 * the avatar plays the change once; a Bot that finished thinking or working celebrates.
 */
export function NukoAvatarPlate(props: {
  readonly bot: EnvironmentThreadShell;
  readonly status: Pick<BotAvatarStatus, "state" | "mood">;
  readonly size: number;
  /** Play occasional idle acts (small acts only below 48 px, capped app-wide). */
  readonly fidget?: boolean;
  /** Play the shape's greeting act when true. */
  readonly greet?: boolean;
  /** Keep the avatar live (e.g. looping its working or waiting act on the Bot's profile). */
  readonly live?: boolean;
}) {
  // Keep roster/tile avatars under 48 px (small acts only); profile avatars use full big acts.
  const avatarSize =
    props.size >= 80 ? Math.round(props.size * 0.88) : Math.min(46, Math.round(props.size * 0.84));
  const reaction = useBotAvatarReaction(
    scopedThreadKey(scopeThreadRef(props.bot.environmentId, props.bot.id)),
    props.status.state,
  );
  const fidgeting = useBotFidget(
    props.fidget === true && props.status.state !== "thinking" && props.status.state !== "blocked",
  );
  return (
    <View className="items-center justify-center" style={{ width: props.size, height: props.size }}>
      <BotAvatar
        threadId={props.bot.id}
        choice={props.bot.botConfig?.avatar}
        state={reaction.pose}
        mood={props.status.mood}
        size={avatarSize}
        live={props.live === true || reaction.reacting}
        act={props.greet === true ? "greet" : fidgeting ? "idle" : null}
      />
    </View>
  );
}

function useMarkText(mark: NukoBotRowMark | null): string | null {
  const gt = useGT();
  if (mark === null) return null;
  return mark.kind === "needs-you"
    ? gt`${plural({ count: mark.count }, { one: gtPart`Needs you`, other: gtPart`${{ count: mark.count }} need you` })}`
    : gt({ context: "a Bot's status: it failed and stopped" })`Stopped`;
}

function useFailedWorkersText(count: number): string | null {
  const gt = useGT();
  return count === 0
    ? null
    : gt({
        context: "a Bot's row: how many of its worker threads failed",
      })`${plural({ count }, { one: gtPart`Worker failed`, other: gtPart`${{ count }} workers failed` })}`;
}

/** The start of the chat's newest line, after "You:" when the user wrote it. */
function usePreviewText(view: NukoBotRowView): string | null {
  const gt = useGT();
  const text = view.preview;
  if (text === null || !view.previewByUser) return text;
  return gt({
    context: "a Bot list row showing the start of the user's own last message",
  })`You: ${{ text }}`;
}

/**
 * What a long press on a busy or stopped Bot says it is doing, in place of web's hover: the
 * running turn's latest progress line, or that it stopped. Null when neither applies.
 */
function useDoingText(row: HomeBotRow): string | null {
  const gt = useGT();
  const { bot, status } = row;
  if (status.needsYou > 0) return null;
  if (status.state === "blocked") return gt`Stopped. Open its chat to see what failed.`;
  if (status.state !== "thinking" && status.state !== "working") return null;
  return botProgressLine(bot) ?? gt`${{ name: bot.title }} is working…`;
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

/** Pin, unpin and move a Bot among the owner's sections. */
function useRosterActions(row: HomeBotRow, menu: NukoRosterMenu): MenuAction[] {
  const gt = useGT();
  const groups = useNukoLayout().layout === "conversations";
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
                title: gt({ context: "verb, Bot action" })`Unpin`,
                image: "pin.slash",
              }
            : { id: MENU_PIN, title: gt({ context: "verb, Bot action" })`Pin`, image: "pin" },
        ]
      : []),
    ...(menu.isHidden(row) && menu.canEdit
      ? [
          {
            id: MENU_UNHIDE,
            title: gt({ context: "verb, show a hidden Bot again" })`Unhide`,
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
            title: gt({ context: "opens a list of sections to move a Bot into" })`Move to`,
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
                      title: groups
                        ? gt({
                            context: "a Bot that is in none of the user's groups of Bots",
                          })`No group`
                        : gt({ context: "Bots outside any section" })`Unassigned`,
                      state: current === null ? ("on" as const) : ("off" as const),
                    },
                  ]),
              {
                id: MENU_MOVE_NEW,
                title: groups
                  ? gt({ context: "makes a group of Bots and moves the Bot in" })`New group…`
                  : gt({ context: "makes a section and moves the Bot in" })`New section…`,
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
 * Long-press on a Bot: its chat's newest line and what it is doing, as the menu's title (web's
 * hover shows both), and what Nuko can do with a Bot.
 */
function BotRowMenu(props: {
  readonly row: HomeBotRow;
  readonly menu: NukoRosterMenu;
  readonly unread: boolean;
  /** What the Bot is doing, which the menu's title says after its chat's newest line. */
  readonly doing: string | null;
  /** The start of the chat's newest line, as the row shows it. */
  readonly preview: string | null;
  readonly children: ReactElement;
}) {
  const gt = useGT();
  const markUnread = useAtomCommand(threadEnvironment.markUnread, { reportFailure: false });
  const updateMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const rosterActions = useRosterActions(props.row, props.menu);
  const { bot } = props.row;
  const groups = useNukoLayout().layout === "conversations";
  const newSection = () =>
    Dialog.prompt({
      title: groups ? gt`New group` : gt`New section`,
      message: gt`${{ name: bot.title }} moves into it.`,
      initialValue: "",
      placeholder: groups ? gt`Group name` : gt`Section name`,
      confirmText: gt({ context: "verb, makes a section" })`Create`,
      onConfirm: (name) => props.menu.moveToNewSection(props.row, name),
    });
  const rename = () =>
    Dialog.prompt({
      title: gt`Rename ${{ name: bot.title }}`,
      initialValue: bot.title,
      confirmText: gt({ context: "verb, confirms renaming a Bot" })`Rename`,
      onConfirm: (value) => {
        const title = value.trim();
        if (title === "" || title === bot.title) return;
        void updateMetadata({
          environmentId: bot.environmentId,
          input: { threadId: bot.id, title },
        }).then((result) => {
          if (result._tag === "Success") return;
          Dialog.alert(gt`Could not rename the Bot`, gt`Try again in a moment.`);
        });
      },
    });
  return (
    <Menu
      title={[props.preview, props.doing].filter((part) => part !== null).join("\n") || bot.title}
      actions={[
        // A Bot that never wrote has nothing to mark.
        ...(!props.unread && bot.botConfig?.messagedAt !== undefined
          ? [{ id: MENU_MARK_UNREAD, title: gt`Mark unread`, image: "envelope.badge" }]
          : []),
        ...rosterActions,
        { id: MENU_RENAME, title: gt`Rename`, image: "square.and.pencil" },
        ...(props.menu.canEdit && !props.menu.isHidden(props.row)
          ? [
              {
                id: MENU_HIDE,
                title: gt({ context: "verb, folds a Bot into Hidden Bots" })`Hide`,
                image: "eye.slash",
                attributes: { destructive: true },
              },
            ]
          : []),
        {
          id: MENU_MORE,
          title: gt({ context: "opens more Bot actions" })`More`,
          image: "ellipsis",
          subactions: [{ id: MENU_COPY_ID, title: gt`Copy ID`, image: "doc.on.doc" }],
        },
      ]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === MENU_MARK_UNREAD) {
          void markUnread({ environmentId: bot.environmentId, input: { threadId: bot.id } }).then(
            (result) => {
              if (result._tag === "Success") return;
              Dialog.alert(gt`Could not mark the Bot unread`, gt`Try again in a moment.`);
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

function useLostMachine(environmentId: EnvironmentId, ask: boolean): string | null {
  const gt = useGT();
  const machine = useLostMachines().get(environmentId);
  if (!ask || machine === undefined) return null;
  return gt({
    context: "a Bot's row: this app has no connection to the computer the Bot runs on",
  })`Can't reach ${{ machine }}`;
}

export interface NukoBotSpeech {
  readonly text: string;
  readonly more: number;
}

function PinnedMark(props: { readonly tint: string }) {
  return <SymbolView name="pin.fill" size={12} tintColorClassName={props.tint} type="monochrome" />;
}

function SpeakingRow(props: {
  readonly bot: EnvironmentThreadShell;
  readonly speech: NukoBotSpeech;
  readonly others: string | null;
  readonly nested: boolean;
  readonly awayFrom: string | null;
}) {
  const { bot, speech, others, nested } = props;
  const { themeId, themeAppearance } = useAppearancePreferences();
  const onLightGlass = themeId === NUKO_GLASS_THEME_ID && themeAppearance === "light";
  return (
    <>
      <View className={nested ? "w-9 items-center" : "w-12 items-center"}>
        <BotAvatar
          threadId={bot.id}
          choice={bot.botConfig?.avatar}
          state="waiting"
          size={nested ? 42 : 54}
          live
        />
      </View>
      <View
        className={cn(
          "min-w-0 flex-1 rounded-[22px] rounded-bl-md px-4 py-2",
          onLightGlass
            ? "bg-white/75"
            : themeAppearance === "light"
              ? "bg-foreground/15"
              : "bg-foreground/25",
        )}
      >
        <View className="flex-row items-baseline gap-2">
          <Text
            className="min-w-0 shrink font-t3-medium text-sm text-foreground/80"
            numberOfLines={1}
          >
            {bot.title}
          </Text>
          {props.awayFrom === null ? null : (
            <Text className="min-w-0 shrink text-sm text-foreground/80" numberOfLines={1}>
              {props.awayFrom}
            </Text>
          )}
          {others === null ? null : (
            <Text className="shrink-0 text-sm text-foreground/80" numberOfLines={1}>
              {others}
            </Text>
          )}
          {bot.pinnedAt == null ? null : (
            <>
              <View className="flex-1" />
              <PinnedMark tint="accent-foreground" />
            </>
          )}
        </View>
        <Text className="font-t3-bold text-base text-foreground" numberOfLines={2}>
          {speech.text}
        </Text>
      </View>
    </>
  );
}

/**
 * A Bot in the Bot list, the chief included, as a row in a messaging app: its avatar, name, title
 * and the time of its chat's newest line, then what needs the user or that it stopped, and the
 * start of that line, whoever wrote it. A long press says what a busy Bot is doing.
 */
export const NukoBotMessageRow = memo(function NukoBotMessageRow(props: {
  readonly row: HomeBotRow;
  readonly pane: Pane;
  readonly selected: boolean;
  readonly onSelect: (bot: EnvironmentThreadShell) => void;
  readonly menu: NukoRosterMenu;
  readonly speech?: NukoBotSpeech | undefined;
  readonly team?: NukoTeam<HomeBotRow> | undefined;
  readonly nested?: boolean;
  readonly startInset?: number | undefined;
}) {
  const gt = useGT();
  const nested = props.nested === true;
  const { bot } = props.row;
  const { speech } = props;
  const others =
    speech === undefined || speech.more === 0
      ? null
      : gt({
          context: "a Bot's row: how many further things it needs from the user",
        })`and ${{ count: speech.more }} more`;
  const { greeting, greet } = useBotPressGreet();
  const sidebar = props.pane === "sidebar";
  const appearance = botRowAppearance(props.pane, props.selected);
  const botsFirst = useNukoLayout().layout === "conversations";
  const handling = botsFirst && speech === undefined ? (props.row.nuko?.handling ?? null) : null;
  const latest = nukoBotRowView(props.row, botsFirst ? 0 : undefined);
  const view = handling === null ? latest : { ...latest, unread: false };
  const lost = useLostMachine(bot.environmentId, botsFirst && speech === undefined);
  const markText = useMarkText(lost === null ? view.mark : null);
  const latestText = usePreviewText(view);
  const previewText =
    lost !== null
      ? lost
      : handling === null
        ? latestText
        : gt({
            context: "a Bot's row: the Bot deals with a worker's approval itself",
          })`Handling an approval: ${{ title: handling }}`;
  const doing = useDoingText(props.row);
  const failedText = useFailedWorkersText(lost === null ? view.unseenFailedWorkers : 0);
  const manager = props.team?.awayFrom ?? null;
  const awayFrom =
    manager === null
      ? null
      : gt({
          context: "after a Bot's name: the Bot it reports to",
        })`under ${{ name: manager.bot.title }}`;
  const pinned = botsFirst && bot.pinnedAt != null;
  const title = awayFrom ?? bot.botConfig?.title;
  // At the largest text sizes the name needs the whole line; the title stays in the label.
  const showsTitle = useWindowDimensions().fontScale < LARGE_TEXT_SCALE;
  const hasDetailLine =
    markText !== null || failedText !== null || previewText !== null || view.unread;
  // The row shows the chat's newest line; what a working Bot does is read after it.
  const label = [
    bot.title,
    title,
    pinned ? gt({ context: "a Bot pinned to the top of the list" })`Pinned` : null,
    ...(speech === undefined
      ? [
          view.unread && !botsFirst ? gt`Unread` : null,
          markText,
          failedText,
          previewText,
          view.working ? doing : null,
        ]
      : [gt`Needs you`, speech.text, others]),
  ]
    .filter((part): part is string => part != null && part !== "")
    .join(", ");
  return (
    <BotRowMenu
      row={props.row}
      menu={props.menu}
      unread={view.unread}
      doing={doing}
      preview={previewText}
    >
      <RowPressable
        interactionClassName={appearance.interactionClassName}
        interactionOpacity={appearance.interactionOpacity}
        className={appearance.className}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint={gt`Opens the chat. Touch and hold for more.`}
        accessibilityState={{ selected: props.selected }}
        onPress={() => {
          greet();
          props.onSelect(bot);
        }}
      >
        <View
          className={cn(
            THREAD_LIST_ROW_CONTENT_CLASS_NAME,
            "min-h-[68px] flex-row items-center gap-3",
            speech === undefined ? "py-2.5" : "py-1.5",
            sidebar && "px-3",
          )}
          style={props.startInset === undefined ? undefined : { paddingStart: props.startInset }}
        >
          {speech === undefined ? (
            <>
              <View className={lost === null ? undefined : "opacity-40"}>
                <NukoAvatarPlate
                  bot={bot}
                  status={props.row.status}
                  size={nested ? 36 : 48}
                  fidget
                  greet={greeting}
                  live={botsFirst && view.working}
                />
              </View>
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
                  {title === undefined || (!showsTitle && awayFrom === null) ? null : (
                    <Text
                      className={cn(
                        "max-w-[40%] shrink text-xs",
                        appearance.mutedForegroundClassName,
                      )}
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
                        !view.unread
                          ? appearance.mutedForegroundClassName
                          : botsFirst
                            ? appearance.foregroundClassName
                            : "text-primary",
                      )}
                    />
                  )}
                  {pinned ? <PinnedMark tint={appearance.mutedIconTintClassName} /> : null}
                  {hasDetailLine ? null : <NukoFoldSpace team={props.team} />}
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
                    {failedText === null ? null : (
                      <Text className="shrink-0 text-sm text-danger-foreground" numberOfLines={1}>
                        {failedText}
                      </Text>
                    )}
                    <NukoStandbyRowLabel
                      threadRef={scopeThreadRef(bot.environmentId, bot.id)}
                      className={appearance.mutedForegroundClassName}
                    />
                    <Text
                      className={cn(
                        "min-w-0 flex-1 text-sm",
                        view.unread
                          ? appearance.foregroundClassName
                          : appearance.mutedForegroundClassName,
                      )}
                      numberOfLines={1}
                    >
                      {previewText ?? ""}
                    </Text>
                    {view.unread && !botsFirst ? (
                      <View className="size-2.5 shrink-0 rounded-full bg-primary" />
                    ) : null}
                    <NukoFoldSpace team={props.team} />
                  </View>
                )}
              </View>
            </>
          ) : (
            <>
              <SpeakingRow
                bot={bot}
                speech={speech}
                others={others}
                nested={nested}
                awayFrom={awayFrom}
              />
              <NukoFoldSpace team={props.team} />
            </>
          )}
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
  const { greeting, greet } = useBotPressGreet();
  const appearance = botRowAppearance(props.pane, props.selected);
  const view = nukoBotRowView(props.row);
  const markText = useMarkText(view.mark);
  const failedText = useFailedWorkersText(view.unseenFailedWorkers);
  const previewText = usePreviewText(view);
  const doing = useDoingText(props.row);
  const label = [
    bot.title,
    bot.botConfig?.title,
    gt({ context: "a Bot pinned to the top of the list" })`Pinned`,
    view.unread ? gt`Unread` : null,
    markText,
    failedText,
    previewText,
    view.working ? doing : null,
  ]
    .filter((part): part is string => part != null && part !== "")
    .join(", ");
  return (
    <BotRowMenu
      row={props.row}
      menu={props.menu}
      unread={view.unread}
      doing={doing}
      preview={previewText}
    >
      <RowPressable
        interactionClassName={appearance.interactionClassName}
        interactionOpacity={appearance.interactionOpacity}
        className={cn("rounded-2xl", appearance.className)}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint={gt`Opens the chat. Touch and hold for more.`}
        accessibilityState={{ selected: props.selected }}
        onPress={() => {
          greet();
          props.onSelect(bot);
        }}
      >
        <View className="items-center gap-1.5 px-1 pb-2 pt-2.5" style={{ width: TILE_WIDTH }}>
          <View>
            <NukoAvatarPlate
              bot={bot}
              status={props.row.status}
              size={TILE_PLATE}
              fidget
              greet={greeting}
            />
            {view.mark?.kind === "needs-you" ? (
              <View className="absolute right-0 top-0 size-3 rounded-full bg-warning-foreground" />
            ) : view.unread ? (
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
          {failedText === null ? null : (
            <Text
              className="max-w-full text-center text-xs text-danger-foreground"
              numberOfLines={2}
            >
              {failedText}
            </Text>
          )}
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
      accessibilityLabel={gt`New Bot`}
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
          {gt`New Bot`}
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
    { id: SECTION_RENAME, title: gt`Rename`, image: "pencil" },
    ...(above !== null
      ? [
          {
            id: SECTION_UP,
            title: gt({ context: "moves a section" })`Move up`,
            image: "arrow.up",
          },
        ]
      : []),
    ...(below !== null
      ? [
          {
            id: SECTION_DOWN,
            title: gt({ context: "moves a section" })`Move down`,
            image: "arrow.down",
          },
        ]
      : []),
    {
      id: SECTION_DELETE,
      title: gt({ context: "verb, deletes a section" })`Delete`,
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
            title: gt`Rename ${{ name: props.name }}`,
            initialValue: props.name,
            confirmText: gt({ context: "verb, confirms renaming a section" })`Rename`,
            onConfirm: (value) => {
              if (value.trim() !== props.name) menu.rename(id, value);
            },
          });
        }
        if (nativeEvent.event === SECTION_DELETE) {
          Dialog.confirm({
            title: gt`Delete ${{ name: props.name }}?`,
            message: gt`Its Bots move back to the list. No Bot is deleted.`,
            confirmText: gt({ context: "verb, deletes a section" })`Delete`,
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
 * One of the owner's sections above its Bots, drawn like the thread list's dividers. A tap folds or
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
  const groups = useNukoLayout().layout === "conversations";
  const sidebar = props.pane === "sidebar";
  const className = cn("mb-1.5 mt-4 flex-row items-center gap-2.5", sidebar ? "px-3" : "px-5");
  const label = props.collapsed
    ? gt`${{ name: props.name }} (${{ count: props.count }})`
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
          style={{
            transform: [
              {
                rotate: groups
                  ? props.collapsed
                    ? "-90deg"
                    : "0deg"
                  : props.collapsed
                    ? "0deg"
                    : "180deg",
              },
            ],
          }}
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
      accessibilityLabel={gt`${{ name: props.name }}, ${plural({ count: props.count }, { one: gtPart`${{ count: props.count }} Bot`, other: gtPart`${{ count: props.count }} Bots` })}`}
      accessibilityHint={
        props.edit == null
          ? props.collapsed
            ? groups
              ? gt`Shows the group's Bots.`
              : gt`Shows the section's Bots.`
            : groups
              ? gt`Hides the group's Bots.`
              : gt`Hides the section's Bots.`
          : props.collapsed
            ? groups
              ? gt`Shows the group's Bots. Touch and hold for more.`
              : gt`Shows the section's Bots. Touch and hold for more.`
            : groups
              ? gt`Hides the group's Bots. Touch and hold for more.`
              : gt`Hides the section's Bots. Touch and hold for more.`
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
