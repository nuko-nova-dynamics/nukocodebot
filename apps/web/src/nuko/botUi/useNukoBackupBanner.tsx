import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  deriveNukoBackupNotice,
  nukoModelName,
  nukoOnBackupText,
  nukoProviderName,
  nukoSwitchLabel,
  nukoTroubleText,
} from "@t3tools/client-runtime/nuko/backup-model";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import { ArrowLeftRightIcon, LifeBuoyIcon } from "lucide-react";
import { useState } from "react";

import type { ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { newMessageId } from "~/lib/utils";
import { useEnvironmentProviders } from "~/state/environments";
import { useServerConfigs } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { EMPTY_SERVER_PROVIDERS } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

/**
 * A Bot chat's line about its model: it answers on its backup, or its last turn failed because
 * its provider is signed out or down or its model is gone, with one tap to continue elsewhere.
 */
export function useNukoBackupBanner(
  environmentId: EnvironmentId,
  projection: ThreadStructure | null,
): ReadonlyArray<ComposerBannerStackItem> {
  const messages = useMessages();
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const canSwitch = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const serverConfigs = useServerConfigs();
  const [switchingRunId, setSwitchingRunId] = useState<string | null>(null);
  if (projection === null) return [];
  const notice = deriveNukoBackupNotice({
    thread: projection.thread,
    runs: projection.runs,
    turnItems: projection.turnItems,
    providers,
    settings: serverConfigs.get(environmentId)?.settings,
  });
  if (notice === null) return [];
  if (notice.kind === "onBackup")
    return [
      {
        id: "nuko-on-backup",
        variant: "info",
        icon: <LifeBuoyIcon />,
        title: nukoOnBackupText(notice, providers, messages),
      },
    ];
  const thread = projection.thread;
  const switching = switchingRunId === notice.failedRunId;
  const onSwitch = async () => {
    setSwitchingRunId(notice.failedRunId);
    const result = await startTurn({
      environmentId,
      input: {
        threadId: thread.id,
        manualContinuationOfRunId: notice.failedRunId,
        modelSelection: notice.target,
        message: { messageId: newMessageId(), role: "user", text: "", attachments: [] },
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        dispatchMode: "start",
      },
    });
    setSwitchingRunId(null);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: m(msg("Could not switch the Bot's model")),
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
    });
  };
  return [
    {
      id: "nuko-switch-model",
      variant: "warning",
      icon: <ArrowLeftRightIcon />,
      title: nukoTroubleText(
        notice.trouble,
        {
          provider: nukoProviderName(providers, notice.failed),
          model: nukoModelName(providers, notice.failed),
        },
        messages,
      ),
      ...(canSwitch
        ? {
            actions: (
              <Button
                size="xs"
                variant="ghost"
                disabled={switching}
                onClick={() => void onSwitch()}
              >
                {nukoSwitchLabel(nukoModelName(providers, notice.target), messages)}
              </Button>
            ),
          }
        : {}),
    },
  ];
}
