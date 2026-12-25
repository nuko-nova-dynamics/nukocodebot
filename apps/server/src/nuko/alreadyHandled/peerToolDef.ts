import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { linkedBotCallRefusal } from "../linkedCommandAuthorization.ts";
import {
  DEFAULT_LOOKBACK_DAYS,
  DEFAULT_MAX_ENTRIES_PER_MACHINE,
  MAX_ENTRIES_PER_MACHINE,
  MAX_LOOKBACK_DAYS,
} from "./collector.ts";
import { UserActivitySnapshot } from "./types.ts";

const PeerParameters = Schema.Struct({
  lookbackDays: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_LOOKBACK_DAYS })).annotate({
      description: `Days of recent activity to return (1-${MAX_LOOKBACK_DAYS}, default ${DEFAULT_LOOKBACK_DAYS}).`,
    }),
  ),
  limit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_ENTRIES_PER_MACHINE })).annotate({
      description: `Maximum entries to return (1-${MAX_ENTRIES_PER_MACHINE}, default ${DEFAULT_MAX_ENTRIES_PER_MACHINE}).`,
    }),
  ),
});
export type NukoPeerUserActivityParameters = typeof PeerParameters.Type;

const LINKED_USER_ACTIVITY = {
  subject: "Reading user activity on a linked machine",
  doing: "read user activity on a linked machine",
} as const;

/**
 * Only a full-access linked peer forwarding an attested Bot turn (`nukoBotTurn` issued by the
 * sending server's `nukoForwardBotTurn` after verifying an active Bot) may discover or call this.
 */
export const peerBotRefusal = (scope: McpInvocationContext.McpInvocationScope | undefined) =>
  scope === undefined
    ? `${LINKED_USER_ACTIVITY.subject} requires a forwarded Bot call.`
    : linkedBotCallRefusal(scope, LINKED_USER_ACTIVITY);

/**
 * Peer-only tool definition kept separate from `McpToolAccess` to avoid circular module imports
 * when `McpToolAccess` invokes already-handled hooks.
 */
export const NukoPeerUserActivity = Tool.make("t3_bot_linked_user_activity", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext],
  description:
    "Return masked metadata for recent {{owner}}-started threads on this machine, for a linked machine's Bot checking whether a topic was already handled here.",
  parameters: PeerParameters,
  success: UserActivitySnapshot,
})
  .annotate(Tool.Title, "Read linked user activity")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, () => {
    const fiber = Fiber.getCurrent();
    return (
      peerBotRefusal(
        fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext),
      ) === undefined
    );
  });
