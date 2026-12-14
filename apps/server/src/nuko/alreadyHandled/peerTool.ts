import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { mcpFailure } from "../mcpHelpers.ts";
import { collectLocalUserActivity } from "./collector.ts";
import {
  defaultExternalSessionPaths,
  excludeStateDirFromExternalPaths,
  ExternalSessionConfig,
  makeExternalSessionCollectors,
} from "./externalSessions.ts";
import {
  NukoPeerUserActivity,
  peerBotRefusal,
  type NukoPeerUserActivityParameters,
} from "./peerToolDef.ts";

export { NukoPeerUserActivity, type NukoPeerUserActivityParameters };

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
