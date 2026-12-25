import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { uuidv4 } from "../../../lib/uuid";
import { useEnvironmentScope } from "../../../state/session";
import { threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";

export function useTryAgain(worker: EnvironmentThreadShell, failedAt: string) {
  const gt = useGT();
  const can = useEnvironmentScope(worker.environmentId, AuthOrchestrationOperateScope);
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { label: "try again" });
  const visit = useAtomCommand(threadEnvironment.visit, { label: "clear a failure" });
  const [asking, setAsking] = useState(false);
  const text = gt({ context: "message sent to a worker thread that failed" })`Try again.`;
  return {
    can,
    asking,
    tryAgain: async () => {
      if (asking) return;
      void Haptics.selectionAsync();
      setAsking(true);
      const result = await startTurn({
        environmentId: worker.environmentId,
        input: {
          creationSource: "mobile",
          threadId: worker.id,
          modelSelection: worker.modelSelection,
          message: { messageId: MessageId.make(uuidv4()), role: "user", text, attachments: [] },
          runtimeMode: worker.runtimeMode,
          interactionMode: worker.interactionMode,
          dispatchMode: "start",
        },
      });
      if (result._tag !== "Success") setAsking(false);
    },
    clear: () => {
      void Haptics.selectionAsync();
      void visit({
        environmentId: worker.environmentId,
        input: { threadId: worker.id, visitedAt: failedAt },
      });
    },
  };
}
