import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  NukoPeerChatMarker,
  NukoPeerChatMessage,
  NukoPeerConversation,
  NukoPeerRef,
} from "@t3tools/client-runtime/nuko/bot-peer-chat";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotAvatarChoice } from "@t3tools/contracts/bots";
import type { NukoBotGroupMember } from "@t3tools/contracts/nuko/botGroupChat";
import { T, useGT, useLocale, Var } from "gt-react-native";
import { type ComponentRef, useRef, useState } from "react";
import { Modal, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { cn } from "../../../lib/cn";
import { useQuietThreadShell } from "../../../state/entities";
import { BotAvatar } from "../../bots/BotAvatar";
import { useOpenBotThread } from "../../bots/BotHeaderAvatar";
import type { BotIdentity } from "../../bots/useBotSenders";
import { NukoUsageReviewSheet } from "../rsi/NukoUsageReviewSheet";
import { assessPeerConversationBurn } from "./peerChatBurn";
import { useNukoMinuteClock } from "./useGroupChatBurn";
import { GlassSky } from "../glass/GlassSky";

function useResolvedPeer(homeEnvironmentId: EnvironmentId, peer: NukoPeerRef) {
  const peerEnvId = peer.environmentId ?? homeEnvironmentId;
  const shell = useQuietThreadShell(scopeThreadRef(peerEnvId, peer.threadId));
  const isBot = shell?.botConfig != null || peer.isBot === true;
  const name =
    peer.groupId !== undefined ? peer.name || null : shell?.title.trim() || peer.name || null;
  const avatar: BotAvatarChoice | null = shell?.botConfig?.avatar ?? peer.avatar ?? null;
  return { peerEnvId, isBot, name, avatar };
}

function GroupMemberAvatar(props: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly member: NukoBotGroupMember;
  readonly size: number;
  readonly overlap?: boolean;
}) {
  const envId = props.member.environmentId ?? props.homeEnvironmentId;
  const shell = useQuietThreadShell(scopeThreadRef(envId, props.member.threadId));
  const avatar: BotAvatarChoice | null = shell?.botConfig?.avatar ?? props.member.avatar ?? null;
  return (
    <View className={props.overlap ? "-ml-1.5" : undefined}>
      <BotAvatar threadId={props.member.threadId} choice={avatar} state="idle" size={props.size} />
    </View>
  );
}

function GroupAvatarStack(props: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly members: ReadonlyArray<NukoBotGroupMember>;
  readonly size: number;
  readonly max: number;
}) {
  const visible = props.members.slice(0, props.max);
  if (visible.length === 0) {
    return (
      <SymbolView
        name="bubble.left.and.bubble.right"
        size={12}
        tintColorClassName="accent-icon-muted"
        type="monochrome"
      />
    );
  }
  return (
    <View className="flex-row items-center">
      {visible.map((member, index) => (
        <GroupMemberAvatar
          key={`${member.environmentId ?? props.homeEnvironmentId}:${member.threadId}`}
          homeEnvironmentId={props.homeEnvironmentId}
          member={member}
          size={props.size}
          overlap={index > 0}
        />
      ))}
    </View>
  );
}

function MobilePeerMessageRow(props: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly bot: BotIdentity;
  readonly peer: NukoPeerRef;
  readonly resolvedPeer: {
    readonly isBot: boolean;
    readonly name: string | null;
    readonly avatar: BotAvatarChoice | null;
  };
  readonly peerName: string;
  readonly message: NukoPeerChatMessage;
  readonly locale: string;
  readonly isAnchored: boolean;
  readonly onLayoutY: (y: number) => void;
}) {
  const isSelf = props.message.direction === "to-peer";
  const senderMember = props.message.sender;
  const senderShell = useQuietThreadShell(
    scopeThreadRef(
      senderMember?.environmentId ?? props.homeEnvironmentId,
      senderMember?.threadId ?? props.peer.threadId,
    ),
  );
  const senderName = isSelf
    ? props.bot.name
    : senderMember !== undefined
      ? senderShell?.title.trim() || senderMember.name
      : props.peerName;
  const senderAvatar: BotAvatarChoice | null =
    senderMember !== undefined
      ? (senderShell?.botConfig?.avatar ?? senderMember.avatar ?? null)
      : props.resolvedPeer.avatar;
  const time = new Date(props.message.createdAt).toLocaleTimeString(props.locale, {
    hour: "numeric",
    minute: "2-digit",
  });
  return (
    <View
      onLayout={(event) => {
        props.onLayoutY(event.nativeEvent.layout.y);
      }}
      className={cn(
        "flex-row items-start gap-2.5",
        props.isAnchored && "rounded-xl bg-card-alt px-2.5 py-2",
      )}
    >
      <View className="mt-0.5">
        {isSelf ? (
          <BotAvatar
            threadId={props.bot.threadId}
            choice={props.bot.avatar}
            state="idle"
            size={22}
          />
        ) : senderMember !== undefined ? (
          <BotAvatar
            threadId={senderMember.threadId}
            choice={senderAvatar}
            state="idle"
            size={22}
          />
        ) : props.resolvedPeer.isBot ? (
          <BotAvatar
            threadId={props.peer.threadId}
            choice={props.resolvedPeer.avatar}
            state="idle"
            size={22}
          />
        ) : (
          <View className="size-5 items-center justify-center rounded-full bg-card-alt">
            <SymbolView
              name="bubble.left"
              size={11}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          </View>
        )}
      </View>
      <View className="min-w-0 flex-1 gap-1">
        <View className="flex-row items-baseline gap-2">
          <Text className="font-t3-medium text-xs text-foreground">{senderName}</Text>
          <Text className="font-sans text-xs tabular-nums text-foreground-muted">{time}</Text>
        </View>
        <Text selectable className="font-sans text-sm leading-5 text-foreground">
          {props.message.text}
        </Text>
      </View>
    </View>
  );
}

/**
 * Centered compact pill inside a Bot's mobile feed representing a collapsed Bot-to-Bot exchange.
 * Tapping opens the Bot-to-Bot channel sheet at that exchange.
 */
export function NukoPeerChatRow(props: {
  readonly environmentId: EnvironmentId;
  readonly marker: NukoPeerChatMarker;
  /** The group chat burns tokens quickly. */
  readonly highBurn?: boolean | undefined;
  readonly onOpen: (peerKey: string, anchorMessageId?: string) => void;
}) {
  const gt = useGT();
  const { marker } = props;
  const isGroup = marker.peer.groupId !== undefined;
  const resolved = useResolvedPeer(props.environmentId, marker.peer);
  const fallbackName = isGroup
    ? gt({ context: "fallback name for a Bot group chat" })`Bot group chat`
    : resolved.isBot
      ? gt({ context: "fallback name for another Bot" })`another Bot`
      : gt({ context: "fallback name for another thread" })`another thread`;
  const peerName = resolved.name ?? fallbackName;

  const label = isGroup
    ? peerName
    : marker.receivedCount === 0
      ? gt({
          context: "compact marker when a Bot messaged another Bot",
        })`Messaged ${{ name: peerName }}`
      : marker.sentCount === 0
        ? marker.receivedCount === 1
          ? gt({
              context: "compact marker for one message from another Bot",
            })`Message from ${{ name: peerName }}`
          : gt({
              context: "compact marker for messages from another Bot",
            })`Messages from ${{ name: peerName }}`
        : resolved.isBot
          ? gt({
              context: "compact marker for a two-way Bot-to-Bot chat",
            })`Bot chat with ${{ name: peerName }}`
          : gt({
              context: "compact marker for a two-way exchange with another thread",
            })`Chat with ${{ name: peerName }}`;

  const highBurn = isGroup && props.highBurn === true;
  const accessibilityLabel =
    marker.messageCount > 1 ? gt`${{ label }}, ${{ count: marker.messageCount }} messages` : label;

  return (
    <View className="my-1.5 items-center">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          highBurn
            ? gt`${{ label: accessibilityLabel }}, high token usage in this group chat`
            : accessibilityLabel
        }
        onPress={() => props.onOpen(marker.peer.key, marker.anchorMessageId)}
        className="min-h-8 max-w-full flex-row items-center gap-1.5 rounded-full border border-border bg-card-alt px-3 py-1 active:opacity-70"
      >
        {isGroup ? (
          <GroupAvatarStack
            homeEnvironmentId={props.environmentId}
            members={marker.peer.members ?? []}
            size={15}
            max={3}
          />
        ) : resolved.isBot ? (
          <BotAvatar
            threadId={marker.peer.threadId}
            choice={resolved.avatar}
            state="idle"
            size={16}
          />
        ) : (
          <SymbolView
            name="bubble.left"
            size={12}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        )}
        <Text numberOfLines={1} className="min-w-0 shrink font-sans text-xs text-foreground-muted">
          {label}
        </Text>
        {highBurn ? <View className="size-1.5 rounded-full bg-warning-foreground" /> : null}
        {marker.messageCount > 1 ? (
          <View className="rounded-full bg-screen px-1.5 py-0.5">
            <Text className="font-t3-medium text-[11px] tabular-nums text-foreground-muted">
              {marker.messageCount}
            </Text>
          </View>
        ) : null}
      </Pressable>
    </View>
  );
}

function PeerTabPill(props: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly conversation: NukoPeerConversation;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const isGroup = props.conversation.peer.groupId !== undefined;
  const resolved = useResolvedPeer(props.homeEnvironmentId, props.conversation.peer);
  const name =
    resolved.name ??
    (isGroup
      ? gt({ context: "fallback name for a Bot group chat" })`Bot group chat`
      : resolved.isBot
        ? gt({ context: "fallback name for another Bot" })`Another Bot`
        : gt({ context: "fallback name for another thread" })`Another thread`);
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityState={{ selected: props.selected }}
      onPress={props.onSelect}
      className={cn(
        "min-h-8 flex-row items-center gap-1.5 rounded-full border px-2.5 py-1 active:opacity-70",
        props.selected ? "border-border bg-card-alt" : "border-transparent bg-transparent",
      )}
    >
      {isGroup ? (
        <GroupAvatarStack
          homeEnvironmentId={props.homeEnvironmentId}
          members={props.conversation.peer.members ?? []}
          size={15}
          max={3}
        />
      ) : resolved.isBot ? (
        <BotAvatar
          threadId={props.conversation.peer.threadId}
          choice={resolved.avatar}
          state="idle"
          size={16}
        />
      ) : (
        <SymbolView
          name="bubble.left"
          size={12}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      )}
      <Text
        numberOfLines={1}
        className={cn(
          "max-w-32 text-xs",
          props.selected ? "font-t3-medium text-foreground" : "font-sans text-foreground-muted",
        )}
      >
        {name}
      </Text>
      <Text className="font-sans text-[11px] tabular-nums text-foreground-muted">
        {props.conversation.messages.length}
      </Text>
    </Pressable>
  );
}

/**
 * Warns that a Bot group chat can burn tokens, louder once its traffic is high, with the way into
 * Review my usage.
 */
function GroupChatUsageNotice(props: {
  readonly level: "notice" | "high";
  readonly messageCount: number;
  readonly botCount: number;
  readonly onReview: () => void;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const high = props.level === "high";
  return (
    <View
      accessibilityRole={high ? "alert" : "summary"}
      className={cn(
        "flex-row items-start gap-2.5 border-b border-border py-2.5 pl-4 pr-1",
        high ? "bg-warning" : "bg-card-alt",
      )}
    >
      <View className="pt-0.5">
        <SymbolView
          name="exclamationmark.triangle"
          size={14}
          tintColorClassName={high ? "accent-warning-foreground" : "accent-icon-muted"}
          type="monochrome"
        />
      </View>
      <View className="min-w-0 flex-1 items-start gap-1.5">
        <Text
          textRole="footnote"
          className={high ? "text-warning-foreground" : "text-foreground-muted"}
        >
          {high ? (
            <T>
              High group chat traffic: <Var>{props.messageCount}</Var> messages across{" "}
              <Var>{props.botCount}</Var> Bots. Unaddressed posts wake multiple Bots and can burn
              tokens quickly.
            </T>
          ) : (
            <T>Group chats can use more tokens when unaddressed messages wake multiple Bots.</T>
          )}
        </Text>
        <Button
          size="compact"
          tone={high ? "secondary" : "text"}
          icon="chart.bar.xaxis"
          label={gt`Review my usage`}
          onPress={props.onReview}
        />
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Dismiss group chat usage notice`}
        onPress={props.onDismiss}
        className="size-11 items-center justify-center active:opacity-60"
      >
        <SymbolView
          name="xmark"
          size={13}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      </Pressable>
    </View>
  );
}

/** Native sheet displaying a Bot's separate Bot-to-Bot channel conversations on iOS and Android. */
export function NukoPeerChatSheet(props: {
  readonly visible: boolean;
  readonly homeEnvironmentId: EnvironmentId;
  readonly bot: BotIdentity;
  readonly conversations: ReadonlyArray<NukoPeerConversation>;
  readonly selectedPeerKey: string;
  readonly anchorMessageId?: string | undefined;
  readonly onSelectPeer: (peerKey: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const insets = useSafeAreaInsets();
  const openThread = useOpenBotThread();
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const offsetsRef = useRef<Map<string, number>>(new Map());
  const scrolledTargetRef = useRef<string | null>(null);
  const [dismissedNoticeKeys, setDismissedNoticeKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [usageReviewOpen, setUsageReviewOpen] = useState(false);
  const clockMs = useNukoMinuteClock(props.visible);
  const activeConversation =
    props.conversations.find((candidate) => candidate.peer.key === props.selectedPeerKey) ??
    props.conversations[0];
  const resolvedPeer = useResolvedPeer(
    props.homeEnvironmentId,
    activeConversation?.peer ?? {
      key: props.selectedPeerKey,
      threadId: props.bot.threadId,
    },
  );

  if (!props.visible || activeConversation === undefined) return null;

  const scrollTarget = `${activeConversation.peer.key}:${props.anchorMessageId ?? "end"}`;
  const scrollToAnchorIfReady = () => {
    if (scrolledTargetRef.current === scrollTarget) return;
    if (props.anchorMessageId !== undefined) {
      const y = offsetsRef.current.get(props.anchorMessageId);
      if (y === undefined) return;
      scrolledTargetRef.current = scrollTarget;
      scrollRef.current?.scrollTo({ y: Math.max(0, y - 24), animated: false });
      return;
    }
    scrolledTargetRef.current = scrollTarget;
    scrollRef.current?.scrollToEnd({ animated: false });
  };

  const isGroup = activeConversation.peer.groupId !== undefined;
  const peerName =
    resolvedPeer.name ??
    (isGroup
      ? gt({ context: "fallback name for a Bot group chat" })`Bot group chat`
      : resolvedPeer.isBot
        ? gt({ context: "fallback name for another Bot" })`Another Bot`
        : gt({ context: "fallback name for another thread" })`Another thread`);
  const { groupMembers, tokenBurn } = assessPeerConversationBurn({
    homeEnvironmentId: props.homeEnvironmentId,
    conversation: activeConversation,
    bot: props.bot,
    clockMs,
  });
  const noticeKey = `${activeConversation.peer.key}:${tokenBurn.level}`;
  const showTokenBurnNotice = tokenBurn.level !== "none" && !dismissedNoticeKeys.has(noticeKey);
  const memberList = groupMembers.map((member) => member.name).join(", ");

  return (
    <Modal
      visible={props.visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={props.onClose}
    >
      <View className="flex-1 bg-screen" style={{ paddingBottom: Math.max(insets.bottom, 12) }}>
        {/* A modal sits outside the screen that paints Glass's sky, so it paints its own. */}
        <GlassSky />
        <View className="border-b border-border px-4 py-3">
          <View className="flex-row items-center justify-between gap-2">
            <View className="min-w-0 flex-1 flex-row items-center gap-2.5">
              {isGroup ? (
                <GroupAvatarStack
                  homeEnvironmentId={props.homeEnvironmentId}
                  members={groupMembers}
                  size={22}
                  max={4}
                />
              ) : (
                <View className="flex-row items-center">
                  <BotAvatar
                    threadId={props.bot.threadId}
                    choice={props.bot.avatar}
                    state="idle"
                    size={22}
                  />
                  <View className="-ml-1.5">
                    {resolvedPeer.isBot ? (
                      <BotAvatar
                        threadId={activeConversation.peer.threadId}
                        choice={resolvedPeer.avatar}
                        state="idle"
                        size={22}
                      />
                    ) : (
                      <View className="size-5 items-center justify-center rounded-full bg-card-alt">
                        <SymbolView
                          name="bubble.left"
                          size={11}
                          tintColorClassName="accent-icon-muted"
                          type="monochrome"
                        />
                      </View>
                    )}
                  </View>
                </View>
              )}
              <View className="min-w-0 flex-1">
                <Text numberOfLines={1} className="font-t3-bold text-sm text-foreground">
                  {isGroup ? (
                    peerName
                  ) : (
                    <T context="heading of a Bot-to-Bot conversation overlay">
                      <Var>{props.bot.name}</Var> and <Var>{peerName}</Var>
                    </T>
                  )}
                </Text>
                <Text numberOfLines={1} className="font-sans text-xs text-foreground-muted">
                  {isGroup ? (
                    memberList.length > 0 ? (
                      <T context="subtitle listing members of a Bot group chat">
                        Bot group · <Var>{memberList}</Var>
                      </T>
                    ) : (
                      <T context="subtitle explaining a Bot group chat is read-only">
                        Bot group chat
                      </T>
                    )
                  ) : (
                    <T context="subtitle explaining the Bot-to-Bot channel is separate from human chat">
                      Bot-to-Bot channel
                    </T>
                  )}
                </Text>
              </View>
            </View>
            {!isGroup ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Open ${{ name: peerName }}`}
                onPress={() => {
                  props.onClose();
                  openThread(
                    scopeThreadRef(
                      activeConversation.peer.environmentId ?? props.homeEnvironmentId,
                      activeConversation.peer.threadId,
                    ),
                  );
                }}
                className="min-h-9 flex-row items-center gap-1 rounded-full px-2.5 active:opacity-70"
              >
                <Text className="font-t3-medium text-xs text-foreground-secondary">
                  <T context="open the other Bot's own chat">
                    Open <Var>{peerName}</Var>
                  </T>
                </Text>
                <SymbolView
                  name="arrow.up.right"
                  size={11}
                  tintColorClassName="accent-icon-muted"
                  type="monochrome"
                />
              </Pressable>
            ) : null}
          </View>

          {props.conversations.length > 1 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              className="mt-2.5"
              contentContainerClassName="flex-row items-center gap-1.5"
            >
              {props.conversations.map((conversation) => (
                <PeerTabPill
                  key={conversation.peer.key}
                  homeEnvironmentId={props.homeEnvironmentId}
                  conversation={conversation}
                  selected={conversation.peer.key === activeConversation.peer.key}
                  onSelect={() => props.onSelectPeer(conversation.peer.key)}
                />
              ))}
            </ScrollView>
          ) : null}
        </View>

        {showTokenBurnNotice ? (
          <GroupChatUsageNotice
            level={tokenBurn.level === "high" ? "high" : "notice"}
            messageCount={tokenBurn.totalCount}
            botCount={groupMembers.length}
            onReview={() => setUsageReviewOpen(true)}
            onDismiss={() => setDismissedNoticeKeys((current) => new Set(current).add(noticeKey))}
          />
        ) : null}

        <ScrollView
          ref={scrollRef}
          className="flex-1"
          contentContainerClassName="gap-4 px-4 py-4"
          onContentSizeChange={scrollToAnchorIfReady}
        >
          {activeConversation.messages.map((message) => {
            const isAnchored = props.anchorMessageId === message.id;
            return (
              <MobilePeerMessageRow
                key={message.id}
                homeEnvironmentId={props.homeEnvironmentId}
                bot={props.bot}
                peer={activeConversation.peer}
                resolvedPeer={resolvedPeer}
                peerName={peerName}
                message={message}
                locale={locale}
                isAnchored={isAnchored}
                onLayoutY={(y) => {
                  offsetsRef.current.set(message.id, y);
                  if (isAnchored) scrollToAnchorIfReady();
                }}
              />
            );
          })}
        </ScrollView>

        <View className="items-center border-t border-border px-4 pt-3">
          <Button size="compact" tone="secondary" label={gt`Close chat`} onPress={props.onClose} />
        </View>
      </View>
      {usageReviewOpen ? (
        // Inside the Modal, so the sheet presents over the Bot-to-Bot chat.
        <NukoUsageReviewSheet
          environmentId={props.homeEnvironmentId}
          botThreadRef={scopeThreadRef(props.homeEnvironmentId, props.bot.threadId)}
          botName={props.bot.name}
          onClose={() => setUsageReviewOpen(false)}
        />
      ) : null}
    </Modal>
  );
}
