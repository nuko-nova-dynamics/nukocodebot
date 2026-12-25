import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { EnvironmentThreadShell } from "../state/models.ts";
import type { BotGroups, GroupableThread, GroupedThreads } from "../state/threadGrouping.ts";

const isStandIn = (thread: GroupableThread) =>
  nukoIsBot(thread, true) && thread.botConfig.standbyOf !== undefined;

export const withVisibleThreadGroups =
  (group: <T extends GroupableThread>(threads: readonly T[]) => GroupedThreads<T>) =>
  <T extends GroupableThread>(threads: readonly T[]): GroupedThreads<T> =>
    group(threads.filter((thread) => !isStandIn(thread)));

type BotGroupRow = GroupableThread & Pick<EnvironmentThreadShell, "archivedAt" | "createdAt">;

export const withVisibleBotGroups =
  (
    group: <T extends BotGroupRow>(threads: readonly T[]) => BotGroups<T>,
    keyOf: (thread: GroupableThread) => string,
  ) =>
  <T extends BotGroupRow>(threads: readonly T[]): BotGroups<T> => {
    const result = group(threads.filter((thread) => !isStandIn(thread)));
    const hidden = threads.filter(isStandIn);
    return hidden.length === 0
      ? result
      : {
          ...result,
          botAndWorkerKeys: new Set([...result.botAndWorkerKeys, ...hidden.map(keyOf)]),
        };
  };
