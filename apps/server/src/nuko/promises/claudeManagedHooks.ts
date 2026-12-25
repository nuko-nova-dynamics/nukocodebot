import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";

export type ClaudeManaged = (selection: {
  readonly instanceId: ProviderInstanceId;
}) => Effect.Effect<boolean>;

/**
 * Whether an administrator's hooks or MCP servers reach a run on this Claude instance, which the
 * run's own settings cannot stop (https://code.claude.com/docs/en/hooks). The instance's Claude
 * answers, so hooks from MDM or the admin console count too. No answer counts as yes.
 */
export const nukoClaudeManaged =
  (registry: Option.Option<ProviderInstanceRegistry["Service"]>): ClaudeManaged =>
  ({ instanceId }) =>
    Option.isNone(registry)
      ? Effect.succeed(true)
      : registry.value.getInstance(instanceId).pipe(
          Effect.flatMap(
            (instance: ProviderInstance | undefined) =>
              instance?.nukoManaged ?? Effect.succeed(true),
          ),
          Effect.catchCause(() => Effect.succeed(true)),
        );
