import { nukoIsBot } from "@t3tools/contracts";
import {
  applyNukoBotNotificationsChange,
  CommandId,
  type NukoBotNotifications,
  type NukoBotNotificationsChange,
  nukoInQuietHours,
  nukoNotificationsRefusal,
  nukoNotifyLevel,
  NukoNotifyLevel,
  NukoQuietHours,
  nukoUrgentAlerts,
  NukoWaitingNotifyLevel,
  OrchestratorMcpFailure,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoIsJulioMessage } from "../botCreateTool.ts";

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
    "Read or change what reaches Julio from you. Kinds: message (what you tell him, routine results included), question, approval (one you passed up to him), routine (a routine change waiting for his OK), failedNight (the chief's report of a failed night). Levels: notify (a notification and his list), list (his list only), off (neither; never for question, approval or routine). In quietHours notify works as list. urgent (default true): questions and approvals passed up to him, failures, and messages you send with send_to_user urgent: true reach his iPhone as Time Sensitive, and failures and urgent messages break through quietHours. Without changes it only reads. Change only what Julio asked for, in a turn his own message started. The chief may pass another Bot's botThreadId.",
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

const notFromJulio = failure(
  "Only a turn Julio's own message started can change notification settings. Tell him what you would change and change it when he asks.",
);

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

export const nukoBotNotificationsHandler = McpToolAccess.actsAsCaller(
  ({ botThreadId, ...change }: typeof NotificationParameters.Type) =>
    Effect.gen(function* () {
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

      if (caller.activeRunId === null) return yield* notFromJulio;
      const { messages } = yield* threads
        .getThreadRecords(callerId, ["messages"], {
          messageRunIds: [caller.activeRunId],
          messageRoles: ["user"],
        })
        .pipe(Effect.mapError(unreadable));
      if (messages.length === 0 || !messages.every(nukoIsJulioMessage)) return yield* notFromJulio;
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
    }),
);
