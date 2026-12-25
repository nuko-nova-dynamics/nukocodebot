import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type NukoBotChainUpdate, nukoIsBot } from "@t3tools/contracts/nuko";
import type { NukoApprovalRule, NukoApprovalRuleKind } from "@t3tools/contracts/nuko/approvalRules";
import { useGT } from "gt-react-native";

import { uuidv4 } from "../../../lib/uuid";
import { useQuietThreadShell } from "../../../state/entities";
import { useEnvironmentScope } from "../../../state/session";
import { threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { alertNukoBotFailure } from "../botFailure";

const EMPTY: ReadonlyArray<NukoApprovalRule> = [];

/**
 * A Bot's approval rules and the edits the owner may make to them, as on the web. Only a device that
 * can change settings edits rules; the server checks the same grant.
 */
export function useNukoApprovalRules(botRef: ScopedThreadRef | null) {
  const gt = useGT();
  const bot = useQuietThreadShell(botRef);
  const canEdit = useEnvironmentScope(botRef?.environmentId ?? null, AuthSettingsWriteScope);
  const setChain = useAtomCommand(threadEnvironment.setNukoBotChain, { reportFailure: false });
  const isBot = nukoIsBot(bot);
  const rules = isBot ? (bot.botConfig.approvalRules ?? EMPTY) : EMPTY;
  const lapses = isBot ? (bot.botConfig.approvalLapses ?? []) : [];

  /** Resolves true once the server took the change. */
  const save = (nukoBotChain: NukoBotChainUpdate): Promise<boolean> => {
    if (botRef === null) return Promise.resolve(false);
    return setChain({
      environmentId: botRef.environmentId,
      input: { threadId: botRef.threadId, nukoBotChain },
    }).then((result) => {
      if (result._tag !== "Failure") return true;
      alertNukoBotFailure({
        title: gt`Failed to update the approval rules`,
        environmentId: botRef.environmentId,
        result,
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
    add: (kind: NukoApprovalRuleKind, text: string): Promise<NukoApprovalRule | null> => {
      const rule: NukoApprovalRule = {
        id: uuidv4(),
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

/** The Bot a worker is grouped under, or null for a thread that is no Bot's worker. */
export function useNukoWorkerBot(worker: ScopedThreadRef): ScopedThreadRef | null {
  const shell = useQuietThreadShell(worker);
  const botId = shell?.groupedUnderThreadId ?? null;
  return botId === null ? null : scopeThreadRef(worker.environmentId, botId as ThreadId);
}
