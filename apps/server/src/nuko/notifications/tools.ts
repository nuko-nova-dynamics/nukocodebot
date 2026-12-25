import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import {
  applyNukoBotNotificationsChange,
  type NukoBotNotifications,
  type NukoBotNotificationsChange,
  nukoInQuietHours,
  nukoNotificationsRefusal,
  nukoNotifyLevel,
  NukoNotifyLevel,
  NukoQuietHours,
  nukoUrgentAlerts,
  NukoWaitingNotifyLevel,
} from "@t3tools/contracts/nuko/notifications";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoNeedsOwnersTurn } from "../answersOwnTurn.ts";
import { nukoCallerTurn } from "../callerTurn.ts";
import { renderOwnerText } from "../owner.ts";

const NotificationParameters = Schema.Struct({
  botThreadId: Schema.optional(
    ThreadId.annotate({ description: "Another Bot's threadId. Only the chief may pass one." }),
  ),
  message: Schema.optional(NukoNotifyLevel),
  question: Schema.optional(NukoWaitingNotifyLevel),
  approval: Schema.optional(NukoWaitingNotifyLevel),
  routine: Schema.optional(NukoWaitingNotifyLevel),
  failedNight: Schema.optional(NukoNotifyLevel),
  quietHours: Schema.optional(
    Schema.NullOr(NukoQuietHours).annotate({
      description:
        "Local start and end as HH:MM and an IANA time zone such as America/New_York. null turns them off.",
    }),
  ),
  urgent: Schema.optional(Schema.Boolean),
});

const NotificationSettings = Schema.Struct({
  botThreadId: ThreadId,
  name: Schema.String,
  message: NukoNotifyLevel,
  question: NukoNotifyLevel,
  approval: NukoNotifyLevel,
  routine: NukoNotifyLevel,
  /** The chief's only. */
  failedNight: Schema.optional(NukoNotifyLevel),
  quietHours: Schema.NullOr(NukoQuietHours),
  /** Whether it is quiet hours now, when notify works as list. */
  quietNow: Schema.Boolean,
  urgent: Schema.Boolean,
});

// The `t3_bot_` prefix lists it to Bots without a tool search, like upstream's Bot tools.
export const NukoBotNotificationsTool = Tool.make("t3_bot_notifications", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
    SecureRandom.SecureRandom,
  ],
  description:
    "Read or change what reaches {{owner}} from you. Kinds: message (what you tell {{them}}, routine results included), question, approval (one you passed up to {{them}}), routine (a routine change waiting for {{their}} OK), failedNight (the chief's report of a failed night). Levels: notify (a notification and {{their}} list), list ({{their}} list only), off (neither; never for question, approval or routine). In quietHours notify works as list. urgent (default true): questions and approvals passed up to {{them}}, failures, and messages you send with send_to_user urgent: true reach {{their}} iPhone as Time Sensitive, and failures and urgent messages break through quietHours. Without changes it only reads. Change only what {{owner}} asked for, in a turn {{their}} own message started. The chief may pass another Bot's botThreadId.",
  parameters: NotificationParameters,
  success: NotificationSettings,
})
  .annotate(Tool.Title, "Your notification settings")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

const notFromOwner = (...caller: readonly [...Parameters<typeof nukoCallerTurn>]) =>
  nukoNeedsOwnersTurn(
    ...caller,
    renderOwnerText(
      "Only a turn {{owner's}} own message started can change notification settings. Tell {{them}} what you would change and change it when {{they}} {{verb:asks|ask}}.",
    ),
  ).pipe(Effect.flatMap(failure));

const settingsOf = (
  botThreadId: ThreadId,
  name: string,
  chief: boolean,
  settings: NukoBotNotifications | null | undefined,
  now: number,
): typeof NotificationSettings.Type => ({
  botThreadId,
  name,
  message: nukoNotifyLevel(settings, "message"),
  question: nukoNotifyLevel(settings, "question"),
  approval: nukoNotifyLevel(settings, "approval"),
  routine: nukoNotifyLevel(settings, "routine"),
  ...(chief ? { failedNight: nukoNotifyLevel(settings, "failedNight") } : {}),
  quietHours: settings?.quietHours ?? null,
  quietNow: nukoInQuietHours(settings?.quietHours, now),
  urgent: nukoUrgentAlerts(settings),
});

export const nukoBotNotificationsAction = Effect.fn("Nuko.botNotifications")(function* ({
  botThreadId,
  ...change
}: typeof NotificationParameters.Type) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId)))
    return yield* denied("Only a Bot has notification settings.");
  const unreadable = () => failure("The Bot could not be read.");
  const caller = yield* threads.getThreadShell(callerId).pipe(Effect.mapError(unreadable));
  if (caller === null) return yield* unreadable();
  const targetId = botThreadId ?? callerId;
  if (targetId !== callerId) {
    if (!nukoIsBot(caller) || caller.botConfig.chief !== true)
      return yield* denied("Only the chief reads or changes another Bot's settings.");
    if (!(yield* bots.isBot(targetId)))
      return yield* failure(`Thread ${targetId} is not a live Bot.`);
  }
  const target =
    targetId === callerId
      ? caller
      : yield* threads.getThreadShell(targetId).pipe(Effect.mapError(unreadable));
  if (!nukoIsBot(target)) return yield* unreadable();
  const chief = target.botConfig.chief === true;
  const current = target.botConfig.notifications;
  const now = yield* Clock.currentTimeMillis;
  const changes = Object.entries(change).filter(([, value]) => value !== undefined);
  if (changes.length === 0) return settingsOf(targetId, target.title, chief, current, now);

  if (!(yield* nukoCallerTurn(threads, callerId)).byOwner)
    return yield* notFromOwner(threads, callerId);
  if (change.failedNight !== undefined && !chief)
    return yield* failure("Only the chief reports failed nights.");

  const next = applyNukoBotNotificationsChange(current, change as NukoBotNotificationsChange);
  const refusal = nukoNotificationsRefusal(next);
  if (refusal !== null) return yield* failure(refusal);
  const id = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  yield* threads
    .dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`nuko-notifications:${id}`),
      threadId: targetId,
      nukoBotChain: { notifications: next },
    })
    .pipe(Effect.mapError(() => failure("The settings could not be saved.")));
  return settingsOf(targetId, target.title, chief, next, now);
});

export const nukoBotNotificationsHandler = McpToolAccess.actsAsCaller(nukoBotNotificationsAction);
