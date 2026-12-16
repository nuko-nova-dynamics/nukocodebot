import {
  EnvironmentId,
  MessageId,
  type NukoBotExchangeRequest,
  type NukoBotGroupMeta,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadSendResult,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  nukoIsBot,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../bots/BotService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import { interactionModeRank, runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import { assertSameLink } from "../mcp/linkOrigin.ts";
import {
  assertLiveCaller,
  assertTargetWithinLimits,
  loadCaller,
  unavailable,
} from "../mcp/threadAccess.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { enabledForThreadOrLinked, mcpFailure } from "./mcpHelpers.ts";
import { nukoMarkHandoff, nukoMarkLinkedHandoff } from "./botChat/handoff.ts";
import {
  enqueueBotRelayMessage,
  type InboundPeerBotEntry,
  isAuthorizedRelayWorker,
  listInboundPeerBots,
} from "./botRelay.ts";
import { nukoLinkedBot } from "./botTurnNote.ts";
import { nukoPrepareBotMessage } from "./constitution/preAction.ts";
import { RsiService } from "./rsi/RsiService.ts";
import { ownerWords } from "./owner.ts";

export const BotEntry = Schema.Struct({
  name: Schema.String,
  threadId: ThreadId,
  environmentId: EnvironmentId,
  machine: Schema.String,
});
export type BotEntry = typeof BotEntry.Type;

const Unreachable = Schema.Struct({
  environmentId: EnvironmentId,
  machine: Schema.String,
  reason: Schema.String,
});
type Unreachable = typeof Unreachable.Type;

const ListResult = Schema.Struct({
  bots: Schema.Array(BotEntry),
  unreachable: Schema.optional(Schema.Array(Unreachable)),
});

const enabledHere = enabledForThreadOrLinked;

export const NukoBotList = Tool.make("t3_bot_list", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, BotService.BotService],
  description:
    "List the user's other Bots by name, on this machine and on every linked machine that answers. Message one with t3_bot_message.",
  success: ListResult,
})
  .annotate(Tool.Title, "List the user's Bots")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, enabledHere);

const SendFields = OrchestratorMcpThreadSendInput.fields;

// t3_thread_send as the other machine runs it. Importing the orchestrator toolkit here would make
// an import cycle through the Bot toolkit.
const ForwardedThreadSend = Tool.make("t3_thread_send", {
  parameters: OrchestratorMcpThreadSendInput,
  success: OrchestratorMcpThreadSendResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

export const NukoBotMessage = Tool.make("t3_bot_message", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    Threads.ThreadManagementService,
    BotService.BotService,
    OrchestratorMcpService.OrchestratorMcpService,
  ],
  description:
    "Message any of the user's Bots by its name, on this machine or a linked one. It arrives as a message from this thread, never as the user's. The Bot's answer comes back to this thread as a message, so end your turn instead of waiting. `machine` (a machine's name or environmentId) picks one when two Bots share a name. Pass `ifLatestMessageId` to send only if that message is still the latest in the target Bot's thread; if another message arrived first, nothing is sent and the call fails with code `newer_message` showing what arrived so you can decide whether to reply.",
  parameters: Schema.Struct({
    bot: TrimmedNonEmptyString.annotate({
      description: "The Bot's name, as t3_bot_list shows it.",
    }),
    message: SendFields.message,
    machine: Schema.optional(TrimmedNonEmptyString),
    mode: Schema.optional(Schema.Literals(["auto", "queue", "steer"])).annotate({
      description:
        "`steer` puts the message into the Bot's running turn, read at its next tool call, ahead of messages queued there; an idle Bot starts a turn with it. Use it for an urgent correction, to make the Bot stop or change course, or for a reply it is blocked on. A steer never answers the Bot's pending approval or question: while the Bot waits on the user's answer to a question, nothing is sent and the call fails with `thread_not_sendable`. `queue` waits until the Bot's current turn ends; use it for anything that can wait. `auto` (default) joins a running turn when it can and otherwise queues, for example behind your own earlier queued message to that Bot.",
    }),
    ifLatestMessageId: Schema.optional(TrimmedNonEmptyString).annotate({
      description:
        "Compare-and-swap precondition: send only if this messageId is still the latest message in the target Bot's thread. On a race, nothing is sent and the call fails with code 'newer_message' containing the newer message(s).",
    }),
    includeOwnerMessage: Schema.optional(Schema.Boolean).annotate({
      description:
        "Set true when forwarding or handing off the owner's current message (attaches their attested verbatim quote even across paraphrases or languages); set false to suppress it for unrelated messages.",
    }),
    exchangeId: Schema.optional(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    ).annotate({
      description:
        "An exchange groups a Bot-to-Bot back-and-forth. Pass the same exchangeId on later messages in it so the other Bot can answer per exchange and the exchange stops at its turn cap.",
    }),
    inReplyToMessageId: Schema.optional(TrimmedNonEmptyString).annotate({
      description:
        "The messageId of the Bot message this replies to. With exchangeId omitted, reuses that message's exchange when it is on that Bot's thread.",
    }),
    maxTurns: Schema.optional(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(2), Schema.isLessThanOrEqualTo(100)),
    ).annotate({
      description:
        "Cap on turns in this exchange, default 4. At the cap the Bot stops automatic wakes and asks both Bots to summarize for the owner.",
    }),
    clientRequestId: SendFields.clientRequestId,
  }),
  success: Schema.Struct({
    ...OrchestratorMcpThreadSendResult.fields,
    bot: Schema.String,
    environmentId: EnvironmentId,
    /** When the answer may not come back here by itself, where to read it. */
    note: Schema.optional(Schema.String),
  }),
})
  .annotate(Tool.Title, "Message a Bot by name")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  mcpFailure(message, code);

/** No thread has this id, so a call from outside any thread leaves out no Bot. */
const NO_THREAD = ThreadId.make("nuko:no-calling-thread");

/** The Bots on this server other than the caller, as one machine's part of a roster. */
const localBots = Effect.fn("Nuko.localBots")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  // The machine's name is only a label, so the tool needs no environment service to run.
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const machine = Option.isNone(environment)
    ? scope.environmentId
    : (yield* environment.value.getDescriptor).label;
  const roster = yield* bots.otherBots(scope.thread?.threadId ?? NO_THREAD);
  return roster.map((bot): BotEntry => ({
    name: bot.name,
    threadId: bot.threadId,
    environmentId: scope.environmentId,
    machine,
  }));
});

/** A slow or old peer must not hold the call up; it is reported as unreachable. */
const PEER_LIST_TIMEOUT = "8 seconds";

const linkedBots = Effect.fn("Nuko.linkedBots")(function* (
  scope: McpInvocationContext.McpInvocationScope,
) {
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  // A forwarded call lists only its own machine; a link's work never uses this machine's links.
  if (
    Option.isNone(forwarding) ||
    scope.client?.linked === true ||
    scope.linkedEnvironments === false
  )
    return {
      bots: [] as Array<BotEntry>,
      unreachable: [] as Array<Unreachable>,
      reachableEnvironments: new Set<EnvironmentId>(),
    };
  const listed = yield* forwarding.value.links(scope).pipe(Effect.option);
  if (Option.isNone(listed))
    return {
      bots: [] as Array<BotEntry>,
      unreachable: [] as Array<Unreachable>,
      reachableEnvironments: new Set<EnvironmentId>(),
    };
  const results = yield* Effect.forEach(
    listed.value.links,
    (link) =>
      forwarding.value.call(scope, NukoBotList, link.environmentId, {}).pipe(
        Effect.timeoutOrElse({
          duration: PEER_LIST_TIMEOUT,
          orElse: () => Effect.fail(failure("orchestration_error", "It did not answer in time.")),
        }),
        Effect.map((result: typeof ListResult.Type) => ({
          bots: result.bots.map((bot) => ({ ...bot, machine: link.label })),
          unreachable: [] as Array<Unreachable>,
          reachableEnvironmentId: link.environmentId as EnvironmentId | undefined,
        })),
        Effect.catch((error: OrchestratorMcpFailure) =>
          Effect.succeed({
            bots: [] as Array<BotEntry>,
            unreachable: [
              { environmentId: link.environmentId, machine: link.label, reason: error.message },
            ],
            reachableEnvironmentId: undefined as EnvironmentId | undefined,
          }),
        ),
      ),
    { concurrency: 4 },
  );
  return {
    bots: results.flatMap((result) => result.bots),
    unreachable: results.flatMap((result) => result.unreachable),
    reachableEnvironments: new Set(
      results.flatMap((result) =>
        result.reachableEnvironmentId === undefined ? [] : [result.reachableEnvironmentId],
      ),
    ),
  };
});

const canUseInboundRelay = Effect.fn("Nuko.canUseInboundRelay")(function* (
  caller: OrchestrationV2ThreadShell,
) {
  if (caller.linkOrigin === undefined || nukoIsBot(caller, true)) return false;
  return yield* isAuthorizedRelayWorker(caller.linkOrigin.sessionId, caller.id).pipe(
    Effect.orElseSucceed(() => false),
  );
});

/**
 * Bots on the inbound linked machine that launched this worker, when no reachable outbound link
 * points back to it. Scoped strictly to the caller's own `linkOrigin.sessionId` so unrelated
 * threads or Bots on this machine cannot use another machine's one-way link.
 */
const inboundPeerBots = Effect.fn("Nuko.inboundPeerBots")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  reachableOutbound: ReadonlySet<EnvironmentId>,
) {
  if (
    scope.thread === undefined ||
    scope.client?.linked === true ||
    scope.linkedEnvironments === false
  ) {
    return [] as ReadonlyArray<InboundPeerBotEntry>;
  }
  const threadsOpt = yield* Effect.serviceOption(Threads.ThreadManagementService);
  if (Option.isNone(threadsOpt)) return [] as ReadonlyArray<InboundPeerBotEntry>;
  const caller = yield* threadsOpt.value
    .getThreadShell(scope.thread.threadId)
    .pipe(Effect.orElseSucceed(() => null));
  if (caller === null || caller.linkOrigin === undefined || !(yield* canUseInboundRelay(caller))) {
    return [] as ReadonlyArray<InboundPeerBotEntry>;
  }
  const excludeEnvironments = new Set<EnvironmentId>([scope.environmentId, ...reachableOutbound]);
  return yield* listInboundPeerBots({
    sessionId: caller.linkOrigin.sessionId,
    excludeEnvironments,
  }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<InboundPeerBotEntry>));
});

const toBotEntry = (entry: InboundPeerBotEntry): BotEntry => ({
  name: entry.name,
  threadId: entry.threadId,
  environmentId: entry.environmentId,
  machine: entry.machine,
});

export const nukoListBots = Effect.fn("Nuko.listBots")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const here = yield* localBots();
  const there = yield* linkedBots(scope);
  const inbound = yield* inboundPeerBots(scope, there.reachableEnvironments);
  return {
    bots: [...here, ...there.bots, ...inbound.map(toBotEntry)],
    ...(there.unreachable.length === 0 ? {} : { unreachable: there.unreachable }),
  };
});

export const nukoBotListHandler = McpToolAccess.reads(() => nukoListBots());

const normalName = (name: string) => name.trim().replace(/^@/u, "").trim().toLowerCase();

const onMachine = (machine: string | undefined) => (bot: BotEntry) =>
  machine === undefined ||
  bot.environmentId === machine ||
  bot.machine.toLowerCase() === machine.toLowerCase();

const named = (roster: ReadonlyArray<BotEntry>, name: string, machine: string | undefined) =>
  roster.filter((bot) => normalName(bot.name) === normalName(name) && onMachine(machine)(bot));

const describe = (roster: ReadonlyArray<BotEntry>) =>
  roster.length === 0
    ? "none"
    : roster
        .map((bot) => `${bot.name} (on ${bot.machine}, environmentId ${bot.environmentId})`)
        .join("; ");

type ResolvedBot =
  | { readonly bot: BotEntry; readonly via: "local" | "linked" }
  | { readonly bot: BotEntry; readonly via: "relay"; readonly relay: InboundPeerBotEntry };

const findBotWithRoute = Effect.fn("Nuko.findBotWithRoute")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  machine: string | undefined,
  includeRelay: boolean,
) {
  const here = yield* localBots();
  const local = named(here, name, machine);
  if (local.length === 1) return { bot: local[0]!, via: "local" as const };
  if (local.length > 1) {
    return yield* failure(
      "invalid_request",
      `Several Bots are named "${name}": ${describe(local)}. Call again with machine set to the one you mean.`,
    );
  }
  const there = yield* linkedBots(scope);
  const inbound = includeRelay ? yield* inboundPeerBots(scope, there.reachableEnvironments) : [];
  const remote: ReadonlyArray<ResolvedBot> = [
    ...there.bots.map((bot): ResolvedBot => ({ bot, via: "linked" })),
    ...inbound.map((relay): ResolvedBot => ({ bot: toBotEntry(relay), via: "relay", relay })),
  ];
  const matches = remote.filter(
    ({ bot }) => normalName(bot.name) === normalName(name) && onMachine(machine)(bot),
  );
  if (matches.length === 1) return matches[0]!;
  const unreachable =
    there.unreachable.length === 0
      ? ""
      : ` Could not ask: ${there.unreachable.map((entry) => `${entry.machine} (${entry.reason})`).join("; ")}.`;
  if (matches.length > 1)
    return yield* failure(
      "invalid_request",
      `Several Bots are named "${name}": ${describe(matches.map((entry) => entry.bot))}. Call again with machine set to the one you mean.`,
    );
  return yield* failure(
    "thread_not_found",
    `No Bot named "${name}"${machine === undefined ? "" : ` on ${machine}`}. The user's Bots: ${describe([...here, ...there.bots, ...inbound.map(toBotEntry)])}.${unreachable}`,
  );
});

/**
 * The Bot a name means: this machine's first, then the linked machines'. The other machines are
 * asked only when this one has no such Bot, or the caller named another machine.
 */
export const findBot = Effect.fn("Nuko.findBot")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  machine: string | undefined,
) {
  return (yield* findBotWithRoute(scope, name, machine, false)).bot;
});

type SendInput = typeof NukoBotMessage.parametersSchema.Type;
type SendMode = NonNullable<SendInput["mode"]>;

/** t3_thread_send's refusal of a steer to a thread with no running turn, on any machine's version. */
const NO_RUNNING_TURN = /has no running turn that can be steered/u;

const isMcpFailure = Schema.is(OrchestratorMcpFailure);

const foundNoRunningTurn = (error: unknown) =>
  isMcpFailure(error) &&
  error.code === "thread_not_sendable" &&
  NO_RUNNING_TURN.test(error.message);

/**
 * Sends in the mode asked. A steer to an idle Bot is sent again as `queue`, which starts its turn
 * and, unlike `auto`, never stops one that started meanwhile; nothing was dispatched by the refused
 * steer, so the retry reuses the same request id.
 */
const steerOrStart = <A, E, R>(
  mode: SendMode | undefined,
  send: (mode: SendMode) => Effect.Effect<A, E, R>,
) =>
  mode === "steer"
    ? send("steer").pipe(Effect.catchIf(foundNoRunningTurn, () => send("queue")))
    : send(mode ?? "auto");

/** As t3_thread_send checks a send here: modes, the link fence, and modes again under the lock. */
export const sendHere = Effect.fn("Nuko.botMessageHere")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  threadId: ThreadId,
  input: Pick<
    SendInput,
    | "message"
    | "mode"
    | "clientRequestId"
    | "ifLatestMessageId"
    | "exchangeId"
    | "inReplyToMessageId"
    | "maxTurns"
  >,
  options?: {
    readonly markHandoff?: boolean | undefined;
    readonly nukoBotGroup?: NukoBotGroupMeta | undefined;
    readonly nukoBotExchange?: NukoBotExchangeRequest | undefined;
  },
) {
  const caller = yield* loadCaller();
  const threads = yield* Threads.ThreadManagementService;
  const target = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
  if (target === null || target.deletedAt !== null)
    return yield* failure("thread_not_found", `The Bot's thread ${threadId} was not found.`);
  yield* assertTargetWithinLimits(caller.limits, target);
  yield* assertSameLink(caller, target);
  const service = yield* OrchestratorMcpService.OrchestratorMcpService;
  const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
  const send = { threadId, message: input.message, mode: input.mode ?? "auto" } as const;
  const sent = yield* steerOrStart(input.mode, (mode) =>
    service.sendToThread(
      scope,
      {
        ...send,
        mode,
        ...(input.ifLatestMessageId === undefined
          ? {}
          : { ifLatestMessageId: input.ifLatestMessageId }),
        ...(input.clientRequestId === undefined ? {} : { clientRequestId: input.clientRequestId }),
      },
      options?.nukoBotGroup === undefined && options?.nukoBotExchange === undefined
        ? undefined
        : {
            ...(options.nukoBotGroup === undefined ? {} : { nukoBotGroup: options.nukoBotGroup }),
            ...(options.nukoBotExchange === undefined
              ? {}
              : { nukoBotExchange: options.nukoBotExchange }),
          },
    ),
  ).pipe(
    Effect.provideService(DispatchModeLimit, { ...caller.limits, refused }),
    Effect.catch((error) =>
      Effect.flatMap(Ref.get(refused), (refusal) =>
        Effect.fail(
          refusal === undefined
            ? error
            : failure(
                refusal.mode === "runtime"
                  ? "runtime_mode_escalation_denied"
                  : "interaction_mode_escalation_denied",
                `${target.title} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this thread's. Its user changed it while this call ran.`,
              ),
        ),
      ),
    ),
  );
  const broader =
    runtimeModeRank(caller.limits.runtimeMode) > runtimeModeRank(target.runtimeMode) ||
    interactionModeRank(caller.limits.interactionMode) >
      interactionModeRank(target.interactionMode);
  const marked = options?.markHandoff === false ? sent : yield* nukoMarkHandoff(send, sent);
  return { sent: marked, broader };
});

/** t3_bot_message after its caller checks: finds the Bot, then sends as t3_thread_send would. */
export const nukoSendToBot = Effect.fn("Nuko.sendToBot")(function* (input: SendInput) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const found = yield* findBotWithRoute(scope, input.bot, input.machine, true);
  const { bot } = found;
  const rsiOpt = yield* Effect.serviceOption(RsiService);
  const callerThreadId = scope.thread?.threadId;
  if (Option.isSome(rsiOpt) && callerThreadId !== undefined && callerThreadId !== bot.threadId) {
    const pingPong = yield* rsiOpt.value.checkBotPingPong(callerThreadId, bot.threadId);
    if (!pingPong.allowed) {
      return yield* failure(
        "invalid_request",
        pingPong.reason ??
          `Bot-to-Bot message rate limit reached; wait or ask ${ownerWords().name}.`,
      );
    }
  }
  const message = yield* nukoPrepareBotMessage(input.message, {
    targetBotName: bot.name,
    includeOwnerMessage: input.includeOwnerMessage,
  });
  const target = PeerForwarding.remoteTarget(scope, bot.environmentId);
  const read = `read ${bot.name}'s answer with t3_thread_read, threadId ${bot.threadId}`;
  const exchange: NukoBotExchangeRequest = {
    ...(input.exchangeId === undefined ? {} : { exchangeId: input.exchangeId }),
    ...(input.inReplyToMessageId === undefined
      ? {}
      : { inReplyToMessageId: MessageId.make(input.inReplyToMessageId) }),
    ...(input.maxTurns === undefined ? {} : { maxTurns: input.maxTurns }),
  };
  if (found.via === "local" || target === undefined) {
    const { sent, broader } = yield* sendHere(
      scope,
      bot.threadId,
      { ...input, message },
      {
        nukoBotExchange: exchange,
      },
    );
    return {
      ...sent,
      bot: bot.name,
      environmentId: bot.environmentId,
      // A Bot's answer never starts a turn above its own modes, so this thread is not sent it.
      ...(broader
        ? { note: `${bot.name} runs in narrower modes than this thread, so ${read}.` }
        : {}),
    };
  }
  if (found.via === "relay") {
    const caller = yield* loadCaller();
    yield* assertLiveCaller(caller);
    if (
      caller.caller === undefined ||
      caller.caller.linkOrigin?.sessionId !== found.relay.sessionId ||
      !(yield* canUseInboundRelay(caller.caller))
    ) {
      return yield* failure(
        "capability_denied",
        `Only threads started from ${bot.machine}'s active link can reach ${bot.name} without a link back.`,
      );
    }
    // Fail fast on mode escalation instead of queueing a message that home will reject.
    yield* assertTargetWithinLimits(caller.limits, {
      id: bot.threadId,
      runtimeMode: found.relay.runtimeMode,
      interactionMode: found.relay.interactionMode,
    });
    const botMeta = nukoLinkedBot(caller.caller);
    const queued = yield* enqueueBotRelayMessage({
      peerEnvironmentId: bot.environmentId,
      sessionId: found.relay.sessionId,
      machine: bot.machine,
      botThreadId: bot.threadId,
      botName: bot.name,
      senderThreadId: caller.caller.id,
      senderTitle: caller.caller.title,
      senderRuntimeMode: caller.limits.runtimeMode,
      senderInteractionMode: caller.limits.interactionMode,
      ...(botMeta.nukoBot === undefined ? {} : { senderBot: botMeta.nukoBot }),
      message,
      // The other machine pulls a relayed steer later, so it waits for any turn running then.
      mode: input.mode === "steer" ? "queue" : (input.mode ?? "auto"),
      requestNamespace: scope.requestNamespace,
      ...(input.clientRequestId === undefined ? {} : { clientRequestId: input.clientRequestId }),
    });
    const sent = {
      threadId: bot.threadId,
      link: formatThreadLink(
        { environmentId: bot.environmentId, threadId: bot.threadId },
        bot.name,
      ),
      messageId: MessageId.make(`relay:${queued.id}`),
      runId: RunId.make(`relay:${queued.id}`),
      status: "queued" as const,
      delivery: "queued" as const,
    };
    const marked = yield* nukoMarkLinkedHandoff(
      { message, name: bot.name, environmentId: bot.environmentId },
      sent,
    );
    return {
      ...marked,
      bot: bot.name,
      environmentId: bot.environmentId,
      note: `${bot.name} is on ${bot.machine}. Your message is queued for ${bot.machine} to pick up over its link.${input.mode === "steer" ? ` It cannot steer from here: ${bot.name} reads it after its current turn, or at once if idle.` : ""}`,
    };
  }
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  if (Option.isNone(forwarding))
    return yield* failure("orchestration_error", "This machine cannot reach linked machines.");
  // The other machine checks the send (including any ifLatestMessageId CAS precondition) as any
  // t3_thread_send from here: under the target thread's own dispatch lock.
  const sent = yield* steerOrStart(input.mode, (mode) =>
    forwarding.value.call(scope, ForwardedThreadSend, target, {
      threadId: bot.threadId,
      message,
      mode,
      ...(input.ifLatestMessageId === undefined
        ? {}
        : { ifLatestMessageId: input.ifLatestMessageId }),
      ...(input.clientRequestId === undefined ? {} : { clientRequestId: input.clientRequestId }),
      nukoBotExchange: exchange,
    }),
  );
  const marked = yield* nukoMarkLinkedHandoff(
    { message, name: bot.name, environmentId: bot.environmentId },
    sent,
  );
  return {
    ...marked,
    bot: bot.name,
    environmentId: bot.environmentId,
    note: `${bot.name} is on ${bot.machine}. Its answer comes back here when that machine links back to this one; otherwise ${read}, environmentId ${bot.environmentId}.`,
  };
});

export const nukoBotMessageHandler = McpToolAccess.actsAsCaller(nukoSendToBot);
