import type {
  EnvironmentId,
  NukoOpenWorkItem,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts";

import { threadKey } from "../state/entities.ts";
import type { EnvironmentThreadShell } from "../state/models.ts";

export type BotsOwingByThread = ReadonlyMap<string, string>;

const NOBODY: BotsOwingByThread = new Map();

const isJobUnderWay = (work: NukoOpenWorkItem) =>
  work.unreported !== true &&
  (work.state === "running" || (work.state === "ended" && work.outcome === "completed"));

export const botsOwingByThread = (
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  }>,
  previous: BotsOwingByThread = NOBODY,
): BotsOwingByThread => {
  const next = new Map<string, string>();
  for (const { environmentId, threads } of environments)
    for (const bot of threads) {
      if (bot.archivedAt !== null) continue;
      for (const work of bot.botConfig?.openWork ?? []) {
        if (!isJobUnderWay(work)) continue;
        const worker = {
          environmentId: work.environmentId ?? environmentId,
          threadId: work.threadId,
        };
        next.set(threadKey(worker), bot.title);
      }
    }
  const unchanged =
    next.size === previous.size && [...next].every(([key, bot]) => previous.get(key) === bot);
  return unchanged ? previous : next;
};

export const waitsForItsBot = (shell: EnvironmentThreadShell) =>
  (shell.runtime?.status === "completed" || shell.restingSince != null) &&
  shell.settledOverride !== "settled" &&
  !shell.hasPendingApprovals &&
  !shell.hasPendingUserInput &&
  shell.pendingSubagentRequest === null;
