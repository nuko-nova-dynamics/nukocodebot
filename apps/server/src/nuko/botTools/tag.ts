import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { NukoBotChatError } from "@t3tools/contracts/nuko/botChat";
import type { NukoBotProject } from "@t3tools/contracts/nuko/botProjects";
import type {
  NukoBotProjectTools,
  NukoBotToolCheck,
  NukoBotTools,
  NukoBotToolsInspectInput,
  NukoBotToolsInspection,
  NukoBotToolsNeedYou,
  NukoBotToolsPeerReply,
  NukoBotWorkerTools,
  NukoBotWorkerToolsInput,
} from "@t3tools/contracts/nuko/botTools";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { McpProviderSessionTools } from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import type * as Stream from "effect/Stream";

import type { NukoPlacedBotTools, NukoResolvedBotTools } from "./resolve.ts";

export interface NukoPreparedBotTools extends NukoResolvedBotTools {
  /** The folder to add to the session so Claude loads the linked skills; absent when none. */
  readonly skillsRoot: string | undefined;
  /** A routine run or worker acting for its Bot, which reads carried skills from their folders. */
  readonly run?: boolean | undefined;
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
  driver: null,
  unreported: [],
  checks: [],
  announce: [],
  refusal: null,
  servers: [],
  leftOut: [],
  skillLinks: [],
  carriedSkills: [],
  blockedProjectServers: [],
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
    /** One skill Nuko carries for the Bot, its text read fresh from its folder. */
    readonly loadSkill: (
      threadId: ThreadId,
      name: string,
      providerInstanceId?: ProviderInstanceId,
    ) => Effect.Effect<NukoLoadedSkill, NukoBotChatError>;
    /**
     * What a Bot's turn gets: the note for its prompt, and the problems its chat has not shown
     * yet, one line each, from the latest lookup.
     */
    readonly turn: (
      thread: OrchestrationV2AppThread,
      modelSelection: ModelSelection,
      /** Whether the session this turn runs in is already open; unset counts as not. */
      live?: Effect.Effect<boolean>,
      /** Optional message triggering the turn (used to reset emitted-note cache on compaction/commands). */
      message?: Pick<
        OrchestrationV2ConversationMessage,
        | "id"
        | "text"
        | "role"
        | "createdBy"
        | "creationSource"
        | "scheduledTaskId"
        | "senderThreadId"
      >,
      /** Loaded native context reference so dedup invalidates across native recovery & compaction. */
      contextRef?: NukoBotToolsContextRef,
    ) => Effect.Effect<NukoBotToolsTurn>;
    /**
     * The provider's report on one of a thread's MCP servers, from the session on `instanceId`;
     * other threads' are ignored. Only a `failedStart` counts toward leaving the server out.
     */
    readonly observeServerStatus: (
      threadId: ThreadId,
      instanceId: ProviderInstanceId,
      report: {
        readonly server: string;
        readonly status: "connected" | "failed" | "needsSignIn";
        readonly error?: string | undefined;
        readonly failedStart?: boolean | undefined;
      },
    ) => Effect.Effect<void>;
    /**
     * Forgets a server's failed starts and reports, and the Bot's cached lookup, so the page and
     * the Bot's next session try it again; asks for its live sessions to end (`sessionsToEnd`).
     */
    readonly tryAgain: (threadId: ThreadId, name: string) => Effect.Effect<void>;
    /** A finished sign-in on `instanceId`: forgets that instance's report on the server only. */
    readonly signedIn: (
      threadId: ThreadId,
      instanceId: ProviderInstanceId,
      server: string,
    ) => Effect.Effect<void>;
    /**
     * Bots whose provider sessions should end so the next one opens with their tools; `key` is
     * unique per request. The Bot reactor ends them once the Bot has no turn running.
     */
    readonly sessionsToEnd: Stream.Stream<{ readonly threadId: ThreadId; readonly key: string }>;
    /**
     * Saves a value for one of the Bot's secret names to this machine's vault, then drops the
     * cached lookups so the next check reads it. The value never reaches a log or an error.
     */
    readonly addSecret: (
      threadId: ThreadId,
      name: string,
      value: Redacted.Redacted<string>,
    ) => Effect.Effect<void, NukoBotChatError>;
    /** A Bot whose tool statuses may have changed; `toolsNeedYouUpdate` says what to write. */
    readonly toolsNeedYouChanges: Stream.Stream<ThreadId>;
    /**
     * What the Bot's `toolsNeedYou` should become, from its saved provider and names and the
     * provider's reports since, read at write time; none when its config already says so.
     */
    readonly toolsNeedYouUpdate: (
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<NukoBotToolsNeedYou | null>, NukoBotChatError>;
    /**
     * Records which entries of its own list a Bot hands a worker it is about to start, replacing
     * what a failed attempt of the same launch left. Refuses names not on the Bot's list and bare
     * names that are more than one kind on it. Not called for a replay of an accepted launch.
     */
    readonly handToWorker: (input: {
      readonly botThreadId: ThreadId;
      readonly workerThreadId: ThreadId;
      readonly names: ReadonlyArray<string>;
    }) => Effect.Effect<void, NukoBotChatError>;
    /** Drops what was recorded for a worker whose launch failed before its thread existed. */
    readonly forgetUnlaunchedWorker: (workerThreadId: ThreadId) => Effect.Effect<void>;
    /** What each of these workers of the Bot was handed. */
    readonly workerTools: (
      input: NukoBotWorkerToolsInput,
    ) => Effect.Effect<NukoBotWorkerTools, NukoBotChatError>;
    /**
     * A linked machine's answer to a Bot's home: the names looked up here, on the provider new
     * threads start on, with no thread, no skill links and no cached lookup.
     */
    readonly checkNames: (tools: NukoBotTools) => Effect.Effect<NukoBotToolsPeerReply>;
    /** `tools`: names to check instead of the saved ones; server callers only. */
    readonly inspect: (
      input: NukoBotToolsInspectInput,
      tools?: NukoBotTools,
    ) => Effect.Effect<NukoBotToolsInspection, NukoBotChatError>;
    /**
     * The names with each one missing under its source moved to the one other source here that
     * has it. `bot`: the Bot they are for, or for a Bot not yet created, its model and home.
     */
    readonly placeNames: (
      tools: NukoBotTools,
      bot:
        | { readonly threadId: ThreadId; readonly saved?: NukoBotTools | undefined }
        | {
            readonly modelSelection: ModelSelection;
            readonly homeProject?: NukoBotProject | undefined;
          },
    ) => Effect.Effect<NukoPlacedBotTools, NukoBotChatError>;
    /** A project's skills and the MCP servers a Bot with it as home is offered. */
    readonly projectTools: (
      projectId: ProjectId,
    ) => Effect.Effect<NukoBotProjectTools, NukoBotChatError>;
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

export interface NukoBotToolsContextRef {
  readonly providerSessionId?: string | undefined;
  readonly nativeThreadId?: string | null | undefined;
}

export interface NukoBotToolsTurn {
  readonly note: string | undefined;
  /** Un-deduped note for native-session recovery when a fresh replacement session replaces a lost one. */
  readonly fullNote: string | undefined;
  readonly notices: ReadonlyArray<NukoBotToolCheck>;
  /** Run once the chat lines for `notices` are written, so a failed start shows them again. */
  readonly noticesShown: Effect.Effect<void>;
  /**
   * Run only after the provider accepts a prompt that actually contained `note`, so dropped turns
   * and stripped skill commands never suppress the carried-skills note.
   */
  readonly noteCommitted: (
    acceptedNativeThreadId?: string | null,
    recovered?: boolean,
  ) => Effect.Effect<void>;
}

/**
 * The note and new chat lines for a Bot's turn on this machine: its own names missing here and
 * why, and the skills Nuko carries because the provider can't load them itself. The turn starts
 * either way.
 */
export const nukoBotToolsTurn = (
  service: Option.Option<NukoBotToolsService["Service"]>,
  thread: OrchestrationV2AppThread,
  modelSelection: ModelSelection,
  sessionLive: Effect.Effect<boolean>,
  message?: Pick<
    OrchestrationV2ConversationMessage,
    "id" | "text" | "role" | "createdBy" | "creationSource" | "scheduledTaskId" | "senderThreadId"
  >,
  contextRef?: NukoBotToolsContextRef,
): Effect.Effect<NukoBotToolsTurn> =>
  Option.isNone(service)
    ? Effect.succeed({
        note: undefined,
        fullNote: undefined,
        notices: [],
        noticesShown: Effect.void,
        noteCommitted: () => Effect.void,
      })
    : service.value.turn(thread, modelSelection, sessionLive, message, contextRef);
