import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  createNukoBotsWorkerRequestsAtom,
  nukoLinkedWorkerApprovalItems,
  nukoNeedsYou,
  type NukoNeedsYouItem,
  nukoWorkerApprovalItems,
} from "@t3tools/client-runtime/nuko/bot-chain";
import {
  buildDeskQueue,
  type DeskItem,
  proposalNeedsYouItems,
} from "@t3tools/client-runtime/nuko/desk";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { type BotGroups, groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useState } from "react";

import { useNowAfter } from "../../../lib/clock";
import { botWorkerRequestsAtom, environmentThreadShells } from "../../../state/threads";
import { proposalsWaitingAtom, questionsWaitingAtom } from "../botChat/botChatState";
import { routineApprovalsAtom } from "../routines/routinesState";

type Shell = EnvironmentThreadShell;

const botsWorkerRequestsAtom = createNukoBotsWorkerRequestsAtom(botWorkerRequestsAtom);

const environmentsKey = (groups: BotGroups<Shell>) =>
  JSON.stringify([...new Set<EnvironmentId>(groups.bots.map((bot) => bot.environmentId))].sort());

export function useNukoNeedsYouItems(): {
  readonly groups: BotGroups<Shell>;
  readonly shells: ReadonlyArray<Shell>;
  readonly items: ReadonlyArray<NukoNeedsYouItem<Shell>>;
} {
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const groups = groupBots(shells);
  const key = environmentsKey(groups);
  const approvals = useAtomValue(routineApprovalsAtom(key));
  const questionsWaiting = useAtomValue(questionsWaitingAtom(key));
  const workerRequests = useAtomValue(botsWorkerRequestsAtom(groups.bots));
  const [nextChangeAt, setNextChangeAt] = useState<number | null>(null);
  const now = useNowAfter(nextChangeAt);
  const workerApprovals = nukoWorkerApprovalItems(groups, workerRequests, now);
  const linkedApprovals = nukoLinkedWorkerApprovalItems(groups, shells, now);
  const deadlines = [workerApprovals.nextChangeAt, linkedApprovals.nextChangeAt].filter(
    (time) => time !== null,
  );
  const deadline = deadlines.length === 0 ? null : Math.min(...deadlines);
  if (deadline !== nextChangeAt) setNextChangeAt(deadline);
  return {
    groups,
    shells,
    items: nukoNeedsYou(
      groups,
      approvals,
      [...workerApprovals.items, ...linkedApprovals.items],
      questionsWaiting,
    ),
  };
}

export function useNukoDecisions(): {
  readonly groups: BotGroups<Shell>;
  readonly shellByKey: ReadonlyMap<string, Shell>;
  readonly queue: ReadonlyArray<DeskItem<Shell>>;
} {
  const { groups, shells, items } = useNukoNeedsYouItems();
  const proposals = useAtomValue(proposalsWaitingAtom(environmentsKey(groups)));
  const shellByKey = new Map(
    shells.map(
      (shell) => [scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id)), shell] as const,
    ),
  );
  const queue = buildDeskQueue({
    items: [...items, ...proposalNeedsYouItems(groups.bots, proposals)],
    groups,
    shellByKey,
  });
  return { groups, shellByKey, queue };
}
