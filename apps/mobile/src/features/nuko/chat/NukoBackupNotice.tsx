import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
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
import { AuthOrchestrationOperateScope, MessageId, type ScopedThreadRef } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { Notice } from "../../../components/ui/Notice";
import { m } from "../../../i18n/messages";
import { uuidv4 } from "../../../lib/uuid";
import { useEnvironmentServerConfig } from "../../../state/entities";
import { useEnvironmentScope } from "../../../state/session";
import { stickyComposerModelSelectionAtom } from "../../../state/use-composer-drafts";
import { threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useQuietThreadStructure } from "../../../state/use-thread-detail";

/**
 * A Bot chat's line about its model: it answers on its backup, or its last turn failed because
 * its provider is signed out or down or its model is gone, with one tap to continue elsewhere.
 */
export function NukoBackupNotice(props: { readonly threadRef: ScopedThreadRef }) {
  const messages = useMessages();
  const structure = useQuietThreadStructure(props.threadRef);
  const serverConfig = useEnvironmentServerConfig(props.threadRef.environmentId);
  const providers = serverConfig?.providers ?? [];
  const lastUsed = useAtomValue(stickyComposerModelSelectionAtom);
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const canSwitch = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const [switchingRunId, setSwitchingRunId] = useState<string | null>(null);
  const projection = structure?.projection;
  if (projection === undefined) return null;
  const notice = deriveNukoBackupNotice({
    thread: projection.thread,
    runs: projection.runs,
    turnItems: projection.turnItems,
    providers,
    settings: serverConfig?.settings,
    // Mobile keeps the last model picked, on whichever provider.
    lastUsed: (instanceId) => (lastUsed?.instanceId === instanceId ? lastUsed : undefined),
  });
  if (notice === null) return null;
  if (notice.kind === "onBackup")
    return (
      <View className="px-4 pb-3">
        <Notice
          message={nukoOnBackupText(notice, providers, messages)}
          icon="arrow.left.arrow.right"
          floating
        />
      </View>
    );
  const thread = projection.thread;
  const onSwitch = async () => {
    setSwitchingRunId(notice.failedRunId);
    const result = await startTurn({
      environmentId: props.threadRef.environmentId,
      input: {
        creationSource: "mobile",
        threadId: thread.id,
        manualContinuationOfRunId: notice.failedRunId,
        modelSelection: notice.target,
        message: { messageId: MessageId.make(uuidv4()), role: "user", text: "", attachments: [] },
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        dispatchMode: "start",
      },
    });
    setSwitchingRunId(null);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      m(msg("Could not switch the Bot's model")),
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
    );
  };
  return (
    <View className="gap-2 px-4 pb-3">
      <Notice
        message={nukoTroubleText(
          notice.trouble,
          {
            provider: nukoProviderName(providers, notice.failed),
            model: nukoModelName(providers, notice.failed),
          },
          messages,
        )}
        icon="exclamationmark.triangle"
        floating
      />
      {canSwitch ? (
        <View className="self-start">
          <Button
            size="compact"
            label={nukoSwitchLabel(nukoModelName(providers, notice.target), messages)}
            disabled={switchingRunId === notice.failedRunId}
            onPress={() => void onSwitch()}
          />
        </View>
      ) : null}
    </View>
  );
}
