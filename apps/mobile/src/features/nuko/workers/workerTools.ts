import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useEnvironmentQuery } from "../../../state/query";
import { botChatEnvironment } from "../botChat/botChatState";

/**
 * The Bot's own tools it handed each of these workers, by worker thread id. Pass one batch from
 * `nukoWorkerToolsBatches` of the rows on screen; the server takes no more in one ask.
 */
export function useNukoWorkerTools(
  botRef: ScopedThreadRef,
  workers: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyMap<string, ReadonlyArray<string>> {
  // Sorted, so the same workers ask once; only workers on the Bot's machine are handed tools.
  const workerThreadIds = workers
    .filter((worker) => worker.environmentId === botRef.environmentId)
    .map((worker) => worker.id as ThreadId)
    .sort();
  const { data } = useEnvironmentQuery(
    workerThreadIds.length === 0
      ? null
      : botChatEnvironment.workerTools({
          environmentId: botRef.environmentId,
          input: { threadId: botRef.threadId, workerThreadIds },
        }),
  );
  return new Map((data?.workers ?? []).map((worker) => [worker.threadId, worker.names]));
}
