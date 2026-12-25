import {
  deriveNukoBackupNotice,
  nukoModelName,
  nukoOnBackupReason,
  nukoOnBackupTitle,
  nukoProviderName,
  nukoSwitchLabel,
  nukoTroubleText,
} from "@t3tools/client-runtime/nuko/backup-model";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { msg, useMessages } from "gt-react";
import { ArrowLeftRightIcon, LifeBuoyIcon } from "lucide-react";
import { useState } from "react";

import type { ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { Button } from "~/components/ui/button";
import { toastNukoBotFailure } from "~/nuko/botUi/botFailure";
import { newMessageId } from "~/lib/utils";
import { useEnvironmentProviders } from "~/state/environments";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useServerConfigs, useThreadStructureValue } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { EMPTY_SERVER_PROVIDERS } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

/**
 * A Bot chat's line about its model: it answers on its backup, or its last turn failed because
 * its provider is signed out or down or its model is gone, with one tap to continue elsewhere.
 */
const NO_BANNER = { items: [], quietedError: null } as const;

const selectErrorItems = (structure: ThreadStructure | null) =>
  structure === null ? [] : structure.turnItems.filter((item) => item.type === "error");

export function useNukoBackupBanner(
  environmentId: EnvironmentId,
  threadRef: ScopedThreadRef | null,
  projection: Pick<ThreadStructure, "thread" | "runs"> | null,
): {
  readonly items: ReadonlyArray<ComposerBannerStackItem>;
  /** The failed run's error the switch line explains; the general banner leaves that one out. */
  readonly quietedError: string | null;
} {
  const messages = useMessages();
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const canSwitch = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const serverConfigs = useServerConfigs();
  const lastUsedByProvider = useComposerDraftStore((store) => store.stickyModelSelectionByProvider);
  const errorItems = useThreadStructureValue(threadRef, selectErrorItems);
  const [switchingRunId, setSwitchingRunId] = useState<string | null>(null);
  if (projection === null) return NO_BANNER;
  const notice = deriveNukoBackupNotice({
    thread: projection.thread,
    runs: projection.runs,
    turnItems: errorItems,
    providers,
    settings: serverConfigs.get(environmentId)?.settings,
    lastUsed: (instanceId) => lastUsedByProvider[instanceId as ProviderInstanceId],
  });
  if (notice === null) return NO_BANNER;
  if (notice.kind === "onBackup")
    return {
      quietedError: null,
      items: [
        {
          id: "nuko-on-backup",
          variant: "info",
          icon: <LifeBuoyIcon />,
          title: nukoOnBackupTitle(nukoModelName(providers, notice.backup), messages),
          children: (
            <span className="text-muted-foreground">
              {nukoOnBackupReason(notice, providers, messages)}
            </span>
          ),
        },
      ],
    };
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
    // No resend: a second start could run the Bot twice.
    toastNukoBotFailure({
      title: messages(msg("Could not switch the Bot's model")),
      environmentId,
      result,
    });
  };
  return {
    quietedError: notice.failureMessage,
    items: [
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
    ],
  };
}
