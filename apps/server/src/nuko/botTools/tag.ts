import type {
  ModelSelection,
  NukoBotChatError,
  NukoBotTools,
  NukoBotToolsInspectInput,
  NukoBotToolsInspection,
  OrchestrationV2AppThread,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { McpProviderSessionTools } from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { NukoResolvedBotTools } from "./resolve.ts";

export interface NukoPreparedBotTools extends NukoResolvedBotTools {
  /** The folder to add to the session so Claude loads the linked skills; absent when none. */
  readonly skillsRoot: string | undefined;
}

export const NUKO_NO_BOT_TOOLS: NukoPreparedBotTools = {
  checks: [],
  refusal: null,
  servers: [],
  skillLinks: [],
  skillsRoot: undefined,
};

export class NukoBotToolsService extends Context.Service<
  NukoBotToolsService,
  {
    /** The Bot's names looked up here, skill links in place. Never fails: a lookup error is a check. */
    readonly prepare: (
      thread: OrchestrationV2AppThread,
      modelSelection: ModelSelection,
    ) => Effect.Effect<NukoPreparedBotTools>;
    /** The session's servers with the Bot's own added; other threads get theirs unchanged. */
    readonly sessionTools: (
      threadId: ThreadId,
      tools: McpProviderSessionTools,
      providerInstanceId?: ProviderInstanceId,
    ) => Effect.Effect<McpProviderSessionTools>;
    /** `tools`: names to check instead of the saved ones; server callers only. */
    readonly inspect: (
      input: NukoBotToolsInspectInput,
      tools?: NukoBotTools,
    ) => Effect.Effect<NukoBotToolsInspection, NukoBotChatError>;
  }
>()("t3/nuko/botTools/tag/NukoBotToolsService") {}

/** The thread's session servers with a Bot's own added, when the server has this service. */
export const nukoBotSessionTools = (
  service: Option.Option<NukoBotToolsService["Service"]>,
  threadId: ThreadId,
  tools: McpProviderSessionTools,
  providerInstanceId?: ProviderInstanceId,
) =>
  Option.isNone(service)
    ? Effect.succeed(tools)
    : service.value.sessionTools(threadId, tools, providerInstanceId);

/** Why a Bot's turn must not start on this machine, or null. */
export const nukoBotToolsRefusal = (
  service: Option.Option<NukoBotToolsService["Service"]>,
  thread: OrchestrationV2AppThread,
  modelSelection: ModelSelection,
) =>
  Option.isNone(service)
    ? Effect.succeed(null)
    : service.value
        .prepare(thread, modelSelection)
        .pipe(Effect.map((prepared) => prepared.refusal));
