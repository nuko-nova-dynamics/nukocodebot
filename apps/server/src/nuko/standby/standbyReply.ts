import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { StandbyExchange } from "@t3tools/contracts/nuko/standbyChat";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import { hasClaudeManagedMcpConfig } from "../../provider/Drivers/ClaudeHome.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import { banksForBot } from "../memory/banks.ts";
import { configuredMemory } from "../memory/config.ts";
import { recallBanks } from "../memory/hindsight.ts";
import {
  checkedOutput,
  chooseToolFreeModel,
  generationFailure,
  logGenerationFailure,
  signInForStandby,
  unavailableToolFreeModel,
} from "./generation.ts";
import type { Enrollment } from "./peerCopy.ts";
import { standbyError } from "./peerCopy.ts";
import { standbyReplyPrompt } from "./replyPrompt.ts";
import type { StandbySnapshot } from "./snapshot.ts";

const providerReady = (provider: ServerProvider) =>
  provider.installed && provider.status !== "error" && provider.status !== "disabled";

const selectNativeModel = Effect.fn("StandbyChat.selectNativeModel")(function* (
  copy: StandbySnapshot,
) {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const instances = yield* registry.listInstances;
  const preferred = instances.find(
    (instance) => instance.instanceId === copy.modelSelection.instanceId,
  );
  const candidates = preferred
    ? [preferred, ...instances.filter((instance) => instance !== preferred)]
    : instances;
  let needsSignIn = false;
  for (const instance of candidates) {
    if (instance.driverKind !== copy.providerDriver || !instance.enabled) continue;
    const provider = yield* instance.snapshot.getSnapshot;
    const model = provider.models.find(
      ({ slug, aliases }) =>
        slug === copy.modelSelection.model || aliases?.includes(copy.modelSelection.model),
    );
    if (!provider.installed || model === undefined) continue;
    if (provider.auth.status === "unauthenticated") {
      needsSignIn = true;
      continue;
    }
    if (providerReady(provider)) return { instanceId: instance.instanceId, model: model.slug };
  }
  if (needsSignIn) return yield* standbyError("Sign in to this bot’s provider on standby.");
  return yield* standbyError("Set up the bot’s provider and model on standby.");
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
  Effect.mapError((error) =>
    error._tag === "StandbyError"
      ? error
      : standbyError("The standby could not prepare this bot’s chat."),
  ),
);

export const standbyReplyModel = Effect.fn("StandbyChat.replyModel")(function* (
  copy: StandbySnapshot,
) {
  const native = yield* selectNativeModel(copy);
  const { selection, instance } = yield* chooseToolFreeModel(
    { ...copy.modelSelection, ...native },
    "standby",
  );
  if (instance) {
    const provider = yield* instance.snapshot.getSnapshot;
    if (provider.auth.status === "unauthenticated") return yield* signInForStandby();
    if (!providerReady(provider))
      return yield* standbyError("Set up the selected text generation provider on standby.");
    if (instance.driverKind === "claudeAgent" && (yield* hasClaudeManagedMcpConfig())) {
      return yield* standbyError(
        "Choose another text generation provider because Claude requires managed tools on this machine.",
      );
    }
  }
  return selection;
});

export const generateStandbyReply = Effect.fn("StandbyChat.generateReply")(
  function* (copy: StandbySnapshot, past: readonly StandbyExchange[], text: string) {
    const generation = yield* TextGeneration.TextGeneration;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-standby-reply-" });
    const modelSelection = yield* standbyReplyModel(copy);
    if (generation.generateStandbySummary === undefined) return yield* unavailableToolFreeModel();

    const bankIds = [copy.banks.own, copy.banks.shared, ...copy.banks.archives];
    const assigned =
      configuredMemory === undefined ? undefined : banksForBot(configuredMemory, copy.botThreadId);
    const recalled =
      configuredMemory !== undefined &&
      configuredMemory.url.href === copy.banks.url &&
      assigned?.own === copy.banks.own &&
      assigned.shared === copy.banks.shared &&
      copy.banks.archives.every((bank) => assigned.archives.includes(bank))
        ? yield* recallBanks(configuredMemory, bankIds, text.slice(0, 4000), 250, 8_000, {
            bot: copy.botThreadId,
            sharedBank: copy.banks.shared,
            archiveBanks: new Set(copy.banks.archives),
          })
        : { matches: [], unavailableBanks: bankIds };
    const memoryUnavailable = recalled.unavailableBanks.length > 0;
    const nowMs = yield* Clock.currentTimeMillis;
    const prompt = standbyReplyPrompt(
      { ...copy, summary: copy.summary.text },
      past,
      text,
      recalled.matches,
      memoryUnavailable,
      nowMs,
    );
    const { summary } = yield* generation
      .generateStandbySummary({
        cwd: path.resolve(cwd),
        modelSelection,
        prompt,
      })
      .pipe(Effect.mapError((error) => generationFailure(error, "reply")));
    const reply = yield* checkedOutput(summary, "reply", 32_000);
    return { reply, memoryUnavailable };
  },
  Effect.scoped,
  Effect.mapError((error) =>
    error._tag === "StandbyError"
      ? error
      : standbyError("The standby could not prepare a temporary directory for the reply."),
  ),
  Effect.timeoutOrElse({
    duration: "45 seconds",
    orElse: () => Effect.fail(standbyError("The model took too long to generate the reply.")),
  }),
  Effect.tapError(logGenerationFailure),
);
