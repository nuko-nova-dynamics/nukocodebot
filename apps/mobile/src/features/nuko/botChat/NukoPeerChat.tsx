import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  NukoPeerChatMarker,
  NukoPeerConversation,
  NukoPeerRef,
} from "@t3tools/client-runtime/nuko/bot-peer-chat";
import type { BotAvatarChoice, EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useLocale, Var } from "gt-react-native";
import { type ComponentRef, useRef } from "react";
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

function useResolvedPeer(homeEnvironmentId: EnvironmentId, peer: NukoPeerRef) {
  const peerEnvId = peer.environmentId ?? homeEnvironmentId;
  const shell = useQuietThreadShell(scopeThreadRef(peerEnvId, peer.threadId));
  const isBot = shell?.botConfig != null || peer.isBot === true;
  const name = shell?.title.trim() || peer.name || null;
  const avatar: BotAvatarChoice | null = shell?.botConfig?.avatar ?? peer.avatar ?? null;
  return { peerEnvId, isBot, name, avatar };
}

/**
 * Centered compact pill inside a Bot's mobile feed representing a collapsed Bot-to-Bot exchange.
 * Tapping opens the Bot-to-Bot channel sheet at that exchange.
 */
export function NukoPeerChatRow(props: {
  readonly environmentId: EnvironmentId;
  readonly marker: NukoPeerChatMarker;
  readonly onOpen: (peerKey: string, anchorMessageId?: string) => void;
}) {
  const gt = useGT();
  const { marker } = props;
  const resolved = useResolvedPeer(props.environmentId, marker.peer);
  const fallbackName = resolved.isBot
    ? gt({ context: "fallback name for another Bot" })`another Bot`
    : gt({ context: "fallback name for another thread" })`another thread`;
  const peerName = resolved.name ?? fallbackName;

  const label =
    marker.receivedCount === 0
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

  return (
    <View className="my-1.5 items-center">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          marker.messageCount > 1
            ? gt`${{ label }}, ${{ count: marker.messageCount }} messages`
            : label
        }
        onPress={() => props.onOpen(marker.peer.key, marker.anchorMessageId)}
        className="min-h-8 max-w-full flex-row items-center gap-1.5 rounded-full border border-border bg-card-alt px-3 py-1 active:opacity-70"
      >
        {resolved.isBot ? (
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
  const resolved = useResolvedPeer(props.homeEnvironmentId, props.conversation.peer);
  const name =
    resolved.name ??
    (resolved.isBot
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
      {resolved.isBot ? (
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

  const peerName =
    resolvedPeer.name ??
    (resolvedPeer.isBot
      ? gt({ context: "fallback name for another Bot" })`Another Bot`
      : gt({ context: "fallback name for another thread" })`Another thread`);

  return (
    <Modal
      visible={props.visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={props.onClose}
    >
      <View className="flex-1 bg-screen" style={{ paddingBottom: Math.max(insets.bottom, 12) }}>
        <View className="border-b border-border px-4 py-3">
          <View className="flex-row items-center justify-between gap-2">
            <View className="min-w-0 flex-1 flex-row items-center gap-2.5">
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
              <View className="min-w-0 flex-1">
                <Text numberOfLines={1} className="font-t3-bold text-sm text-foreground">
                  <T context="heading of a Bot-to-Bot conversation overlay">
                    <Var>{props.bot.name}</Var> and <Var>{peerName}</Var>
                  </T>
                </Text>
                <Text numberOfLines={1} className="font-sans text-xs text-foreground-muted">
                  <T context="subtitle explaining the Bot-to-Bot channel is separate from human chat">
                    Bot-to-Bot channel
                  </T>
                </Text>
              </View>
            </View>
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

        <ScrollView
          ref={scrollRef}
          className="flex-1"
          contentContainerClassName="gap-4 px-4 py-4"
          onContentSizeChange={scrollToAnchorIfReady}
        >
          {activeConversation.messages.map((message) => {
            const isSelf = message.direction === "to-peer";
            const senderName = isSelf ? props.bot.name : peerName;
            const time = new Date(message.createdAt).toLocaleTimeString(locale, {
              hour: "numeric",
              minute: "2-digit",
            });
            const isAnchored = props.anchorMessageId === message.id;
            return (
              <View
                key={message.id}
                onLayout={(event) => {
                  offsetsRef.current.set(message.id, event.nativeEvent.layout.y);
                  if (isAnchored) scrollToAnchorIfReady();
                }}
                className={cn(
                  "flex-row items-start gap-2.5",
                  isAnchored && "rounded-xl bg-card-alt px-2.5 py-2",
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
                  ) : resolvedPeer.isBot ? (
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
                <View className="min-w-0 flex-1 gap-1">
                  <View className="flex-row items-baseline gap-2">
                    <Text className="font-t3-medium text-xs text-foreground">{senderName}</Text>
                    <Text className="font-sans text-xs tabular-nums text-foreground-muted">
                      {time}
                    </Text>
                  </View>
                  <Text selectable className="font-sans text-sm leading-5 text-foreground">
                    {message.text}
                  </Text>
                </View>
              </View>
            );
          })}
        </ScrollView>

        <View className="items-center border-t border-border px-4 pt-3">
          <Button size="compact" tone="secondary" label={gt`Close chat`} onPress={props.onClose} />
        </View>
      </View>
    </Modal>
  );
}
