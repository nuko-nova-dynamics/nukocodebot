import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId } from "../baseSchemas.ts";
import { BotAvatarChoice } from "../bots.ts";

/** Maximum normalized length of a Bot group chat name. */
export const NUKO_BOT_GROUP_NAME_MAX_LENGTH = 120;

const GroupLabel = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160));

/** One Bot participating in a named Bot-to-Bot group chat. */
export const NukoBotGroupMember = Schema.Struct({
  threadId: ThreadId,
  /** The environment where this Bot lives; always set when known so cross-machine keys match. */
  environmentId: Schema.optional(EnvironmentId),
  name: GroupLabel,
  avatar: Schema.optional(Schema.NullOr(BotAvatarChoice)),
});
export type NukoBotGroupMember = typeof NukoBotGroupMember.Type;

/** Notification source for a passive (non-waking) group chat record on a member Bot's thread. */
export const NukoBotGroupNotificationSource = Schema.Struct({
  kind: Schema.Literal("nuko_bot_group"),
  groupId: GroupLabel,
  groupName: GroupLabel,
  sender: NukoBotGroupMember,
  members: Schema.Array(NukoBotGroupMember),
  messageId: Schema.optional(GroupLabel),
  conversationId: Schema.optional(GroupLabel),
  authorityEnvironmentId: Schema.optional(EnvironmentId),
});
export type NukoBotGroupNotificationSource = typeof NukoBotGroupNotificationSource.Type;

/** Server-authored group chat metadata attached to a woken Bot-to-Bot group `user_message`. */
export const NukoBotGroupMeta = Schema.Struct({
  groupId: GroupLabel,
  groupName: GroupLabel,
  hop: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  recentSpeakers: Schema.Array(Schema.String),
  sender: NukoBotGroupMember,
  members: Schema.Array(NukoBotGroupMember),
  deliveryId: Schema.optional(GroupLabel),
  messageId: Schema.optional(GroupLabel),
  conversationId: Schema.optional(GroupLabel),
  authorityEnvironmentId: Schema.optional(EnvironmentId),
});
export type NukoBotGroupMeta = typeof NukoBotGroupMeta.Type;

/** Hard ceiling on automatic reply-chain hops in a group chat, even with explicit `@` mentions. */
export const NUKO_BOT_GROUP_MAX_HOPS = 4;

/** Normalizes a group name to a single line, returning null when empty or past the max length. */
export function nukoNormalizeGroupName(raw: string): string | null {
  const normalized = raw.replace(/\s+/gu, " ").trim();
  if (normalized.length === 0 || normalized.length > NUKO_BOT_GROUP_NAME_MAX_LENGTH) return null;
  return normalized;
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Deterministic, Unicode-safe ID for a named Bot group chat.
 * Pure ASCII names keep a readable slug (`"Life chat"` -> `"life-chat"`); non-ASCII names add a
 * stable hash suffix so distinct labels like `"運用"` and `"会計"` never collide.
 */
export function nukoBotGroupId(name: string): string {
  const normalized = name.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
  const slug = normalized.replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "");
  const asciiOnly = /^[a-z0-9\s-]+$/u.test(normalized);
  if (asciiOnly && slug !== "" && slug.length <= NUKO_BOT_GROUP_NAME_MAX_LENGTH) return slug;
  const hash = fnv1aHex(normalized);
  const prefix = slug === "" ? "group" : slug.slice(0, 64);
  return `${prefix}-${hash}`;
}

/** Conversation key for a group chat inside the Bot-to-Bot peer lane. */
export function nukoBotGroupKey(groupId: string): string {
  return `group:${groupId}`;
}

/** Always-qualified member key for loop-guard tracking across local and linked machines. */
export function nukoBotGroupMemberKey(threadId: ThreadId, environmentId?: EnvironmentId): string {
  return environmentId === undefined ? String(threadId) : `${environmentId}:${threadId}`;
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;

/**
 * Finds members explicitly addressed via `@<Name>` in `message`.
 * Resolves each `@` mention to the longest matching roster name so `@Example Studio` never matches `Example`.
 */
export function nukoFindAddressedMemberKeys<M extends NukoBotGroupMember>(
  message: string,
  members: ReadonlyArray<M>,
): ReadonlySet<string> {
  const candidates = members
    .map((member) => ({
      key: nukoBotGroupMemberKey(member.threadId, member.environmentId),
      lowerName: member.name.trim().toLowerCase(),
    }))
    .filter((entry) => entry.lowerName.length > 0)
    .sort((a, b) => b.lowerName.length - a.lowerName.length);

  const addressed = new Set<string>();
  if (candidates.length === 0) return addressed;

  const lowerMessage = message.toLowerCase();
  for (let i = 0; i < lowerMessage.length; i++) {
    if (lowerMessage[i] !== "@") continue;
    if (i > 0 && WORD_CHAR.test(lowerMessage[i - 1]!)) continue;
    const afterAt = i + 1;
    let bestLength = 0;
    for (const candidate of candidates) {
      if (candidate.lowerName.length < bestLength) break;
      if (!lowerMessage.startsWith(candidate.lowerName, afterAt)) continue;
      const endIndex = afterAt + candidate.lowerName.length;
      if (endIndex < lowerMessage.length && WORD_CHAR.test(lowerMessage[endIndex]!)) continue;
      bestLength = candidate.lowerName.length;
      addressed.add(candidate.key);
    }
  }
  return addressed;
}

export interface NukoGroupIncomingContext {
  readonly lastSpeakerKey: string;
  readonly hop: number;
  readonly recentSpeakers: ReadonlyArray<string>;
}

export interface NukoGroupRecipientDecision<M extends NukoBotGroupMember = NukoBotGroupMember> {
  /** Members to wake with a delivered group turn. */
  readonly wake: ReadonlyArray<M>;
  /** Members to receive a passive (non-waking) transcript record only. */
  readonly recordOnly: ReadonlyArray<M>;
  readonly hop: number;
  readonly recentSpeakers: ReadonlyArray<string>;
  readonly capReached: boolean;
}

/**
 * Splits group members into woken vs. passive-record recipients.
 * Fresh posts wake all others; replies skip `recentSpeakers` unless `@Name`-addressed, and stop waking past `NUKO_BOT_GROUP_MAX_HOPS`.
 */
export function nukoSelectGroupRecipients<M extends NukoBotGroupMember>(input: {
  readonly callerKey: string;
  readonly members: ReadonlyArray<M>;
  readonly message: string;
  readonly incoming: NukoGroupIncomingContext | null;
  readonly maxHops?: number | undefined;
}): NukoGroupRecipientDecision<M> {
  const maxHops = input.maxHops ?? NUKO_BOT_GROUP_MAX_HOPS;
  const others: M[] = [];
  const seen = new Set<string>([input.callerKey]);
  for (const member of input.members) {
    const key = nukoBotGroupMemberKey(member.threadId, member.environmentId);
    if (seen.has(key)) continue;
    seen.add(key);
    others.push(member);
  }

  if (input.incoming === null) {
    return {
      wake: others,
      recordOnly: [],
      hop: 0,
      recentSpeakers: [input.callerKey],
      capReached: false,
    };
  }

  const nextHop = input.incoming.hop + 1;
  const recentSet = new Set<string>(input.incoming.recentSpeakers);
  recentSet.add(input.incoming.lastSpeakerKey);
  recentSet.add(input.callerKey);
  const recentSpeakers = [...recentSet];

  if (nextHop > maxHops) {
    return {
      wake: [],
      recordOnly: others,
      hop: nextHop,
      recentSpeakers,
      capReached: true,
    };
  }

  // Match @mentions against the full roster (including the caller) before excluding self so
  // quoting "@Example Studio" as Example Studio never falls through to a shorter name like "Example".
  const addressedKeys = nukoFindAddressedMemberKeys(input.message, input.members);
  const addressedOthers = others.filter((member) =>
    addressedKeys.has(nukoBotGroupMemberKey(member.threadId, member.environmentId)),
  );
  if (addressedOthers.length > 0) {
    return {
      wake: addressedOthers,
      recordOnly: others.filter(
        (member) =>
          !addressedKeys.has(nukoBotGroupMemberKey(member.threadId, member.environmentId)),
      ),
      hop: nextHop,
      recentSpeakers,
      capReached: false,
    };
  }

  const blocked = new Set<string>([
    input.incoming.lastSpeakerKey,
    ...input.incoming.recentSpeakers,
  ]);
  const wake: M[] = [];
  const recordOnly: M[] = [];
  for (const member of others) {
    const key = nukoBotGroupMemberKey(member.threadId, member.environmentId);
    if (blocked.has(key)) recordOnly.push(member);
    else wake.push(member);
  }
  return {
    wake,
    recordOnly,
    hop: nextHop,
    recentSpeakers,
    capReached: false,
  };
}
