import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type ModelSelection, nukoIsBot, type ScopedThreadRef } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT } from "gt-react";
import { XIcon } from "lucide-react";

import { ProviderModelPicker } from "~/components/chat/ProviderModelPicker";
import { ThreadDetailsControl } from "~/components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "~/components/settings/settingsLayout";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { m } from "~/i18n/messages";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { providerInstanceEntriesFor } from "~/providerInstances";
import { botFilesEnvironment } from "~/state/botFiles";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentProviders } from "~/state/environments";
import { EMPTY_SERVER_PROVIDERS } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

/** The model a Bot's turn retries on once when its provider or model fails, on its page. */
export function NukoBotBackupSection(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const { environmentId, threadId } = props.threadRef;
  const bot = useQuietThreadShell(props.threadRef);
  const canWrite = useAtomValue(botFilesEnvironment.writeNote.permissionAtom(environmentId));
  const settings = useEnvironmentSettings(environmentId);
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const setChain = useOrchestrationCommand(threadEnvironment.setNukoBotChain, {
    reportFailure: false,
  });
  if (!nukoIsBot(bot)) return null;
  const backup = bot.botConfig.backupModel;
  const entries = providerInstanceEntriesFor(providers, settings, null).filter(
    (entry) => entry.enabled && entry.instanceId !== bot.modelSelection.instanceId,
  );
  const shownInstanceId = backup?.instanceId ?? entries[0]?.instanceId;
  const shownModel =
    backup?.model ??
    (entries[0]?.models.find((model) => model.isDefault === true) ?? entries[0]?.models[0])?.slug;

  const save = (backupModel: ModelSelection | null) =>
    void setChain({
      environmentId,
      input: { threadId, nukoBotChain: { backupModel } },
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: gt("Failed to update Bot"),
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
      });
    });

  return (
    <ThreadDetailsSection headingId="bot-board-backup" title={gt("Backup model")}>
      <div className="flex flex-col gap-1.5 px-2.5">
        <div className="flex items-center gap-1.5">
          {shownInstanceId === undefined || shownModel === undefined ? (
            <span className="text-sm text-muted-foreground">
              <T>Off: no other provider is set up here</T>
            </span>
          ) : (
            <ProviderModelPicker
              environmentId={environmentId}
              disabled={!canWrite}
              activeInstanceId={shownInstanceId}
              model={shownModel}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={getCustomModelOptionsByInstance(
                settings,
                providers,
                shownInstanceId,
                shownModel,
              )}
              isComposerOwned={false}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              {...(backup === undefined
                ? {
                    triggerLabel: gt("Off", { $context: "no backup model is set" }),
                    // Nothing is chosen while it is off, so no model shows a check.
                    selectedModels: [],
                  }
                : {})}
              onInstanceModelChange={(instanceId, model) =>
                save(createModelSelection(instanceId, model))
              }
            />
          )}
          {backup !== undefined && canWrite ? (
            <SharedTooltipTrigger
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  aria-label={gt("Turn off the backup model")}
                  onClick={() => save(null)}
                >
                  <XIcon className="size-3.5" />
                </ThreadDetailsControl>
              }
              label={<T>Turn off the backup model</T>}
            />
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground">
          <T>
            If this Bot's provider is signed out or down, or its model is removed, its turn retries
            once on this model. It goes back when the main model answers again.
          </T>
        </p>
      </div>
    </ThreadDetailsSection>
  );
}
