import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type NukoBotChainUpdate, nukoIsBot } from "@t3tools/contracts/nuko";
import type {
  NukoApprovalLapse,
  NukoApprovalRule,
  NukoApprovalRuleKind,
} from "@t3tools/contracts/nuko/approvalRules";
import { useGT, useMessages } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { randomUUID } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";
import { useQuietThreadShell } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

const EMPTY: ReadonlyArray<NukoApprovalRule> = [];
const EMPTY_LAPSES: ReadonlyArray<NukoApprovalLapse> = [];

/**
 * A Bot's approval rules and the edits the owner may make to them. Only a device that can change
 * settings edits rules, as with Acts for me; the server checks the same grant.
 */
export function useNukoApprovalRules(botRef: ScopedThreadRef | null) {
  const gt = useGT();
  const m = useMessages();
  const bot = useQuietThreadShell(botRef);
  const isBot = nukoIsBot(bot);
  const canEdit = useEnvironmentScope(
    isBot ? (botRef?.environmentId ?? null) : null,
    AuthSettingsWriteScope,
  );
  const setChain = useOrchestrationCommand(threadEnvironment.setNukoBotChain, {
    reportFailure: false,
  });
  const rules = isBot ? (bot.botConfig.approvalRules ?? EMPTY) : EMPTY;
  const lapses = isBot ? (bot.botConfig.approvalLapses ?? EMPTY_LAPSES) : EMPTY_LAPSES;

  const save = (nukoBotChain: NukoBotChainUpdate): Promise<boolean> => {
    if (botRef === null) return Promise.resolve(false);
    return setChain({
      environmentId: botRef.environmentId,
      input: { threadId: botRef.threadId, nukoBotChain },
    }).then((result) => {
      if (result._tag !== "Failure") return true;
      if (isAtomCommandInterrupted(result)) return false;
      toastManager.add({
        type: "error",
        title: gt`Failed to update the approval rules`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
      });
      return false;
    });
  };

  return {
    isBot,
    botName: isBot ? bot.title : "",
    rules,
    lapses,
    canEdit,
    add: (kind: NukoApprovalRuleKind, text: string) => {
      const rule: NukoApprovalRule = {
        id: randomUUID(),
        kind,
        text: text.trim(),
        createdAt: new Date().toISOString(),
      };
      return save({ addApprovalRule: rule }).then((saved) => (saved ? rule : null));
    },
    change: (id: string, change: { kind?: NukoApprovalRuleKind; text?: string }) =>
      save({ changeApprovalRule: { id, ...change } }),
    remove: (id: string) => save({ removeApprovalRule: id }),
    dismissLapse: (requestId: RuntimeRequestId) => save({ removeApprovalLapse: requestId }),
  };
}
