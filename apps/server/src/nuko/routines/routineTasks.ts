import {
  type ModelSelection,
  NUKO_DREAM_CHECKLIST,
  NukoRsiError,
  nukoIsBot,
  type ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  ROUTINE_UNAPPROVED_MIN_INTERVAL_MS,
  ScheduledTaskError,
  ThreadId,
} from "@t3tools/contracts";
import { ProviderContinuationRequests } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { FetchHttpClient } from "effect/http";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { readMaintenanceResults } from "../maintenanceStatus.ts";
import { restartPauseLayer } from "../restartPause.ts";
import {
  ensureMorningBriefTable,
  isMorningBrief,
  lastBriefAt,
  MORNING_BRIEF_PROMPT,
  BRIEF_FACTS_UNREAD,
  morningBriefRunText,
  nukoBriefReadsMail,
  BRIEF_MAIL_MANAGED_HOOKS,
  BRIEF_MAIL_NEEDS_CLAUDE,
  BRIEF_MAIL_NO_SETTINGS,
  readMorningBriefFacts,
  recordPendingBriefMailThreads,
} from "../morningBrief.ts";
import { nukoClaudeManaged } from "../promises/claudeManagedHooks.ts";
import { type DraftReplies, readDraftReplies, readSentMail } from "../promises/sentMail.ts";
import { markToolFreeThread } from "../promises/toolFree.ts";
import { behestAccess, findBehestServer, hasBehestServer } from "../watchers/sources.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { nukoResolveRoutineModel } from "../backupModel.ts";
import { resolveAdaptiveInferencePolicy } from "../inferenceRouter.ts";
import { searchKnowledge } from "../rsi/knowledge.ts";
import {
  captureRoutineShadowPredictionsAtLaunch,
  evaluateRoutinePreCheckRecipe,
  type RecipeStepExecutor,
  type RecipeStepSpec,
} from "../rsi/recipes.ts";
import {
  discardPendingRoutinePreCheckSnapshot,
  discardPendingRoutineShadowPredictions,
  ensureRsiTables,
  getRoutinePreCheckBinding,
  readTelemetrySummary,
  recordAvoidedWorkRow,
  removeRoutinePreCheckBinding,
} from "../rsi/store.ts";
import { makeDayReviewRunner } from "../dayReview/routine.ts";
import { makeNightlyCleanupRunner } from "../memory/nightlyCleanup/routine.ts";
import {
  DREAM_MANAGED_HOOKS_REASON,
  DREAM_NEEDS_ISOLATING_PROVIDER_REASON,
  dreamLaunchParts,
  ensureDreamTable,
  findDreamRun,
  nukoDreamIsolation,
} from "../memory/dream.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { routineParts, stripWebhookData } from "./checklist.ts";
import { heartbeatLaunchParts } from "./heartbeat.ts";
import { runHeartbeatProgram, SCRIPT_SKIP_REASON } from "../script/heartbeatTick.ts";
import { lateRoutineSlot, routineSchedule } from "./missedSlot.ts";
import { makeRestartContinuationEnd } from "../restartContinuation.ts";
import * as RoutineEvents from "./RoutineEvents.ts";
import {
  activeOccurrences,
  clearAwayPausePromptIfEmpty,
  deleteRoutineOwner,
  ensureRoutineTables,
  findOccurrence,
  findRoutineOwner,
  insertOccurrence,
  lastStartedAt,
  markOccurrence,
  launchFailureReason,
  recordLaunchFailure,
  recordMissedRun,
  resetRoutineFailures,
  type RoutineOwnerRow,
  updateRoutineOwner,
} from "./routineStore.ts";
import { routineLaunchInput, webhookEveryMs } from "./routineTriggers.ts";
import { catchUpRoutinePrompt, catchUpRunText } from "../catchUpRoutinePrompt.ts";
import {
  ensureVoiceCheckTable,
  isVoiceCheck,
  readVoiceDrafts,
  shouldSkipVoiceCheck,
  VOICE_CHECK_PROMPT,
  VOICE_REPLIES_MANAGED_HOOKS,
  VOICE_REPLIES_NEED_CLAUDE,
  voiceCheckRunText,
  voiceCheckSkippedText,
} from "../voice/check.ts";
import { nukoReadVoice } from "../voice/store.ts";
import { isRenderedForKnownOwner, renderOwnerText } from "../owner.ts";
import { watcherReadsEventsAgain } from "./acceptedEvents.ts";
import {
  decideOccurrence,
  isRunForWaitingEvents,
  keepEvent,
  stillRunning,
  takenEventsText,
  recordRunEvents,
  takeWaitingEvents,
} from "./keptEvents.ts";

/** Upstream fires a webhook run with command `scheduled-task:<task>:webhook:<delivery>`. */
const isWebhookFire = (commandId: string) => commandId.includes(":webhook:");
/** Manual "Run now" fires end in `:manual` and always bypass unchanged-state skip gates. */
const isManualFire = (commandId: string) => commandId.endsWith(":manual");
const isTimedFire = (commandId: string) => commandId.endsWith(":scheduled");

const HALF_MINUTES_IN_A_DAY = 24 * 60 * 2;

class RoutineOwnerUnreadableError extends Schema.TaggedError<RoutineOwnerUnreadableError>()(
  "RoutineOwnerUnreadableError",
  { what: Schema.Literals(["Bot", "project"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `The routine's ${this.what} could not be read.`;
  }
}

const refused = (input: ThreadLaunchService.ThreadLaunchInput, reason: string) =>
  new ThreadLaunchService.ThreadLaunchError({
    operation: "create-thread",
    commandId: input.commandId,
    projectId: input.projectId,
    cause: new Error(reason),
  });

/**
 * A routine's scheduled task: its runs launch as fresh workers under its Bot, one at a time,
 * and only the routine service may change it. Every other scheduled task passes through.
 */
/** Launches through `ThreadLaunchService`, deciding for each routine run whether and where it runs. */

/**
 * The prompt a built-in routine runs with. One still on its default, saved for the owner or for no
 * owner yet, runs on the default for today's owner, so the prompt and the run's instructions name
 * the same person. Any other prompt, an edited one included, runs as written.
 */
export const routineRunPrompt = (
  text: string,
  kind: "brief" | "voice" | "dream" | null,
): string => {
  const template =
    kind === "brief"
      ? MORNING_BRIEF_PROMPT
      : kind === "voice"
        ? VOICE_CHECK_PROMPT
        : kind === "dream"
          ? NUKO_DREAM_CHECKLIST
          : null;
  return template !== null && isRenderedForKnownOwner(text, template)
    ? renderOwnerText(template)
    : text;
};

/**
 * The Behest server mail is read from: an agent of its own with a reader policy, when the owner saved
 * one, keeps these reads off the chief's agent; otherwise the chief's token reads.
 */
const behestReader = (current: { readonly mcpServers: ServerSettings["mcpServers"] }) => {
  const reader = current.mcpServers["behest-reader"];
  const servers = reader === undefined ? current.mcpServers : { behest: reader };
  return {
    access: behestAccess(servers),
    server: findBehestServer(
      Object.entries(servers).map(([name, config]) => ({ name, transport: config.transport })),
    ),
  };
};

/**
 * the owner's sent mail for the brief, read here through Behest's API with the token saved for its MCP
 * server, so the brief run itself needs no mail tool and cannot act on what it reads.
 */
export const nukoBriefMail = Effect.fn("RoutineLaunch.briefMail")(
  function* (
    settings: Option.Option<ServerSettingsService["Service"]>,
    onClaude: boolean,
    /** Whether Claude's managed settings run hooks the run can't turn off. */
    managedHooks: Effect.Effect<boolean>,
  ) {
    if (Option.isNone(settings)) return {};
    const current = yield* settings.value.getSettings;
    // An install without Behest has no mail to read, which is not a gap worth a daily line. A
    // Behest server that is set up but unusable still reports one.
    if (!hasBehestServer(current.mcpServers)) return {};
    // Links point at the server that was read.
    const { access, server } = behestReader(current);
    if (access !== null && !onClaude) return { sentMail: BRIEF_MAIL_NEEDS_CLAUDE };
    // The run turns hooks and servers off, but an administrator's still run beside the mail.
    if (access !== null && (yield* managedHooks)) {
      return { sentMail: BRIEF_MAIL_MANAGED_HOOKS };
    }
    const sentMail = yield* readSentMail(access).pipe(Effect.provide(FetchHttpClient.layer));
    return { sentMail, behestWeb: server === null ? null : server.url.origin };
  },
  // Settings that can't be read (a secret file it names, say) leave mail and calendars unread.
  Effect.orElseSucceed(() => ({ sentMail: BRIEF_MAIL_NO_SETTINGS })),
);

/** The draft pairs a voice check reads: like the brief's mail, only on Claude and without managed hooks. */
export const nukoVoiceReplies = <E, R>(
  drafts: ReadonlyArray<unknown>,
  onClaude: boolean,
  /** Whether Claude's managed settings run hooks the run can't turn off. */
  managedHooks: Effect.Effect<boolean>,
  read: Effect.Effect<DraftReplies, E, R>,
): Effect.Effect<DraftReplies, E, R> =>
  drafts.length === 0
    ? Effect.succeed({
        pairs: [],
        skipped: { unsent: 0, unchanged: 0, ambiguous: 0, gone: 0 },
        gap: null,
      })
    : !onClaude
      ? Effect.succeed(VOICE_REPLIES_NEED_CLAUDE)
      : Effect.flatMap(managedHooks, (hooks) =>
          hooks ? Effect.succeed(VOICE_REPLIES_MANAGED_HOOKS) : read,
        );

/** This server's id, for links in the morning brief; left out where it is not available. */
const briefEnvironmentId = Effect.serviceOption(ServerEnvironment.ServerEnvironment).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () => Effect.succeed({}),
      onSome: (environment) =>
        environment.getEnvironmentId.pipe(
          Effect.map((environmentId) => ({ environmentId })),
          Effect.orElseSucceed(() => ({})),
        ),
    }),
  ),
);

/**
 * Optional authorized executor for routine pre-check recipes. When absent, the launch gate
 * runs only read-only SQLite-backed steps and fails closed to the full LLM routine for others.
 */
export class RoutinePreCheckExecutor extends Context.Service<
  RoutinePreCheckExecutor,
  RecipeStepExecutor
>()("t3/nuko/routines/routineTasks/RoutinePreCheckExecutor") {}

export const makeReadOnlySqlPreCheckExecutor = (
  sql: SqlClient.SqlClient,
  projections: ProjectionStore.ProjectionStoreV2["Service"],
): RecipeStepExecutor => ({
  executeStep: Effect.fn("RoutineLaunch.readOnlyPreCheckStep")(function* (
    botThreadId: ThreadId,
    step: RecipeStepSpec,
  ) {
    yield* ensureRsiTables(sql).pipe(
      Effect.mapError((err) => new NukoRsiError({ message: err.message })),
    );
    const params = step.params ?? {};
    switch (step.kind) {
      case "knowledge_search": {
        const query =
          typeof params["query"] === "string" && params["query"].trim().length > 0
            ? params["query"].trim().slice(0, 320)
            : "";
        if (query === "") {
          return yield* new NukoRsiError({
            message: `Pre-check step "${step.id}" (knowledge_search) requires params.query.`,
          });
        }
        const limit =
          typeof params["limit"] === "number" && Number.isFinite(params["limit"])
            ? Math.min(20, Math.max(1, Math.round(params["limit"])))
            : 8;
        const bot = yield* projections
          .findThread(botThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        const allowedProjectIds: ReadonlyArray<ProjectId> = [
          ...(bot?.projectId != null ? [bot.projectId] : []),
          ...(bot?.botConfig?.projects ?? []).map(
            (project: { readonly projectId: ProjectId }) => project.projectId,
          ),
        ];
        const entries = yield* searchKnowledge(sql, {
          botThreadId,
          allowedProjectIds,
          query,
          includeStale: params["includeStale"] === true,
          limit,
        }).pipe(Effect.mapError((err) => new NukoRsiError({ message: err.message })));
        return entries.map((e) => ({
          id: e.id,
          topic: e.topic,
          claim: e.claim,
          scope: e.scope,
          effectiveConfidence: e.effectiveConfidence,
          status: e.status,
        }));
      }
      case "project_snapshot": {
        const [openWeaknesses, activeExperiments, telemetry] = yield* Effect.all([
          sql<{
            readonly id: string;
            readonly title: string;
            readonly priority_score: number;
          }>`
            SELECT id, title, priority_score
            FROM nuko_rsi_weaknesses
            WHERE bot_thread_id = ${botThreadId}
              AND status = 'open'
            ORDER BY priority_score DESC, updated_at DESC, id ASC
          `,
          sql<{
            readonly id: string;
            readonly title: string;
            readonly stage: string;
          }>`
            SELECT id, title, stage
            FROM nuko_rsi_improvements
            WHERE bot_thread_id = ${botThreadId}
              AND stage IN ('experimenting', 'verified')
            ORDER BY updated_at DESC, id ASC
          `,
          readTelemetrySummary(sql, botThreadId, 168),
        ]).pipe(Effect.mapError((err) => new NukoRsiError({ message: err.message })));
        return {
          openWeaknesses: openWeaknesses.map((w) => ({
            id: w.id,
            title: w.title,
            priorityScore: w.priority_score,
          })),
          activeExperiments: activeExperiments.map((i) => ({
            id: i.id,
            title: i.title,
            stage: i.stage,
          })),
          todayUsdCost: telemetry.todayUsdCost,
          cacheHitRate: telemetry.cacheHitRate ?? 0,
        };
      }
      case "bot_memory_read":
      case "file_read":
        return yield* new NukoRsiError({
          message: `Pre-check step "${step.id}" (${step.kind}) requires an authorized RoutinePreCheckExecutor.`,
        });
    }
  }),
});

export const routineLaunches = Layer.effect(
  ThreadLaunchService.ThreadLaunchService,
  Effect.gen(function* () {
    const base = yield* ThreadLaunchService.ThreadLaunchService;
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const projects = yield* ProjectService.ProjectService;
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const events = yield* RoutineEvents.RoutineEvents;
    const goesOn = {
      continuationEnd: yield* makeRestartContinuationEnd,
      reportTurns: yield* ProviderContinuationRequests,
    };
    const serverStartedAt = DateTime.formatIso(yield* DateTime.now);
    const random = yield* SecureRandom.SecureRandom;
    const models = {
      settings: yield* Effect.serviceOption(ServerSettingsService),
      registry: yield* Effect.serviceOption(ProviderInstanceRegistry),
    };
    const providers = yield* Effect.serviceOption(ProviderRegistry);
    const customPreCheckExecutor = yield* Effect.serviceOption(RoutinePreCheckExecutor);
    const preCheckExecutor = Option.getOrElse(customPreCheckExecutor, () =>
      makeReadOnlySqlPreCheckExecutor(sql, projections),
    );
    const dayReview = yield* makeDayReviewRunner;
    const nightlyCleanup = yield* makeNightlyCleanupRunner;
    yield* ensureRoutineTables(sql);
    yield* ensureDreamTable(sql);
    yield* ensureMorningBriefTable(sql);
    yield* ensureVoiceCheckTable(sql);
    const managedHooks = nukoClaudeManaged(models.registry);
    const maintenance = Option.all({
      config: yield* Effect.serviceOption(ServerConfig.ServerConfig),
      fs: yield* Effect.serviceOption(FileSystem.FileSystem),
      path: yield* Effect.serviceOption(Path.Path),
    });
    const lastNight = Option.isNone(maintenance)
      ? Effect.succeed(null)
      : readMaintenanceResults().pipe(
          Effect.provideService(ServerConfig.ServerConfig, maintenance.value.config),
          Effect.provideService(FileSystem.FileSystem, maintenance.value.fs),
          Effect.provideService(Path.Path, maintenance.value.path),
          Effect.orElseSucceed(() => null),
        );

    /** Why this routine cannot run now under its Bot, if it cannot. */
    const ownerProblem = Effect.fn("RoutineLaunch.ownerProblem")(function* (
      owner: RoutineOwnerRow,
      bot: Effect.Success<ReturnType<typeof projections.findThread>>,
      input: ThreadLaunchService.ThreadLaunchInput,
    ) {
      if (owner.disabledReason !== null) return owner.disabledReason;
      if (!nukoIsBot(bot) || bot.deletedAt !== null) {
        return "The routine's Bot was deleted.";
      }
      if (bot.archivedAt !== null) return "The routine's Bot is archived.";
      if (yield* managedFolders.isScratchProject(input.projectId)) return null;
      const project = yield* projects
        .getById(input.projectId)
        .pipe(
          Effect.mapError((cause) => new RoutineOwnerUnreadableError({ what: "project", cause })),
        );
      if (Option.isNone(project)) return "The routine's project was deleted.";
      return null;
    });

    const skip = Effect.fn("RoutineLaunch.skip")(function* (
      input: ThreadLaunchService.ThreadLaunchInput,
      owner: RoutineOwnerRow,
      startedAt: string,
      reason: string,
    ) {
      yield* decideOccurrence(
        sql,
        input.commandId,
        insertOccurrence(sql, {
          occurrenceId: input.commandId,
          taskId: owner.taskId,
          threadId: null,
          messageId: null,
          state: "skipped",
          startedAt,
          skipReason: reason,
        }),
      );
      yield* PubSub.publish(events.changed, undefined);
      return yield* refused(input, reason);
    });

    const prepare = Effect.fn("RoutineLaunch.prepare")(function* (
      input: ThreadLaunchService.ThreadLaunchInput,
    ) {
      const message = input.initialMessage;
      const taskId = message?.scheduledTaskId;
      if (message === undefined || taskId === undefined) return null;
      const owner = yield* findRoutineOwner(sql, taskId).pipe(Effect.orElseSucceed(() => null));
      if (owner === null) return null;
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const startedAt = DateTime.formatIso(now);

      const bot = yield* projections
        .findThread(owner.botThreadId)
        .pipe(Effect.mapError((cause) => new RoutineOwnerUnreadableError({ what: "Bot", cause })));
      // A heartbeat the Bot gave a model of its own runs on its task's model, not the Settings one.
      const heartbeatOwnModel =
        owner.kind === "heartbeat" && owner.ownModel === true
          ? { ownModel: input.modelSelection, fallbackModel: owner.fallbackModel }
          : {};
      const brief = yield* isMorningBrief(sql, taskId).pipe(Effect.orElseSucceed(() => false));
      const voice = yield* isVoiceCheck(sql, taskId).pipe(Effect.orElseSucceed(() => false));
      const prompt = routineRunPrompt(
        message.text,
        brief ? "brief" : voice ? "voice" : owner.kind === "dream" ? "dream" : null,
      );
      // Sent mail is untrusted text: only a Claude run, which gets no tool at all, reads it.
      const briefText = Effect.fn("RoutineLaunch.briefText")(
        function* (modelSelection: ModelSelection) {
          const facts = yield* readMorningBriefFacts({
            sql,
            projections,
            threads,
            briefTaskId: taskId,
            since: yield* lastBriefAt(sql, taskId),
            ...(yield* briefEnvironmentId),
            lastNight,
          });
          const mail = yield* nukoBriefMail(
            models.settings,
            nukoBriefReadsMail(
              Option.isNone(providers) ? [] : yield* providers.value.getProviders,
              modelSelection,
            ),
            managedHooks(modelSelection),
          );
          const fullFacts = { ...facts, ...mail };
          yield* recordPendingBriefMailThreads(sql, input.commandId, fullFacts, startedAt).pipe(
            Effect.ignoreCause({ log: true }),
          );
          return `${prompt}\n\n${morningBriefRunText(fullFacts)}`;
        },
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not read the morning brief's facts.", { cause }).pipe(
            Effect.as(`${prompt}\n\n${BRIEF_FACTS_UNREAD}`),
          ),
        ),
      );
      const readVoiceRepliesForModel = Effect.fn("RoutineLaunch.readVoiceReplies")(function* (
        modelSelection: ModelSelection,
      ) {
        const drafts = yield* readVoiceDrafts({ projections });
        const onClaude = nukoBriefReadsMail(
          Option.isNone(providers) ? [] : yield* providers.value.getProviders,
          modelSelection,
        );
        return yield* nukoVoiceReplies(
          drafts,
          onClaude,
          managedHooks(modelSelection),
          Effect.gen(function* () {
            return yield* readDraftReplies(
              Option.isNone(models.settings)
                ? null
                : behestReader(yield* models.settings.value.getSettings).access,
              drafts,
            ).pipe(Effect.provide(FetchHttpClient.layer));
          }),
        );
      });
      // Like the brief: the owner's sent mail is untrusted text, read here and only for a Claude run.
      const voiceText = Effect.fn("RoutineLaunch.voiceText")(
        function* (modelSelection: ModelSelection, preloadedReplies?: DraftReplies) {
          const replies = preloadedReplies ?? (yield* readVoiceRepliesForModel(modelSelection));
          return `${prompt}\n\n${voiceCheckRunText({ voice: yield* nukoReadVoice(), replies })}`;
        },
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not read this week's drafts.", { cause }).pipe(
            Effect.as(
              `${prompt}\n\n${voiceCheckSkippedText("this week's drafts could not be read")}`,
            ),
          ),
        ),
      );
      const isCatchUp = message.text === catchUpRoutinePrompt;
      // Extract checklist steps from this launch's prompt snapshot with framed webhook data stripped.
      const defaultChecklistParts =
        owner.kind !== null || brief || voice || isCatchUp
          ? []
          : routineParts(stripWebhookData(message.text));
      // A heartbeat runs on the model Settings name now, and sees the Bot's area as it is now.
      // A dream run carries its server-assembled redacted snapshot and runs tool-free.
      const routine = Effect.fn("RoutineLaunch.routine")(function* (
        threadId: ThreadId,
        checklistParts: ReadonlyArray<string>,
        precomputed?: {
          readonly builtIn: string;
          readonly modelSelection: ModelSelection;
        },
        preloadedVoice?: {
          readonly replies: DraftReplies;
          readonly modelSelection: ModelSelection;
          readonly fallbackNote?: string | undefined;
        },
      ) {
        const providerListForHeartbeat =
          precomputed === undefined && owner.kind === "heartbeat" && Option.isSome(providers)
            ? yield* providers.value.getProviders.pipe(Effect.orElseSucceed(() => undefined))
            : undefined;
        const parts =
          precomputed !== undefined
            ? precomputed
            : owner.kind === "heartbeat" && bot !== null
              ? yield* heartbeatLaunchParts({
                  sql,
                  projections,
                  projects,
                  botThreadId: owner.botThreadId,
                  botModel: bot.modelSelection,
                  taskId,
                  ...heartbeatOwnModel,
                  models,
                  providers: providerListForHeartbeat,
                  consecutiveFailures: owner.consecutiveFailures,
                  checklistPrompt: message.text,
                  previousHash: null,
                  isManual: true,
                }).pipe(
                  Effect.map((res) =>
                    "skipReason" in res
                      ? null
                      : { builtIn: res.builtIn, modelSelection: res.modelSelection },
                  ),
                )
              : null;
        const fallback =
          parts === null &&
          preloadedVoice === undefined &&
          owner.ownModel !== false &&
          bot !== null &&
          Option.isSome(providers)
            ? yield* nukoResolveRoutineModel(
                yield* providers.value.getProviders,
                input.modelSelection,
                owner.fallbackModel,
              )
            : null;
        const modelSelection =
          parts?.modelSelection ??
          preloadedVoice?.modelSelection ??
          fallback?.modelSelection ??
          (owner.ownModel === false && nukoIsBot(bot) ? bot.modelSelection : input.modelSelection);
        // Marked before the run starts and kept after the routine is gone: brief/voice/dream stay tool-free.
        if (owner.kind === "dream") {
          yield* markToolFreeThread(sql, threadId, taskId, modelSelection.instanceId).pipe(
            Effect.mapError((cause) =>
              refused(
                input,
                `Could not enforce tool-free isolation for the nightly dream run: ${cause.message}`,
              ),
            ),
          );
        } else if (brief || voice) {
          yield* markToolFreeThread(sql, threadId, taskId, modelSelection.instanceId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not mark a read-only routine run as tool-free.", {
                cause,
              }),
            ),
          );
        }
        const text = brief
          ? yield* briefText(modelSelection)
          : voice
            ? yield* voiceText(modelSelection, preloadedVoice?.replies)
            : catchUpRunText((yield* takenEventsText(sql, input.commandId)) ?? prompt);
        const launch = routineLaunchInput(
          { ...input, initialMessage: { ...message, text } },
          {
            threadId,
            botThreadId: owner.botThreadId,
            botName: bot?.title ?? "your Bot",
            builtIn: parts?.builtIn,
            checklistParts,
            modelFallback: preloadedVoice?.fallbackNote ?? fallback?.note,
            structuredJsonOnly: owner.kind === "dream",
          },
        );
        if (parts !== null) return { ...launch, modelSelection: parts.modelSelection };
        if (preloadedVoice !== undefined) {
          return { ...launch, modelSelection: preloadedVoice.modelSelection };
        }
        if (fallback !== null) {
          yield* Effect.logInfo("A routine's model is gone; it runs on its fallback model.", {
            taskId,
          });
          return { ...launch, modelSelection: fallback.modelSelection };
        }
        // A routine without a model of its own runs on its Bot's model as it is now.
        return owner.ownModel === false && nukoIsBot(bot)
          ? { ...launch, modelSelection: bot.modelSelection }
          : launch;
      });

      const dreamIsolation = (selection: ModelSelection) =>
        Option.isNone(providers)
          ? Effect.succeed(null)
          : providers.value.getProviders.pipe(
              Effect.map((list) => nukoDreamIsolation(list, selection)),
            );

      const resolveDreamModel = Effect.gen(function* () {
        const providerList = Option.isNone(providers) ? [] : yield* providers.value.getProviders;
        const fallback =
          owner.ownModel !== false && bot !== null && Option.isSome(providers)
            ? yield* nukoResolveRoutineModel(
                providerList,
                input.modelSelection,
                owner.fallbackModel,
              )
            : null;
        const rawSelection =
          fallback?.modelSelection ??
          (owner.ownModel === false && nukoIsBot(bot) ? bot.modelSelection : input.modelSelection);
        // Adapt BEFORE dreamLaunchParts persists the launch snapshot so retries/replays use the exact same effort.
        const selection = resolveAdaptiveInferencePolicy({
          taskKind: "dream",
          modelSelection: rawSelection,
          providers: providerList,
          consecutiveFailures: owner.consecutiveFailures,
          preserveExplicitEffort: true,
        }).modelSelection;
        const isolationOf = (candidate: ModelSelection) =>
          Option.isSome(providers) ? nukoDreamIsolation(providerList, candidate) : null;
        return { modelSelection: selection, isolationOf };
      });

      // Same command, same occurrence: a replayed launch reuses its worker thread and persisted dream snapshot.
      const recorded = yield* findOccurrence(sql, input.commandId);
      if (recorded?.state === "skipped") {
        return yield* refused(input, recorded.skipReason ?? "This run was skipped.");
      }
      const kept = isWebhookFire(input.commandId) && !(yield* watcherReadsEventsAgain(sql, taskId));
      const eventsWaitForAnotherRun = kept && recorded?.state === "abandoned";
      if (eventsWaitForAnotherRun) {
        return yield* refused(input, recorded.skipReason ?? "This run never started.");
      }
      if (recorded?.threadId != null) {
        if (owner.kind === "dream") {
          const persisted = yield* findDreamRun(sql, input.commandId);
          if (
            persisted === null ||
            persisted.skipReason !== null ||
            persisted.builtInText === null ||
            persisted.modelSelection === null
          ) {
            return yield* refused(
              input,
              persisted?.skipReason ?? "Dream launch snapshot is missing.",
            );
          }
          const isolation = yield* dreamIsolation(persisted.modelSelection);
          if (isolation === null) {
            return yield* refused(input, DREAM_NEEDS_ISOLATING_PROVIDER_REASON);
          }
          // Managed hooks are Claude's; an OpenCode run never starts them.
          if (isolation === "claude" && (yield* managedHooks(persisted.modelSelection))) {
            return yield* refused(input, DREAM_MANAGED_HOOKS_REASON);
          }
          return yield* routine(
            recorded.threadId,
            recorded.checklistParts ?? defaultChecklistParts,
            {
              builtIn: persisted.builtInText,
              modelSelection: persisted.modelSelection,
            },
          );
        }
        return yield* routine(recorded.threadId, recorded.checklistParts ?? defaultChecklistParts);
      }

      // Persist avoided-work directly via SQLite keyed by occurrence ID so timer-driven skips
      // (which run inside Scheduler's captured context without RsiService) are recorded idempotently.
      const noteAvoidedWork = (
        kind: "heartbeat_skip" | "voice_skip" | "dream_skip" | "routine_dedup",
        estimatedTokensSaved: number,
        estimatedUsdSaved: number,
        detail: string,
      ) =>
        ensureRsiTables(sql).pipe(
          Effect.andThen(
            recordAvoidedWorkRow(sql, {
              id: `aw-skip:${input.commandId}`,
              botThreadId: owner.botThreadId,
              kind,
              measuredTokensSaved: 0,
              estimatedTokensSaved,
              estimatedUsdSaved,
              detail,
              createdAt: startedAt,
            }),
          ),
          Effect.ignore,
        );

      const problem = yield* ownerProblem(owner, bot, input);
      if (problem !== null) {
        yield* PubSub.publish(events.ownersChanged, undefined);
        return yield* skip(input, owner, startedAt, problem);
      }
      if (kept && !isRunForWaitingEvents(input.commandId)) {
        yield* keepEvent(sql, {
          occurrenceId: input.commandId,
          taskId,
          text: message.text,
          receivedAt: startedAt,
        });
      }
      const waits = kept ? " Its event waits for the next run." : "";
      const active = yield* activeOccurrences(sql, taskId);
      const leftLaunching = active.filter(
        (occurrence) =>
          isTimedFire(input.commandId) &&
          occurrence.state === "launching" &&
          !events.startsInProgress.has(occurrence.occurrenceId),
      );
      const neverStarted = yield* Effect.filter(leftLaunching, ({ threadId }) =>
        threadId === null
          ? Effect.succeed(true)
          : threads.getThreadShell(threadId).pipe(
              Effect.map((shell) => shell === null),
              Effect.orElseSucceed(() => false),
            ),
      );
      const once =
        neverStarted.length > 0 && (yield* routineSchedule(sql, taskId))?.type === "once";
      for (const occurrence of neverStarted) {
        if (once && occurrence.startedAt < serverStartedAt) {
          return yield* skip(input, owner, startedAt, "The run a restart cut off starts again.");
        }
        yield* markOccurrence(sql, occurrence.occurrenceId, "abandoned", "This run never started.");
      }
      for (const occurrence of active) {
        if (neverStarted.includes(occurrence)) continue;
        const started = leftLaunching.includes(occurrence)
          ? { ...occurrence, state: "running" as const }
          : occurrence;
        if (yield* stillRunning(threads, goesOn, started, nowMs)) {
          const reason = `The last run was still working.${waits}`;
          yield* noteAvoidedWork("routine_dedup", 15_000, 0.03, reason);
          return yield* skip(input, owner, startedAt, reason);
        }
      }
      const everyMs = webhookEveryMs(owner.approvedTrigger);
      if (isWebhookFire(input.commandId) && everyMs > 0) {
        const last = yield* lastStartedAt(sql, taskId);
        if (last !== null && nowMs - Date.parse(last) < everyMs) {
          const limit =
            everyMs >= ROUTINE_UNAPPROVED_MIN_INTERVAL_MS
              ? "It ran less than an hour ago. A webhook routine runs at most hourly unless the user allows more."
              : `It ran less than ${Math.round(everyMs / 60_000)} minutes ago, the fastest rate the user allowed.`;
          const reason = `${limit}${waits}`;
          yield* noteAvoidedWork("routine_dedup", 15_000, 0.03, reason);
          return yield* skip(input, owner, startedAt, reason);
        }
      }

      const late = isTimedFire(input.commandId) ? yield* lateRoutineSlot(sql, taskId, now) : null;
      if (late !== null && late.notMadeUp !== null) {
        const reason = yield* recordMissedRun(sql, {
          occurrenceId: input.commandId,
          taskId,
          title: input.title,
          startedAt,
          ...late,
          notMadeUp: late.notMadeUp,
        });
        yield* PubSub.publish(events.launchFailureWakes, input.commandId);
        yield* PubSub.publish(events.changed, undefined);
        return yield* refused(input, reason);
      }

      const heartbeatProviders =
        owner.kind === "heartbeat" && Option.isSome(providers)
          ? yield* providers.value.getProviders.pipe(Effect.orElseSucceed(() => undefined))
          : undefined;

      // Deterministic unchanged-snapshot gate for scheduled heartbeats: skip with zero LLM cost.
      const heartbeatPrepared =
        owner.kind === "heartbeat" && bot !== null
          ? yield* heartbeatLaunchParts({
              sql,
              projections,
              projects,
              botThreadId: owner.botThreadId,
              botModel: bot.modelSelection,
              taskId,
              ...heartbeatOwnModel,
              models,
              providers: heartbeatProviders,
              consecutiveFailures: owner.consecutiveFailures,
              checklistPrompt: message.text,
              previousHash: owner.lastHeartbeatHash,
              isManual: isManualFire(input.commandId),
            })
          : null;
      if (heartbeatPrepared !== null && "skipReason" in heartbeatPrepared) {
        yield* noteAvoidedWork("heartbeat_skip", 18_000, 0.04, heartbeatPrepared.skipReason);
        return yield* skip(input, owner, startedAt, heartbeatPrepared.skipReason);
      }
      // nuko: a heartbeat program may stand in for the model on this tick (off unless switched on).
      if (heartbeatPrepared !== null && bot !== null) {
        const decision = yield* runHeartbeatProgram({
          sql,
          env: yield* HostProcess.Environment,
          taskId,
          botThreadId: owner.botThreadId,
          occurrenceId: input.commandId,
          checklistPrompt: message.text,
          snapshot: heartbeatPrepared.snapshot,
          evidenceComplete: heartbeatPrepared.evidenceComplete,
          isManual: isManualFire(input.commandId),
          at: startedAt,
          draw: yield* Random.next,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("A heartbeat program could not run; the model runs.", { cause }).pipe(
              Effect.as({ skip: false }),
            ),
          ),
        );
        if (decision.skip) {
          yield* noteAvoidedWork("heartbeat_skip", 18_000, 0.04, SCRIPT_SKIP_REASON);
          return yield* skip(input, owner, startedAt, SCRIPT_SKIP_REASON);
        }
      }

      // Deterministic pair-count gate for scheduled voice checks: resolve the final model (with
      // fallback) ONCE before reading private sent mail so mail read on Claude can never be passed
      // to a fallback non-Claude model.
      let preloadedVoice:
        | {
            readonly replies: DraftReplies;
            readonly modelSelection: ModelSelection;
            readonly fallbackNote?: string | undefined;
          }
        | undefined;
      if (voice && !isManualFire(input.commandId)) {
        const providerList = Option.isNone(providers) ? [] : yield* providers.value.getProviders;
        const voiceFallback =
          owner.ownModel !== false && bot !== null && Option.isSome(providers)
            ? yield* nukoResolveRoutineModel(
                providerList,
                input.modelSelection,
                owner.fallbackModel,
              )
            : null;
        const resolvedVoiceModel =
          voiceFallback?.modelSelection ??
          (owner.ownModel === false && nukoIsBot(bot) ? bot.modelSelection : input.modelSelection);
        const fetched = yield* readVoiceRepliesForModel(resolvedVoiceModel).pipe(
          Effect.map((replies) => ({ ok: true as const, replies })),
          Effect.catchCause(() => Effect.succeed({ ok: false as const, replies: undefined })),
        );
        if (fetched.ok) {
          const voiceSkip = shouldSkipVoiceCheck(fetched.replies);
          if (voiceSkip !== null) {
            yield* noteAvoidedWork("voice_skip", 14_000, 0.03, voiceSkip);
            return yield* skip(input, owner, startedAt, voiceSkip);
          }
          preloadedVoice = {
            replies: fetched.replies,
            modelSelection: resolvedVoiceModel,
            ...(voiceFallback?.note === undefined ? {} : { fallbackNote: voiceFallback.note }),
          };
        }
      }

      // Tool-isolation and activity gate for nightly dream runs: skip cleanly with zero LLM cost.
      const dreamPrepared =
        owner.kind === "dream" && bot !== null
          ? yield* resolveDreamModel.pipe(
              Effect.flatMap(({ modelSelection, isolationOf }) =>
                dreamLaunchParts({
                  sql,
                  projections,
                  botThreadId: owner.botThreadId,
                  modelSelection,
                  taskId,
                  occurrenceId: input.commandId,
                  startedAt,
                  isolationOf,
                  managedHooks,
                  // nuko: the day review runs on the routine's own model, then its fallback.
                  dayReview: dayReview({
                    sql,
                    botThreadId: owner.botThreadId,
                    botProviderInstanceId: bot.modelSelection.instanceId,
                    taskId,
                    occurrenceId: input.commandId,
                    startedAt,
                    primary:
                      owner.ownModel === false && nukoIsBot(bot)
                        ? bot.modelSelection
                        : input.modelSelection,
                    fallback: owner.fallbackModel,
                    isClaude: (selection) =>
                      Effect.map(dreamIsolation(selection), (isolation) => isolation === "claude"),
                    managedHooks,
                  }).pipe(
                    // nuko: the nightly memory cleanup runs after the day review, even when the
                    // dream then skips, and reads what the review saw settle.
                    Effect.tap(() =>
                      nightlyCleanup({
                        sql,
                        occurrenceId: input.commandId,
                        startedAt,
                        ownerBotThreadId: owner.botThreadId,
                        ownerProviderInstanceId: bot.modelSelection.instanceId,
                      }),
                    ),
                  ),
                }),
              ),
            )
          : null;
      if (dreamPrepared !== null && "skipReason" in dreamPrepared) {
        yield* noteAvoidedWork(
          "dream_skip",
          dreamPrepared.avoidedEligibleRun ? 35_000 : 0,
          dreamPrepared.avoidedEligibleRun ? 0.08 : 0,
          dreamPrepared.skipReason,
        );
        return yield* skip(input, owner, startedAt, dreamPrepared.skipReason);
      }

      // Deterministic symbolic pre-check gate for scheduled custom routines: skip with zero LLM
      // cost only when an adopted, shadow-verified pre-check recipe proves nothing to report.
      // Webhook fires, catch-up fires, manual runs, prior failures, errors, timeouts, missing
      // params, or unfamiliar shapes always fall back immediately to the full LLM.
      if (
        owner.kind === null &&
        !brief &&
        !voice &&
        !isCatchUp &&
        !isManualFire(input.commandId) &&
        !isWebhookFire(input.commandId) &&
        owner.consecutiveFailures === 0
      ) {
        const launchDefinition = {
          prompt: message.text,
          projectId: input.projectId,
          kind: owner.kind,
        };
        const preCheckBinding = yield* getRoutinePreCheckBinding(sql, taskId).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (
          preCheckBinding !== null &&
          preCheckBinding.enabled &&
          preCheckBinding.botThreadId === owner.botThreadId
        ) {
          const callTimeExecutor = yield* Effect.serviceOption(RoutinePreCheckExecutor);
          const activeExecutor = Option.getOrElse(callTimeExecutor, () => preCheckExecutor);
          const preCheckResult = yield* evaluateRoutinePreCheckRecipe(sql, {
            botThreadId: owner.botThreadId,
            taskId,
            recipeId: preCheckBinding.preCheckRecipeId,
            occurrenceId: input.commandId,
            executor: activeExecutor,
            runtimeParams: preCheckBinding.params,
            launchDefinition,
            verifyAndCommitSkip: Effect.fn("RoutineLaunch.verifyAndCommitPreCheckSkip")(
              function* (txSql, skipReason) {
                const liveOwner = yield* findRoutineOwner(txSql, taskId);
                if (
                  liveOwner === null ||
                  liveOwner.kind !== null ||
                  liveOwner.botThreadId !== owner.botThreadId ||
                  liveOwner.disabledReason !== null ||
                  liveOwner.consecutiveFailures !== 0
                ) {
                  return false;
                }
                const existingOcc = yield* findOccurrence(txSql, input.commandId);
                if (existingOcc !== null) {
                  return false;
                }
                yield* insertOccurrence(txSql, {
                  occurrenceId: input.commandId,
                  taskId: owner.taskId,
                  threadId: null,
                  messageId: null,
                  state: "skipped",
                  startedAt,
                  skipReason,
                });
                return true;
              },
            ),
          });
          if (preCheckResult.decision === "skip") {
            yield* PubSub.publish(events.changed, undefined);
            return yield* refused(input, preCheckResult.skipReason);
          }
        }
        // Server-owned shadow prediction capture for any candidate pre-check watches registered on
        // this routine. Runs strictly before the LLM launches; settlement compares it to the
        // authoritative server result without trusting caller-supplied outcomes.
        const shadowCallTimeExecutor = yield* Effect.serviceOption(RoutinePreCheckExecutor);
        const shadowActiveExecutor = Option.getOrElse(
          shadowCallTimeExecutor,
          () => preCheckExecutor,
        );
        yield* captureRoutineShadowPredictionsAtLaunch(sql, {
          botThreadId: owner.botThreadId,
          taskId,
          occurrenceId: input.commandId,
          executor: shadowActiveExecutor,
          startedAt,
          launchDefinition,
        }).pipe(Effect.ignoreCause);
      }

      // Chosen here and stored first, so clients know the worker before it can finish.
      const threadId = ThreadId.make(yield* random.uuidV4().pipe(Effect.orDie));
      if (owner.kind === "dream" && dreamPrepared !== null) {
        yield* markToolFreeThread(
          sql,
          threadId,
          taskId,
          dreamPrepared.modelSelection.instanceId,
        ).pipe(
          Effect.mapError((cause) =>
            refused(
              input,
              `Could not enforce tool-free isolation for the nightly dream run: ${cause.message}`,
            ),
          ),
        );
      }
      const claimed = insertOccurrence(sql, {
        occurrenceId: input.commandId,
        taskId,
        threadId,
        messageId: message.messageId ?? null,
        state: "launching",
        startedAt,
        dueAt: late?.dueAt,
        checklistParts: defaultChecklistParts,
        heartbeatHash: heartbeatPrepared?.snapshotHash ?? null,
        memoryTools: owner.memoryTools && !brief && !voice && owner.kind !== "dream",
      });
      const launching = kept
        ? claimed.pipe(Effect.andThen(takeWaitingEvents(sql, taskId, input.commandId)))
        : claimed;
      yield* decideOccurrence(
        sql,
        input.commandId,
        isWebhookFire(input.commandId)
          ? launching.pipe(
              Effect.andThen(recordRunEvents(sql, { id: input.commandId, taskId, startedAt })),
            )
          : launching,
      );
      yield* PubSub.publish(events.changed, undefined);
      return yield* routine(
        threadId,
        defaultChecklistParts,
        dreamPrepared !== null && !("skipReason" in dreamPrepared)
          ? dreamPrepared
          : heartbeatPrepared === null
            ? undefined
            : {
                builtIn: heartbeatPrepared.builtIn,
                modelSelection: heartbeatPrepared.modelSelection,
              },
        preloadedVoice,
      );
    });

    const recordStartFailure = Effect.fn("RoutineLaunch.recordStartFailure")(
      function* (
        input: ThreadLaunchService.ThreadLaunchInput,
        reason: string,
        wakeAtOnce: boolean,
      ) {
        const taskId = input.initialMessage?.scheduledTaskId;
        if (taskId === undefined) return;
        const at = DateTime.formatIso(yield* DateTime.now);
        const recorded = yield* sql.withTransaction(
          Effect.gen(function* () {
            if ((yield* findOccurrence(sql, input.commandId)) === null) {
              yield* insertOccurrence(sql, {
                occurrenceId: input.commandId,
                taskId,
                threadId: null,
                messageId: null,
                state: "launching",
                startedAt: at,
              });
            }
            return yield* recordLaunchFailure(sql, {
              occurrenceId: input.commandId,
              title: input.title,
              reason,
              at,
              wakeAtOnce,
            });
          }),
        );
        if (recorded.wake) yield* PubSub.publish(events.launchFailureWakes, input.commandId);
        yield* PubSub.publish(events.changed, undefined);
      },
      (write, { commandId }) =>
        write.pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Could not save a routine's failed start.", { commandId, cause }),
          ),
          Effect.retry({
            while: () => isTimedFire(commandId),
            schedule: Schedule.spaced("30 seconds"),
            times: HALF_MINUTES_IN_A_DAY,
          }),
          Effect.ignoreCause({ log: true }),
        ),
    );

    const couldNotPrepare = (
      input: ThreadLaunchService.ThreadLaunchInput,
      reason: string,
      wakeAtOnce: boolean,
    ) =>
      recordStartFailure(input, reason, wakeAtOnce).pipe(
        Effect.andThen(Effect.fail(refused(input, reason))),
      );

    const couldNotRead = Effect.fn("RoutineLaunch.couldNotRead")(function* (
      input: ThreadLaunchService.ThreadLaunchInput,
      reason: string,
    ) {
      const recorded = yield* findOccurrence(sql, input.commandId).pipe(
        Effect.orElseSucceed(() => null),
      );
      const senderMustRetry = isWebhookFire(input.commandId) && recorded === null;
      if (senderMustRetry) return yield* refused(input, reason);
      return yield* couldNotPrepare(input, reason, false);
    });

    const launches = ThreadLaunchService.ThreadLaunchService.of({
      ...base,
      launch: Effect.fn("RoutineLaunch.launch")(function* (input) {
        const prepared = yield* prepare(input).pipe(
          Effect.catchTags({
            SqlError: (cause) =>
              couldNotRead(input, `Could not record the routine run: ${cause.message}`),
            RoutineOwnerUnreadableError: (error) => couldNotRead(input, error.message),
            NukoRoutineModelUnavailableError: (error) =>
              couldNotPrepare(input, error.message, true),
          }),
        );
        if (prepared === null) return yield* base.launch(input);
        const launched = yield* base.launch(prepared).pipe(
          Effect.tapError((error) =>
            Effect.all([
              // A routine that cannot start is a failure its Bot hears about, not a quiet skip.
              recordStartFailure(input, launchFailureReason(error), false),
              discardPendingRoutinePreCheckSnapshot(sql, input.commandId).pipe(Effect.ignore),
              discardPendingRoutineShadowPredictions(sql, input.commandId).pipe(Effect.ignore),
            ]),
          ),
        );
        yield* markOccurrence(sql, input.commandId, "running").pipe(Effect.ignore);
        yield* PubSub.publish(events.changed, undefined);
        return launched;
      }),
    });
    return ThreadLaunchService.ThreadLaunchService.of({
      ...launches,
      launch: Effect.fn("RoutineLaunch.trackStart")((input) =>
        Effect.acquireUseRelease(
          Effect.sync(() => events.startsInProgress.add(input.commandId)),
          () => launches.launch(input),
          () => Effect.sync(() => events.startsInProgress.delete(input.commandId)),
        ),
      ),
    });
  }),
).pipe(Layer.provide(EffectOutbox.layer));

export const routineScheduledTasks = <E, R, E2, R2>(
  inner: Layer.Layer<ScheduledTaskService.ScheduledTaskService, E, R>,
  projectionStore: Layer.Layer<ProjectionStore.ProjectionStoreV2, E2, R2>,
) => {
  const tasks = Layer.effect(
    ScheduledTaskService.ScheduledTaskService,
    Effect.gen(function* () {
      const base = yield* ScheduledTaskService.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;
      const events = yield* RoutineEvents.RoutineEvents;
      return ScheduledTaskService.ScheduledTaskService.of({
        ...base,
        upsert: Effect.fn("RoutineTasks.upsert")(function* (input) {
          const owner =
            input.id === undefined
              ? null
              : yield* findRoutineOwner(sql, input.id).pipe(Effect.orElseSucceed(() => null));
          if (owner === null) return yield* base.upsert(input);
          // Settings, schedule_task and other callers would skip the floor and bind threads.
          if (Option.isNone(yield* Effect.serviceOption(RoutineEvents.RoutineSaveScope))) {
            return yield* new ScheduledTaskError({
              message: "This is a Bot's routine. Change it on the Bot's page, or ask the Bot.",
              taskId: owner.taskId,
            });
          }
          // A routine runs each time in a fresh worker, never in a bound thread.
          const { threadId: _threadId, ...rest } = input;
          return yield* base.upsert({ ...rest, threadMode: "new_thread", unbindThread: true });
        }),
        setEnabled: Effect.fn("RoutineTasks.setEnabled")(function* (input) {
          // The routine service's own toggles (archive and restore) leave a waiting request be.
          if (Option.isSome(yield* Effect.serviceOption(RoutineEvents.RoutineSaveScope))) {
            return yield* base.setEnabled(input);
          }
          // A user's pause or resume also applies to a request still waiting, so Allow never
          // undoes it; under the routine lock, so a decision cannot interleave.
          return yield* events.lock.withPermit(
            Effect.gen(function* () {
              const result = yield* base.setEnabled(input);
              const owner = yield* findRoutineOwner(sql, input.id).pipe(
                Effect.orElseSucceed(() => null),
              );
              // The user's own toggle also outranks a pause the Bot's archive or away guard made,
              // so a later restore does not undo it; re-enabling clears any failure streak or pending pause.
              if (
                owner !== null &&
                (input.enabled ||
                  owner.pendingChange !== null ||
                  owner.pausedWithBot ||
                  owner.pausedWhileAway)
              ) {
                if (input.enabled) {
                  yield* resetRoutineFailures(sql, input.id).pipe(
                    Effect.ignoreCause({ log: true }),
                  );
                }
                if (owner.pendingChange !== null || owner.pausedWithBot || owner.pausedWhileAway) {
                  yield* updateRoutineOwner(sql, input.id, {
                    pausedWithBot: false,
                    pausedWhileAway: false,
                    ...(owner.pendingChange === null
                      ? {}
                      : { pending: { ...owner.pendingChange, enabled: input.enabled } }),
                  }).pipe(Effect.ignoreCause({ log: true }));
                  if (owner.pausedWhileAway) {
                    yield* clearAwayPausePromptIfEmpty(sql).pipe(Effect.ignoreCause({ log: true }));
                  }
                }
                yield* PubSub.publish(events.changed, undefined);
              }
              return result;
            }),
          );
        }),
        delete: Effect.fn("RoutineTasks.delete")(function* (input) {
          return yield* events.lock.withPermit(
            Effect.gen(function* () {
              const result = yield* base.delete(input);
              yield* deleteRoutineOwner(sql, input.id).pipe(Effect.ignoreCause({ log: true }));
              yield* removeRoutinePreCheckBinding(sql, input.id).pipe(
                Effect.ignoreCause({ log: true }),
              );
              yield* clearAwayPausePromptIfEmpty(sql).pipe(Effect.ignoreCause({ log: true }));
              yield* PubSub.publish(events.changed, undefined);
              return result;
            }),
          );
        }),
        runNow: Effect.fn("RoutineTasks.runNow")(function* (input) {
          // A Bot cannot trigger its paused nightly dream via run_scheduled_task_now before the user opts in.
          const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
          if (Option.isSome(scope) && scope.value.thread !== undefined) {
            const owner = yield* findRoutineOwner(sql, input.id).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (owner?.kind === "dream") {
              const { tasks } = yield* base.list();
              const task = tasks.find((candidate) => candidate.id === input.id);
              if (task !== undefined && !task.enabled) {
                return yield* new ScheduledTaskError({
                  message: "Only the user can run or enable a Bot's paused nightly dream routine.",
                  taskId: owner.taskId,
                });
              }
            }
          }
          return yield* base.runNow(input);
        }),
      });
    }),
  );

  return tasks.pipe(
    Layer.provide(inner.pipe(Layer.provide(routineLaunches), Layer.provide(restartPauseLayer))),
    Layer.provideMerge(Layer.merge(RoutineEvents.layer, projectionStore)),
  );
};
