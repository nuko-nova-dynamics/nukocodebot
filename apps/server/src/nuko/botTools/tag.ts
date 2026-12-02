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
import { nukoIsBot } from "@t3tools/contracts";
import type { McpProviderSessionTools } from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  nukoCarriedSkillsNote,
  type NukoResolvedBotTools,
  nukoUnavailableToolsNote,
} from "./resolve.ts";

export interface NukoPreparedBotTools extends NukoResolvedBotTools {
  /** The folder to add to the session so Claude loads the linked skills; absent when none. */
  readonly skillsRoot: string | undefined;
}

export interface NukoLoadedSkill {
  readonly name: string;
  /** The skill's folder, which holds its scripts and reference files. */
  readonly folder: string;
  readonly text: string;
  /** Up to ten more files in the folder, by full path. */
  readonly files: ReadonlyArray<string>;
  readonly truncated?: true | undefined;
}

export const NUKO_NO_BOT_TOOLS: NukoPreparedBotTools = {
  checks: [],
  refusal: null,
  servers: [],
  skillLinks: [],
  carriedSkills: [],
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
    /** What the Bot's live session opened with, which it keeps until it restarts. */
    readonly openedWith: (threadId: ThreadId) => Effect.Effect<NukoPreparedBotTools | undefined>;
    /** One skill Nuko carries for the Bot, its text read fresh from its folder. */
    readonly loadSkill: (
      threadId: ThreadId,
      name: string,
      providerInstanceId?: ProviderInstanceId,
    ) => Effect.Effect<NukoLoadedSkill, NukoBotChatError>;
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

/**
 * The note for a Bot's turn on this machine: its own names missing here and why, and the skills
 * Nuko carries because the provider can't load them itself. The turn starts either way.
 */
export const nukoBotToolsTurn = (
  service: Option.Option<NukoBotToolsService["Service"]>,
  thread: OrchestrationV2AppThread,
  modelSelection: ModelSelection,
  /** Whether the turn reuses a live session, which keeps the tools it opened with. */
  sessionLive: Effect.Effect<boolean>,
) =>
  Option.isNone(service) || !nukoIsBot(thread, true)
    ? Effect.succeed({ note: undefined })
    : sessionLive.pipe(
        Effect.flatMap((live) =>
          live
            ? service.value.openedWith(thread.id).pipe(
                Effect.filterOrElse(
                  (opened): opened is NukoPreparedBotTools => opened !== undefined,
                  () => service.value.prepare(thread, modelSelection),
                ),
              )
            : service.value.prepare(thread, modelSelection),
        ),
        Effect.map((prepared) => {
          const notes = [
            nukoUnavailableToolsNote(
              prepared.checks,
              prepared.checks.some((check) => check.status === "missing") ? null : prepared.refusal,
            ),
            nukoCarriedSkillsNote(prepared.carriedSkills),
          ].filter((note): note is string => note !== undefined);
          return { note: notes.length === 0 ? undefined : notes.join("\n\n") };
        }),
      );
