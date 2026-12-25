import type { NukoPeerConversation } from "@t3tools/client-runtime/nuko/bot-peer-chat";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { NukoBotGroupMember } from "@t3tools/contracts/nuko/botGroupChat";
import {
  assessGroupChatTokenBurn,
  type GroupChatTokenBurnAssessment,
  groupChatBurnNowMs,
} from "@t3tools/shared/nuko/groupChatUsage";

import type { BotIdentity } from "../../bots/useBotSenders";

/** A group's members once each, with the Bot whose chat this is added when missing. */
export function dedupeGroupMembers(
  homeEnvironmentId: EnvironmentId,
  members: ReadonlyArray<NukoBotGroupMember> | undefined,
  selfBot?: BotIdentity,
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

/** How fast one Bot-to-Bot conversation burns tokens; 1:1 chats are always `none`. */
export function assessPeerConversationBurn(input: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly conversation: NukoPeerConversation;
  readonly bot: BotIdentity;
  readonly clockMs: number;
}): {
  readonly groupMembers: ReadonlyArray<NukoBotGroupMember>;
  readonly tokenBurn: GroupChatTokenBurnAssessment;
} {
  const isGroup = input.conversation.peer.groupId !== undefined;
  const groupMembers = isGroup
    ? dedupeGroupMembers(input.homeEnvironmentId, input.conversation.peer.members, input.bot)
    : [];
  const { messages } = input.conversation;
  const tokenBurn = assessGroupChatTokenBurn({
    isGroup,
    memberCount: groupMembers.length,
    messages,
    nowMs: groupChatBurnNowMs(input.clockMs, messages),
  });
  return { groupMembers, tokenBurn };
}

/** The peer keys of group chats burning tokens quickly, joined in a stable order. */
export function highBurnPeerKeys(input: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly conversations: ReadonlyArray<NukoPeerConversation>;
  readonly bot: BotIdentity | null;
  readonly clockMs: number;
}): ReadonlyArray<string> {
  const bot = input.bot;
  if (bot === null) return [];
  return input.conversations
    .filter(
      (conversation) =>
        assessPeerConversationBurn({
          homeEnvironmentId: input.homeEnvironmentId,
          conversation,
          bot,
          clockMs: input.clockMs,
        }).tokenBurn.level === "high",
    )
    .map((conversation) => conversation.peer.key)
    .sort();
}
