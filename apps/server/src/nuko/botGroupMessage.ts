import {
  CommandId,
  EnvironmentId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import { NukoChatOutputFields, type NukoBotChatEvent } from "@t3tools/contracts/nuko/botChat";
import {
  NukoBotGroupMember,
  NukoBotGroupMeta,
  nukoBotGroupId,
  nukoBotGroupMemberKey,
  nukoNormalizeGroupName,
  nukoSelectGroupRecipients,
  type NukoGroupIncomingContext,
} from "@t3tools/contracts/nuko/botGroupChat";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendInput,
} from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as BotService from "../bots/BotService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { nukoClip } from "./botChat/clip.ts";
import {
  type BotChatCasEntry,
  BotChatCasService,
  formatNewerEntries,
  formatNewerMessageDetail,
} from "./botChatCas.ts";
import { findBot, sendHere } from "./botMessage.ts";
import { nukoPrepareBotMessage } from "./constitution/preAction.ts";
import { mcpFailure } from "./mcpHelpers.ts";
import {
  NUKO_ALREADY_SENT,
  NUKO_OLDER_MACHINE,
  NUKO_ONLY_RECORDED,
  nukoSendChoice,
} from "./sendChoice.ts";

const GroupMemberTarget = Schema.Struct({
  bot: TrimmedNonEmptyString.annotate({
    description: "The Bot's name, as t3_bot_list shows it.",
  }),
  machine: Schema.optional(TrimmedNonEmptyString),
});

const DeliveredMember = Schema.Struct({
  bot: Schema.String,
  threadId: ThreadId,
  environmentId: EnvironmentId,
  delivery: Schema.Literals(["woken", "recorded"]),
  happened: Schema.optional(Schema.String),
});

const FailedMember = Schema.Struct({
  bot: Schema.String,
  threadId: ThreadId,
  environmentId: EnvironmentId,
  reason: Schema.String,
});

const SendFields = OrchestratorMcpThreadSendInput.fields;

/**
 * Post to a named Bot-to-Bot group chat. Wakes every member Bot on a fresh post; on a reply,
 * guards against loops by skipping recent speakers unless explicitly addressed with `@BotName`,
 * while still recording the message in every member's read-only group transcript.
 */
export const NukoBotGroupMessage = Tool.make("t3_bot_group_message", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    Threads.ThreadManagementService,
    BotService.BotService,
    OrchestratorMcpService.OrchestratorMcpService,
  ],
  description:
    "Start or post to a named group chat between Bots (local or across linked machines). Every member sees the transcript in a single compact pill in their chat. On a fresh post, every other member is woken. When replying inside a group-woken turn, the Bot that just spoke (and prior speakers in the chain) are not re-woken unless addressed with @BotName; they still receive the message in their transcript. Omit `members` when replying to keep the group's existing members. A reply goes out even if other Bots posted while you wrote it; `newer` in the result lists what they said, so follow up only if it changes your answer. Pass `ifLatestMessageId` only when your post must not follow anyone else's, such as claiming work one Bot should take: if a newer message arrived, nothing is posted and the call fails with code `newer_message` showing it.",
  parameters: Schema.Struct({
    group: TrimmedNonEmptyString.annotate({
      description: 'The group chat name, e.g. "Life chat" (single line, at most 120 characters).',
    }),
    members: Schema.optional(Schema.Array(GroupMemberTarget)).annotate({
      description:
        "Other member Bots (required when starting a new group; optional when replying into a group that woke this turn).",
    }),
    message: SendFields.message,
    mode: Schema.optional(Schema.Literals(["auto", "queue", "steer"])).annotate({
      description:
        "`steer` sends it now: idle members start a turn with it, and a turn this group opened reads it at its next tool call. `queue` gives it a turn of its own after a member's current one.",
    }),
    ifLatestMessageId: Schema.optional(TrimmedNonEmptyString).annotate({
      description:
        "Post only if this messageId is still the latest message in the group chat; otherwise nothing is posted and the call fails with code 'newer_message' showing the newer message(s). Leave it out of ordinary replies.",
    }),
    includeOwnerMessage: Schema.optional(Schema.Boolean).annotate({
      description:
        "Set true when forwarding the owner's current message to the group; set false to suppress attaching the owner's verbatim quote.",
    }),
    clientRequestId: SendFields.clientRequestId,
  }),
  success: Schema.Struct({
    groupId: Schema.String,
    groupName: Schema.String,
    messageId: Schema.String,
    hop: Schema.Number,
    capReached: Schema.Boolean,
    delivered: Schema.Array(DeliveredMember),
    failed: Schema.optional(Schema.Array(FailedMember)),
    newer: Schema.optional(Schema.String),
    ...NukoChatOutputFields,
  }),
})
  .annotate(Tool.Title, "Post to a Bot group chat")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  // Only a Bot can post, so only a Bot thread lists it (the same check as the handler's).
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

/**
 * Linked-only peer endpoint for delivering a group message (woken turn or passive transcript
 * record) to a Bot on another linked machine. Derives the sender strictly from authenticated peer
 * metadata and enforces the linked thread-write fence.
 */
export const NukoPeerGroupDeliver = Tool.make("t3_peer_group_deliver", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    Threads.ThreadManagementService,
    OrchestratorMcpService.OrchestratorMcpService,
  ],
  description:
    "Internal linked-environment endpoint for delivering a Bot group chat post or passive transcript record.",
  parameters: Schema.Struct({
    threadId: ThreadId,
    delivery: Schema.Literals(["wake", "record"]),
    deliveryId: TrimmedNonEmptyString,
    messageId: Schema.optional(TrimmedNonEmptyString),
    conversationId: Schema.optional(TrimmedNonEmptyString),
    authorityEnvironmentId: Schema.optional(EnvironmentId),
    groupId: TrimmedNonEmptyString,
    groupName: TrimmedNonEmptyString,
    hop: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    recentSpeakers: Schema.Array(Schema.String),
    members: Schema.Array(NukoBotGroupMember),
    text: Schema.String,
    mode: Schema.optional(Schema.Literals(["auto", "queue"])),
  }),
  success: Schema.Struct({
    delivered: Schema.Literal(true),
    happened: Schema.optional(Schema.String),
  }),
})
  .annotate(Tool.Title, "Deliver Bot group message")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

/**
 * Linked-only peer endpoint for atomically committing a group post on the conversation's single
 * authority machine before any peer delivery occurs (prevents cross-machine double replies and
 * lock-inversion deadlocks).
 */
export const NukoPeerGroupCasCommit = Tool.make("t3_peer_group_cas_commit", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, Threads.ThreadManagementService],
  description:
    "Internal linked-environment endpoint for atomically committing or rolling back a Bot group chat post on its authority machine.",
  parameters: Schema.Struct({
    action: Schema.optional(Schema.Literals(["commit", "rollback", "confirm"])),
    conversationId: TrimmedNonEmptyString,
    groupId: Schema.optional(TrimmedNonEmptyString),
    groupName: TrimmedNonEmptyString,
    memberKeys: Schema.Array(Schema.String),
    members: Schema.optional(Schema.Array(NukoBotGroupMember)),
    expectedLatestMessageId: Schema.optional(TrimmedNonEmptyString),
    requireMatchOnEmpty: Schema.Boolean,
    messageId: TrimmedNonEmptyString,
    text: Schema.String,
    idempotencyKey: Schema.optional(TrimmedNonEmptyString),
    sinceMessageId: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    committed: Schema.Literal(true),
    alreadyCommitted: Schema.Boolean,
    newer: Schema.optional(
      Schema.Array(
        Schema.Struct({
          messageId: Schema.String,
          senderName: Schema.String,
          text: Schema.String,
          createdAt: Schema.String,
        }),
      ),
    ),
  }),
})
  .annotate(Tool.Title, "Commit Bot group CAS")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

type GroupSendInput = typeof NukoBotGroupMessage.parametersSchema.Type;
type PeerGroupDeliverInput = typeof NukoPeerGroupDeliver.parametersSchema.Type;
type PeerGroupCasCommitInput = typeof NukoPeerGroupCasCommit.parametersSchema.Type;

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  mcpFailure(message, code);

const deliveryHash = (parts: ReadonlyArray<string>) =>
  Digest.Digest.use((digest) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(parts.join("\0"))),
  ).pipe(
    Effect.provide(Digest.layerWebCrypto),
    Effect.map((hex) => hex.slice(0, 32)),
    Effect.orDie,
  );

const continuationOf = (run: OrchestrationV2Run) =>
  run.restartContinuationOfRunId ??
  run.usageLimitContinuationOfRunId ??
  run.manualContinuationOfRunId;

const isDefinitiveDeliveryFailure = (err: OrchestratorMcpFailure): boolean => {
  if (err.code !== "orchestration_error") return true;
  return (
    err.message.includes("did not run there") ||
    err.message.includes("cannot reach linked machines") ||
    err.message.includes("has Linked environments turned off") ||
    err.message.includes("refused to start an MCP session")
  );
};

const isUnknownPeerCasToolError = (err: OrchestratorMcpFailure): boolean =>
  err.code === "invalid_request" &&
  (err.message.includes("Tool 't3_peer_group_cas_commit' not found") ||
    err.message.includes("Unknown tool: t3_peer_group_cas_commit") ||
    err.message.includes("Unknown tool 't3_peer_group_cas_commit'"));

const readIncomingGroupContext = Effect.fn("Nuko.readIncomingGroupContext")(function* (
  callerThreadId: ThreadId,
  callerRunId: RunId | null,
  homeEnvironmentId: EnvironmentId,
  groupId: string,
  requestedMessageId?: string,
) {
  const threads = yield* Threads.ThreadManagementService;
  const fallbackRecords = () => ({
    turnItems: [] as ReadonlyArray<OrchestrationV2TurnItem>,
    runs: [] as ReadonlyArray<OrchestrationV2Run>,
  });
  const records = yield* threads
    .getThreadRecords(callerThreadId, ["turnItems", "runs"])
    .pipe(Effect.orElseSucceed(fallbackRecords));

  const scanPriorForConversation = (matchConversationId: string | undefined, strict: boolean) => {
    let members: ReadonlyArray<NukoBotGroupMember> = [];
    let conversationId: string | undefined;
    let authorityEnvironmentId: EnvironmentId | undefined;
    for (let i = records.turnItems.length - 1; i >= 0; i--) {
      const item = records.turnItems[i]!;
      if (item.type === "user_message" && item.nukoBotGroup?.groupId === groupId) {
        if (strict && item.nukoBotGroup.conversationId !== matchConversationId) continue;
        members = item.nukoBotGroup.members;
        conversationId = item.nukoBotGroup.conversationId;
        authorityEnvironmentId = item.nukoBotGroup.authorityEnvironmentId;
        break;
      }
      if (
        item.type === "notification" &&
        item.source?.kind === "nuko_bot_group" &&
        item.source.groupId === groupId
      ) {
        if (strict && item.source.conversationId !== matchConversationId) continue;
        members = item.source.members;
        conversationId = item.source.conversationId;
        authorityEnvironmentId = item.source.authorityEnvironmentId;
        break;
      }
    }
    return { members, conversationId, authorityEnvironmentId };
  };

  const senderKeyOf = (
    item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
  ) => {
    const meta = item.nukoBotGroup!;
    return item.linkedSender !== undefined
      ? nukoBotGroupMemberKey(item.linkedSender.threadId, item.linkedSender.environmentId)
      : item.senderThreadId !== undefined
        ? nukoBotGroupMemberKey(item.senderThreadId, homeEnvironmentId)
        : nukoBotGroupMemberKey(
            meta.sender.threadId,
            meta.sender.environmentId ?? homeEnvironmentId,
          );
  };

  const scanPriorByMessageId = (messageId: string) => {
    for (let i = records.turnItems.length - 1; i >= 0; i--) {
      const item = records.turnItems[i]!;
      if (
        item.type === "user_message" &&
        item.nukoBotGroup?.groupId === groupId &&
        item.nukoBotGroup.messageId === messageId
      ) {
        const convId = item.nukoBotGroup.conversationId;
        const freshest = convId === undefined ? null : scanPriorForConversation(convId, true);
        const senderKey = senderKeyOf(item);
        return {
          members:
            freshest !== null && freshest.members.length > 0
              ? freshest.members
              : item.nukoBotGroup.members,
          conversationId: convId,
          authorityEnvironmentId:
            item.nukoBotGroup.authorityEnvironmentId ??
            freshest?.authorityEnvironmentId ??
            item.linkedSender?.environmentId ??
            item.nukoBotGroup.sender.environmentId ??
            homeEnvironmentId,
          incoming: {
            lastSpeakerKey: senderKey,
            hop: item.nukoBotGroup.hop,
            recentSpeakers: [...new Set([senderKey, ...item.nukoBotGroup.recentSpeakers])],
          } satisfies NukoGroupIncomingContext,
        };
      }
      if (
        item.type === "notification" &&
        item.source?.kind === "nuko_bot_group" &&
        item.source.groupId === groupId &&
        item.source.messageId === messageId
      ) {
        const convId = item.source.conversationId;
        const freshest = convId === undefined ? null : scanPriorForConversation(convId, true);
        return {
          members:
            freshest !== null && freshest.members.length > 0
              ? freshest.members
              : item.source.members,
          conversationId: convId,
          authorityEnvironmentId:
            item.source.authorityEnvironmentId ??
            freshest?.authorityEnvironmentId ??
            item.source.sender.environmentId ??
            homeEnvironmentId,
          incoming: null as NukoGroupIncomingContext | null,
        };
      }
    }
    return null;
  };

  const matchedMessageConversation =
    requestedMessageId === undefined ? null : scanPriorByMessageId(requestedMessageId);

  if (callerRunId === null) {
    const prior = scanPriorForConversation(undefined, false);
    return {
      incoming: null as NukoGroupIncomingContext | null,
      members: prior.members,
      latestMessage: null as BotChatCasEntry | null,
      conversationId: prior.conversationId,
      authorityEnvironmentId: prior.authorityEnvironmentId,
      matchedMessageConversation,
    };
  }

  const runsById = new Map<RunId, OrchestrationV2Run>(records.runs.map((run) => [run.id, run]));
  const relevantRunIds = new Set<RunId>();
  let cursor: RunId | undefined = callerRunId;
  while (cursor !== undefined && !relevantRunIds.has(cursor)) {
    relevantRunIds.add(cursor);
    const run = runsById.get(cursor);
    cursor = run === undefined ? undefined : continuationOf(run);
  }

  const runUserMessages = records.turnItems.filter(
    (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
      item.type === "user_message" && item.runId !== null && relevantRunIds.has(item.runId),
  );
  // Only a turn opened by this group counts as a group-woken turn; a same-name group message
  // steered into an ordinary (or other-group) turn must not hijack the turn's default CAS anchor.
  const turnOpener = runUserMessages[0];
  const allRunGroupItems =
    turnOpener?.nukoBotGroup?.groupId === groupId
      ? runUserMessages.filter((item) => item.nukoBotGroup?.groupId === groupId)
      : [];
  if (allRunGroupItems.length === 0) {
    const prior = scanPriorForConversation(undefined, false);
    return {
      incoming: null as NukoGroupIncomingContext | null,
      members: prior.members,
      latestMessage: null as BotChatCasEntry | null,
      conversationId: prior.conversationId,
      authorityEnvironmentId: prior.authorityEnvironmentId,
      matchedMessageConversation,
    };
  }

  // Bind the reply's conversation identity and default CAS anchor strictly to the waking message
  // (never to a newer steer that arrived mid-turn or a passive update from another group sharing the name).
  const wakingItem = allRunGroupItems[0]!;
  const activeConversationId = wakingItem.nukoBotGroup?.conversationId;
  const runGroupItems =
    activeConversationId === undefined
      ? allRunGroupItems
      : allRunGroupItems.filter(
          (item) => item.nukoBotGroup?.conversationId === activeConversationId,
        );
  const sameConvPrior = scanPriorForConversation(activeConversationId, true);

  // Merge across every group message in this run chain (initial wake + any steers) for the same
  // conversation: take max hop and the union of all speakers so a steer never weakens loop guards.
  let maxHop = 0;
  let lastSpeakerKey = "";
  const recentSet = new Set<string>();
  const latestMembers = runGroupItems.at(-1)!.nukoBotGroup!.members;
  for (const item of runGroupItems) {
    const meta = item.nukoBotGroup!;
    if (meta.hop > maxHop) maxHop = meta.hop;
    const senderKey = senderKeyOf(item);
    lastSpeakerKey = senderKey;
    recentSet.add(senderKey);
    for (const speaker of meta.recentSpeakers) recentSet.add(speaker);
  }

  const wakingMeta = wakingItem.nukoBotGroup!;
  const wakingSenderKey = senderKeyOf(wakingItem);
  const sortedWakingMemberKeys = wakingMeta.members
    .map((member) =>
      nukoBotGroupMemberKey(member.threadId, member.environmentId ?? homeEnvironmentId),
    )
    .toSorted();
  // Pre-B2 legacy wakes carry neither messageId nor authorityEnvironmentId: derive one shared
  // deterministic conversation/head and pick the waking sender's environment as the single authority.
  const wakingMessageId =
    wakingMeta.messageId ??
    `legacy_${yield* deliveryHash([groupId, String(wakingMeta.hop), wakingSenderKey, wakingItem.text])}`;
  const legacyConversationId = `legacy_${yield* deliveryHash([groupId, ...sortedWakingMemberKeys])}`;
  const legacyAuthority =
    wakingItem.linkedSender?.environmentId ?? wakingMeta.sender.environmentId ?? homeEnvironmentId;
  const latestMessage: BotChatCasEntry = {
    messageId: wakingMessageId,
    senderName: wakingMeta.sender.name,
    text: wakingItem.text,
    createdAt: wakingItem.startedAt === null ? "" : DateTime.formatIso(wakingItem.startedAt),
  };

  return {
    incoming: {
      lastSpeakerKey,
      hop: maxHop,
      recentSpeakers: [...recentSet],
    },
    members: sameConvPrior.members.length > 0 ? sameConvPrior.members : latestMembers,
    latestMessage,
    conversationId: activeConversationId ?? legacyConversationId,
    authorityEnvironmentId:
      wakingMeta.authorityEnvironmentId ?? sameConvPrior.authorityEnvironmentId ?? legacyAuthority,
    matchedMessageConversation,
  };
});

const assertLiveTargetBot = Effect.fn("Nuko.assertLiveTargetBot")(function* (threadId: ThreadId) {
  const threads = yield* Threads.ThreadManagementService;
  const target = yield* threads
    .getThreadShell(threadId)
    .pipe(Effect.mapError((error) => failure("orchestration_error", String(error))));
  if (target === null || target.deletedAt !== null || !nukoIsBot(target, true)) {
    return yield* failure("thread_not_found", `Target Bot thread ${threadId} was not found.`);
  }
  return target;
});

/** Checks whether a group post with `deliveryId` was already stored on `threadId` (either woken or passively recorded). */
const hasGroupDeliveryHere = Effect.fn("Nuko.hasGroupDeliveryHere")(function* (
  threadId: ThreadId,
  deliveryId: string,
) {
  const threads = yield* Threads.ThreadManagementService;
  const turnItemId = TurnItemId.make(`nuko-group:${deliveryId}`);
  const fallbackExisting = () => ({
    turnItems: [] as ReadonlyArray<OrchestrationV2TurnItem>,
    messages: [] as ReadonlyArray<{ readonly nukoBotGroup?: NukoBotGroupMeta }>,
  });
  const existing = yield* threads
    .getThreadRecords(threadId, ["turnItems", "messages"])
    .pipe(Effect.orElseSucceed(fallbackExisting));
  return (
    existing.turnItems.some(
      (item) =>
        item.id === turnItemId ||
        (item.type === "user_message" && item.nukoBotGroup?.deliveryId === deliveryId),
    ) || existing.messages.some((message) => message.nukoBotGroup?.deliveryId === deliveryId)
  );
});

const recordPassiveHere = Effect.fn("Nuko.recordPassiveGroupMessage")(function* (input: {
  readonly threadId: ThreadId;
  readonly deliveryId: string;
  readonly messageId?: string | undefined;
  readonly conversationId?: string | undefined;
  readonly authorityEnvironmentId?: EnvironmentId | undefined;
  readonly groupId: string;
  readonly groupName: string;
  readonly sender: NukoBotGroupMember;
  readonly members: ReadonlyArray<NukoBotGroupMember>;
  readonly text: string;
}) {
  yield* assertLiveTargetBot(input.threadId);
  const threads = yield* Threads.ThreadManagementService;
  const turnItemId = TurnItemId.make(`nuko-group:${input.deliveryId}`);
  // Deduplicate retries that flipped between wake and passive record under the same deliveryId.
  if (yield* hasGroupDeliveryHere(input.threadId, input.deliveryId)) {
    return { delivered: true as const };
  }
  yield* threads
    .dispatch({
      type: "nuko.bot-group.record",
      commandId: CommandId.make(`nuko-bot-group:${turnItemId}`),
      threadId: input.threadId,
      turnItemId,
      groupId: input.groupId,
      groupName: input.groupName,
      sender: input.sender,
      members: [...input.members],
      text: input.text,
      ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
      ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
      ...(input.authorityEnvironmentId === undefined
        ? {}
        : { authorityEnvironmentId: input.authorityEnvironmentId }),
    })
    .pipe(Effect.mapError((error) => failure("orchestration_error", String(error))));
  return { delivered: true as const };
});

const deliverFromLinkedPeer = Effect.fn("Nuko.deliverGroupFromLinkedPeer")(function* (
  input: PeerGroupDeliverInput,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const linkedSender = scope.client?.senderThread;
  if (
    scope.client?.linked !== true ||
    linkedSender === undefined ||
    linkedSender.nukoBot === undefined
  ) {
    return yield* failure(
      "capability_denied",
      "Only an authenticated linked Bot can deliver group messages here.",
    );
  }
  const normalizedGroupName = nukoNormalizeGroupName(input.groupName);
  if (normalizedGroupName === null) {
    return yield* failure(
      "invalid_request",
      "Group name must be a single non-empty line of at most 120 characters.",
    );
  }
  const groupId = nukoBotGroupId(normalizedGroupName);

  // Derive the sender strictly from the link's authenticated metadata, never from request body.
  const verifiedSender: NukoBotGroupMember = {
    threadId: linkedSender.threadId,
    environmentId: linkedSender.environmentId,
    name: nukoClip(linkedSender.title ?? linkedSender.nukoBotTurn?.bot ?? "Bot", 160),
    ...(linkedSender.nukoBot.avatar === undefined ? {} : { avatar: linkedSender.nukoBot.avatar }),
  };
  const verifiedSenderKey = nukoBotGroupMemberKey(
    verifiedSender.threadId,
    verifiedSender.environmentId,
  );
  const sanitizedMembers: NukoBotGroupMember[] = [verifiedSender];
  const seenKeys = new Set<string>([verifiedSenderKey]);
  for (const member of input.members) {
    const key = nukoBotGroupMemberKey(member.threadId, member.environmentId ?? scope.environmentId);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    sanitizedMembers.push(member);
  }

  yield* assertLiveTargetBot(input.threadId);

  if (input.delivery === "record") {
    return yield* recordPassiveHere({
      threadId: input.threadId,
      deliveryId: input.deliveryId,
      messageId: input.messageId,
      conversationId: input.conversationId,
      authorityEnvironmentId: input.authorityEnvironmentId,
      groupId,
      groupName: normalizedGroupName,
      sender: verifiedSender,
      members: sanitizedMembers,
      text: input.text,
    });
  }

  const recentSpeakers = input.recentSpeakers.includes(verifiedSenderKey)
    ? [...input.recentSpeakers]
    : [...input.recentSpeakers, verifiedSenderKey];
  const meta: NukoBotGroupMeta = {
    groupId,
    groupName: normalizedGroupName,
    hop: input.hop,
    recentSpeakers,
    sender: verifiedSender,
    members: sanitizedMembers,
    deliveryId: input.deliveryId,
    ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
    ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
    ...(input.authorityEnvironmentId === undefined
      ? {}
      : { authorityEnvironmentId: input.authorityEnvironmentId }),
  };
  // Deduplicate retries that flipped from passive record to wake under the same deliveryId.
  if (yield* hasGroupDeliveryHere(input.threadId, input.deliveryId)) {
    return { delivered: true as const, happened: NUKO_ALREADY_SENT };
  }
  const service = yield* OrchestratorMcpService.OrchestratorMcpService;
  const { happened } = yield* service.sendToThread(
    scope,
    {
      threadId: input.threadId,
      message: input.text,
      mode: input.mode === "queue" ? "queue" : "steer",
      clientRequestId: `grp:${input.deliveryId}`,
    },
    { nukoBotGroup: meta },
  );
  return { delivered: true as const, ...(happened === undefined ? {} : { happened }) };
});

export const commitGroupCasFromLinkedPeer = Effect.fn("Nuko.commitGroupCasFromLinkedPeer")(
  function* (input: PeerGroupCasCommitInput) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const linkedSender = scope.client?.senderThread;
    if (
      scope.client?.linked !== true ||
      linkedSender === undefined ||
      linkedSender.nukoBot === undefined
    ) {
      return yield* failure(
        "capability_denied",
        "Only an authenticated linked Bot can commit group chat messages here.",
      );
    }
    const casOpt = yield* Effect.serviceOption(BotChatCasService);
    if (Option.isNone(casOpt)) {
      return yield* failure(
        "orchestration_error",
        "Group chat compare-and-swap service is unavailable on the authority machine.",
      );
    }
    const callerKey = nukoBotGroupMemberKey(linkedSender.threadId, linkedSender.environmentId);
    if (input.action === "rollback") {
      yield* casOpt.value.rollbackIfLatest(input.conversationId, input.messageId, callerKey);
      return { committed: true as const, alreadyCommitted: false };
    }
    if (input.action === "confirm") {
      yield* casOpt.value.confirmAttempt(input.conversationId, input.messageId, callerKey);
      return { committed: true as const, alreadyCommitted: true };
    }
    const senderName = nukoClip(linkedSender.title ?? linkedSender.nukoBotTurn?.bot ?? "Bot", 160);
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const scopedIdempotencyKey =
      input.idempotencyKey === undefined ? undefined : `${callerKey}:${input.idempotencyKey}`;
    return yield* casOpt.value.commitGroupMessage({
      conversationId: input.conversationId,
      groupId: input.groupId ?? nukoBotGroupId(input.groupName),
      groupName: input.groupName,
      authorityEnvironmentId: scope.environmentId,
      callerKey,
      memberKeys: [callerKey, ...input.memberKeys],
      members: input.members,
      expectedLatestMessageId: input.expectedLatestMessageId,
      requireMatchOnEmpty: input.requireMatchOnEmpty,
      messageId: input.messageId,
      senderName,
      text: input.text,
      createdAt: nowIso,
      idempotencyKey: scopedIdempotencyKey,
      sinceMessageId: input.sinceMessageId,
    });
  },
);

export const nukoSendGroupMessage = Effect.fn("Nuko.sendGroupMessage")(function* (
  input: GroupSendInput,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const callerThread = scope.thread;
  if (callerThread === undefined || callerThread.bot !== true || callerThread.subagent === true) {
    return yield* failure("capability_denied", "Only a Bot can post to a Bot group chat.");
  }
  const choice = yield* nukoSendChoice(scope, input.mode);
  const threads = yield* Threads.ThreadManagementService;
  const callerShell = yield* threads
    .getThreadShell(callerThread.threadId)
    .pipe(Effect.orElseSucceed(() => null));
  if (!nukoIsBot(callerShell, true)) {
    return yield* failure("capability_denied", "Only a live Bot can post to a Bot group chat.");
  }

  const groupName = nukoNormalizeGroupName(input.group);
  if (groupName === null) {
    return yield* failure(
      "invalid_request",
      "Group name must be a single non-empty line of at most 120 characters.",
    );
  }
  const groupId = nukoBotGroupId(groupName);
  const callerMember: NukoBotGroupMember = {
    threadId: callerShell.id,
    environmentId: scope.environmentId,
    name: nukoClip(callerShell.title, 160),
    ...(callerShell.botConfig?.avatar === undefined
      ? {}
      : { avatar: callerShell.botConfig.avatar }),
  };
  const callerKey = nukoBotGroupMemberKey(callerMember.threadId, callerMember.environmentId);
  // Explicit `null` means a delayed call from an earlier provider turn; do not borrow the newer run.
  const callerRunId =
    scope.nukoCallerRun === undefined
      ? (callerShell.activeRunId ?? null)
      : (scope.nukoCallerRun?.id ?? null);

  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const casOpt = yield* Effect.serviceOption(BotChatCasService);
  const prior = yield* readIncomingGroupContext(
    callerShell.id,
    callerRunId,
    scope.environmentId,
    groupId,
    input.ifLatestMessageId,
  );
  // Outside a group-woken turn, resolve an explicit `ifLatestMessageId` from local wake/passive
  // transcript metadata or local CAS before picking a conversation/authority; never fall back to
  // a different same-name group's head when the message ID cannot be resolved.
  const storedConversation =
    prior.incoming !== null
      ? null
      : input.ifLatestMessageId !== undefined
        ? (prior.matchedMessageConversation ??
          (Option.isSome(casOpt)
            ? yield* casOpt.value.findConversationByMessageId(
                callerKey,
                groupId,
                input.ifLatestMessageId,
              )
            : null))
        : prior.members.length === 0 && input.members === undefined && Option.isSome(casOpt)
          ? yield* casOpt.value.findLatestConversationForMember(callerKey, groupId)
          : null;
  if (
    prior.incoming === null &&
    input.ifLatestMessageId !== undefined &&
    storedConversation === null
  ) {
    return yield* failure(
      "newer_message",
      formatNewerMessageDetail({
        entries: [],
        ifLatestMessageId: input.ifLatestMessageId,
        targetLabel: `group chat "${groupName}"`,
        retryTool: "t3_bot_group_message",
      }),
    );
  }
  const effectivePriorMembers =
    storedConversation !== null ? storedConversation.members : prior.members;
  const effectivePriorConversationId =
    storedConversation !== null ? storedConversation.conversationId : prior.conversationId;
  const effectivePriorAuthority =
    storedConversation !== null
      ? storedConversation.authorityEnvironmentId
      : prior.authorityEnvironmentId;

  const resolvedByKey = new Map<string, NukoBotGroupMember>();
  resolvedByKey.set(callerKey, callerMember);

  // Inherit existing group members when replying into a known group or following up an opener.
  for (const existing of effectivePriorMembers) {
    const envId = existing.environmentId ?? scope.environmentId;
    const key = nukoBotGroupMemberKey(existing.threadId, envId);
    if (!resolvedByKey.has(key)) {
      resolvedByKey.set(key, { ...existing, environmentId: envId });
    }
  }

  // Resolve any explicitly requested members (local or on linked machines).
  for (const requested of input.members ?? []) {
    const bot = yield* findBot(scope, requested.bot, requested.machine);
    const key = nukoBotGroupMemberKey(bot.threadId, bot.environmentId);
    if (key === callerKey) continue;
    let avatar: NukoBotGroupMember["avatar"];
    if (bot.environmentId === scope.environmentId) {
      const localShell = yield* threads
        .getThreadShell(bot.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      avatar = localShell?.botConfig?.avatar;
    }
    resolvedByKey.set(key, {
      threadId: bot.threadId,
      environmentId: bot.environmentId,
      name: nukoClip(bot.name, 160),
      ...(avatar === undefined ? {} : { avatar }),
    });
  }

  const allMembers = [...resolvedByKey.values()];
  if (allMembers.length < 2) {
    return yield* failure(
      "invalid_request",
      `Name at least one other Bot in "members" to start group chat "${groupName}".`,
    );
  }

  // Preserve loop guards both for group-woken turns and for explicit replies to a matched wake/steer.
  const effectiveIncoming =
    prior.incoming ??
    (prior.matchedMessageConversation !== null ? prior.matchedMessageConversation.incoming : null);
  // Match @mentions against the Bot's own message before preAction attaches any owner quote.
  const decision = nukoSelectGroupRecipients({
    callerKey,
    members: allMembers,
    message: input.message,
    incoming: effectiveIncoming,
  });
  // Only auto-attach for a single-recipient group post; when the audience extends to multiple
  // members (including passive transcripts), require explicit `includeOwnerMessage: true` opt-in.
  const singleRecipient =
    decision.wake.length === 1 && decision.recordOnly.length === 0 ? decision.wake[0] : undefined;
  const preparedMessage = yield* nukoPrepareBotMessage(input.message, {
    targetBotName: singleRecipient?.name,
    includeOwnerMessage:
      singleRecipient !== undefined
        ? input.includeOwnerMessage
        : input.includeOwnerMessage === true,
  });

  const nowMs = yield* Clock.currentTimeMillis;
  const randInt = yield* Random.nextInt;
  const nonce = input.clientRequestId ?? `${nowMs.toString(36)}-${Math.abs(randInt).toString(36)}`;
  const groupMessageId = `grpmsg_${yield* deliveryHash([callerKey, groupId, nonce])}`;
  // Only an explicit `ifLatestMessageId` holds the post back. A reply in a group-woken turn goes
  // out even if other Bots posted after the waking message, and its result lists what they said.
  const expectedLatestMessageId = input.ifLatestMessageId;
  const sinceMessageId =
    input.ifLatestMessageId === undefined ? prior.latestMessage?.messageId : undefined;
  const idempotencyKey =
    input.clientRequestId === undefined ? undefined : `${callerKey}:${input.clientRequestId}`;
  const priorMemberKeys = new Set(
    effectivePriorMembers.map((member) =>
      nukoBotGroupMemberKey(member.threadId, member.environmentId ?? scope.environmentId),
    ),
  );
  const reusesPriorConversation =
    prior.incoming !== null ||
    storedConversation !== null ||
    (effectivePriorConversationId !== undefined &&
      (input.members === undefined ||
        allMembers.every((member) => {
          const key = nukoBotGroupMemberKey(
            member.threadId,
            member.environmentId ?? scope.environmentId,
          );
          return key === callerKey || priorMemberKeys.has(key);
        })));
  const conversationId = reusesPriorConversation
    ? (effectivePriorConversationId ?? `legacy:${groupId}`)
    : `grp_${yield* deliveryHash([callerKey, groupId, nonce, "conv"])}`;
  const authorityEnvironmentId = reusesPriorConversation
    ? (effectivePriorAuthority ?? scope.environmentId)
    : scope.environmentId;
  const memberKeys = allMembers.map((member) =>
    nukoBotGroupMemberKey(member.threadId, member.environmentId ?? scope.environmentId),
  );
  const remoteAuthority = PeerForwarding.remoteTarget(scope, authorityEnvironmentId);
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  let alreadyCommitted = false;
  let newer: ReadonlyArray<BotChatCasEntry> = [];

  // Commit on the single conversation authority BEFORE any peer delivery so concurrent replies
  // across local and linked machines serialize without holding any lock across network I/O.
  if (remoteAuthority === undefined) {
    if (Option.isSome(casOpt)) {
      const committed = yield* casOpt.value.commitGroupMessage({
        conversationId,
        groupId,
        groupName,
        authorityEnvironmentId,
        callerKey,
        memberKeys,
        members: allMembers,
        expectedLatestMessageId,
        requireMatchOnEmpty: input.ifLatestMessageId !== undefined,
        fallbackEntries: prior.latestMessage === null ? undefined : [prior.latestMessage],
        messageId: groupMessageId,
        senderName: callerMember.name,
        text: preparedMessage,
        createdAt: nowIso,
        idempotencyKey,
        sinceMessageId,
      });
      alreadyCommitted = committed.alreadyCommitted;
      newer = committed.newer ?? [];
    } else if (expectedLatestMessageId !== undefined) {
      const fallbackEntries = prior.latestMessage === null ? [] : [prior.latestMessage];
      const latest = fallbackEntries.at(-1);
      if (
        (latest === undefined && input.ifLatestMessageId !== undefined) ||
        (latest !== undefined && latest.messageId !== expectedLatestMessageId)
      ) {
        return yield* failure(
          "newer_message",
          formatNewerMessageDetail({
            entries: fallbackEntries,
            ifLatestMessageId: expectedLatestMessageId,
            targetLabel: `group chat "${groupName}"`,
            retryTool: "t3_bot_group_message",
          }),
        );
      }
    }
  } else {
    if (Option.isNone(forwarding)) {
      return yield* failure("orchestration_error", "This machine cannot reach linked machines.");
    }
    const commitInput = {
      action: "commit" as const,
      conversationId,
      groupId,
      groupName,
      memberKeys,
      members: allMembers,
      ...(expectedLatestMessageId === undefined ? {} : { expectedLatestMessageId }),
      requireMatchOnEmpty: input.ifLatestMessageId !== undefined,
      messageId: groupMessageId,
      text: preparedMessage,
      ...(input.clientRequestId === undefined ? {} : { idempotencyKey: input.clientRequestId }),
    };
    const peers = forwarding.value;
    const committed = yield* peers
      .call(scope, NukoPeerGroupCasCommit, remoteAuthority, {
        ...commitInput,
        ...(sinceMessageId === undefined ? {} : { sinceMessageId }),
      })
      .pipe(
        // An authority older than `sinceMessageId` commits the post without listing what arrived.
        Effect.catchIf(
          (err) => sinceMessageId !== undefined && err.message.includes("Unknown argument"),
          () => peers.call(scope, NukoPeerGroupCasCommit, remoteAuthority, commitInput),
        ),
        Effect.mapError((err) =>
          isUnknownPeerCasToolError(err)
            ? failure(
                "orchestration_error",
                `The linked machine hosting group chat "${groupName}" does not support compare-and-swap yet; upgrade it or start a new group chat from this machine.`,
              )
            : err,
        ),
      );
    alreadyCommitted = committed.alreadyCommitted;
    newer = committed.newer ?? [];
  }

  const groupMeta: NukoBotGroupMeta = {
    groupId,
    groupName,
    hop: decision.hop,
    recentSpeakers: [...decision.recentSpeakers],
    sender: callerMember,
    members: allMembers,
    messageId: groupMessageId,
    conversationId,
    authorityEnvironmentId,
  };

  // Pre-B2 peers reject unknown top-level arguments on `t3_peer_group_deliver`; retry delivery
  // without the new optional fields once CAS has already committed on the authority.
  const deliverToLinkedPeer = (remoteEnv: EnvironmentId, payload: PeerGroupDeliverInput) =>
    Option.isNone(forwarding)
      ? Effect.fail(failure("orchestration_error", "This machine cannot reach linked machines."))
      : forwarding.value.call(scope, NukoPeerGroupDeliver, remoteEnv, payload).pipe(
          Effect.catch((err) => {
            if (!err.message.includes("Unknown argument")) return Effect.fail(err);
            const {
              messageId: _msgId,
              conversationId: _convId,
              authorityEnvironmentId: _authEnv,
              ...legacyPayload
            } = payload;
            return forwarding.value.call(scope, NukoPeerGroupDeliver, remoteEnv, legacyPayload);
          }),
          Effect.map(({ happened }) => happened),
        );

  const delivered: Array<typeof DeliveredMember.Type> = [];
  const failed: Array<typeof FailedMember.Type> = [];
  let allDeliveriesDefinitivelyFailed = true;

  for (const member of decision.wake) {
    const memberEnv = member.environmentId ?? scope.environmentId;
    const memberKey = nukoBotGroupMemberKey(member.threadId, memberEnv);
    const remoteEnv = PeerForwarding.remoteTarget(scope, memberEnv);
    const deliveryId = yield* deliveryHash([callerKey, groupId, nonce, memberKey]);
    const sendEffect =
      remoteEnv === undefined
        ? hasGroupDeliveryHere(member.threadId, deliveryId).pipe(
            Effect.flatMap((alreadyStored) =>
              alreadyStored
                ? Effect.succeed(NUKO_ALREADY_SENT)
                : sendHere(
                    scope,
                    member.threadId,
                    {
                      message: preparedMessage,
                      mode: choice,
                      clientRequestId: `grp:${deliveryId}`,
                    },
                    { markHandoff: false, nukoBotGroup: { ...groupMeta, deliveryId } },
                  ).pipe(Effect.map(({ sent }) => sent.happened)),
            ),
          )
        : deliverToLinkedPeer(remoteEnv, {
            threadId: member.threadId,
            delivery: "wake",
            deliveryId,
            messageId: groupMessageId,
            conversationId,
            authorityEnvironmentId,
            groupId,
            groupName,
            hop: decision.hop,
            recentSpeakers: [...decision.recentSpeakers],
            members: allMembers,
            text: preparedMessage,
            mode: choice === "steer" ? "auto" : "queue",
          });

    const outcome = yield* sendEffect.pipe(Effect.result);
    if (outcome._tag === "Success") {
      delivered.push({
        bot: member.name,
        threadId: member.threadId,
        environmentId: memberEnv,
        delivery: "woken",
        happened: outcome.success ?? NUKO_OLDER_MACHINE,
      });
    } else {
      if (!isDefinitiveDeliveryFailure(outcome.failure)) {
        allDeliveriesDefinitivelyFailed = false;
      }
      failed.push({
        bot: member.name,
        threadId: member.threadId,
        environmentId: memberEnv,
        reason: outcome.failure.message,
      });
    }
  }

  for (const member of decision.recordOnly) {
    const memberEnv = member.environmentId ?? scope.environmentId;
    const memberKey = nukoBotGroupMemberKey(member.threadId, memberEnv);
    const remoteEnv = PeerForwarding.remoteTarget(scope, memberEnv);
    const deliveryId = yield* deliveryHash([callerKey, groupId, nonce, memberKey]);
    const recordEffect =
      remoteEnv === undefined
        ? recordPassiveHere({
            threadId: member.threadId,
            deliveryId,
            messageId: groupMessageId,
            conversationId,
            authorityEnvironmentId,
            groupId,
            groupName,
            sender: callerMember,
            members: allMembers,
            text: preparedMessage,
          }).pipe(Effect.asVoid)
        : deliverToLinkedPeer(remoteEnv, {
            threadId: member.threadId,
            delivery: "record",
            deliveryId,
            messageId: groupMessageId,
            conversationId,
            authorityEnvironmentId,
            groupId,
            groupName,
            hop: decision.hop,
            recentSpeakers: [...decision.recentSpeakers],
            members: allMembers,
            text: preparedMessage,
          });

    const outcome = yield* recordEffect.pipe(Effect.result);
    if (outcome._tag === "Success") {
      delivered.push({
        bot: member.name,
        threadId: member.threadId,
        environmentId: memberEnv,
        delivery: "recorded",
        happened: NUKO_ONLY_RECORDED,
      });
    } else {
      if (!isDefinitiveDeliveryFailure(outcome.failure)) {
        allDeliveriesDefinitivelyFailed = false;
      }
      failed.push({
        bot: member.name,
        threadId: member.threadId,
        environmentId: memberEnv,
        reason: outcome.failure.message,
      });
    }
  }

  // Only roll back once every active attempt definitively failed with zero deliveries; otherwise
  // confirm delivery/unknown-outcome when a clientRequestId could overlap with another retry.
  const shouldRollback =
    delivered.length === 0 && failed.length > 0 && allDeliveriesDefinitivelyFailed;
  if (shouldRollback) {
    if (remoteAuthority === undefined && Option.isSome(casOpt)) {
      yield* casOpt.value.rollbackIfLatest(conversationId, groupMessageId, callerKey);
    } else if (remoteAuthority !== undefined && Option.isSome(forwarding)) {
      yield* forwarding.value
        .call(scope, NukoPeerGroupCasCommit, remoteAuthority, {
          action: "rollback",
          conversationId,
          groupId,
          groupName,
          memberKeys,
          requireMatchOnEmpty: false,
          messageId: groupMessageId,
          text: "",
        })
        .pipe(Effect.ignore);
    }
  } else if (input.clientRequestId !== undefined || alreadyCommitted) {
    if (remoteAuthority === undefined && Option.isSome(casOpt)) {
      yield* casOpt.value.confirmAttempt(conversationId, groupMessageId, callerKey);
    } else if (remoteAuthority !== undefined && Option.isSome(forwarding)) {
      yield* forwarding.value
        .call(scope, NukoPeerGroupCasCommit, remoteAuthority, {
          action: "confirm",
          conversationId,
          groupId,
          groupName,
          memberKeys,
          requireMatchOnEmpty: false,
          messageId: groupMessageId,
          text: "",
        })
        .pipe(Effect.ignore);
    }
  }

  const nukoChat: NukoBotChatEvent | undefined =
    delivered.length === 0
      ? undefined
      : {
          kind: "group_message",
          groupId,
          groupName: nukoClip(groupName, 300),
          members: allMembers,
          text: nukoClip(preparedMessage, 4_000),
        };

  return {
    groupId,
    groupName,
    messageId: groupMessageId,
    hop: decision.hop,
    capReached: decision.capReached,
    delivered,
    ...(failed.length === 0 ? {} : { failed }),
    ...(newer.length === 0 ? {} : { newer: formatNewerEntries(newer, newer.length) }),
    ...(nukoChat === undefined ? {} : { nukoChat }),
  };
});

export const nukoBotGroupMessageHandler = McpToolAccess.actsAsCaller(nukoSendGroupMessage);

export const nukoPeerGroupDeliverHandler = McpToolAccess.writesThreads(
  (input: PeerGroupDeliverInput) => [input.threadId],
  deliverFromLinkedPeer,
);

export const nukoPeerGroupCasCommitHandler = McpToolAccess.writes(commitGroupCasFromLinkedPeer, {
  linkedCallers: "allowed",
});
