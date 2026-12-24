import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ServerConfigStreamEvent } from "@t3tools/contracts/server";
import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";

import * as ProcessRunner from "../processRunner.ts";
import { keepNukoUpdateTip, makeNukoServerUpdate } from "./serverUpdate.ts";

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

it.layer(NodeServices.layer)("an Update request the restart left behind", (it) => {
  it.effect("resolves as skipped when no job holds it, and waits while a job can take it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runner = yield* ProcessRunner.ProcessRunner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-lost-request-" });
      const repo = path.join(root, "repo");
      const home = path.join(root, "home");
      const folder = path.join(home, "update");
      yield* fs.makeDirectory(repo);
      yield* fs.makeDirectory(folder, { recursive: true });
      for (const args of [
        ["init", "-q"],
        [
          "-c",
          "user.name=Nuko",
          "-c",
          "user.email=nuko@example.test",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "main",
        ],
      ])
        yield* runner.run({ command: "git", args, cwd: repo });
      const target = "b".repeat(40);
      const restart = (id: string) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(
            path.join(folder, "active.json"),
            `{"id":"${id}","targetVersion":"${target}","startedAt":${yield* Clock.currentTimeMillis}}`,
          );
          const nuko = yield* makeNukoServerUpdate(home);
          return { nuko: nuko!, active: yield* nuko!.readActive };
        }).pipe(
          Effect.provideService(HostProcess.WorkingDirectory, repo),
          Effect.provideService(HostProcess.Environment, {
            NUKO_UPDATE_SANDBOX: home,
            NUKO_UPDATE_SANDBOX_REPO: repo,
          }),
        );

      const lost = "nuko-00000000-0000-4000-8000-000000000001";
      const after = yield* restart(lost);
      expect(after.active).toBeUndefined();
      expect(yield* after.nuko.outcome(lost, target)).toMatchObject({ status: "skipped" });

      const waiting = "nuko-00000000-0000-4000-8000-000000000002";
      yield* fs.writeFileString(path.join(folder, "request"), `${waiting}\n${target}\n`);
      expect((yield* restart(waiting)).active).toMatchObject({ id: waiting });

      const taken = "nuko-00000000-0000-4000-8000-000000000003";
      yield* fs.remove(path.join(folder, "request"));
      yield* fs.writeFileString(path.join(folder, `claim-${process.pid}`), `${taken}\n${target}\n`);
      expect((yield* restart(taken)).active).toMatchObject({ id: taken });
    }).pipe(Effect.scoped, Effect.provide(ProcessRunner.layer)),
  );
});
