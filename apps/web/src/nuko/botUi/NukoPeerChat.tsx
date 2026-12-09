import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  NukoPeerChatMessage,
  NukoPeerConversation,
  NukoPeerRef,
} from "@t3tools/client-runtime/nuko/bot-peer-chat";
import type {
  BotAvatarChoice,
  EnvironmentId,
  NukoBotGroupMember,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  BarChart3Icon,
  MessageSquareIcon,
  MessagesSquareIcon,
  XIcon,
} from "lucide-react";
import { use, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { deriveBotPeerConversationsFromItems } from "~/components/bot/botTimelineRows.logic";
import ChatMarkdown from "~/components/ChatMarkdown";
import { TimelineRowCtx, type TimelineRow } from "~/components/chat/timelineRowContext";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { useQuietThreadShell, useThreadVisibleTurnItems } from "~/state/entities";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { NukoUsageReviewDialog } from "../rsi/NukoUsageReviewDialog";
import { assessGroupChatTokenBurn } from "./groupChatUsage.logic";
import { NUKO_AVATAR_EDGE_CLASS } from "./NukoBotAvatarPicker";

const GROUP_BURN_CLOCK_INTERVAL_MS = 60_000;

let sharedBurnClockMs = Date.now();
const sharedBurnClockListeners = new Set<() => void>();
let sharedBurnClockTimer: ReturnType<typeof setInterval> | null = null;

function subscribeSharedBurnClock(listener: () => void): () => void {
  if (sharedBurnClockListeners.size === 0) {
    sharedBurnClockMs = Date.now();
    sharedBurnClockTimer = setInterval(() => {
      sharedBurnClockMs = Date.now();
      for (const notify of sharedBurnClockListeners) notify();
    }, GROUP_BURN_CLOCK_INTERVAL_MS);
  }
  sharedBurnClockListeners.add(listener);
  return () => {
    sharedBurnClockListeners.delete(listener);
    if (sharedBurnClockListeners.size === 0 && sharedBurnClockTimer !== null) {
      clearInterval(sharedBurnClockTimer);
      sharedBurnClockTimer = null;
    }
  };
}

function subscribeIdleClock(): () => void {
  return () => {};
}

function getSharedBurnClockSnapshot(): number {
  return sharedBurnClockMs;
}

/** Shared minute clock so every timeline pill and the peer-chat overlay evaluate the 1h window in lockstep. */
function useSharedMinuteClock(active: boolean): number {
  return useSyncExternalStore(
    active ? subscribeSharedBurnClock : subscribeIdleClock,
    getSharedBurnClockSnapshot,
    getSharedBurnClockSnapshot,
  );
}

function latestMessageMs(messages: ReadonlyArray<{ readonly createdAt: string }>): number {
  let latest = 0;
  for (const message of messages) {
    const parsed = Date.parse(message.createdAt);
    if (Number.isFinite(parsed) && parsed > latest) latest = parsed;
  }
  return latest;
}

function assessGroupConversationBurn(input: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly isGroup: boolean;
  readonly members: ReadonlyArray<NukoBotGroupMember> | undefined;
  readonly selfBot:
    | {
        readonly threadId: ThreadId;
        readonly name: string;
        readonly avatar: BotAvatarChoice | null;
      }
    | undefined;
  readonly messages: ReadonlyArray<{ readonly createdAt: string }>;
  readonly clockMs: number;
}) {
  const groupMembers = input.isGroup
    ? dedupeGroupMembers(input.homeEnvironmentId, input.members, input.selfBot)
    : [];
  const tokenBurn = assessGroupChatTokenBurn({
    isGroup: input.isGroup,
    memberCount: groupMembers.length,
    messages: input.messages,
    nowMs: Math.max(input.clockMs, latestMessageMs(input.messages)),
  });
  return { groupMembers, tokenBurn };
}

function useResolvedPeer(homeEnvironmentId: EnvironmentId, peer: NukoPeerRef) {
  const peerEnvId = peer.environmentId ?? homeEnvironmentId;
  const shell = useQuietThreadShell(scopeThreadRef(peerEnvId, peer.threadId));
  const isBot = shell?.botConfig != null || peer.isBot === true;
  const name =
    peer.groupId !== undefined ? peer.name || null : shell?.title.trim() || peer.name || null;
  const avatar: BotAvatarChoice | null = shell?.botConfig?.avatar ?? peer.avatar ?? null;
  return { peerEnvId, isBot, name, avatar };
}

function useResolvedMember(homeEnvironmentId: EnvironmentId, member: NukoBotGroupMember) {
  const envId = member.environmentId ?? homeEnvironmentId;
  const shell = useQuietThreadShell(scopeThreadRef(envId, member.threadId));
  const name = shell?.title.trim() || member.name;
  const avatar: BotAvatarChoice | null = shell?.botConfig?.avatar ?? member.avatar ?? null;
  return { name, avatar };
}

function GroupMemberAvatar(props: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly member: NukoBotGroupMember;
  readonly size: number;
  /** In a header stack: the avatar edge the sidebar uses, with no round background. */
  readonly edged?: boolean;
}) {
  const resolved = useResolvedMember(props.homeEnvironmentId, props.member);
  const avatar = (
    <BotAvatar
      threadId={props.member.threadId}
      choice={resolved.avatar}
      state="idle"
      size={props.size}
    />
  );
  if (!props.edged) return avatar;
  return <span className={cn("inline-flex", NUKO_AVATAR_EDGE_CLASS)}>{avatar}</span>;
}

function GroupAvatarStack(props: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly members: ReadonlyArray<NukoBotGroupMember>;
  readonly size: number;
  readonly max: number;
  /** In a header stack: the avatar edge the sidebar uses, with no round background. */
  readonly edged?: boolean;
}) {
  const visible = props.members.slice(0, props.max);
  if (visible.length === 0) {
    return <MessagesSquareIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />;
  }
  return (
    <span className="flex shrink-0 items-center -space-x-1.5">
      {visible.map((member) => (
        <GroupMemberAvatar
          key={`${member.environmentId ?? props.homeEnvironmentId}:${member.threadId}`}
          homeEnvironmentId={props.homeEnvironmentId}
          member={member}
          size={props.size}
          edged={props.edged === true}
        />
      ))}
    </span>
  );
}

function dedupeGroupMembers(
  homeEnvironmentId: EnvironmentId,
  members: ReadonlyArray<NukoBotGroupMember> | undefined,
  selfBot?: {
    readonly threadId: ThreadId;
    readonly name: string;
    readonly avatar: BotAvatarChoice | null;
  },
): ReadonlyArray<NukoBotGroupMember> {
  const seen = new Set<string>();
  const out: NukoBotGroupMember[] = [];
  const push = (member: NukoBotGroupMember) => {
    const key = `${member.environmentId ?? homeEnvironmentId}:${member.threadId}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(member);
  };
  for (const member of members ?? []) push(member);
  if (selfBot !== undefined) {
    push({
      threadId: selfBot.threadId,
      environmentId: homeEnvironmentId,
      name: selfBot.name,
      ...(selfBot.avatar !== null ? { avatar: selfBot.avatar } : {}),
    });
  }
  return out;
}

function PeerMessageRow(props: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly bot: {
    readonly threadId: ThreadId;
    readonly name: string;
    readonly avatar: BotAvatarChoice | null;
  };
  readonly peer: NukoPeerRef;
  readonly resolvedPeer: {
    readonly isBot: boolean;
    readonly name: string | null;
    readonly avatar: BotAvatarChoice | null;
  };
  readonly peerName: string;
  readonly message: NukoPeerChatMessage;
  readonly isAnchored: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly markdownCwd: string | undefined;
}) {
  const m = useMessages();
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
  const time = formatDayAwareTimestamp(
    props.message.createdAt,
    props.timestampFormat,
    undefined,
    undefined,
    m,
  );
  return (
    <article
      data-peer-message-id={props.message.id}
      data-peer-direction={props.message.direction}
      className={cn(
        "flex min-w-0 items-start gap-3 rounded-xl px-2 py-1.5 transition-colors",
        props.isAnchored && "bg-accent/40",
      )}
    >
      <div className="mt-0.5 shrink-0">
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
          <span className="flex size-5.5 items-center justify-center rounded-full bg-muted">
            <MessageSquareIcon aria-hidden className="size-3 text-icon-muted" />
          </span>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="mb-1 flex flex-wrap items-baseline gap-2">
          <span className="text-xs font-medium text-foreground">{senderName}</span>
          <time
            dateTime={props.message.createdAt}
            className="text-2xs tabular-nums text-muted-foreground"
          >
            {time}
          </time>
        </div>
        <div className="min-w-0 text-sm text-foreground/90">
          <ChatMarkdown
            text={props.message.text}
            cwd={props.markdownCwd}
            environmentId={props.homeEnvironmentId}
          />
        </div>
      </div>
    </article>
  );
}

/**
 * Centered compact pill inside a Bot's main human chat timeline representing a collapsed
 * Bot-to-Bot exchange. Clicking opens the dedicated Bot-to-Bot channel at that exchange.
 */
export function NukoPeerChatTimelineRow(props: {
  row: Extract<TimelineRow, { kind: "nuko-peer-chat" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const { marker } = props.row;
  const isGroup = marker.peer.groupId !== undefined;
  const resolved = useResolvedPeer(ctx.activeThreadEnvironmentId, marker.peer);
  const groupTurnItems = useThreadVisibleTurnItems(isGroup ? ctx.threadRef : null);
  const clockMs = useSharedMinuteClock(isGroup);
  const conversation = isGroup
    ? deriveBotPeerConversationsFromItems(groupTurnItems, {
        activeRunId: ctx.botPeerActiveRunId ?? null,
        homeEnvironmentId: ctx.activeThreadEnvironmentId,
        knownChatRunIds: ctx.botChatRunIds,
      }).find((candidate) => candidate.peer.key === marker.peer.key)
    : undefined;
  const pillHighBurn =
    isGroup &&
    assessGroupConversationBurn({
      homeEnvironmentId: ctx.activeThreadEnvironmentId,
      isGroup: true,
      members: conversation?.peer.members ?? marker.peer.members,
      selfBot: ctx.bot ?? undefined,
      messages: conversation?.messages ?? [],
      clockMs,
    }).tokenBurn.level === "high";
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

  const onOpen = ctx.onOpenPeerChat;

  return (
    <div className="flex justify-center py-1" data-nuko-peer-chat-marker={marker.peer.key}>
      <button
        type="button"
        onClick={() => onOpen?.(marker.peer.key, marker.anchorMessageId)}
        aria-label={
          marker.messageCount > 1
            ? gt`${{ label }}, ${{ count: marker.messageCount }} messages`
            : label
        }
        className="group/peer-pill inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-full border border-border/60 bg-background/80 px-3 py-1 text-xs text-muted-foreground transition-colors hover:border-border hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {isGroup ? (
          <GroupAvatarStack
            homeEnvironmentId={ctx.activeThreadEnvironmentId}
            members={marker.peer.members ?? []}
            size={15}
            max={3}
          />
        ) : resolved.isBot ? (
          <span className="shrink-0">
            <BotAvatar
              threadId={marker.peer.threadId}
              choice={resolved.avatar}
              state="idle"
              size={16}
            />
          </span>
        ) : (
          <MessageSquareIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
        )}
        <span className="min-w-0 truncate">{label}</span>
        {pillHighBurn ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  aria-label={gt`High token usage in this group chat`}
                  className="size-1.5 shrink-0 rounded-full bg-warning"
                />
              }
            />
            <TooltipPopup side="top">{gt`Group chat is burning tokens quickly`}</TooltipPopup>
          </Tooltip>
        ) : null}
        {marker.messageCount > 1 ? (
          <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.25 text-2xs font-medium tabular-nums text-muted-foreground group-hover/peer-pill:bg-background/70 group-hover/peer-pill:text-foreground">
            {marker.messageCount}
          </span>
        ) : null}
      </button>
    </div>
  );
}

/** Quiet header button shown in a Bot's chat when it has Bot-to-Bot conversations to inspect. */
export function NukoPeerChatHeaderButton(props: {
  readonly count: number;
  readonly active: boolean;
  readonly onClick: () => void;
}) {
  const gt = useGT();
  if (props.count === 0) return null;
  return (
    <button
      type="button"
      onClick={props.onClick}
      aria-pressed={props.active}
      aria-label={gt({ context: "header button to open Bot-to-Bot channel" })`Bot chats`}
      data-nuko-peer-chat-toggle=""
      className={cn(
        "me-1.5 inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [-webkit-app-region:no-drag]",
        props.active
          ? "border-border bg-accent text-foreground"
          : "border-border/60 bg-transparent text-muted-foreground hover:border-border hover:bg-accent/70 hover:text-foreground",
      )}
    >
      <MessagesSquareIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="hidden sm:inline">
        <T context="header button to open Bot-to-Bot channel">Bot chats</T>
      </span>
      <span className="tabular-nums text-2xs opacity-80">{props.count}</span>
    </button>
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
    <button
      type="button"
      role="tab"
      aria-selected={props.selected}
      onClick={props.onSelect}
      className={cn(
        "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        props.selected
          ? "border-border bg-accent text-foreground font-medium"
          : "border-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground",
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
        <span className="shrink-0">
          <BotAvatar
            threadId={props.conversation.peer.threadId}
            choice={resolved.avatar}
            state="idle"
            size={16}
          />
        </span>
      ) : (
        <MessageSquareIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
      )}
      <span className="max-w-32 truncate">{name}</span>
      <span className="tabular-nums text-2xs text-muted-foreground">
        {props.conversation.messages.length}
      </span>
    </button>
  );
}

/**
 * Dedicated Bot-to-Bot conversation view overlaid over the chat column, keeping Bot-to-Bot
 * exchanges visibly separate from Julio's human conversation while staying one click away.
 */
export function NukoPeerChatOverlay(props: {
  readonly threadRef: ScopedThreadRef;
  readonly bot: {
    readonly threadId: ThreadId;
    readonly name: string;
    readonly avatar: BotAvatarChoice | null;
  };
  readonly activeRunId: string | null;
  readonly knownChatRunIds: ReadonlySet<string>;
  readonly selectedPeerKey: string;
  readonly anchorMessageId?: string | undefined;
  readonly timestampFormat: TimestampFormat;
  readonly markdownCwd: string | undefined;
  readonly onSelectPeer: (peerKey: string) => void;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [dismissedNoticeKeys, setDismissedNoticeKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [usageReviewOpen, setUsageReviewOpen] = useState(false);
  const clockMs = useSharedMinuteClock(true);
  const homeEnvironmentId = props.threadRef.environmentId;
  const turnItems = useThreadVisibleTurnItems(props.threadRef);
  const conversations = deriveBotPeerConversationsFromItems(turnItems, {
    activeRunId: props.activeRunId,
    homeEnvironmentId,
    knownChatRunIds: props.knownChatRunIds,
  });
  const activeConversation =
    conversations.find((candidate) => candidate.peer.key === props.selectedPeerKey) ??
    conversations[0];
  const resolvedPeer = useResolvedPeer(
    homeEnvironmentId,
    activeConversation?.peer ?? {
      key: props.selectedPeerKey,
      threadId: props.bot.threadId,
    },
  );

  const { anchorMessageId, onClose } = props;
  const activePeerKey = activeConversation?.peer.key;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window Escape keydown while the Bot-to-Bot overlay is mounted
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aligns the DOM scroll position to the clicked exchange message or latest message when switching peer conversations
  useEffect(() => {
    const container = scrollRef.current;
    if (container === null || activePeerKey === undefined) return;
    if (anchorMessageId !== undefined) {
      const target = container.querySelector<HTMLElement>(
        `[data-peer-message-id=${CSS.escape(anchorMessageId)}]`,
      );
      if (target !== null) {
        target.scrollIntoView({ block: "center" });
        return;
      }
    }
    container.scrollTop = container.scrollHeight;
  }, [activePeerKey, anchorMessageId]);

  if (activeConversation === undefined) return null;

  const isGroup = activeConversation.peer.groupId !== undefined;
  const peerName =
    resolvedPeer.name ??
    (isGroup
      ? gt({ context: "fallback name for a Bot group chat" })`Bot group chat`
      : resolvedPeer.isBot
        ? gt({ context: "fallback name for another Bot" })`Another Bot`
        : gt({ context: "fallback name for another thread" })`Another thread`);
  const { groupMembers, tokenBurn } = assessGroupConversationBurn({
    homeEnvironmentId,
    isGroup,
    members: activeConversation.peer.members,
    selfBot: props.bot,
    messages: activeConversation.messages,
    clockMs,
  });
  const memberList = groupMembers.map((member) => member.name).join(", ");
  const noticeKey = `${activeConversation.peer.key}:${tokenBurn.level}`;
  const showTokenBurnNotice = tokenBurn.level !== "none" && !dismissedNoticeKeys.has(noticeKey);

  return (
    <section
      role="region"
      aria-label={
        isGroup
          ? gt({
              context: "aria label for a Bot group chat overlay",
            })`Bot group chat: ${{ name: peerName }}`
          : gt`Bot chat between ${{ bot: props.bot.name }} and ${{ peer: peerName }}`
      }
      data-nuko-peer-chat-overlay=""
      className="absolute inset-0 z-30 flex min-h-0 min-w-0 flex-col bg-background"
    >
      <div className="flex shrink-0 flex-col border-b border-border/70 bg-background/95 backdrop-blur-sm">
        <div className="mx-auto flex w-full max-w-(--chat-content-max-width) items-center justify-between gap-2 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            {isGroup ? (
              <GroupAvatarStack
                homeEnvironmentId={homeEnvironmentId}
                members={groupMembers}
                size={20}
                max={4}
                edged
              />
            ) : (
              <div className="flex shrink-0 items-center -space-x-1.5">
                <span className={cn("inline-flex", NUKO_AVATAR_EDGE_CLASS)}>
                  <BotAvatar
                    threadId={props.bot.threadId}
                    choice={props.bot.avatar}
                    state="idle"
                    size={20}
                  />
                </span>
                <span className={cn("inline-flex", NUKO_AVATAR_EDGE_CLASS)}>
                  {resolvedPeer.isBot ? (
                    <BotAvatar
                      threadId={activeConversation.peer.threadId}
                      choice={resolvedPeer.avatar}
                      state="idle"
                      size={20}
                    />
                  ) : (
                    <span className="flex size-5 items-center justify-center rounded-full bg-muted">
                      <MessageSquareIcon aria-hidden className="size-3 text-icon-muted" />
                    </span>
                  )}
                </span>
              </div>
            )}
            <div className="min-w-0">
              <h3 className="truncate text-sm font-medium text-foreground">
                {isGroup ? (
                  peerName
                ) : (
                  <T context="heading of a Bot-to-Bot conversation overlay">
                    <Var>{props.bot.name}</Var> and <Var>{peerName}</Var>
                  </T>
                )}
              </h3>
              <p className="truncate text-2xs text-muted-foreground">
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
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {!isGroup ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  props.onClose();
                  props.onOpenThread(
                    activeConversation.peer.threadId,
                    activeConversation.peer.environmentId,
                  );
                }}
              >
                <span className="max-w-28 truncate">
                  <T context="open the other Bot's own chat">
                    Open <Var>{peerName}</Var>
                  </T>
                </span>
                <ArrowUpRightIcon aria-hidden className="size-3.5 shrink-0" />
              </Button>
            ) : null}
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Close chat`}
              onClick={props.onClose}
            >
              <XIcon aria-hidden className="size-3.5" />
            </Button>
          </div>
        </div>

        {conversations.length > 1 ? (
          <div
            role="tablist"
            aria-label={gt`Bot conversations`}
            className="mx-auto flex w-full max-w-(--chat-content-max-width) items-center gap-1 overflow-x-auto px-4 pb-2"
          >
            {conversations.map((conversation) => (
              <PeerTabPill
                key={conversation.peer.key}
                homeEnvironmentId={homeEnvironmentId}
                conversation={conversation}
                selected={conversation.peer.key === activeConversation.peer.key}
                onSelect={() => props.onSelectPeer(conversation.peer.key)}
              />
            ))}
          </div>
        ) : null}
      </div>

      {showTokenBurnNotice ? (
        <div
          role={tokenBurn.level === "high" ? "alert" : "status"}
          data-nuko-group-usage-notice={tokenBurn.level}
          className={cn(
            "shrink-0 border-b px-4 py-2 text-xs",
            tokenBurn.level === "high"
              ? "border-warning/35 bg-warning-surface/40 text-foreground"
              : "border-border/60 bg-foreground/[0.025] text-muted-foreground dark:bg-white/[0.03]",
          )}
        >
          <div className="mx-auto flex w-full max-w-(--chat-content-max-width) flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <AlertTriangleIcon
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0",
                  tokenBurn.level === "high" ? "text-warning" : "text-icon-muted",
                )}
              />
              <span className="min-w-0 leading-snug">
                {tokenBurn.level === "high" ? (
                  <T>
                    High group chat traffic: <Var>{tokenBurn.totalCount}</Var> messages across{" "}
                    <Var>{groupMembers.length}</Var> Bots. Unaddressed posts wake multiple Bots and
                    can burn tokens quickly.
                  </T>
                ) : (
                  <T>
                    Group chats can use more tokens when unaddressed messages wake multiple Bots.
                  </T>
                )}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                size="xs"
                variant={tokenBurn.level === "high" ? "outline" : "ghost"}
                onClick={() => setUsageReviewOpen(true)}
              >
                <BarChart3Icon className="size-3" />
                <T>Review my usage</T>
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Dismiss group chat usage notice`}
                onClick={() =>
                  setDismissedNoticeKeys((current) => {
                    const next = new Set(current);
                    next.add(noticeKey);
                    return next;
                  })
                }
              >
                <XIcon aria-hidden className="size-3.5" />
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      <div
        ref={scrollRef}
        className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto px-4 py-4"
      >
        <div className="mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-5">
          {activeConversation.messages.map((message) => (
            <PeerMessageRow
              key={message.id}
              homeEnvironmentId={homeEnvironmentId}
              bot={props.bot}
              peer={activeConversation.peer}
              resolvedPeer={resolvedPeer}
              peerName={peerName}
              message={message}
              isAnchored={props.anchorMessageId === message.id}
              timestampFormat={props.timestampFormat}
              markdownCwd={props.markdownCwd}
            />
          ))}
        </div>
      </div>

      <div className="flex shrink-0 justify-center border-t border-border/60 bg-background/95 px-4 py-3 backdrop-blur-sm">
        <Button
          size="sm-pill"
          variant="outline"
          onClick={props.onClose}
          data-nuko-peer-chat-close=""
        >
          <T>Close chat</T>
        </Button>
      </div>

      <NukoUsageReviewDialog
        open={usageReviewOpen}
        onOpenChange={setUsageReviewOpen}
        environmentId={homeEnvironmentId}
        botThreadRef={props.threadRef}
        botName={props.bot.name}
      />
    </section>
  );
}
