import {
  EnvironmentId,
  type ModelSelection,
  type ProviderInstanceId,
  TextGenerationError,
  ThreadId,
} from "@t3tools/contracts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as SqlClient from "effect/sql/SqlClient";

import * as DeviceService from "../../device/DeviceService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PreviewManager from "../../preview/Manager.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ServerConfig from "../../config.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import { InstaboxClient } from "../boxes/instabox.ts";
import { NUKO_BOT_RULES } from "../botRules.ts";
import { activeConstitutionStore } from "../constitution/store.ts";
import { linkedWorkerScope } from "../linkedWorkerLaunches.ts";
import { readBotCopyFiles } from "../standby/botFiles.ts";
import type { LinkedReader } from "./collector.ts";
import { capDayReviewStage, dayReviewUnavailableSection, runDayReviewStage } from "./dayReview.ts";
import { makeLeftoverProbe } from "./leftovers.ts";
import type { DayReviewGenerate } from "./model.ts";

const LINKED_CALL_TIMEOUT = "30 seconds";
/** One model call; a primary that runs out still leaves the fallback room inside the cap. */
const MODEL_RESPONSE_TIMEOUT = "2 minutes";
/**
 * The whole stage, setup to RSI delivery, with the review's own 4.5-minute cap inside it. It runs in
 * the scheduler's serial pass, so it stays well under a fixed-time task's 10-minute grace.
 */
const STAGE_TIMEOUT_MS = 5 * 60_000;
/** The end of the stage's time kept for saving a timed-out record. */
const STAGE_SAVE_RESERVE_MS = 5_000;
/** Time for cancelling provider work, saving the review and delivering findings to RSI. */
const REVIEW_FINALIZE_RESERVE_MS = 25_000;
const BOX_LIST_TIMEOUT = "30 seconds";

/**
 * Claude's managed hooks would see the untrusted text a day review reads, so while they are active
 * a Claude model fails its call and the review moves on to the next model, recording why.
 */
export const withoutClaudeUnderManagedHooks =
  (
    generate: DayReviewGenerate,
    isClaude: (selection: ModelSelection) => Effect.Effect<boolean>,
    managedHooks: Effect.Effect<boolean>,
  ): DayReviewGenerate =>
  (call) =>
    isClaude(call.modelSelection).pipe(
      Effect.flatMap((claude) => (claude ? managedHooks : Effect.succeed(false))),
      Effect.flatMap((blocked) =>
        blocked
          ? Effect.fail(
              new TextGenerationError({
                operation: "generateDayReview",
                detail:
                  "Claude managed hooks are active on this machine, so Claude models are skipped.",
              }),
            )
          : generate(call),
      ),
    );

/** The owner's standing rules for a Bot: its instructions, then the Nuko Bot rules. */
export const readStandingRules = (baseDir: string, botThreadId: ThreadId) =>
  readBotCopyFiles(baseDir, botThreadId).pipe(
    Effect.map(({ preferences }) => preferences),
    Effect.orElseSucceed(() => ""),
    Effect.map((preferences) =>
      [preferences.trim(), "Nuko Bot rules every Bot follows:", NUKO_BOT_RULES]
        .filter((part) => part !== "")
        .join("\n\n"),
    ),
  );

const readBotPreferences = (baseDir: string, botThreadId: ThreadId) =>
  readBotCopyFiles(baseDir, botThreadId).pipe(
    Effect.map(({ preferences }) => preferences.trim()),
    Effect.orElseSucceed(() => ""),
  );

const readAllBotPreferences = Effect.fn("DayReview.readAllBotPreferences")(function* (input: {
  readonly baseDir: string;
  readonly botThreadId: ThreadId;
  readonly currentRules: string;
  readonly projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "listBots"> | null;
  readonly path: Path.Path;
}) {
  const listed =
    input.projections === null
      ? []
      : yield* input.projections.listBots().pipe(Effect.orElseSucceed(() => []));
  const bots = listed.some((bot) => bot.threadId === input.botThreadId)
    ? listed
    : [{ threadId: input.botThreadId, title: "" }, ...listed];
  const entries = yield* Effect.forEach(
    bots,
    (bot) =>
      (bot.threadId === input.botThreadId
        ? Effect.succeed(input.currentRules)
        : readBotPreferences(input.baseDir, bot.threadId).pipe(
            Effect.provideService(Path.Path, input.path),
            Effect.catchCause(() => Effect.succeed("")),
          )
      ).pipe(
        Effect.map((rules) => ({
          botThreadId: bot.threadId,
          bot: bot.title.trim() === "" ? bot.threadId : bot.title.trim(),
          rules,
        })),
      ),
    { concurrency: 8 },
  );
  return entries.filter((entry) => entry.rules.trim() !== "");
});

const sharedStandingRules = () => {
  const shared = activeConstitutionStore()
    .listActiveSharedRules()
    .map((rule) => `- ${rule.text}`)
    .join("\n");
  return [shared, "Nuko Bot rules every Bot follows:", NUKO_BOT_RULES]
    .filter((part) => part !== "")
    .join("\n\n");
};

/** The day review's model call through the server's tool-free text generation. */
export const textGenerationDayReview =
  (generation: ProviderTextGeneration, cwd: string): DayReviewGenerate =>
  ({ modelSelection, prompt, onUsage }) =>
    generation.generateDayReview === undefined
      ? Effect.fail(
          new TextGenerationError({
            operation: "generateDayReview",
            detail: "This server's text generation has no day review operation.",
          }),
        )
      : generation.generateDayReview({
          cwd,
          prompt,
          modelSelection,
          onUsage,
          responseTimeout: MODEL_RESPONSE_TIMEOUT,
        });

/** Linked machines through the peer client, under the Bot's linked-worker scope. */
const peerLinkedReader = (input: {
  readonly forwarding: PeerForwarding.PeerForwarding["Service"];
  readonly links: PeerLinks.PeerLinks["Service"];
  readonly homeEnvironmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly botProviderInstanceId: ProviderInstanceId;
}): LinkedReader => {
  const scope = linkedWorkerScope(
    input.homeEnvironmentId,
    input.botThreadId,
    input.botProviderInstanceId,
  );
  return {
    links: input.links.disabled === undefined ? input.links.list : Effect.succeed([]),
    listThreads: (environmentId, cursor) =>
      input.forwarding
        .call(scope, OrchestratorToolkit.tools.t3_thread_list, EnvironmentId.make(environmentId), {
          allProjects: true,
          cursor,
          limit: 100,
        })
        .pipe(Effect.timeout(LINKED_CALL_TIMEOUT)),
    readThread: (environmentId, threadId, from) =>
      // Through `call`, so an older peer still returns the newest page for a read from the end.
      input.forwarding
        .call(scope, OrchestratorToolkit.tools.t3_thread_read, EnvironmentId.make(environmentId), {
          threadId: ThreadId.make(threadId),
          view: "messages",
          limit: from === "start" ? 3 : 30,
          runLimit: 5,
          maxCharsPerItem: 4_000,
          ...(from === "start" ? { afterPosition: -1 } : {}),
        })
        .pipe(Effect.timeout(LINKED_CALL_TIMEOUT)),
  };
};

/**
 * Captures, once at launcher build, the services the day review uses; each may be missing in a
 * narrow test or service context, and the review then reports what it could not do.
 */
export const makeDayReviewRunner = Effect.gen(function* () {
  const generation = yield* Effect.serviceOption(TextGeneration);
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  const instabox = yield* InstaboxClient;
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const probeLeftovers = makeLeftoverProbe({
    devices: yield* Effect.serviceOption(DeviceService.DeviceService),
    previews: yield* Effect.serviceOption(PreviewManager.PreviewManager),
    ports: yield* Effect.serviceOption(PortScanner.PortDiscovery),
  });

  return (input: {
    readonly sql: SqlClient.SqlClient;
    readonly botThreadId: ThreadId;
    readonly botProviderInstanceId: ProviderInstanceId;
    readonly taskId: string;
    readonly occurrenceId: string;
    readonly startedAt: string;
    readonly primary: ModelSelection | null;
    readonly fallback: ModelSelection | null;
    readonly isClaude: (selection: ModelSelection) => Effect.Effect<boolean>;
    readonly managedHooks: Effect.Effect<boolean>;
  }): Effect.Effect<string> =>
    capDayReviewStage(
      Effect.fnUntraced(function* (stageStartedMs: number) {
        const descriptor = Option.isSome(environment)
          ? yield* environment.value.getDescriptor.pipe(
              Effect.asSome,
              Effect.catchCause(() => Effect.succeedNone),
            )
          : Option.none();
        const homeEnvironmentId = Option.map(descriptor, (value) => value.environmentId);
        const standingRules = sharedStandingRules();
        const botStandingRules =
          Option.isSome(config) && Option.isSome(path)
            ? yield* readBotPreferences(config.value.baseDir, input.botThreadId).pipe(
                Effect.provideService(Path.Path, path.value),
                Effect.catchCause(() => Effect.succeed("")),
              )
            : "";
        const botPreferences =
          Option.isSome(config) && Option.isSome(path)
            ? yield* readAllBotPreferences({
                baseDir: config.value.baseDir,
                botThreadId: input.botThreadId,
                currentRules: botStandingRules,
                projections: Option.getOrNull(projections),
                path: path.value,
              })
            : [];
        // The model runs in an empty folder: a runner that keeps a read tool finds nothing there.
        const cwd = Option.isSome(fs)
          ? yield* fs.value
              .makeTempDirectoryScoped({ prefix: "nuko-day-review-" })
              .pipe(Effect.catchCause(() => Effect.succeed(null)))
          : null;
        return yield* runDayReviewStage({
          sql: input.sql,
          occurrenceId: input.occurrenceId,
          taskId: input.taskId,
          computeDeadlineMs:
            stageStartedMs + STAGE_TIMEOUT_MS - STAGE_SAVE_RESERVE_MS - REVIEW_FINALIZE_RESERVE_MS,
          botThreadId: input.botThreadId,
          startedAt: input.startedAt,
          machine: Option.match(descriptor, {
            onNone: () => "this machine",
            onSome: (value) => value.label,
          }),
          environmentId: Option.getOrNull(homeEnvironmentId),
          primary: input.primary,
          fallback: input.fallback,
          generate:
            Option.isSome(generation) && cwd !== null
              ? withoutClaudeUnderManagedHooks(
                  textGenerationDayReview(generation.value, cwd),
                  input.isClaude,
                  input.managedHooks,
                )
              : null,
          linked:
            Option.isSome(forwarding) && Option.isSome(links) && Option.isSome(homeEnvironmentId)
              ? peerLinkedReader({
                  forwarding: forwarding.value,
                  links: links.value,
                  homeEnvironmentId: homeEnvironmentId.value,
                  botThreadId: input.botThreadId,
                  botProviderInstanceId: input.botProviderInstanceId,
                })
              : null,
          standingRules,
          botStandingRules,
          botPreferences,
          probeLeftovers,
          // `instabox ls` wakes nothing; it runs only when this server owns boxes.
          runningBoxes: Option.isSome(homeEnvironmentId)
            ? input.sql<{ readonly n: number }>`
            SELECT COUNT(*) AS n FROM nuko_boxes WHERE state NOT IN ('deleted', 'failed')
          `.pipe(
                // No box table: this server has never made a box.
                Effect.orElseSucceed(() => [{ n: 0 }]),
                Effect.flatMap((rows) =>
                  (rows[0]?.n ?? 0) === 0
                    ? Effect.succeed(new Set<string>())
                    : instabox
                        .list({ "managed-by": "nuko", "owner-env": homeEnvironmentId.value })
                        .pipe(
                          Effect.timeout(BOX_LIST_TIMEOUT),
                          Effect.map(
                            (boxes) =>
                              new Set(
                                boxes.filter((box) => box.state === "running").map((box) => box.id),
                              ),
                          ),
                          Effect.orElseSucceed(() => null),
                        ),
                ),
              )
            : undefined,
        });
      }, Effect.scoped),
      input,
      STAGE_TIMEOUT_MS,
      STAGE_SAVE_RESERVE_MS,
    ).pipe(
      // Nothing in the day review may stop the dream: setup that dies becomes the note.
      Effect.catchCause((cause) =>
        Effect.logWarning("The day review could not start.", { cause }).pipe(
          Effect.as(dayReviewUnavailableSection("the day review could not start")),
        ),
      ),
    );
});
