import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import { memo, type ReactElement } from "react";
import { useWindowDimensions, View } from "react-native";

import { RelativeTime } from "../../../components/RelativeTime";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { Menu } from "../../../components/ui/Menu";
import { RowPressable } from "../../../components/ui/RowPressable";
import { copyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import { cn } from "../../../lib/cn";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME } from "../../threads/thread-list-v2-row-appearance";
import { BotAvatar } from "../../bots/BotAvatar";
import { botRowAppearance } from "../../bots/bot-row-appearance";
import type { HomeBotRow } from "../../bots/homeBots";
import { NukoStandbyRowLabel } from "../standby/NukoStandbyChat";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import { type BotAvatarStatus, botAvatarFor } from "@t3tools/client-runtime/state/bot-avatar";
import { nukoBotRowProgress } from "../NukoBotProgressLine";
import { type NukoBotRowLine, nukoAvatarPlateColor, nukoBotRowView } from "./botHomeView";

type Pane = "screen" | "sidebar";

const LARGE_TEXT_SCALE = 1.6;

/**
 * A Bot's avatar on a round plate, like a contact photo: a white or black Bot stays visible on
 * either theme, and every avatar shape lines up.
 */
export function NukoAvatarPlate(props: {
  readonly bot: EnvironmentThreadShell;
  readonly status: Pick<BotAvatarStatus, "state" | "mood">;
  readonly size: number;
  readonly unread: boolean;
}) {
  const { themeAppearance } = useAppearancePreferences();
  const avatarSize = Math.round(props.size * 0.72);
  const color = botAvatarFor(props.bot.id, props.bot.botConfig?.avatar).color;
  return (
    <View style={{ width: props.size, height: props.size }}>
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
          state={props.status.state}
          mood={props.status.mood}
          size={avatarSize}
        />
      </View>
      {props.unread ? (
        <View
          className="absolute rounded-full border-2 border-screen bg-primary"
          style={{
            width: props.size * 0.24,
            height: props.size * 0.24,
            right: 0,
            top: 0,
          }}
        />
      ) : null}
    </View>
  );
}

function useLineText(line: NukoBotRowLine): string | null {
  const gt = useGT();
  switch (line.kind) {
    case "needs-you":
      return gt("{count, plural, one {Waiting on you} other {{count} things wait on you}}", {
        count: line.count,
      });
    case "stopped":
      return gt("Stopped", { $context: "a Bot's status: it failed and stopped" });
    case "progress":
    case "preview":
      return line.text;
    case "none":
      return null;
  }
}

function lineClassName(line: NukoBotRowLine, unread: boolean, muted: string, strong: string) {
  if (line.kind === "needs-you") return "font-t3-medium text-warning-foreground";
  if (line.kind === "stopped") return "text-danger-foreground";
  return unread ? strong : muted;
}

const MENU_MARK_UNREAD = "mark-unread";
const MENU_RENAME = "rename";
const MENU_COPY_ID = "copy-id";

/** Long-press on a Bot: its last message as the menu's title, and what Nuko can do with a Bot. */
function BotRowMenu(props: {
  readonly bot: EnvironmentThreadShell;
  readonly unread: boolean;
  readonly children: ReactElement;
}) {
  const gt = useGT();
  const markUnread = useAtomCommand(threadEnvironment.markUnread, { reportFailure: false });
  const updateMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const { bot } = props;
  const preview = bot.botConfig?.messagePreview?.trim() ?? "";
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
      title={preview === "" ? bot.title : preview}
      actions={[
        // A Bot that never wrote has nothing to mark.
        ...(!props.unread && bot.botConfig?.messagedAt !== undefined
          ? [{ id: MENU_MARK_UNREAD, title: gt("Mark unread"), image: "envelope.badge" }]
          : []),
        { id: MENU_RENAME, title: gt("Rename"), image: "pencil" },
        { id: MENU_COPY_ID, title: gt("Copy ID"), image: "doc.on.doc" },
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
      }}
      shouldOpenOnLongPress
    >
      {props.children}
    </Menu>
  );
}

/** The chief, alone at the top of the home: large, with what it is doing when that matters. */
export const NukoChiefHero = memo(function NukoChiefHero(props: {
  readonly row: HomeBotRow;
  readonly pane: Pane;
  readonly onSelect: (bot: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const { bot } = props.row;
  const progress = nukoBotRowProgress(bot, props.row.status);
  const view = nukoBotRowView(props.row, progress);
  const working = props.row.status.state === "thinking" || props.row.status.state === "working";
  const line =
    view.line.kind === "preview" && !view.unread
      ? working
        ? { kind: "progress" as const, text: gt("Working…", { $context: "a Bot's status" }) }
        : { kind: "none" as const }
      : view.line;
  const lineText = useLineText(line);
  const title = bot.botConfig?.title;
  const label = [bot.title, title, view.unread ? gt("Unread") : null, lineText]
    .filter((part): part is string => part != null && part !== "")
    .join(", ");
  return (
    <BotRowMenu bot={bot} unread={view.unread}>
      <RowPressable
        interactionClassName="bg-row-hover"
        className="mx-4 rounded-3xl"
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint={gt("Opens the chat. Touch and hold for more.")}
        onPress={() => props.onSelect(bot)}
      >
        <View className="items-center gap-1 px-4 pt-3 pb-4">
          <NukoAvatarPlate bot={bot} status={props.row.status} size={96} unread={view.unread} />
          <View className="mt-2 max-w-full flex-row items-center gap-1.5">
            <Text
              className={cn(
                "shrink text-xl text-foreground",
                view.unread ? "font-t3-bold" : "font-semibold",
              )}
              numberOfLines={1}
            >
              {bot.title}
            </Text>
            <NukoStandbyRowLabel
              threadRef={scopeThreadRef(bot.environmentId, bot.id)}
              className="text-foreground-muted"
            />
          </View>
          {title === undefined ? null : (
            <View className="rounded-full bg-user-bubble px-2.5 py-0.5">
              <Text className="text-xs font-t3-medium text-foreground-muted" numberOfLines={1}>
                {title}
              </Text>
            </View>
          )}
          {lineText === null ? null : (
            <Text
              className={cn(
                "mt-1 text-center text-sm",
                lineClassName(line, view.unread, "text-foreground-muted", "text-foreground"),
              )}
              numberOfLines={2}
            >
              {lineText}
            </Text>
          )}
          {view.unread && view.messagedAt !== null ? (
            <Text className="text-xs text-foreground-muted">
              <RelativeTime timestamp={view.messagedAt} />
            </Text>
          ) : null}
        </View>
      </RowPressable>
    </BotRowMenu>
  );
});

/** Any other Bot, as a row in a messaging app: who, what it last said, when, and if it is new. */
export const NukoBotMessageRow = memo(function NukoBotMessageRow(props: {
  readonly row: HomeBotRow;
  readonly pane: Pane;
  readonly selected: boolean;
  readonly onSelect: (bot: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const { bot } = props.row;
  const sidebar = props.pane === "sidebar";
  const appearance = botRowAppearance(props.pane, props.selected);
  // The working Bot's progress line, under its name in place of the last message.
  const view = nukoBotRowView(props.row, nukoBotRowProgress(bot, props.row.status));
  const lineText = useLineText(view.line);
  const title = bot.botConfig?.title;
  // At the largest text sizes the name needs the whole line; the title stays in the label.
  const showsTitle = useWindowDimensions().fontScale < LARGE_TEXT_SCALE;
  const label = [bot.title, title, view.unread ? gt("Unread") : null, lineText]
    .filter((part): part is string => part != null && part !== "")
    .join(", ");
  return (
    <BotRowMenu bot={bot} unread={view.unread}>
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
            "min-h-[72px] flex-row items-center gap-3 py-2.5",
            sidebar && "px-3",
          )}
        >
          <NukoAvatarPlate bot={bot} status={props.row.status} size={48} unread={false} />
          <View className="min-w-0 flex-1 gap-0.5">
            <View className="flex-row items-center gap-2">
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
              <NukoStandbyRowLabel
                threadRef={scopeThreadRef(bot.environmentId, bot.id)}
                className={appearance.mutedForegroundClassName}
              />
              <View className="flex-1" />
              {view.messagedAt === null ? null : (
                <Text
                  className={cn(
                    "shrink-0 text-xs",
                    view.unread ? "text-primary" : appearance.mutedForegroundClassName,
                  )}
                >
                  <RelativeTime timestamp={view.messagedAt} />
                </Text>
              )}
            </View>
            {lineText === null && !view.unread ? null : (
              <View className="flex-row items-start gap-2">
                <Text
                  className={cn(
                    "min-w-0 flex-1 text-sm",
                    lineClassName(
                      view.line,
                      view.unread,
                      appearance.mutedForegroundClassName,
                      appearance.foregroundClassName,
                    ),
                  )}
                  numberOfLines={2}
                >
                  {lineText ?? ""}
                </Text>
                {view.unread ? <View className="mt-1.5 size-2.5 rounded-full bg-primary" /> : null}
              </View>
            )}
          </View>
        </View>
      </RowPressable>
    </BotRowMenu>
  );
});
