import type { ServerConfigStreamEvent } from "@t3tools/contracts";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";

import { keepNukoUpdateTip } from "./serverUpdate.ts";

const snapshot = (latestCommit: string) =>
  ({
    version: 1,
    type: "snapshot",
    config: {
      environment: {
        label: "renamed",
        capabilities: { nukoUpdate: { installedCommit: "aaa", latestCommit } },
      },
    },
  }) as unknown as ServerConfigStreamEvent;

const tipOf = (event: ServerConfigStreamEvent) =>
  event.type === "snapshot" ? event.config.environment.capabilities.nukoUpdate : undefined;

it.effect("a snapshot resent after a newer update tip keeps that tip", () =>
  Effect.gen(function* () {
    const events = yield* Stream.fromIterable<ServerConfigStreamEvent>([
      snapshot("old"),
      { version: 1, type: "nukoUpdateTip", payload: { latestCommit: "new" } },
      // A rename resends the snapshot from the connection's start.
      snapshot("old"),
    ]).pipe(keepNukoUpdateTip, Stream.runCollect);
    expect(events.map(tipOf)).toEqual([
      { installedCommit: "aaa", latestCommit: "old" },
      undefined,
      { installedCommit: "aaa", latestCommit: "new" },
    ]);
  }),
);
