import { nukoIsBot } from "@t3tools/contracts/nuko";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

export const nukoBotRoster = Effect.fn("Nuko.botRoster")(function* (
  projection: Pick<ProjectionStore.ProjectionStoreV2["Service"], "listBots" | "findThread">,
) {
  const roster = yield* Effect.forEach(
    yield* projection.listBots(),
    ({ threadId }) => projection.findThread(threadId),
    { concurrency: 8 },
  );
  return roster.filter((thread) => nukoIsBot(thread));
});
