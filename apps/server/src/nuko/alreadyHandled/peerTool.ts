import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, Tool } from "effect/ai";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { linkedBotCallRefusal } from "../linkedCommandAuthorization.ts";
import { mcpFailure } from "../mcpHelpers.ts";
import {
  collectLocalUserActivity,
  DEFAULT_LOOKBACK_DAYS,
  DEFAULT_MAX_ENTRIES_PER_MACHINE,
  MAX_ENTRIES_PER_MACHINE,
  MAX_LOOKBACK_DAYS,
} from "./collector.ts";
import {
  defaultExternalSessionPaths,
  excludeStateDirFromExternalPaths,
  ExternalSessionConfig,
  makeExternalSessionCollectors,
} from "./externalSessions.ts";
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
const peerBotRefusal = (scope: McpInvocationContext.McpInvocationScope | undefined) =>
  scope === undefined
    ? `${LINKED_USER_ACTIVITY.subject} requires a forwarded Bot call.`
    : linkedBotCallRefusal(scope, LINKED_USER_ACTIVITY);

/**
 * Peer-only tool: returns masked metadata for recent owner-started threads on this machine so
 * Bots on another linked machine can check whether the owner already handled a topic here.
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

export const nukoPeerUserActivityAction = Effect.fn("Nuko.peerUserActivity")(function* (
  input: NukoPeerUserActivityParameters,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const refusal = peerBotRefusal(scope);
  if (refusal !== undefined) {
    return yield* mcpFailure(refusal, "capability_denied");
  }
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(sqlOpt)) {
    return yield* mcpFailure(
      "This server's thread database is unavailable.",
      "orchestration_error",
    );
  }
  const envOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const descriptor = Option.isSome(envOpt)
    ? yield* envOpt.value.getDescriptor.pipe(
        Effect.asSome,
        Effect.catchCause(() => Effect.succeedNone),
      )
    : Option.none();
  const machine = Option.match(descriptor, {
    onNone: () => "this machine",
    onSome: (value) => value.label,
  });
  const environmentId = Option.match(descriptor, {
    onNone: () => scope.environmentId ?? null,
    onSome: (value) => value.environmentId,
  });
  const externalConfigOpt = yield* Effect.serviceOption(ExternalSessionConfig);
  const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const rawPaths = Option.match(externalConfigOpt, {
    onNone: () => defaultExternalSessionPaths(),
    onSome: (config) => config.paths,
  });
  const resolvedPaths = excludeStateDirFromExternalPaths(
    rawPaths,
    Option.isSome(serverConfigOpt) ? serverConfigOpt.value.stateDir : undefined,
  );
  return yield* collectLocalUserActivity(sqlOpt.value, {
    machine,
    environmentId,
    lookbackDays: input.lookbackDays,
    limit: input.limit,
    extraCollectors: makeExternalSessionCollectors(resolvedPaths),
  }).pipe(
    Effect.mapError(() =>
      mcpFailure(
        "Could not read local user activity from the thread database.",
        "orchestration_error",
      ),
    ),
  );
});

export const nukoPeerUserActivityHandler = McpToolAccess.readsHistory(nukoPeerUserActivityAction);
