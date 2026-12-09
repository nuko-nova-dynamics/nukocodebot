import {
  CommandId,
  EnvironmentId,
  NukoBotGroupMember,
  NukoBotGroupMeta,
  NukoChatOutputFields,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendInput,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
  nukoBotGroupId,
  nukoBotGroupMemberKey,
  nukoIsBot,
  nukoNormalizeGroupName,
  nukoSelectGroupRecipients,
  type NukoBotChatEvent,
  type NukoGroupIncomingContext,
  type RunId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../bots/BotService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { nukoClip } from "./botChat/clip.ts";
import { findBot, sendHere } from "./botMessage.ts";
import { nukoPrepareBotMessage } from "./constitution/preAction.ts";
import { mcpFailure } from "./mcpHelpers.ts";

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
    "Start or post to a named group chat between Bots (local or across linked machines). Every member sees the transcript in a single compact pill in their chat. On a fresh post, every other member is woken. When replying inside a group-woken turn, the Bot that just spoke (and prior speakers in the chain) are not re-woken unless addressed with @BotName; they still receive the message in their transcript. Omit `members` when replying to keep the group's existing members.",
  parameters: Schema.Struct({
    group: TrimmedNonEmptyString.annotate({
      description: 'The group chat name, e.g. "Life chat" (single line, at most 120 characters).',
    }),
    members: Schema.optional(Schema.Array(GroupMemberTarget)).annotate({
      description:
        "Other member Bots (required when starting a new group; optional when replying into a group that woke this turn).",
    }),
    message: SendFields.message,
    mode: Schema.optional(Schema.Literals(["auto", "queue"])),
    clientRequestId: SendFields.clientRequestId,
  }),
  success: Schema.Struct({
    groupId: Schema.String,
    groupName: Schema.String,
    hop: Schema.Number,
    capReached: Schema.Boolean,
    delivered: Schema.Array(DeliveredMember),
    failed: Schema.optional(Schema.Array(FailedMember)),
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
  }),
})
  .annotate(Tool.Title, "Deliver Bot group message")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

type GroupSendInput = typeof NukoBotGroupMessage.parametersSchema.Type;
type PeerGroupDeliverInput = typeof NukoPeerGroupDeliver.parametersSchema.Type;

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

const readIncomingGroupContext = Effect.fn("Nuko.readIncomingGroupContext")(function* (
  callerThreadId: ThreadId,
  callerRunId: RunId | null,
  homeEnvironmentId: EnvironmentId,
  groupId: string,
) {
  const threads = yield* Threads.ThreadManagementService;
  const fallbackRecords = () => ({
    turnItems: [] as ReadonlyArray<OrchestrationV2TurnItem>,
    runs: [] as ReadonlyArray<OrchestrationV2Run>,
  });
  const records = yield* threads
    .getThreadRecords(callerThreadId, ["turnItems", "runs"])
    .pipe(Effect.orElseSucceed(fallbackRecords));

  // Inherit the latest known roster for this group (even across turns or passive updates), while
  // scoping the loop-guard context to the caller's run and its continuation ancestors.
  let priorMembers: ReadonlyArray<NukoBotGroupMember> = [];
  for (let i = records.turnItems.length - 1; i >= 0; i--) {
    const item = records.turnItems[i]!;
    if (item.type === "user_message" && item.nukoBotGroup?.groupId === groupId) {
      priorMembers = item.nukoBotGroup.members;
      break;
    }
    if (
      item.type === "notification" &&
      item.source?.kind === "nuko_bot_group" &&
      item.source.groupId === groupId
    ) {
      priorMembers = item.source.members;
      break;
    }
  }

  if (callerRunId === null) {
    return {
      incoming: null as NukoGroupIncomingContext | null,
      members: priorMembers,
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

  const runGroupItems = records.turnItems.filter(
    (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
      item.type === "user_message" &&
      item.runId !== null &&
      relevantRunIds.has(item.runId) &&
      item.nukoBotGroup?.groupId === groupId,
  );
  if (runGroupItems.length === 0) {
    return {
      incoming: null as NukoGroupIncomingContext | null,
      members: priorMembers,
    };
  }

  // Merge across every group message in this run chain (initial wake + any steers): take max hop
  // and the union of all speakers so a late steer or continuation never weakens the loop guard.
  let maxHop = 0;
  let lastSpeakerKey = "";
  const recentSet = new Set<string>();
  const latestMembers = runGroupItems.at(-1)!.nukoBotGroup!.members;
  for (const item of runGroupItems) {
    const meta = item.nukoBotGroup!;
    if (meta.hop > maxHop) maxHop = meta.hop;
    const senderKey =
      item.linkedSender !== undefined
        ? nukoBotGroupMemberKey(item.linkedSender.threadId, item.linkedSender.environmentId)
        : item.senderThreadId !== undefined
          ? nukoBotGroupMemberKey(item.senderThreadId, homeEnvironmentId)
          : nukoBotGroupMemberKey(
              meta.sender.threadId,
              meta.sender.environmentId ?? homeEnvironmentId,
            );
    lastSpeakerKey = senderKey;
    recentSet.add(senderKey);
    for (const speaker of meta.recentSpeakers) recentSet.add(speaker);
  }

  return {
    incoming: {
      lastSpeakerKey,
      hop: maxHop,
      recentSpeakers: [...recentSet],
    },
    members: priorMembers.length > 0 ? priorMembers : latestMembers,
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

const recordPassiveHere = Effect.fn("Nuko.recordPassiveGroupMessage")(function* (input: {
  readonly threadId: ThreadId;
  readonly deliveryId: string;
  readonly groupId: string;
  readonly groupName: string;
  readonly sender: NukoBotGroupMember;
  readonly members: ReadonlyArray<NukoBotGroupMember>;
  readonly text: string;
}) {
  yield* assertLiveTargetBot(input.threadId);
  const threads = yield* Threads.ThreadManagementService;
  const turnItemId = TurnItemId.make(`nuko-group:${input.deliveryId}`);
  // Deduplicate retries that flipped from wake (active or queued) to passive record under the same clientRequestId.
  const fallbackExisting = () => ({
    turnItems: [] as ReadonlyArray<OrchestrationV2TurnItem>,
    messages: [] as ReadonlyArray<{ readonly nukoBotGroup?: NukoBotGroupMeta }>,
  });
  const existing = yield* threads
    .getThreadRecords(input.threadId, ["turnItems", "messages"])
    .pipe(Effect.orElseSucceed(fallbackExisting));
  const alreadyDelivered =
    existing.turnItems.some(
      (item) =>
        item.id === turnItemId ||
        (item.type === "user_message" && item.nukoBotGroup?.deliveryId === input.deliveryId),
    ) || existing.messages.some((message) => message.nukoBotGroup?.deliveryId === input.deliveryId);
  if (alreadyDelivered) {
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
  };
  const service = yield* OrchestratorMcpService.OrchestratorMcpService;
  yield* service.sendToThread(
    scope,
    {
      threadId: input.threadId,
      message: input.text,
      mode: input.mode ?? "auto",
      clientRequestId: `grp:${input.deliveryId}`,
    },
    { nukoBotGroup: meta },
  );
  return { delivered: true as const };
});

export const nukoSendGroupMessage = Effect.fn("Nuko.sendGroupMessage")(function* (
  input: GroupSendInput,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const callerThread = scope.thread;
  if (callerThread === undefined || callerThread.bot !== true || callerThread.subagent === true) {
    return yield* failure("capability_denied", "Only a Bot can post to a Bot group chat.");
  }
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

  const prior = yield* readIncomingGroupContext(
    callerShell.id,
    callerRunId,
    scope.environmentId,
    groupId,
  );
  const resolvedByKey = new Map<string, NukoBotGroupMember>();
  resolvedByKey.set(callerKey, callerMember);

  // Inherit existing group members when replying into a known group.
  for (const existing of prior.members) {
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

  const preparedMessage = yield* nukoPrepareBotMessage(input.message);
  // Match @mentions against the Bot's own message before preAction attaches any owner quote.
  const decision = nukoSelectGroupRecipients({
    callerKey,
    members: allMembers,
    message: input.message,
    incoming: prior.incoming,
  });

  const groupMeta: NukoBotGroupMeta = {
    groupId,
    groupName,
    hop: decision.hop,
    recentSpeakers: [...decision.recentSpeakers],
    sender: callerMember,
    members: allMembers,
  };

  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const nowMs = yield* Clock.currentTimeMillis;
  const randInt = yield* Random.nextInt;
  const nonce = input.clientRequestId ?? `${nowMs.toString(36)}-${Math.abs(randInt).toString(36)}`;
  const delivered: Array<typeof DeliveredMember.Type> = [];
  const failed: Array<typeof FailedMember.Type> = [];

  for (const member of decision.wake) {
    const memberEnv = member.environmentId ?? scope.environmentId;
    const memberKey = nukoBotGroupMemberKey(member.threadId, memberEnv);
    const remoteEnv = PeerForwarding.remoteTarget(scope, memberEnv);
    const deliveryId = yield* deliveryHash([callerKey, groupId, nonce, memberKey]);
    const sendEffect =
      remoteEnv === undefined
        ? sendHere(
            scope,
            member.threadId,
            {
              message: preparedMessage,
              mode: input.mode,
              clientRequestId: `grp:${deliveryId}`,
            },
            { markHandoff: false, nukoBotGroup: { ...groupMeta, deliveryId } },
          ).pipe(Effect.asVoid)
        : Option.isNone(forwarding)
          ? Effect.fail(
              failure("orchestration_error", "This machine cannot reach linked machines."),
            )
          : forwarding.value
              .call(scope, NukoPeerGroupDeliver, remoteEnv, {
                threadId: member.threadId,
                delivery: "wake",
                deliveryId,
                groupId,
                groupName,
                hop: decision.hop,
                recentSpeakers: [...decision.recentSpeakers],
                members: allMembers,
                text: preparedMessage,
                mode: input.mode ?? "auto",
              })
              .pipe(Effect.asVoid);

    const outcome = yield* sendEffect.pipe(Effect.result);
    if (outcome._tag === "Success") {
      delivered.push({
        bot: member.name,
        threadId: member.threadId,
        environmentId: memberEnv,
        delivery: "woken",
      });
    } else {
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
            groupId,
            groupName,
            sender: callerMember,
            members: allMembers,
            text: preparedMessage,
          }).pipe(Effect.asVoid)
        : Option.isNone(forwarding)
          ? Effect.fail(
              failure("orchestration_error", "This machine cannot reach linked machines."),
            )
          : forwarding.value
              .call(scope, NukoPeerGroupDeliver, remoteEnv, {
                threadId: member.threadId,
                delivery: "record",
                deliveryId,
                groupId,
                groupName,
                hop: decision.hop,
                recentSpeakers: [...decision.recentSpeakers],
                members: allMembers,
                text: preparedMessage,
              })
              .pipe(Effect.asVoid);

    const outcome = yield* recordEffect.pipe(Effect.result);
    if (outcome._tag === "Success") {
      delivered.push({
        bot: member.name,
        threadId: member.threadId,
        environmentId: memberEnv,
        delivery: "recorded",
      });
    } else {
      failed.push({
        bot: member.name,
        threadId: member.threadId,
        environmentId: memberEnv,
        reason: outcome.failure.message,
      });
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
    hop: decision.hop,
    capReached: decision.capReached,
    delivered,
    ...(failed.length === 0 ? {} : { failed }),
    ...(nukoChat === undefined ? {} : { nukoChat }),
  };
});

export const nukoBotGroupMessageHandler = McpToolAccess.actsAsCaller(nukoSendGroupMessage);

export const nukoPeerGroupDeliverHandler = McpToolAccess.writesThreads(
  (input: PeerGroupDeliverInput) => [input.threadId],
  deliverFromLinkedPeer,
);
