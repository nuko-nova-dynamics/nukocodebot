import * as Effect from "effect/Effect";

import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";

type Threads = Pick<
  ThreadManagementService.ThreadManagementServiceShape,
  "getThreadShell" | "getThreadRecords"
>;

export const readOncePerStep = (threads: Threads): Threads => {
  const known = new Map<string, unknown>();
  const getThreadRecords: Threads["getThreadRecords"] = (...asked) => {
    const key = JSON.stringify(asked);
    return Effect.suspend(() =>
      known.has(key)
        ? Effect.succeed(known.get(key) as never)
        : threads
            .getThreadRecords(...asked)
            .pipe(Effect.tap((read) => Effect.sync(() => known.set(key, read)))),
    );
  };
  return { getThreadShell: threads.getThreadShell, getThreadRecords };
};
