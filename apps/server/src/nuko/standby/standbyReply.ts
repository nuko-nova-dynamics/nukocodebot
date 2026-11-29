import { CommandId, type StandbyExchange, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import { banksForBot } from "../memory/banks.ts";
import { configuredMemory } from "../memory/config.ts";
import { recallBanks } from "../memory/hindsight.ts";
import type { Enrollment } from "./peerCopy.ts";
import { standbyError } from "./peerCopy.ts";
import { standbyReplyPrompt } from "./replyPrompt.ts";
import type { StandbySnapshot } from "./snapshot.ts";

const selectNativeModel = Effect.fn("StandbyChat.selectNativeModel")(function* (
  copy: StandbySnapshot,
) {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const instances = yield* registry.listInstances;
  for (const instance of instances) {
    if (instance.driverKind !== copy.providerDriver || !instance.enabled) continue;
    const provider = yield* instance.snapshot.getSnapshot;
    const model = provider.models.find(
      ({ slug, aliases }) =>
        slug === copy.modelSelection.model || aliases?.includes(copy.modelSelection.model),
    );
    if (provider.installed && provider.auth.status !== "unauthenticated" && model !== undefined) {
      return { instanceId: instance.instanceId, model: model.slug };
    }
  }
  return yield* standbyError("The bot's model is unavailable on standby.");
});

export const ensureStandInThread = Effect.fn("StandbyChat.ensureThread")(
  function* (enrollment: Enrollment, copy: StandbySnapshot) {
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const launches = yield* ThreadLaunchService.ThreadLaunchService;
    const selected = yield* selectNativeModel(copy);
    const { projectId } = yield* folders.ensureScratchProject;
    const localThreadId = ThreadId.make(`standby-${enrollment.enrollmentId}`);
    yield* launches.launch({
      commandId: CommandId.make(`standby-thread:${enrollment.enrollmentId}`),
      threadId: localThreadId,
      projectId,
      title: copy.name,
      generateTitle: false,
      modelSelection: selected,
      runtimeMode: "approval-required",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      createdBy: "system",
      creationSource: "server",
      botConfig: {
        enabled: true,
        muteChildren: true,
        ...(copy.botConfig.avatar === undefined ? {} : { avatar: copy.botConfig.avatar }),
        standbyOf: { homeEnvironmentId: enrollment.home, botThreadId: enrollment.bot },
      },
    });
    return localThreadId;
  },
  Effect.mapError(() => standbyError("The standby could not prepare this bot’s chat.")),
);

export const standbyReplyModel = Effect.fn("StandbyChat.replyModel")(
  function* () {
    const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
    const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const selection = settings.textGenerationModelSelection;
    const textGenerator = settings.textGenerators[selection.instanceId];
    const instance = yield* registry.getInstance(selection.instanceId);
    if (
      textGenerator?.enabled === true ||
      (instance?.enabled === true && instance.textGeneration.generateStandbySummary !== undefined)
    ) {
      return selection;
    }
    return yield* standbyError("Choose a tool-free text generation model on standby.");
  },
  Effect.mapError(() => standbyError("Choose a tool-free text generation model on standby.")),
);

export const generateStandbyReply = Effect.fn("StandbyChat.generateReply")(
  function* (copy: StandbySnapshot, past: readonly StandbyExchange[], text: string) {
    const generation = yield* TextGeneration.TextGeneration;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-standby-reply-" });
    const modelSelection = yield* standbyReplyModel();
    if (generation.generateStandbySummary === undefined)
      return yield* standbyError("Choose a tool-free text generation model on standby.");

    const bankIds = [copy.banks.own, copy.banks.shared, ...copy.banks.archives];
    const assigned =
      configuredMemory === undefined ? undefined : banksForBot(configuredMemory, copy.botThreadId);
    const recalled =
      configuredMemory !== undefined &&
      configuredMemory.url.href === copy.banks.url &&
      assigned?.own === copy.banks.own &&
      assigned.shared === copy.banks.shared &&
      copy.banks.archives.every((bank) => assigned.archives.includes(bank))
        ? yield* recallBanks(configuredMemory, bankIds, text.slice(0, 4000), 250, 3000)
        : { matches: [], unavailableBanks: bankIds };
    const memoryUnavailable = recalled.unavailableBanks.length > 0;
    const prompt = standbyReplyPrompt(
      { ...copy, summary: copy.summary.text },
      past,
      text,
      recalled.matches,
      memoryUnavailable,
    );
    const result = yield* generation.generateStandbySummary({
      cwd: path.resolve(cwd),
      modelSelection,
      prompt,
    });
    const reply = result.summary.trim();
    if (reply === "" || Buffer.byteLength(reply, "utf8") > 32_000)
      return yield* standbyError("The standby model returned an empty or oversized reply.");
    return { reply, memoryUnavailable };
  },
  Effect.scoped,
  Effect.timeout("45 seconds"),
  Effect.mapError(() => standbyError("The standby could not finish this reply.")),
);
